// Zero-dependency native HTTP compression (Bun.zstdCompressSync / Bun.gzipSync) with bounded byte-budget LRU.
// `node:zlib` (3 MB of RSS) loads only with the first page streamed to a client taking gzip and not zstd, as Bun has no streaming gzip of its own that flushes.

import type { CompressionEncoding } from './compress-cache'
import { CompressionCache, GZIP_PER_RESPONSE, MIN_COMPRESS_BYTES } from './compress-cache'
import { markHandled } from './discard'

export type { CompressionEncoding } from './compress-cache'
export { CompressionCache } from './compress-cache'
export type PrecompressedEncoding = 'br' | 'gzip'

const COMPRESSIBLE_EXACT = new Set([
  'application/javascript',
  'application/json',
  'application/xml',
  'application/xhtml+xml',
  'application/manifest+json',
  'application/rss+xml',
  'application/atom+xml',
  'application/wasm',
  'image/svg+xml',
  'image/x-icon',
  'font/ttf',
  'font/otf',
])

export function isCompressibleType(contentType: string | null | undefined): boolean {
  if (!contentType)
    return false
  const semi = contentType.indexOf(';')
  const mime = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  if (mime.startsWith('text/'))
    return mime !== 'text/event-stream'
  if (COMPRESSIBLE_EXACT.has(mime))
    return true
  return mime.endsWith('+json') || mime.endsWith('+xml')
}

const Q_VALUE_RE = /;\s*q\s*=\s*([0-9.]+)/i

function hasUpperAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c >= 65 && c <= 90)
      return true
  }
  return false
}

// The `first` token wins ties; a token the header omits or gives q=0 never wins. Headers without q-values (the usual browser ones) take the allocation-free path.
function pickToken<A extends string, B extends string>(acceptEncoding: string, first: A | undefined, second: B | undefined): A | B | undefined {
  if (!acceptEncoding.includes(';')) {
    const hay = hasUpperAscii(acceptEncoding) ? acceptEncoding.toLowerCase() : acceptEncoding
    if (first !== undefined && hasToken(hay, first))
      return first
    return second !== undefined && hasToken(hay, second) ? second : undefined
  }

  let firstQ = -1
  let secondQ = -1
  for (const rawPart of acceptEncoding.split(',')) {
    const part = rawPart.trim()
    const semi = part.indexOf(';')
    const name = (semi === -1 ? part : part.slice(0, semi)).trim().toLowerCase()
    if (name !== first && name !== second)
      continue
    let q = 1
    if (semi !== -1) {
      const parsed = Number(Q_VALUE_RE.exec(part.slice(semi))?.[1])
      if (!Number.isNaN(parsed))
        q = parsed
    }
    if (name === first)
      firstQ = q
    else
      secondQ = q
  }
  if (firstQ <= 0 && secondQ <= 0)
    return undefined
  return firstQ >= secondQ ? first : second
}

export function pickEncoding(acceptEncoding: string | null): CompressionEncoding | undefined {
  return acceptEncoding ? pickToken(acceptEncoding, 'zstd', 'gzip') : undefined
}

export function pickPrecompressedEncoding(
  acceptEncoding: string | null,
  available: { br?: boolean, gz?: boolean },
): PrecompressedEncoding | undefined {
  if (!acceptEncoding)
    return undefined
  return pickToken(acceptEncoding, available.br ? 'br' : undefined, available.gz ? 'gzip' : undefined)
}

export function toWeakEtag(etag: string): string {
  return etag.startsWith('W/') || etag.startsWith('w/') ? etag : `W/${etag}`
}

function hasNoTransform(cacheControl: string | null | undefined): boolean {
  return Boolean(cacheControl && /\bno-transform\b/i.test(cacheControl))
}

const PENDING: unique symbol = Symbol('pending')
const MAX_BUFFERED_PROBE_CHUNKS = 32
const MAX_BUFFERED_PROBE_BYTES = 4 * 1024 * 1024
const compressionHandled = new WeakSet<Response>()

