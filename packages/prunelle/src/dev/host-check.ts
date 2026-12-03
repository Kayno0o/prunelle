// A DNS-rebinding page reaches a dev server under the page's own domain name, so the dev server answers only the names it can be opened under.

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]'])
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
const BAD_HOST_CHARS_RE = /[@/?#\\\s\u0000-\u001F\u007F]/

function hostnameOf(host: string): string | undefined {
  if (host.length === 0 || BAD_HOST_CHARS_RE.test(host) || !URL.canParse(`http://${host}`))
    return undefined
  const parsed = new URL(`http://${host}`)
  if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '')
    return undefined
  return parsed.hostname
}

/** Refuses with `421` a request whose `Host` is not loopback, `*.localhost`, an IP address, the bound `hostname` or the host of one of `origins`. */
export function createDevHostCheck(hostname: string | undefined, origins: readonly (string | undefined)[]): (request: Request) => Response | undefined {
  const names = new Set<string>()
  if (hostname !== undefined)
    names.add(hostnameOf(hostname) ?? hostname)
  for (const origin of origins) {
    if (origin !== undefined && URL.canParse(origin))
      names.add(new URL(origin).hostname)
  }
  return (request) => {
    const host = request.headers.get('host') ?? ''
    // `localhost.` names the same host as `localhost`.
    const name = hostnameOf(host)?.replace(/\.$/, '')
    if (name !== undefined && (LOOPBACK_NAMES.has(name) || name.endsWith('.localhost') || name.startsWith('[') || IPV4_RE.test(name) || names.has(name)))
      return undefined
    return new Response(`prunelle dev: refused Host "${name ?? host}": a dev server answers only localhost, an IP address, its --host and the hosts of site and trustedOrigins in prunelle.config.ts, so that a page on another domain cannot reach it by DNS rebinding. Add the origin you open it under to trustedOrigins.\n`, { status: 421, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }
}
