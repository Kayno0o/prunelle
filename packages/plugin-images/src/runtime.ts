// In-memory runtime image store, non-blocking Bun.spawn encoders, and build-phase task coordination for @prunellejs/images.

import type { ServerPluginAPI } from 'prunelle/config'
import { serviceKey } from 'prunelle/config'
import { MIN_IMG_ENTRIES, MIN_OG_ENTRIES } from './cache'
import { DROP_METADATA_KEEP_ICC, runMagick } from './pipeline'

export interface RuntimeImagePayload {
  body: Uint8Array<ArrayBuffer> | string
  contentType: string
  etag: string
  /** Marks a transient fallback payload: served with `Cache-Control: no-store` and never pinned to `entry.resolved`. */
  fallback?: boolean | undefined
}

interface LazyEntry {
  resolved?: RuntimeImagePayload | undefined
  pending?: Promise<RuntimeImagePayload | undefined> | undefined
  load?: (() => Promise<RuntimeImagePayload | undefined>) | undefined
}

export interface RuntimeImageStore {
  setStatic(pathname: string, body: Uint8Array<ArrayBuffer> | string, contentType: string): void
  setLazy(pathname: string, load: () => Promise<RuntimeImagePayload | undefined>): void
  has(pathname: string): boolean
  serve(pathname: string, request: Request): Promise<Response | undefined>
}

export const RUNTIME_IMAGE_STORE_SERVICE = serviceKey<RuntimeImageStore>('prunelle.images.runtimeStore')

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
}

export function mimeForImageExt(ext: string): string {
  return IMAGE_MIME[ext.toLowerCase()] ?? 'application/octet-stream'
}

export function computeEtag(body: Uint8Array | string): string {
  return `W/"${Bun.hash(body).toString(36)}"`
}

export function etagMatchesHeader(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch)
    return false
  const trimmed = ifNoneMatch.trim()
  if (trimmed === '*')
    return true
  const strip = (v: string) => (v.startsWith('W/') || v.startsWith('w/') ? v.slice(2) : v)
  const target = strip(etag)
  return trimmed.split(',').some(part => strip(part.trim()) === target)
}

/** Rebuilds the loader of a path no page registered in this process (after a restart, or on another replica), or returns undefined for a path it does not know. */
export type RuntimeImageResolver = (pathname: string) => (() => Promise<RuntimeImagePayload | undefined>) | undefined

export function createRuntimeImageStore(maxOgEntries = MIN_OG_ENTRIES, maxImgEntries = MIN_IMG_ENTRIES, resolveMissing?: RuntimeImageResolver): RuntimeImageStore {
  // `/og/` share cards and `/img/` variants each sit in their own LRU, so flooding unique `/og/` URLs can never evict live `/img/` entries to 404.
  const ogEntries = new Map<string, LazyEntry>()
  const imgEntries = new Map<string, LazyEntry>()

  function bucketFor(pathname: string): { map: Map<string, LazyEntry>, limit: number } {
    return pathname.startsWith('/og/')
      ? { map: ogEntries, limit: maxOgEntries }
      : { map: imgEntries, limit: maxImgEntries }
  }

  function put(pathname: string, entry: LazyEntry): void {
    const { map, limit } = bucketFor(pathname)
    map.delete(pathname)
    map.set(pathname, entry)
    if (map.size > limit) {
      const oldest = map.keys().next()
      if (!oldest.done)
        map.delete(oldest.value)
    }
  }

  return {
    setStatic(pathname, body, contentType) {
      put(pathname, { resolved: { body, contentType, etag: computeEtag(body) } })
    },
    setLazy(pathname, load) {
      const { map } = bucketFor(pathname)
      if (map.has(pathname))
        return
      put(pathname, { load })
    },
    has(pathname) {
      return bucketFor(pathname).map.has(pathname)
    },
    async serve(pathname, request) {
      const { map } = bucketFor(pathname)
      let entry = map.get(pathname)
      if (entry === undefined) {
        const load = resolveMissing?.(pathname)
        if (load === undefined)
          return undefined
        entry = { load }
        put(pathname, entry)
      }
      // Refresh LRU position
      map.delete(pathname)
      map.set(pathname, entry)

      let payload = entry.resolved
      if (payload === undefined && entry.load !== undefined) {
        entry.pending ??= entry.load().then((res) => {
          if (res !== undefined && !res.fallback) {
            entry.resolved = res
            entry.load = undefined
          }
          entry.pending = undefined
          return res
        }).catch(() => {
          entry.pending = undefined
          return undefined
        })
        payload = await entry.pending
      }
      if (payload === undefined)
        return undefined

      const headers: Record<string, string> = payload.fallback
        ? {
            'content-type': payload.contentType,
            'cache-control': 'no-store',
          }
        : {
            'content-type': payload.contentType,
            'cache-control': 'public, max-age=31536000, immutable',
            'etag': payload.etag,
          }
      if (!payload.fallback && etagMatchesHeader(request.headers.get('if-none-match'), payload.etag))
        return new Response(null, { status: 304, headers })
      if (request.method === 'HEAD')
        return new Response(null, { status: 200, headers })
      return new Response(payload.body, { status: 200, headers })
    },
  }
}