/** Marks a `Response` as already processed for compression (compressed, too small, unshrinkable, or intentionally streamed). */
export function markCompressionHandled(res: Response): Response {
  compressionHandled.add(res)
  return res
}

/** True when `res` has already been processed by a compression helper and needs no second pass. */
export function isCompressionHandled(res: Response): boolean {
  return compressionHandled.has(res)
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array<ArrayBuffer> {
  if (chunks.length === 1) {
    const only = chunks[0]!
    if (only.buffer instanceof ArrayBuffer && only.byteOffset === 0 && only.byteLength === only.buffer.byteLength)
      return only as Uint8Array<ArrayBuffer>
  }
  const out = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

// Microtask-only probe: buffered bodies (string, TypedArray, JSON, closed streams) settle all chunks
// within microtasks and can be compressed; open streams stay pending and pass straight through unbuffered.
export async function readBufferedOrPassThrough(
  res: Response,
): Promise<{ buffered: Uint8Array<ArrayBuffer> } | { passthrough: Response }> {
  const te = res.headers.get('transfer-encoding')
  if (te !== null && te.toLowerCase().includes('chunked'))
    return { passthrough: res }
  if (res.body === null)
    return { buffered: new Uint8Array(0) }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  let pendingRead: ReturnType<typeof reader.read> | undefined

  while (true) {
    const readPromise = reader.read()
    markHandled(readPromise)
    const tick = Promise.resolve().then(() => Promise.resolve()).then((): typeof PENDING => PENDING)
    const outcome = await Promise.race([readPromise, tick])
    if (outcome === PENDING) {
      pendingRead = readPromise
      break
    }
    if (outcome.done) {
      reader.releaseLock()
      return { buffered: concatChunks(chunks, totalBytes) }
    }
    chunks.push(outcome.value)
    totalBytes += outcome.value.byteLength
    if (chunks.length >= MAX_BUFFERED_PROBE_CHUNKS || totalBytes > MAX_BUFFERED_PROBE_BYTES)
      break
  }

  let chunkIdx = 0
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunkIdx < chunks.length) {
        controller.enqueue(chunks[chunkIdx++]!)
        return
      }
      const next = pendingRead !== undefined ? pendingRead : reader.read()
      pendingRead = undefined
      const { done, value } = await next
      if (done)
        controller.close()
      else
        controller.enqueue(value)
    },
    cancel(reason) {
      pendingRead = undefined
      return reader.cancel(reason)
    },
  })
  return {
    passthrough: new Response(stream, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    }),
  }
}

function hasToken(haystack: string, token: string): boolean {
  let idx = haystack.indexOf(token)
  while (idx !== -1) {
    const before = idx === 0 ? ',' : haystack[idx - 1]!
    const after = idx + token.length === haystack.length ? ',' : haystack[idx + token.length]!
    if ((before === ',' || before === ' ' || before === '\t') && (after === ',' || after === ' ' || after === '\t'))
      return true
    idx = haystack.indexOf(token, idx + token.length)
  }
  return false
}

export function mergeVaryValue(existing: string | null | undefined, token: string): string {
  if (!existing)
    return token
  const lowerToken = token.toLowerCase()
  const parts = existing.split(',').map(p => p.trim()).filter(p => p.length > 0)
  if (parts.some(p => p.toLowerCase() === lowerToken))
    return parts.join(', ')
  return `${parts.join(', ')}, ${token}`
}

function appendVaryAcceptEncoding(headers: Headers): void {
  headers.set('vary', mergeVaryValue(headers.get('vary'), 'Accept-Encoding'))
}

