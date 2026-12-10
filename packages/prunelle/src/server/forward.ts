// A retired worker of `prunelle start` hands the requests it still holds to the new workers over loopback. This carries the client's address across that hop, in a header the receiver believes only from a local peer that also sends the token every worker of the run shares.

interface Listener {
  hostname?: string | undefined
  port?: number | undefined
  requestIP: (request: Request) => { address: string } | null
}

const IP_HEADER = 'x-pru-forward-ip'
const TOKEN_HEADER = 'x-pru-forward-token'

const isLocal = (address: string, hostname: string): boolean => address === hostname || address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')

// Compares every character, so the time taken says nothing of how many matched.
function sameToken(sent: string, token: string): boolean {
  let diff = sent.length ^ token.length
  for (let i = 0; i < token.length; i++)
    diff |= sent.charCodeAt(i) ^ token.charCodeAt(i)
  return diff === 0
}

/** The address of the client of `request`: the one a worker forwarded it for, when it came from a local peer with `token`, else the socket's. Both forward headers are removed, so the app never sees them. */
export function clientAddress(request: Request, server: Listener, token: string | undefined): string | undefined {
  const address = server.requestIP(request)?.address
  if (token === undefined)
    return address
  const sent = request.headers.get(TOKEN_HEADER)
  const forwarded = request.headers.get(IP_HEADER)
  if (sent === null && forwarded === null)
    return address
  request.headers.delete(TOKEN_HEADER)
  request.headers.delete(IP_HEADER)
  if (sent !== null && forwarded !== null && forwarded !== '' && address !== undefined && isLocal(address, server.hostname ?? '') && sameToken(sent, token))
    return forwarded
  return address
}

/** Where the other workers on this server's port are reached from this machine; read before the server stops, which forgets it. */
export function localOrigin(server: Listener): string {
  const host = server.hostname === undefined || server.hostname === '0.0.0.0' || server.hostname === '::' ? '127.0.0.1' : server.hostname
  return `http://${host.includes(':') ? `[${host}]` : host}:${server.port}`
}

/** Sends `request` to the server at `origin`, the way it came: method, path, headers, streamed body and answer, with no redirect followed; its client is `address`. */
export async function forwardRequest(request: Request, origin: string, token: string, address: string | undefined): Promise<Response> {
  const url = new URL(request.url)
  const headers = new Headers(request.headers)
  headers.set(TOKEN_HEADER, token)
  headers.set(IP_HEADER, address ?? '')
  try {
    return await fetch(`${origin}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      // Left as it came, the compressed body the answer carries would reach the client decoded under a header that says it is not.
      decompress: false,
      signal: request.signal,
    })
  }
  catch {
    return request.signal.aborted
      ? new Response(null, { status: 499 })
      : new Response('prunelle: the server was replaced by a new build and could not hand this request on: send it again', { status: 503, headers: { 'retry-after': '1' } })
  }
}
