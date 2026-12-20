// Images known only once the app runs, an upload or a CMS's: resized and re-encoded on first request, at the widths and in the formats the app declared, each variant kept once in a bounded disk cache.

import type { PublicFilesService, ServerPluginAPI } from 'prunelle/config'
import { mkdirSync, readdirSync, statSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { PUBLIC_FILES_SERVICE } from 'prunelle/config'
import { readImageDimensions } from './dimensions'
import { canNativeEncodeFormat, nativeEncodeBytes } from './native'
import { DROP_METADATA_KEEP_ICC, runMagick } from './pipeline'
import { etagMatchesHeader, hasMagick, noteRuntimeSrc } from './runtime'
import { isAllowedRemote, RUNTIME_IMAGE_CONFIG_SERVICE, RUNTIME_IMAGE_PATH } from './url'
import type { ImageFormat, RuntimeImageConfig } from './url'

export { isAllowedRemote, RUNTIME_IMAGE_CONFIG_SERVICE, RUNTIME_IMAGE_PATH, runtimeImageUrl, runtimeSrcset } from './url'
export type { ImageFormat, RuntimeImageConfig } from './url'
export const DEFAULT_RUNTIME_CACHE_BYTES = 256 * 1024 * 1024

const FETCH_TIMEOUT_MS = 10_000
const MAX_SOURCE_BYTES = 25 * 1024 * 1024
// Raster formats only: ImageMagick reading an SVG or a PDF from someone else can be made to read local files.
const SOURCE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/gif'])

const MAX_IN_FLIGHT = 8
// Decoded size, not file size: a 25 MB file can hold gigapixels.
const MAX_DECODE_PIXELS = 128_000_000
const MAX_DECODE_SIDE = 16_384
const DECODE_LIMITS = ['-limit', 'area', '128MP', '-limit', 'width', '16KP', '-limit', 'height', '16KP', '-limit', 'disk', '1GiB']
const REQUESTS_PER_MINUTE = 600

const SIGNATURES: readonly { coder: string, matches: (b: Uint8Array) => boolean }[] = [
  { coder: 'jpeg', matches: b => b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF },
  { coder: 'png', matches: b => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47 },
  { coder: 'gif', matches: b => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  { coder: 'webp', matches: b => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP' },
  { coder: 'avif', matches: b => ascii(b, 4, 8) === 'ftyp' && (ascii(b, 8, 12) === 'avif' || ascii(b, 8, 12) === 'avis') },
]

function ascii(bytes: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...bytes.subarray(from, to))
}

/** The coder magick must read `bytes` with, from their first bytes, or `undefined` when they are not a raster format prunelle resizes (an SVG or MVG magick would sniff and follow to local files). */
export function sniffCoder(bytes: Uint8Array): string | undefined {
  return SIGNATURES.find(signature => signature.matches(bytes))?.coder
}

/** What `<Picture src>` renders with while a page is rendered on the server, and notes the URL for a `--static` export; throws for a remote URL off `remote`. */
function pictureConfigReader(config: RuntimeImageConfig): (src: string) => RuntimeImageConfig {
  return (src) => {
    noteRuntimeSrc(src)
    const remote = !src.startsWith('/') || src.startsWith('//')
    if (remote && !isAllowedRemote(src, config.remote))
      throw new Error(`@prunellejs/images: <Picture src="${src}"> is not under an allowed remote: add its prefix, such as "${URL.parse(src)?.origin ?? src}/", to images({ remote }) in prunelle.config.ts.`)
    return config
  }
}

interface VariantCache {
  get: (name: string) => Promise<Uint8Array<ArrayBuffer> | undefined>
  put: (name: string, bytes: Uint8Array<ArrayBuffer>) => Promise<void>
}

/** Variants on disk, the least recently served removed once they pass `maxBytes`. The order is this process's; one restarted starts from the files' ages. */
export function createVariantCache(dir: string, maxBytes: number): VariantCache {
  let entries: Map<string, number> | undefined
  let total = 0
  const load = (): Map<string, number> => {
    if (entries !== undefined)
      return entries
    mkdirSync(dir, { recursive: true })
    const found = readdirSync(dir).filter(name => !name.endsWith('.tmp')).map(name => ({ name, stat: statSync(join(dir, name)) }))
    entries = new Map(found.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs).map(({ name, stat }) => [name, stat.size]))
    for (const size of entries.values())
      total += size
    return entries
  }
  const forget = (map: Map<string, number>, name: string): void => {
    total -= map.get(name) ?? 0
    map.delete(name)
  }
  return {
    async get(name) {
      const map = load()
      const file = Bun.file(join(dir, name))
      // Not listed does not mean absent: another worker of the same app may have written it since.
      if (!(await file.exists())) {
        forget(map, name)
        return undefined
      }
      const bytes = await file.bytes()
      forget(map, name)
      map.set(name, bytes.byteLength)
      total += bytes.byteLength
      return bytes
    },
    async put(name, bytes) {
      const map = load()
      const tmp = join(dir, `${name}.${process.pid}.tmp`)
      await Bun.write(tmp, bytes)
      await rename(tmp, join(dir, name))
      forget(map, name)
      map.set(name, bytes.byteLength)
      total += bytes.byteLength
      for (const oldest of map.keys()) {
        if (total <= maxBytes || oldest === name)
          break
        forget(map, oldest)
        try {
          await Bun.file(join(dir, oldest)).delete()
        }
        catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT')
            throw err
        }
      }
    },
  }
}