function tryAppendVaryAcceptEncoding(res: Response): Response {
  try {
    appendVaryAcceptEncoding(res.headers)
    return res
  }
  catch {
    const headers = new Headers(res.headers)
    appendVaryAcceptEncoding(headers)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

export function withVaryAcceptEncoding(baseHeaders: Record<string, string>): Record<string, string> {
  const entries: [string, string][] = []
  let existing: string | undefined
  for (const [key, value] of Object.entries(baseHeaders)) {
    if (key.toLowerCase() === 'vary')
      existing = existing !== undefined ? `${existing}, ${value}` : value
    else
      entries.push([key, value])
  }
  entries.push(['vary', mergeVaryValue(existing, 'Accept-Encoding')])
  return Object.fromEntries(entries)
}

export interface CompressedHtmlOptions {
  /** `baseHeaders` already includes `vary: Accept-Encoding` and does not set `Cache-Control: no-transform`. */
  varyPremerged?: boolean | undefined
  /** Skip `WeakSet` tracking on paths where `maybeCompressResponse` never runs on the returned response. */
  skipMarkHandled?: boolean | undefined
  /** Prebuilt native `Headers` templates (with `Vary` pre-merged) for zero-spread response creation. */
  prebuiltHeaders?: { raw: Headers, gzip: Headers, zstd: Headers } | undefined
  requestId?: string | undefined
  serverTiming?: string | undefined
}

function finalizeHtmlHeaders(
  baseHeaders: Record<string, string>,
  addVary: boolean,
  enc: CompressionEncoding | undefined,
  opts: CompressedHtmlOptions | undefined,
): Record<string, string> {
  const reqId = opts?.requestId
  const timing = opts?.serverTiming || undefined
  if (!addVary && enc === undefined) {
    if (reqId === undefined && timing === undefined)
      return baseHeaders
    return timing === undefined
      ? { ...baseHeaders, 'x-request-id': reqId! }
      : reqId === undefined ? { ...baseHeaders, 'server-timing': timing } : { ...baseHeaders, 'x-request-id': reqId, 'server-timing': timing }
  }
  let headers = addVary ? withVaryAcceptEncoding(baseHeaders) : { ...baseHeaders }
  if (enc !== undefined) {
    headers['content-encoding'] = enc
    const etag = headers.etag ?? headers.ETag
    if (etag !== undefined) {
      if (headers.ETag !== undefined) {
        const entries: [string, string][] = []
        for (const [k, v] of Object.entries(headers)) {
          if (k !== 'ETag')
            entries.push([k, v])
        }
        headers = Object.fromEntries(entries)
      }
      headers.etag = toWeakEtag(etag)
    }
  }
  if (reqId !== undefined)
    headers['x-request-id'] = reqId
  if (timing !== undefined)
    headers['server-timing'] = timing
  return headers
}

function buildHtmlResponse(
  body: BodyInit | null,
  status: number,
  baseHeaders: Record<string, string>,
  addVary: boolean,
  enc: CompressionEncoding | undefined,
  opts: CompressedHtmlOptions | undefined,
): Response {
  const ph = opts?.prebuiltHeaders
  let res: Response
  if (ph !== undefined) {
    const h = enc === 'zstd' ? ph.zstd : enc === 'gzip' ? ph.gzip : ph.raw
    res = new Response(body, { status, headers: h })
    if (opts?.requestId !== undefined)
      res.headers.set('x-request-id', opts.requestId)
    if (opts?.serverTiming)
      res.headers.set('server-timing', opts.serverTiming)
  }
  else {
    res = new Response(body, { status, headers: finalizeHtmlHeaders(baseHeaders, addVary, enc, opts) })
  }
  return opts?.skipMarkHandled === true ? res : markCompressionHandled(res)
}

export interface PrebuiltHtmlHeaders {
  raw: Headers
  gzip: Headers
  zstd: Headers
  rawInit: ResponseInit
  gzipInit: ResponseInit
  zstdInit: ResponseInit
}

/** Builds reusable scratch `Headers` and `ResponseInit` templates for `prebuiltHtmlResponse` (Bun clones `Headers` synchronously inside `new Response`). */
export function createPrebuiltHtmlHeaders(baseVaryHeaders: Record<string, string>, status = 200): PrebuiltHtmlHeaders {
  const raw = new Headers(baseVaryHeaders)
  const gzip = new Headers({ ...baseVaryHeaders, 'content-encoding': 'gzip' })
  const zstd = new Headers({ ...baseVaryHeaders, 'content-encoding': 'zstd' })
  return {
    raw,
    gzip,
    zstd,
    rawInit: { status, headers: raw },
    gzipInit: { status, headers: gzip },
    zstdInit: { status, headers: zstd },
  }
}

/** Zero-allocation positional fast path for static HTML routes with prebuilt `Headers` (with `Vary` pre-merged and no `no-transform`). */
export function prebuiltHtmlResponse(
  html: string,
  prebuilt: PrebuiltHtmlHeaders,
  request: Request,
  cache: CompressionCache | undefined,
  reuse: boolean,
  requestId: string,
  serverTiming?: string,
): Response {
  let body: BodyInit | null
  let headers: Headers
  let init: ResponseInit
  if (cache !== undefined && request.method !== 'HEAD') {
    const enc = pickEncoding(request.headers.get('accept-encoding'))
    if (enc !== undefined && html.length >= MIN_COMPRESS_BYTES) {
      const compressed = reuse ? cache.compressStaticHtml(html, enc) : cache.compress(html, enc)
      if (compressed !== undefined) {
        body = compressed
        if (enc === 'zstd') {
          headers = prebuilt.zstd
          init = prebuilt.zstdInit
        }
        else {
          headers = prebuilt.gzip
          init = prebuilt.gzipInit
        }
        headers.set('x-request-id', requestId)
        const res = new Response(body, init)
        if (serverTiming)
          res.headers.set('server-timing', serverTiming)
        return res
      }
    }
  }
  body = request.method === 'HEAD' ? null : html
  headers = prebuilt.raw
  init = prebuilt.rawInit
  headers.set('x-request-id', requestId)
  const res = new Response(body, init)
  if (serverTiming)
    res.headers.set('server-timing', serverTiming)
  return res
}

/** `reuse` keeps the compressed page by content hash, for routes whose HTML holds nothing per visitor. */
export function compressedHtmlResponse(
  html: string,
  status: number,
  baseHeaders: Record<string, string>,
  request: Request,
  cache: CompressionCache | undefined,
  reuse = false,
  opts?: CompressedHtmlOptions,
): Response {
  const varyPremerged = opts?.varyPremerged === true
  const noTransform = !varyPremerged && hasNoTransform(baseHeaders['cache-control'] ?? baseHeaders['Cache-Control'])
  const addVary = cache !== undefined && !noTransform && !varyPremerged

  if (cache !== undefined && !noTransform && request.method !== 'HEAD') {
    const enc = pickEncoding(request.headers.get('accept-encoding'))
    if (enc !== undefined && html.length >= MIN_COMPRESS_BYTES) {
      const compressed = reuse ? cache.compressStaticHtml(html, enc) : cache.compress(html, enc)
      if (compressed !== undefined)
        return buildHtmlResponse(compressed, status, baseHeaders, addVary, enc, opts)
    }
  }
  return buildHtmlResponse(request.method === 'HEAD' ? null : html, status, baseHeaders, addVary, undefined, opts)
}

function compressedHeaders(res: Response, enc: CompressionEncoding): Headers {
  const headers = new Headers(res.headers)
  appendVaryAcceptEncoding(headers)
  headers.set('content-encoding', enc)
  headers.delete('content-length')
  const etag = headers.get('etag')
  if (etag !== null)
    headers.set('etag', toWeakEtag(etag))
  return headers
}

function compressedResponseFrom(res: Response, compressed: Uint8Array<ArrayBuffer>, enc: CompressionEncoding): Response {
  return markCompressionHandled(new Response(compressed, { status: res.status, statusText: res.statusText, headers: compressedHeaders(res, enc) }))
}

let zlib: Promise<typeof import('node:zlib')> | undefined

declare const PRUNELLE_SERVER_STREAMING: boolean | undefined

/**
 * Each chunk as a zstd frame of its own. A zstd body is one or more frames (RFC 8878, section 3), so the browser decodes each one as it arrives,
 * and a frame costs a few microseconds where a zstd stream from `node:zlib` costs over 100 to set up per response.
 */
function zstdFrames(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  // Pulled by hand: Bun's pipeThrough does not pass a client's cancel back to the renderer.
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read()
      if (next.done)
        controller.close()
      else
        controller.enqueue(Bun.zstdCompressSync(next.value, { level: 3 }))
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 })
}

