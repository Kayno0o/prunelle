// The `.br` and `.gz` sidecars of a build, and the brotli they hold, cached by content under `.prunelle-cache/` so a build pays only for the files that changed.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { getAppContext } from '../plugins/context'

/** Brotli quality of the sidecars: written once per build, downloaded by every visitor, so the smallest the encoder makes. */
export const BROTLI_QUALITY = 11

export const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.xml', '.json', '.txt', '.webmanifest', '.wasm', '.ttf', '.otf', '.ico'])
const STALE_MS = 7 * 86_400_000
const TOUCH_INTERVAL_MS = 86_400_000
const MAX_GZIP_CACHE_ENTRIES = 512

type ZlibModule = typeof import('node:zlib')
let zlibPromise: Promise<ZlibModule> | undefined
let zlibSync: ZlibModule | undefined

function loadZlib(): Promise<ZlibModule> {
  return zlibPromise ??= import('node:zlib').then((mod) => {
    zlibSync = mod
    return mod
  })
}

/** Starts loading `node:zlib` in the background so it overlaps with native `Bun.build` threads. */
export function preloadZlib(): void {
  void loadZlib()
}

function brotliOptions(zlib: ZlibModule, data: Uint8Array) {
  return { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.byteLength } }
}

const gzipCache = new Map<string, Uint8Array>()
let tmpCount = 0

/** Where the app under `root` keeps the brotli of each content a build compressed. */
export function brotliCacheDir(root: string): string {
  return join(root, '.prunelle-cache', `brotli-${BROTLI_QUALITY}`)
}

/** The cache of the app being built, if any. */
export function appBrotliCacheDir(): string | undefined {
  const root = getAppContext()?.root
  return root === undefined ? undefined : brotliCacheDir(root)
}

function contentHash(data: Uint8Array): string {
  return new Bun.CryptoHasher('sha256').update(data).digest('hex')
}

function entryFile(data: Uint8Array, cacheDir: string | undefined, hash?: string): string | undefined {
  return cacheDir === undefined ? undefined : join(cacheDir, hash ?? contentHash(data))
}

function readEntry(file: string): Buffer | undefined {
  const stat = statSync(file, { throwIfNoEntry: false })
  if (stat === undefined)
    return undefined
  try {
    const packed = readFileSync(file)
    if (Date.now() - stat.mtimeMs >= TOUCH_INTERVAL_MS) {
      const now = new Date()
      utimesSync(file, now, now)
    }
    return packed
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined
    throw error
  }
}

/** Writes a self-ignoring `.gitignore` inside `.prunelle-cache/` so git never lists cached files as untracked (#39). */
export function ensureCacheGitignore(cacheRoot: string): void {
  const file = join(cacheRoot, '.gitignore')
  if (existsSync(file))
    return
  mkdirSync(cacheRoot, { recursive: true })
  writeFileSync(file, '*\n')
}

function ensureCacheDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const parent = dirname(dir)
  if (basename(parent) === '.prunelle-cache')
    ensureCacheGitignore(parent)
}

// Renamed into place, so a build running beside this one never reads half an entry.
function writeEntry(file: string, packed: Uint8Array, dirReady = false): void {
  if (!dirReady)
    ensureCacheDir(dirname(file))
  const tmp = `${file}.${process.pid}-${tmpCount++}.tmp`
  writeFileSync(tmp, packed)
  renameSync(tmp, file)
}

function compressAsync(zlib: ZlibModule, data: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.brotliCompress(data, brotliOptions(zlib, data), (err, result) => {
      if (err !== null) reject(err)
      else resolve(result)
    })
  })
}

function gzipCached(data: Uint8Array<ArrayBuffer>, hash: string): Uint8Array {
  const cached = gzipCache.get(hash)
  if (cached !== undefined)
    return cached
  const packed = Bun.gzipSync(data, { level: 9 })
  if (gzipCache.size >= MAX_GZIP_CACHE_ENTRIES)
    gzipCache.clear()
  gzipCache.set(hash, packed)
  return packed
}

async function brotliHashed(data: Uint8Array, cacheDir: string | undefined, hash?: string, dirReady = false): Promise<Uint8Array> {
  const file = entryFile(data, cacheDir, hash)
  const cached = file === undefined ? undefined : readEntry(file)
  if (cached !== undefined)
    return cached
  const zlib = zlibSync ?? await loadZlib()
  const packed = await compressAsync(zlib, data)
  if (file !== undefined)
    writeEntry(file, packed, dirReady)
  return packed
}

