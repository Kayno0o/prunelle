import { brotliCompressSync, constants } from 'node:zlib'

export type Encoding = 'br' | 'zstd' | 'gzip'

// What prunelle's own server sends, which every other app gets from the harness: build files in brotli 11 (its `.br` sidecars) or gzip 9 (its `.gz` ones), a page rendered per request in zstd 3 or gzip 6. Each app is then judged on the bytes a browser receives, not on a level only one of them was tuned for.
const BROTLI_QUALITY = 11
const GZIP_ASSET = 9
const GZIP_PAGE = 6
const ZSTD_PAGE = 3
const MIN_BYTES = 256

function accepts(acceptEncoding: string | null, token: string): boolean {
  return (acceptEncoding ?? '').split(',').some(part => part.split(';')[0]!.trim().toLowerCase() === token)
}

function isText(contentType: string | null): boolean {
  return /^(?:text\/|application\/(?:javascript|json|xml|xhtml\+xml)|image\/svg\+xml)/i.test(contentType ?? '')
}

function isPage(contentType: string | null): boolean {
  return /^text\/html/i.test(contentType ?? '')
}

// The encoding the harness gives a response of this type to a client sending this `Accept-Encoding`.
export function pickEncoding(acceptEncoding: string | null, contentType: string | null): Encoding | undefined {
  if (!isText(contentType))
    return undefined

  const order: Encoding[] = isPage(contentType) ? ['zstd', 'gzip'] : ['br', 'gzip']

  return order.find(token => accepts(acceptEncoding, token))
}

function pack(body: Uint8Array<ArrayBuffer>, encoding: Encoding, page: boolean): Uint8Array<ArrayBuffer> {
  if (encoding === 'br')
    return new Uint8Array(brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength } }))

  if (encoding === 'zstd')
    return Bun.zstdCompressSync(body, { level: ZSTD_PAGE }) as Uint8Array<ArrayBuffer>

  return Bun.gzipSync(body, { level: page ? GZIP_PAGE : GZIP_ASSET }) as Uint8Array<ArrayBuffer>
}

const packed = new Map<string, Uint8Array<ArrayBuffer>>()

// `response` compressed for `request` the way prunelle's server would, left as it is when the app already encoded it, the body is small or it does not shrink. Build files are compressed once, as prunelle does at build time; pages on every request.
export async function compressFor(request: Request, response: Response): Promise<Response> {
  const contentType = response.headers.get('content-type')
  const encoding = pickEncoding(request.headers.get('accept-encoding'), contentType)

  if (encoding === undefined || response.headers.has('content-encoding') || response.status !== 200)
    return response

  const body = new Uint8Array(await response.arrayBuffer())
  const page = isPage(contentType)
  const key = page ? undefined : `${encoding}:${new Bun.CryptoHasher('sha256').update(body).digest('hex')}`
  const smaller = key === undefined ? undefined : packed.get(key)
  const compressed = smaller ?? (body.byteLength < MIN_BYTES ? body : pack(body, encoding, page))

  if (key !== undefined)
    packed.set(key, compressed)

  const headers = new Headers(response.headers)

  headers.delete('content-length')

  if (compressed.byteLength >= body.byteLength)
    return new Response(body, { status: response.status, headers })

  headers.set('content-encoding', encoding)
  headers.append('vary', 'Accept-Encoding')

  return new Response(compressed, { status: response.status, headers })
}
