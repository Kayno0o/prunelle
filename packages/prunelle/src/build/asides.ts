// Modules an island imports only when a page needs them, each built on its own so the importing chunk names it through a define: a literal `import('./x')` would make Bun add its preload helper, 400 B, to every chunk that has one.

import type { BundleEnv } from './bundle'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runBunBuild } from './files'
import { PRUNELLE_SRC_ROOT } from './resolve'

const REVIVE_ENTRY = { name: 'PRUNELLE_REVIVE', path: 'dom/revive.ts' } as const
const ACTION_ASIDE_ENTRIES = [
  { name: 'PRUNELLE_FIELD_MARKS', path: 'dom/field-marks.ts' },
  { name: 'PRUNELLE_UPLOAD', path: 'dom/upload.ts' },
] as const

export interface Asides {
  reviveScript: string | undefined
  /** Relative to the client dir. */
  files: string[]
  external: string[]
  define: Record<string, string>
}

interface BuiltAside {
  name: string
  file: string
  bytes: Uint8Array
}

// The aside modules are static prunelle internals independent of app code: build once per (minify, needsRevive, needsActions) mode and reuse in memory.
const asideCache = new Map<string, BuiltAside[]>()

async function compileAsides(env: BundleEnv, needsRevive: boolean, needsActions: boolean): Promise<BuiltAside[]> {
  const key = `${env.minify ? '1' : '0'}:${needsRevive ? '1' : '0'}:${needsActions ? '1' : '0'}`
  const cached = asideCache.get(key)
  if (cached !== undefined)
    return cached
  const full = asideCache.get(`${env.minify ? '1' : '0'}:1:1`)
  if (full !== undefined) {
    const subset = full.filter(e => (e.name === REVIVE_ENTRY.name ? needsRevive : needsActions))
    asideCache.set(key, subset)
    return subset
  }
  const targets = [
    ...(needsRevive ? [REVIVE_ENTRY] : []),
    ...(needsActions ? ACTION_ASIDE_ENTRIES : []),
  ]
  const built = await runBunBuild('client', env.root, () => {}, {
    entrypoints: targets.map(e => join(PRUNELLE_SRC_ROOT, e.path)),
    target: 'browser',
    format: 'esm',
    minify: env.minify,
    naming: '[name]-[hash].[ext]',
  })
  const entries: BuiltAside[] = []
  for (let i = 0; i < targets.length; i++) {
    const out = built.outputs[i]!
    const file = out.path.replace(/^\.\//, '')
    entries.push({ name: targets[i]!.name, file, bytes: new Uint8Array(await out.arrayBuffer()) })
  }
  asideCache.set(key, entries)
  return entries
}

/** Builds only the aside modules this app actually uses (revivers for non-JSON props, action helpers for actions). */
export async function buildAsides(env: BundleEnv, needsRevive: boolean, needsActions: boolean): Promise<Asides> {
  const asides: Asides = { reviveScript: undefined, files: [], external: [], define: {} }
  if (!needsRevive && !needsActions)
    return asides
  const built = await compileAsides(env, needsRevive, needsActions)
  mkdirSync(env.clientDir, { recursive: true })
  for (const { name, file, bytes } of built) {
    const dst = join(env.clientDir, file)
    mkdirSync(dirname(dst), { recursive: true })
    writeFileSync(dst, bytes)
    const url = `${env.assetPrefix}/${file}`
    asides.files.push(file)
    asides.external.push(url)
    asides.define[name] = JSON.stringify(url)
    if (name === 'PRUNELLE_REVIVE')
      asides.reviveScript = url
  }
  return asides
}