export function registerRuntimeImageMiddleware(api: ServerPluginAPI, store: RuntimeImageStore): void {
  const serveRuntime = async (ctx: { request: Request, url: URL }, next: () => Promise<Response>): Promise<Response> => {
    if (ctx.request.method === 'GET' || ctx.request.method === 'HEAD') {
      const served = await store.serve(ctx.url.pathname, ctx.request)
      if (served !== undefined)
        return served
    }
    return next()
  }
  api.use(serveRuntime, { scope: '/og' })
  api.use(serveRuntime, { scope: '/img' })
}

// Build-phase coordination shared across native and bundled copies of @prunellejs/images in the same process.
interface BuildPhaseState {
  activeOutDirs: Set<string>
  tasks: Map<string, Promise<void>[]>
  /** The `<Picture src>` URLs prerendered pages point at `/_img` for, which a `--static` export cannot serve. */
  runtimeSrcs?: Map<string, Set<string>>
}

const BUILD_STATE_KEY = Symbol.for('pru.images.buildState')

function buildState(): BuildPhaseState {
  const g = globalThis as Record<symbol, BuildPhaseState | undefined>
  return (g[BUILD_STATE_KEY] ??= { activeOutDirs: new Set(), tasks: new Map() })
}

export function enterBuildPhase(outDir: string): void {
  buildState().activeOutDirs.add(outDir)
}

export function leaveBuildPhase(outDir: string): void {
  const state = buildState()
  state.activeOutDirs.delete(outDir)
  state.tasks.delete(outDir)
  state.runtimeSrcs?.delete(outDir)
}

export function isBuildPhase(outDir: string): boolean {
  return buildState().activeOutDirs.has(outDir)
}

export function noteRuntimeSrc(outDir: string, src: string): void {
  const state = buildState()
  if (!state.activeOutDirs.has(outDir))
    return
  state.runtimeSrcs ??= new Map()
  let srcs = state.runtimeSrcs.get(outDir)
  if (srcs === undefined) {
    srcs = new Set()
    state.runtimeSrcs.set(outDir, srcs)
  }
  srcs.add(src)
}

/** The URLs `noteRuntimeSrc` recorded for `outDir`, forgotten as they are read. */
export function takeRuntimeSrcs(outDir: string): string[] {
  const state = buildState()
  const srcs = state.runtimeSrcs?.get(outDir)
  state.runtimeSrcs?.delete(outDir)
  return srcs === undefined ? [] : [...srcs]
}

export function queueBuildTask(outDir: string, task: Promise<void>): void {
  const state = buildState()
  let list = state.tasks.get(outDir)
  if (list === undefined) {
    list = []
    state.tasks.set(outDir, list)
  }
  list.push(task)
}

