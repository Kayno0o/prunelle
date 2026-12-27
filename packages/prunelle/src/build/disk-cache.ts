// Persistent on-disk BuildCache (`.prunelle-cache/build-cache-v1.bin`) keyed by file stamp and content hash across CLI runs.

import type { BuildCache, FileStamp, SlimAnalysis } from './graph'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { deserialize, serialize } from 'bun:jsc'
import { createBuildCache } from './graph'
import { PRUNELLE_SRC_ROOT } from './resolve'

const CACHE_FILE = 'build-cache-v1.bin'
const CACHE_SCHEMA_VERSION = 1
const MAX_CACHE_ENTRIES = 4000

let cachedFingerprint: string | undefined
let tmpSeq = 0

interface PersistedPayload {
  fingerprint: string
  analyses: Array<[string, FileStamp & { hash?: string | undefined, code: string, analysis: SlimAnalysis }]>
  domCompiled: Array<[string, FileStamp & { hash?: string | undefined, key?: string | undefined, code: string }]>
  ssrCompiled: Array<[string, FileStamp & { hash?: string | undefined, key: string, code: string }]>
}

// Fingerprints the compiler & build transforms so any prunelle upgrade or compiler source edit invalidates cached artifacts automatically.
function compilerFingerprint(): string {
  if (cachedFingerprint !== undefined)
    return cachedFingerprint
  const parts: string[] = [`v${CACHE_SCHEMA_VERSION}`, `bun:${Bun.version}`]
  const pkgPath = join(PRUNELLE_SRC_ROOT, '..', 'package.json')
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
    parts.push(`pkg:${pkg.version ?? '0'}`)
  }
  catch {
    parts.push('pkg:unknown')
  }
  const compilerDir = join(PRUNELLE_SRC_ROOT, 'compiler')
  const keyFiles: string[] = [
    join(PRUNELLE_SRC_ROOT, 'build/client-plugin.ts'),
    join(PRUNELLE_SRC_ROOT, 'build/server-plugin.ts'),
    join(PRUNELLE_SRC_ROOT, 'build/client-prune.ts'),
  ]
  try {
    for (const entry of readdirSync(compilerDir).sort()) {
      if (entry.endsWith('.ts'))
        keyFiles.push(join(compilerDir, entry))
    }
  }
  catch {
    keyFiles.push(join(compilerDir, 'analyze.ts'), join(compilerDir, 'dom.ts'), join(compilerDir, 'ssr.ts'))
  }
  for (const file of keyFiles) {
    try {
      const st = statSync(file)
      parts.push(`${Math.floor(st.mtimeMs)}:${st.size}`)
    }
    catch {
      parts.push('0')
    }
  }
  cachedFingerprint = Bun.hash(parts.join('|')).toString(36)
  return cachedFingerprint
}

export function diskCachePath(root: string): string {
  return join(root, '.prunelle-cache', CACHE_FILE)
}

function isCacheDisabled(): boolean {
  return process.env.PRUNELLE_NO_CACHE === '1'
}

/** Loads persisted analysis and compiled SSR/DOM entries from `<root>/.prunelle-cache/build-cache-v1.bin`, returning an empty cache on miss or version mismatch. */
export function loadDiskBuildCache(root: string): BuildCache {
  const cache = createBuildCache()
  cache.persistentOnly = true
  if (isCacheDisabled())
    return cache
  const file = diskCachePath(root)
  if (!existsSync(file))
    return cache
  try {
    const bytes = readFileSync(file)
    const decoded = deserialize(bytes) as Partial<PersistedPayload> | null | undefined
    if (decoded == null || decoded.fingerprint !== compilerFingerprint())
      return cache
    if (Array.isArray(decoded.analyses)) {
      for (const [k, v] of decoded.analyses)
        cache.analyses.set(k, v)
    }
    if (Array.isArray(decoded.domCompiled)) {
      for (const [k, v] of decoded.domCompiled)
        cache.domCompiled.set(k, v)
    }
    if (Array.isArray(decoded.ssrCompiled)) {
      for (const [k, v] of decoded.ssrCompiled)
        cache.ssrCompiled.set(k, v)
    }
  }
  catch {
    return createBuildCache()
  }
  return cache
}

function capEntries<V>(map: Map<string, V>): Array<[string, V]> {
  const out: Array<[string, V]> = []
  for (const [k, v] of map) {
    if (existsSync(k))
      out.push([k, v])
  }
  return out.length > MAX_CACHE_ENTRIES ? out.slice(out.length - MAX_CACHE_ENTRIES) : out
}

/** Atomically writes modified analysis and compiled entries back to `<root>/.prunelle-cache/build-cache-v1.bin`; no-op when nothing changed. */
export function saveDiskBuildCache(root: string, cache: BuildCache | undefined): void {
  if (cache === undefined || !cache.dirty || isCacheDisabled())
    return
  const file = diskCachePath(root)
  const payload: PersistedPayload = {
    fingerprint: compilerFingerprint(),
    analyses: capEntries(cache.analyses),
    domCompiled: capEntries(cache.domCompiled),
    ssrCompiled: capEntries(cache.ssrCompiled),
  }
  const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, new Uint8Array(serialize(payload)))
    renameSync(tmp, file)
    cache.dirty = false
  }
  catch {
    rmSync(tmp, { force: true })
  }
}