function tryCloseController(controller: ReadableStreamDefaultController<Uint8Array>): boolean {
  try {
    controller.close()
    return true
  }
  catch {
    return false
  }
}

function tryErrorController(controller: ReadableStreamDefaultController<Uint8Array>, error: unknown): boolean {
  try {
    controller.error(error)
    return true
  }
  catch {
    return false
  }
}

/** One gzip stream flushed after each chunk: concatenated gzip members would stop a browser after the first. */
async function gzipFlushed(body: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>> {
  if (typeof PRUNELLE_SERVER_STREAMING !== 'undefined' && !PRUNELLE_SERVER_STREAMING)
    return body
  const { constants, createGzip } = await (zlib ??= import('node:zlib'))
  const compressor = createGzip({ level: GZIP_PER_RESPONSE, flush: constants.Z_SYNC_FLUSH })
  const reader = body.getReader()
  let closed = false
  let ended: Promise<void> | undefined
  let resolveEnded: (() => void) | undefined
  const markEnded = (): void => {
    resolveEnded?.()
    resolveEnded = undefined
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      compressor.on('data', (chunk: Uint8Array) => {
        if (closed)
          return
        try {
          controller.enqueue(chunk)
        }
        catch {
          closed = true
          markEnded()
          compressor.destroy()
        }
      })
      compressor.once('end', () => {
        if (!closed) {
          closed = true
          tryCloseController(controller)
        }
        markEnded()
      })
      compressor.on('error', (error: unknown) => {
        if (!closed) {
          closed = true
          tryErrorController(controller, error)
        }
        markEnded()
      })
      compressor.once('close', () => {
        closed = true
        markEnded()
      })
    },
    async pull() {
      if (closed)
        return
      if (ended !== undefined)
        return ended
      let next: Awaited<ReturnType<typeof reader.read>>
      try {
        next = await reader.read()
      }
      catch (error: unknown) {
        closed = true
        markEnded()
        compressor.destroy()
        throw error
      }
      if (closed)
        return
      if (next.done) {
        if (compressor.readableEnded || compressor.destroyed) {
          closed = true
          return
        }
        ended = new Promise<void>((resolve) => {
          resolveEnded = resolve
        })
        compressor.end()
        return ended
      }
      // The compressor emits the flushed bytes before it calls back, so each chunk leaves before the next one is read.
      await new Promise<void>((resolve, reject) => {
        if (closed || compressor.destroyed) {
          resolve()
          return
        }
        compressor.write(next.value, error => (error && !closed ? reject(error) : resolve()))
      })
    },
    cancel(reason) {
      closed = true
      markEnded()
      compressor.destroy()
      return reader.cancel(reason)
    },
  })
}

