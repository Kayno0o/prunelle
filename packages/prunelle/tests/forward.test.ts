// The client address a retired `prunelle start` worker forwards with a request is believed only from a local peer that sends the run's token (#437).

import { afterAll, describe, expect, it } from 'bun:test'
import { clientAddress, forwardRequest, localOrigin } from '../src/server/forward'

const TOKEN = 'run-token'
const seen: { ip: string | undefined, token: string | null, forwarded: string | null }[] = []
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request, srv) {
    const ip = clientAddress(request, srv, TOKEN)
    seen.push({ ip, token: request.headers.get('x-pru-forward-token'), forwarded: request.headers.get('x-pru-forward-ip') })
    return new Response('ok')
  },
})
afterAll(() => {
  void server.stop(true)
})
const origin = `http://127.0.0.1:${server.port}`

describe('forwarded client address', () => {
  it('is believed from a local peer with the run\'s token, and neither header reaches the app', async () => {
    await forwardRequest(new Request('http://x/y?q=1'), origin, TOKEN, '203.0.113.7')
    expect(seen.at(-1)).toEqual({ ip: '203.0.113.7', token: null, forwarded: null })
  })

  it('is not believed with a wrong or a missing token, and both headers are still removed', async () => {
    await fetch(origin, { headers: { 'x-pru-forward-ip': '203.0.113.7', 'x-pru-forward-token': 'guess' } })
    expect(seen.at(-1)).toEqual({ ip: '127.0.0.1', token: null, forwarded: null })
    await fetch(origin, { headers: { 'x-pru-forward-ip': '203.0.113.7' } })
    expect(seen.at(-1)).toEqual({ ip: '127.0.0.1', token: null, forwarded: null })
    await fetch(origin, { headers: { 'x-pru-forward-token': TOKEN } })
    expect(seen.at(-1)).toEqual({ ip: '127.0.0.1', token: null, forwarded: null })
  })

  it('is never believed by a worker that has no token', async () => {
    let ip: string | undefined
    using plain = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (request, srv) => new Response(ip = clientAddress(request, srv, undefined)) })
    await fetch(`http://127.0.0.1:${plain.port}`, { headers: { 'x-pru-forward-ip': '203.0.113.7', 'x-pru-forward-token': TOKEN } })
    expect(ip).toBe('127.0.0.1')
  })

  it('reaches a server on a wildcard bind through loopback', () => {
    using wide = Bun.serve({ port: 0, hostname: '0.0.0.0', fetch: () => new Response() })
    expect(localOrigin(wide)).toBe(`http://127.0.0.1:${wide.port}`)
  })
})
