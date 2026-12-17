// Streaming file responder with HTTP Range (206 Partial Content / 416 Range Not Satisfiable) and HEAD support.

import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { MIME } from './http'

export interface ServeFileOptions {
  /** Overrides the inferred `Content-Type` header. */
  contentType?: string | undefined
  /** Extra response headers (such as `cache-control` or `content-disposition`). */
  headers?: HeadersInit | undefined
}

type ParsedByteRange = { ok: true, start: number, end: number } | { ok: false }

const BYTE_RANGE_RE = /^bytes=(\d*)-(\d*)$/i

function parseByteRange(header: string, size: number): ParsedByteRange {
  const match = BYTE_RANGE_RE.exec(header.trim())
  if (match === null)
    return { ok: false }
  const rawStart = match[1]!
  const rawEnd = match[2]!
  if ((rawStart === '' && rawEnd === '') || size === 0)
    return { ok: false }
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (Number.isNaN(suffix) || suffix <= 0)
      return { ok: false }
    return { ok: true, start: suffix >= size ? 0 : size - suffix, end: size - 1 }
  }
  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start >= size)
    return { ok: false }
  if (rawEnd === '')
    return { ok: true, start, end: size - 1 }
  const end = Math.min(Number(rawEnd), size - 1)
  if (!Number.isSafeInteger(end) || end < start)
    return { ok: false }
  return { ok: true, start, end }
}

function resolveContentType(filePath: string, file: ReturnType<typeof Bun.file>): string {
  const ext = extname(filePath).toLowerCase()
  return MIME[ext] ?? (file.type || 'application/octet-stream')
}

/** Streams `filePath` with `Accept-Ranges: bytes`, 206 Partial Content, 416 Range Not Satisfiable, HEAD, and 404 handling. */
export async function serveFile(request: Request, filePath: string, options?: ServeFileOptions): Promise<Response> {
  const isHead = request.method === 'HEAD'
  let size: number
  try {
    const st = await stat(filePath)
    if (!st.isFile())
      return new Response(isHead ? null : 'Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
    size = st.size
  }
  catch {
    return new Response(isHead ? null : 'Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }

  const file = Bun.file(filePath)
  const headers = new Headers(options?.headers)
  if (options?.contentType !== undefined)
    headers.set('content-type', options.contentType)
  else if (!headers.has('content-type'))
    headers.set('content-type', resolveContentType(filePath, file))
  headers.set('accept-ranges', 'bytes')

  const rangeHeader = request.headers.get('range')
  if (rangeHeader === null) {
    headers.set('content-length', String(size))
    return new Response(isHead ? null : file, { status: 200, headers })
  }

  const parsed = parseByteRange(rangeHeader, size)
  if (!parsed.ok) {
    const unsatisfiable = new Headers(options?.headers)
    unsatisfiable.set('content-range', `bytes */${size}`)
    unsatisfiable.set('accept-ranges', 'bytes')
    unsatisfiable.delete('content-length')
    return new Response(null, { status: 416, headers: unsatisfiable })
  }

  const length = parsed.end - parsed.start + 1
  headers.set('content-range', `bytes ${parsed.start}-${parsed.end}/${size}`)
  headers.set('content-length', String(length))
  return new Response(isHead ? null : file.slice(parsed.start, parsed.end + 1), { status: 206, headers })
}