/** An open HTML stream compressed as it goes, flushed after each chunk the renderer sends, so the shell still reaches the browser before the suspended parts. */
async function compressedStream(res: Response, body: ReadableStream<Uint8Array>, enc: CompressionEncoding): Promise<Response> {
  const compressed = enc === 'zstd' ? zstdFrames(body) : await gzipFlushed(body)
  return markCompressionHandled(new Response(compressed, { status: res.status, statusText: res.statusText, headers: compressedHeaders(res, enc) }))
}

/** A page streamed past its `<Suspense>` boundaries, compressed per flush for a client taking zstd or gzip. */
export async function compressedHtmlStream(
  stream: ReadableStream<Uint8Array>,
  status: number,
  baseHeaders: Record<string, string>,
  request: Request,
  cache: CompressionCache | undefined,
): Promise<Response> {
  const enc = cache !== undefined ? pickEncoding(request.headers.get('accept-encoding')) : undefined
  if (enc !== undefined)
    return compressedStream(new Response(null, { status, headers: baseHeaders }), stream, enc)
  return markCompressionHandled(new Response(stream, { status, headers: cache !== undefined ? withVaryAcceptEncoding(baseHeaders) : baseHeaders }))
}

const isHtml = (res: Response): boolean => (res.headers.get('content-type') ?? '').trimStart().toLowerCase().startsWith('text/html')

