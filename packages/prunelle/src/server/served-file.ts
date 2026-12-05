// One file served as it is (a hashed asset, a public file, a prerendered page, a `--static` file): its headers, validators and encoded variants are fixed when it is listed, so a request only picks one.

import type { CompressionCache } from './compress'
import { statSync } from 'node:fs'
import { markCompressionHandled, mergeVaryValue, pickEncoding, pickPrecompressedEncoding, toWeakEtag } from './compress'
import { etagMatches } from './http'

const textEncoder = new TextEncoder()

/** A file on disk (or embedded in a binary), bytes, or an HTML string. */
export type FileSource = { path: string } | { bytes: Uint8Array<ArrayBuffer> } | { text: string }

interface Variant {
  body: BodyInit
  headers: Record<string, string>
  headersObj: Headers
  /** The file's path and size, for a variant on disk the compression cache may keep in memory. */
  disk: { path: string, size: () => number } | undefined
  /** The variant's byte length, for the `content-length` of a `HEAD`. */
  size: () => number
}

export interface ServedFile {
  /** The compression cache key, which changes with the file's version. */
  key: string
  etag: string | undefined
  headers: Record<string, string>
  headersObj: Headers
  notModifiedHeaders: Record<string, string>
  notModifiedHeadersObj: Headers
  /** Headers of the variant compressed here on first request; undefined when the file is never compressed here. */
  compressedHeaders: Record<string, string> | undefined
  zstdHeadersObj: Headers | undefined
  gzipHeadersObj: Headers | undefined
  br: Variant | undefined
  gz: Variant | undefined
  body: BodyInit
  read: () => Uint8Array<ArrayBuffer> | Promise<Uint8Array<ArrayBuffer>>
  /** The identity body's byte length, read on the first `HEAD`. */
  size: () => number
}

export interface ServedFileInit {
  key: string
  source: FileSource
  /** `content-type`, `cache-control` and the security headers. */
  headers: Record<string, string>
  /** Defaults to the source's size and mtime, or a hash of its bytes. */
  etag?: string | undefined
  /** Whether the server may compress it on first request. */
  compressible: boolean
  br?: FileSource | undefined
  gz?: FileSource | undefined
}

export function bodyOf(source: FileSource): BodyInit {
  return 'path' in source ? Bun.file(source.path) : 'bytes' in source ? source.bytes : source.text
}

async function bytesOf(source: FileSource): Promise<Uint8Array<ArrayBuffer>> {
  return 'path' in source ? new Uint8Array(await Bun.file(source.path).arrayBuffer()) : 'bytes' in source ? source.bytes : textEncoder.encode(source.text)
}

function sizeOf(source: FileSource): number {
  return 'path' in source ? Bun.file(source.path).size : 'bytes' in source ? source.bytes.byteLength : textEncoder.encode(source.text).byteLength
}

/** `W/"<size>-<mtime>"` for a file on disk, a hash of the bytes otherwise. */
export function sourceEtag(source: FileSource): string {
  if ('path' in source) {
    const st = statSync(source.path)
    return `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`
  }
  return `W/"${Bun.hash('bytes' in source ? source.bytes : source.text).toString(36)}"`
}

export function servedFile(init: ServedFileInit): ServedFile {
  const etag = init.etag ?? sourceEtag(init.source)
  const varies = init.compressible || init.br !== undefined || init.gz !== undefined
  const headers: Record<string, string> = { ...init.headers, etag, ...(varies ? { vary: mergeVaryValue(init.headers.vary, 'Accept-Encoding') } : {}) }
  const { 'content-type': _type, ...notModifiedHeaders } = headers
  const onDisk = (path: string): Variant['disk'] => {
    let bytes: number | undefined
    return { path, size: () => bytes ??= Bun.file(path).size }
  }
  const encoded = (source: FileSource | undefined, encoding: string): Variant | undefined => {
    if (source === undefined)
      return undefined
    const vHeaders = { ...headers, 'content-encoding': encoding, 'etag': toWeakEtag(etag) }
    return { body: bodyOf(source), headers: vHeaders, headersObj: new Headers(vHeaders), disk: 'path' in source ? onDisk(source.path) : undefined, size: () => sizeOf(source) }
  }
  const compressedHeaders = init.compressible ? { ...headers, etag: toWeakEtag(etag) } : undefined
  let size: number | undefined
  return {
    key: `${init.key}:${etag}`,
    etag,
    headers,
    headersObj: new Headers(headers),
    notModifiedHeaders,
    notModifiedHeadersObj: new Headers(notModifiedHeaders),
    compressedHeaders,
    zstdHeadersObj: compressedHeaders !== undefined ? new Headers({ ...compressedHeaders, 'content-encoding': 'zstd' }) : undefined,
    gzipHeadersObj: compressedHeaders !== undefined ? new Headers({ ...compressedHeaders, 'content-encoding': 'gzip' }) : undefined,
    br: encoded(init.br, 'br'),
    gz: encoded(init.gz, 'gzip'),
    body: bodyOf(init.source),
    read: () => bytesOf(init.source),
    size: () => size ??= sizeOf(init.source),
  }
}

