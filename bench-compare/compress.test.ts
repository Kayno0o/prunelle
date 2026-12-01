import { brotliDecompressSync } from 'node:zlib'
import { describe, expect, it } from 'bun:test'
import { compressFor, pickEncoding } from './compress'

const JS = 'text/javascript; charset=utf-8'
const HTML = 'text/html; charset=utf-8'
const BROWSER = 'gzip, deflate, br, zstd'

describe('pickEncoding', () => {
  it('gives build files brotli and pages zstd, as the prunelle server does, and gzip to a client without them', () => {
    expect(pickEncoding(BROWSER, JS)).toBe('br')
    expect(pickEncoding(BROWSER, HTML)).toBe('zstd')
    expect(pickEncoding('gzip', JS)).toBe('gzip')
    expect(pickEncoding('gzip', HTML)).toBe('gzip')
  })

  it('sends nothing encoded to a client that accepts nothing, and leaves binary types alone', () => {
    expect(pickEncoding(null, HTML)).toBeUndefined()
    expect(pickEncoding('', JS)).toBeUndefined()
    expect(pickEncoding(BROWSER, 'image/png')).toBeUndefined()
  })
})

describe('compressFor', () => {
  const body = 'export const answer = 42\n'.repeat(200)

  it('compresses a script to brotli, which decodes to the original', async () => {
    const request = new Request('http://localhost/app.js', { headers: { 'accept-encoding': BROWSER } })
    const response = await compressFor(request, new Response(body, { headers: { 'content-type': JS } }))

    expect(response.headers.get('content-encoding')).toBe('br')
    expect(brotliDecompressSync(new Uint8Array(await response.arrayBuffer())).toString()).toBe(body)
  })

  it('leaves a response the app encoded, a small body and a request without Accept-Encoding as they are', async () => {
    const accepting = new Request('http://localhost/', { headers: { 'accept-encoding': BROWSER } })
    const encoded = await compressFor(accepting, new Response(body, { headers: { 'content-type': JS, 'content-encoding': 'gzip' } }))
    const small = await compressFor(accepting, new Response('tiny', { headers: { 'content-type': HTML } }))
    const plain = await compressFor(new Request('http://localhost/'), new Response(body, { headers: { 'content-type': JS } }))

    expect(encoded.headers.get('content-encoding')).toBe('gzip')
    expect(small.headers.has('content-encoding')).toBe(false)
    expect(plain.headers.has('content-encoding')).toBe(false)
    expect((await plain.text()).length).toBe(body.length)
  })
})