export async function maybeCompressResponse(
  res: Response,
  request: Request,
  cache: CompressionCache | undefined,
  staticKey?: string,
): Promise<Response> {
  if (cache === undefined || compressionHandled.has(res))
    return res
  if (res.status === 204 || res.status === 206 || res.status === 304 || (res.status >= 300 && res.status < 400))
    return res
  if (res.headers.has('content-encoding'))
    return res
  if (hasNoTransform(res.headers.get('cache-control')))
    return res
  if (!isCompressibleType(res.headers.get('content-type')))
    return res

  const cl = res.headers.get('content-length')
  const clBytes = cl !== null && cl.trim() !== '' ? Number(cl) : Number.NaN
  const hasValidCl = Number.isFinite(clBytes) && clBytes >= 0
  const enc = request.method === 'HEAD' ? undefined : pickEncoding(request.headers.get('accept-encoding'))
  if (enc === undefined)
    return markCompressionHandled(tryAppendVaryAcceptEncoding(res))

  if (hasValidCl && clBytes < MIN_COMPRESS_BYTES)
    return markCompressionHandled(tryAppendVaryAcceptEncoding(res))

  if (res.body === null)
    return res

  if (staticKey !== undefined) {
    let readRaw: Uint8Array<ArrayBuffer> | undefined
    const compressed = await cache.file(staticKey, enc, async () => {
      readRaw = await res.bytes()
      return readRaw
    })
    if (compressed !== undefined)
      return compressedResponseFrom(res, compressed, enc)
    if (readRaw !== undefined) {
      const headers = new Headers(res.headers)
      appendVaryAcceptEncoding(headers)
      return markCompressionHandled(new Response(readRaw, { status: res.status, statusText: res.statusText, headers }))
    }
    return markCompressionHandled(tryAppendVaryAcceptEncoding(res))
  }

  if (hasValidCl && clBytes > MAX_BUFFERED_PROBE_BYTES)
    return isHtml(res) ? compressedStream(res, res.body, enc) : markCompressionHandled(tryAppendVaryAcceptEncoding(res))

  let raw: Uint8Array<ArrayBuffer>
  if (hasValidCl) {
    raw = await res.bytes()
  }
  else {
    const probe = await readBufferedOrPassThrough(res)
    if ('passthrough' in probe) {
      const { body } = probe.passthrough
      return isHtml(res) && body !== null ? compressedStream(res, body, enc) : markCompressionHandled(probe.passthrough)
    }
    raw = probe.buffered
  }
  const compressed = cache.compress(raw, enc)
  if (compressed === undefined) {
    const headers = new Headers(res.headers)
    appendVaryAcceptEncoding(headers)
    return markCompressionHandled(new Response(raw, { status: res.status, statusText: res.statusText, headers }))
  }
  return compressedResponseFrom(res, compressed, enc)
}