/** Answers a request for a listed file: a 304 to a matching `If-None-Match`, its length to a `HEAD`, else a precompressed sidecar, a variant compressed here, or the file. */
export function createFileServer(options: {
  compressEnabled: boolean
  compressCache: CompressionCache | undefined
  withHsts: (res: Response, request: Request) => Response
}) {
  const { compressEnabled, compressCache, withHsts } = options
  const done = (res: Response, request: Request): Response => markCompressionHandled(withHsts(res, request))

  return function serveFile(request: Request, file: ServedFile, status = 200): Response | Promise<Response> {
    if (status === 200 && file.etag !== undefined) {
      const inm = request.headers.get('if-none-match')
      if (inm !== null && etagMatches(inm, file.etag))
        return done(new Response(null, { status: 304, headers: file.notModifiedHeadersObj }), request)
    }
    const accept = request.headers.get('accept-encoding')
    const hasBr = file.br !== undefined
    const hasGz = file.gz !== undefined
    const pre = compressEnabled && (hasBr || hasGz) ? pickPrecompressedEncoding(accept, { br: hasBr, gz: hasGz }) : undefined
    const variant = pre === undefined ? undefined : pre === 'br' ? file.br! : file.gz!
    // A HEAD carries the headers of the GET it stands for, the sidecar's encoding and length included.
    if (request.method === 'HEAD') {
      const res = new Response(null, { status, headers: variant?.headersObj ?? file.headersObj })
      res.headers.set('content-length', String(variant?.size() ?? file.size()))
      return done(res, request)
    }
    if (variant !== undefined) {
      const { disk } = variant
      if (disk !== undefined && compressCache?.keeps(disk.size()) === true) {
        const sidecarKey = `${file.key}:${pre}`
        const hit = compressCache.getSidecarSync(sidecarKey)
        if (hit !== undefined)
          return done(new Response(hit ?? variant.body, { status, headers: variant.headersObj }), request)
        return compressCache.sidecar(sidecarKey, async () => new Uint8Array(await Bun.file(disk.path).arrayBuffer()))
          .then(kept => done(new Response(kept ?? variant.body, { status, headers: variant.headersObj }), request))
      }
      return done(new Response(variant.body, { status, headers: variant.headersObj }), request)
    }
    if (file.compressedHeaders !== undefined && compressCache !== undefined) {
      const enc = pickEncoding(accept)
      if (enc !== undefined) {
        const hit = compressCache.getFileSync(file.key, enc)
        if (hit !== undefined) {
          if (hit !== null)
            return done(new Response(hit, { status, headers: enc === 'zstd' ? file.zstdHeadersObj! : file.gzipHeadersObj! }), request)
          return done(new Response(file.body, { status, headers: file.headersObj }), request)
        }
        return compressCache.file(file.key, enc, file.read).then((compressed) => {
          if (compressed !== undefined)
            return done(new Response(compressed, { status, headers: enc === 'zstd' ? file.zstdHeadersObj! : file.gzipHeadersObj! }), request)
          return done(new Response(file.body, { status, headers: file.headersObj }), request)
        })
      }
    }
    return done(new Response(file.body, { status, headers: file.headersObj }), request)
  }
}