/** Brotli of `data` at `BROTLI_QUALITY`, off the main thread; with `cacheDir`, read from there when this content was compressed before. */
export async function brotli(data: Uint8Array, cacheDir?: string): Promise<Uint8Array> {
  return brotliHashed(data, cacheDir)
}

/** `brotli` on the main thread, for a caller that cannot wait. */
export function brotliSync(data: Uint8Array, cacheDir?: string): Uint8Array {
  const file = entryFile(data, cacheDir)
  const cached = file === undefined ? undefined : readEntry(file)
  if (cached !== undefined)
    return cached
  const zlib = zlibSync ??= require('node:zlib') as ZlibModule
  const packed = zlib.brotliCompressSync(data, brotliOptions(zlib, data))
  if (file !== undefined)
    writeEntry(file, packed)
  return packed
}

/** Bytes of `content` in brotli at the quality the sidecars are written at, from the app's cache when a build compressed it before. */
export async function brotliSize(content: string | Uint8Array): Promise<number> {
  return (await brotli(typeof content === 'string' ? Buffer.from(content) : content, appBrotliCacheDir())).byteLength
}

/** Removes the entries no build read for 7 days, and the temporary files of a build that died; returns how many went. */
export function pruneBrotliCache(cacheDir: string, now = Date.now()): number {
  if (!existsSync(cacheDir))
    return 0
  let removed = 0
  for (const name of readdirSync(cacheDir)) {
    const file = join(cacheDir, name)
    const stat = statSync(file, { throwIfNoEntry: false })
    if (stat !== undefined && now - stat.mtimeMs > STALE_MS) {
      rmSync(file, { force: true })
      removed++
    }
  }
  return removed
}

interface PendingAsset {
  abs: string
  raw: Uint8Array<ArrayBuffer>
  hash: string
}

/** Writes `.br` and `.gz` sidecars next to each compressible file of at least `minBytes`, when they come out smaller, fully off the main thread, the brotli cached for the app under `root`. */
export async function precompressFiles(
  files: Iterable<string>,
  minBytes: number,
  root: string,
  knownBytes?: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
): Promise<void> {
  const cacheDir = brotliCacheDir(root)
  const cacheExisted = existsSync(cacheDir)
  if (cacheExisted)
    pruneBrotliCache(cacheDir)
  const items: PendingAsset[] = []
  for (const abs of files) {
    if (!COMPRESSIBLE_EXTS.has(extname(abs).toLowerCase()))
      continue
    const raw = knownBytes?.get(abs) ?? (readFileSync(abs) as Uint8Array<ArrayBuffer>)
    if (raw.byteLength < minBytes)
      continue
    items.push({ abs, raw, hash: contentHash(raw) })
  }
  if (items.length === 0)
    return
  ensureCacheDir(cacheDir)
  const zlib = zlibSync ?? await loadZlib()
  // Sort largest first so the slowest Brotli Q11 job claims a libuv thread immediately; gzip runs via Bun.gzipSync on the main thread (yielded via setImmediate so parallel `buildServer` callbacks aren't starved) without competing for libuv's 4-thread pool.
  items.sort((a, b) => b.raw.byteLength - a.raw.byteLength)
  let nextIdx = 0
  const workers = Math.min(availableParallelism(), items.length)
  const brotliWork = Promise.all(Array.from({ length: workers }, async () => {
    for (;;) {
      const i = nextIdx++
      if (i >= items.length)
        return
      const { abs, raw, hash } = items[i]!
      const file = join(cacheDir, hash)
      const cached = cacheExisted ? readEntry(file) : undefined
      let br: Uint8Array
      if (cached !== undefined) {
        br = cached
      }
      else {
        br = await compressAsync(zlib, raw)
        writeEntry(file, br, true)
      }
      if (br.byteLength < raw.byteLength)
        writeFileSync(`${abs}.br`, br)
    }
  }))
  const gzipWork = new Promise<void>((resolve) => {
    setImmediate(() => {
      for (const { abs, raw, hash } of items) {
        const gz = gzipCached(raw, hash)
        if (gz.byteLength < raw.byteLength)
          writeFileSync(`${abs}.gz`, gz)
      }
      resolve()
    })
  })
  await Promise.all([brotliWork, gzipWork])
}