async function readCapped(res: Response): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_SOURCE_BYTES || res.body === null) {
    await res.body?.cancel()
    return undefined
  }
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.byteLength
    if (size > MAX_SOURCE_BYTES) {
      await res.body.cancel()
      return undefined
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0)
    return new Uint8Array(0)
  if (chunks.length === 1)
    return chunks[0]!
  return new Uint8Array(Buffer.concat(chunks))
}

async function fetchRemote(src: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  try {
    // A redirect could leave the allow list, so none is followed.
    const res = await fetch(src, { redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok || !SOURCE_TYPES.has((res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase())) {
      await res.body?.cancel()
      return undefined
    }
    return await readCapped(res)
  }
  catch (error) {
    console.error(`@prunellejs/images: ${src} could not be fetched:`, error)
    return undefined
  }
}

interface Source {
  /** Part of the cache key: an upload replaced at the same path gets new variants. */
  version: string
  cacheControl: string
  bytes: () => Promise<Uint8Array<ArrayBuffer> | undefined>
}

async function findSource(src: string, remote: readonly string[], files: PublicFilesService | undefined, download: (src: string) => Promise<Uint8Array<ArrayBuffer> | undefined>): Promise<Source | undefined> {
  if (src.startsWith('/') && !src.startsWith('//') && !src.startsWith('/\\')) {
    const file = await files?.find(src)
    if (file === undefined || !SOURCE_TYPES.has(file.contentType.toLowerCase()))
      return undefined
    return { version: file.etag, cacheControl: 'public, no-cache', bytes: file.bytes }
  }
  if (!isAllowedRemote(src, remote))
    return undefined
  return { version: '', cacheControl: 'public, max-age=86400', bytes: () => download(src) }
}

export interface RuntimeImageRouteOptions extends RuntimeImageConfig {
  cacheDir: string
  maxBytes: number
  quality: number
  avifQuality: number
}

/** `GET /_img?src=&w=&f=`: a declared width and format of a public upload or an allowed remote image; anything else is refused before any work. */
export function registerRuntimeImages(api: ServerPluginAPI, options: RuntimeImageRouteOptions): void {
  api.provide(RUNTIME_IMAGE_CONFIG_SERVICE, pictureConfigReader({ widths: options.widths, formats: options.formats, remote: options.remote }))
  const cache = createVariantCache(join(options.cacheDir, 'runtime'), options.maxBytes)
  const pending = new Map<string, Promise<Uint8Array<ArrayBuffer> | 'unsupported' | undefined>>()
  // Two widths of one remote image asked together share the download.
  const downloads = new Map<string, Promise<Uint8Array<ArrayBuffer> | undefined>>()
  const download = (src: string): Promise<Uint8Array<ArrayBuffer> | undefined> => {
    let job = downloads.get(src)
    if (job === undefined) {
      job = fetchRemote(src).finally(() => downloads.delete(src))
      downloads.set(src, job)
    }
    return job
  }

  const encode = async (name: string, source: Source, width: number, format: ImageFormat): Promise<Uint8Array<ArrayBuffer> | 'unsupported' | undefined> => {
    const bytes = await source.bytes()
    const coder = bytes === undefined ? undefined : sniffCoder(bytes)
    if (bytes === undefined || coder === undefined)
      return undefined
    const dims = readImageDimensions(bytes)
    if (dims !== undefined && (dims.width > MAX_DECODE_SIDE || dims.height > MAX_DECODE_SIDE || dims.width * dims.height > MAX_DECODE_PIXELS))
      return undefined
    const quality = format === 'avif' ? options.avifQuality : options.quality
    const native = await nativeEncodeBytes(bytes, { width, format, quality, maxPixels: MAX_DECODE_PIXELS })
    if (native.ok) {
      await cache.put(name, native.bytes)
      return native.bytes
    }
    if (!hasMagick())
      return native.unsupported ? 'unsupported' : undefined
    const result = await runMagick([...DECODE_LIMITS, `${coder}:-[0]`, '-auto-orient', ...DROP_METADATA_KEEP_ICC, '-resize', `${width}x>`, '-quality', String(quality), `${format}:-`], new Response(bytes))
    if (!result.ok || result.stdout.byteLength === 0)
      return undefined
    await cache.put(name, result.stdout)
    return result.stdout
  }

  api.route('GET', RUNTIME_IMAGE_PATH, async (ctx) => {
    const params = ctx.url.searchParams
    const width = Number(params.get('w'))
    const format = options.formats.find(f => f === params.get('f'))
    const src = params.get('src')
    if (!options.widths.includes(width) || format === undefined || src === null)
      return new Response(`w must be one of ${options.widths.join(', ')} and f one of ${options.formats.join(', ')}, with a src`, { status: 400, headers: { 'cache-control': 'no-store' } })
    const source = await findSource(src, options.remote, api.inject(PUBLIC_FILES_SERVICE), download)
    if (source === undefined)
      return new Response('Not Found', { status: 404, headers: { 'cache-control': 'no-store' } })
    if (!hasMagick() && !canNativeEncodeFormat(format))
      return ctx.redirect(src, 302, { external: true })

    const name = `${new Bun.CryptoHasher('sha256').update(`${src}\n${source.version}`).digest('hex').slice(0, 32)}-${width}.${format}`
    const headers = { 'content-type': `image/${format}`, 'cache-control': source.cacheControl, 'etag': `"${name}"`, 'x-content-type-options': 'nosniff' }
    if (etagMatchesHeader(ctx.request.headers.get('if-none-match'), headers.etag))
      return new Response(null, { status: 304, headers })
    let body: Uint8Array<ArrayBuffer> | 'unsupported' | undefined = await cache.get(name)
    if (body === undefined) {
      let job = pending.get(name)
      if (job === undefined) {
        if (pending.size >= MAX_IN_FLIGHT)
          return new Response('Too many images are being resized, retry shortly', { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '2' } })
        job = encode(name, source, width, format).finally(() => pending.delete(name))
        pending.set(name, job)
      }
      body = await job
    }
    if (body === 'unsupported')
      return ctx.redirect(src, 302, { external: true })
    if (body === undefined)
      return new Response('The source could not be read as an image', { status: 502, headers: { 'cache-control': 'no-store' } })
    return new Response(body, { status: 200, headers })
  }, { rateLimit: { max: REQUESTS_PER_MINUTE, windowMs: 60_000 } })
}
