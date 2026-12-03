// The `cors` setting of `prunelle.config.ts`: the origins whose scripts may call this app, and the preflight their browser sends first (#430).

export interface CorsConfig {
  /** The origins allowed, each `scheme://host[:port]`; they also pass the CSRF origin check. `'*'` lets any origin read, and keeps the CSRF check on the other methods. */
  origins: readonly string[] | '*'
  /** Lets the browser send cookies and read the answer to a credentialed request (default false); not with `'*'`. */
  credentials?: boolean | undefined
  /** Response headers the calling script may read beyond the CORS-safelisted ones, e.g. `['x-request-id']`. */
  exposeHeaders?: readonly string[] | undefined
}

export interface Cors {
  /** The listed origins, which pass the CSRF origin check; none for `'*'`. */
  trusted: readonly string[]
  /** Answers an allowed origin's preflight before `handler`, and adds the CORS headers to what `handler` answers it. */
  wrap: <A extends unknown[]>(handler: (request: Request, ...args: A) => Response | Promise<Response>) => (request: Request, ...args: A) => Response | Promise<Response>
}

const PREFLIGHT_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE'
// Ten minutes: Chromium caps the preflight cache at two hours, Firefox at one day.
const PREFLIGHT_MAX_AGE = '600'

function assertOrigin(origin: string): void {
  if (URL.parse(origin)?.origin !== origin)
    throw new Error(`prunelle: cors.origins holds "${origin}", which is not an origin: write it as scheme://host[:port], with no path or trailing slash.`)
}

export function createCors(config: CorsConfig | undefined): Cors | undefined {
  if (config === undefined)
    return undefined
  const anyOrigin = config.origins === '*'
  if (anyOrigin && config.credentials === true)
    throw new Error('prunelle: cors.credentials cannot go with origins: \'*\', as browsers refuse that pair: list the origins that may send credentials.')
  const trusted = anyOrigin ? [] : [...config.origins]
  for (const origin of trusted)
    assertOrigin(origin)
  const allowed = new Set(trusted)
  const exposed = config.exposeHeaders?.join(', ')

  const allowFor = (origin: string | null): string | undefined => {
    if (origin === null)
      return undefined
    if (anyOrigin)
      return '*'
    return allowed.has(origin) ? origin : undefined
  }
  const decorate = (headers: Headers, allow: string): void => {
    headers.set('access-control-allow-origin', allow)
    if (!anyOrigin)
      headers.append('vary', 'Origin')
    if (config.credentials === true)
      headers.set('access-control-allow-credentials', 'true')
  }
  const preflight = (request: Request, allow: string): Response => {
    const headers = new Headers({ 'access-control-allow-methods': PREFLIGHT_METHODS, 'access-control-max-age': PREFLIGHT_MAX_AGE })
    const requested = request.headers.get('access-control-request-headers')
    if (requested !== null)
      headers.set('access-control-allow-headers', requested)
    decorate(headers, allow)
    return new Response(null, { status: 204, headers })
  }
  // A copy, as a response may come with immutable headers (a fetched or a shared one).
  const withHeaders = (res: Response, allow: string): Response => {
    const out = new Response(res.body, res)
    decorate(out.headers, allow)
    if (exposed !== undefined)
      out.headers.set('access-control-expose-headers', exposed)
    return out
  }
  const answer = async (pending: Promise<Response>, allow: string): Promise<Response> => withHeaders(await pending, allow)

  return {
    trusted,
    wrap: handler => (request, ...args) => {
      const allow = allowFor(request.headers.get('origin'))
      if (allow === undefined)
        return handler(request, ...args)
      if (request.method === 'OPTIONS' && request.headers.has('access-control-request-method'))
        return preflight(request, allow)
      const res = handler(request, ...args)
      return res instanceof Response ? withHeaders(res, allow) : answer(res, allow)
    },
  }
}