export async function flushBuildPhase(outDir: string): Promise<void> {
  const state = buildState()
  try {
    while (true) {
      const pending = state.tasks.get(outDir)
      if (pending === undefined || pending.length === 0)
        break
      state.tasks.set(outDir, [])
      await Promise.all(pending)
    }
  }
  finally {
    state.activeOutDirs.delete(outDir)
    state.tasks.delete(outDir)
    state.runtimeSrcs?.delete(outDir)
  }
}

export const RSVG_SLOTS = 4
export const RSVG_TIMEOUT_MS = 15_000

let activeRsvgSlots = 0
const waitingForRsvgSlot: (() => void)[] = []

async function takeRsvgSlot(): Promise<void> {
  if (activeRsvgSlots < RSVG_SLOTS) {
    activeRsvgSlots++
    return
  }
  await new Promise<void>(resolve => waitingForRsvgSlot.push(resolve))
}

function releaseRsvgSlot(): void {
  const next = waitingForRsvgSlot.shift()
  if (next !== undefined)
    next()
  else
    activeRsvgSlots--
}

let magickCache: { path: string | undefined, available: boolean } | undefined
let rsvgCache: { path: string | undefined, available: boolean, bin: string } | undefined

export function hasMagick(): boolean {
  const envPath = process.env.PATH
  if (magickCache === undefined || magickCache.path !== envPath)
    magickCache = { path: envPath, available: (envPath ?? '') !== '' && Bun.which('magick', { PATH: envPath! }) !== null }
  return magickCache.available
}

export function hasRsvgConvert(): boolean {
  const envPath = process.env.PATH
  if (rsvgCache === undefined || rsvgCache.path !== envPath) {
    const resolved = (envPath ?? '') !== '' ? Bun.which('rsvg-convert', { PATH: envPath! }) : null
    rsvgCache = { path: envPath, available: resolved !== null, bin: resolved ?? 'rsvg-convert' }
  }
  return rsvgCache.available
}

async function readStreamChunks(reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done)
      break
    chunks.push(value)
    total += value.byteLength
  }
  if (chunks.length === 1)
    return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function runRsvgConvert(svg: string, timeoutMs: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const bin = rsvgCache?.bin ?? 'rsvg-convert'
  await takeRsvgSlot()
  try {
    const proc = Bun.spawn([bin], { stdin: new Response(svg), stdout: 'pipe', stderr: 'ignore', timeout: timeoutMs, killSignal: 'SIGKILL' })
    const reader = proc.stdout.getReader()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      if (!proc.killed)
        proc.kill('SIGKILL')
      void reader.cancel()
    }, timeoutMs)
    try {
      const [exitCode, bytes] = await Promise.all([
        proc.exited,
        readStreamChunks(reader).catch(() => new Uint8Array(0)),
      ])
      if (!timedOut && proc.signalCode !== 'SIGKILL' && exitCode === 0 && bytes.byteLength > 8)
        return bytes
      return undefined
    }
    finally {
      clearTimeout(timer)
    }
  }
  finally {
    releaseRsvgSlot()
  }
}

/** Non-blocking SVG->PNG rasterization over stdin/stdout pipes (zero temp files, bounded concurrency & timeout). */
export async function rasterizeSvgToPngBytesAsync(
  svg: string,
  options?: { timeoutMs?: number | undefined },
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (hasRsvgConvert()) {
    const png = await runRsvgConvert(svg, options?.timeoutMs ?? RSVG_TIMEOUT_MS)
    if (png !== undefined)
      return png
  }
  if (hasMagick()) {
    const result = await runMagick(['svg:-', 'png:-'], new Response(svg))
    if (result.ok && result.stdout.byteLength > 8)
      return result.stdout
  }
  return undefined
}

/** Non-blocking image variant encoding via stdout pipe (zero temp files, works on read-only FS). */
export async function encodeVariantToBytesAsync(
  srcPath: string,
  width: number,
  format: 'avif' | 'webp',
  quality: number,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!hasMagick())
    return undefined
  const result = await runMagick([`${srcPath}[0]`, '-auto-orient', ...DROP_METADATA_KEEP_ICC, '-resize', `${width}x>`, '-quality', String(quality), `${format}:-`])
  if (result.ok && result.stdout.byteLength > 0)
    return result.stdout
  return undefined
}
