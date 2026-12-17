// The `cors` setting of `prunelle.config.ts`: the origins whose scripts may call this app, and the preflight their browser sends first (#430).

import { mergeVaryValue } from './compress'

export interface CorsConfig {
  /** The origins allowed, each `scheme://host[:port]`; they also pass the CSRF origin check. `'*'` lets any origin read, and keeps the CSRF check on the other methods. */
  origins: readonly string[] | '*'
  /** Lets the browser send cookies and read the answer to a credentialed request (default false); not with `'*'`. */
  credentials?: boolean | undefined
  /** Response headers the calling script may read beyond the CORS-safelisted ones, e.g. `['x-request-id']`. */
  exposeHeaders?: readonly string[] | undefined
  /** HTTP methods advertised on `Access-Control-Allow-Methods` during preflight (default: `GET, HEAD, POST, PUT, PATCH, DELETE` for listed origins, or `GET, HEAD` for `'*'`). */
  methods?: readonly string[] | undefined
  /** Request headers advertised on `Access-Control-Allow-Headers` during preflight (default: echoes `Access-Control-Request-Headers`). */
  allowHeaders?: readonly string[] | undefined
}

/** Answers an allowed origin's preflight before `handler`, and adds the CORS headers to what `handler` answers. */
export type CorsWrap = <A extends unknown[]>(handler: (request: Request, ...args: A) => Response | Promise<Response>) => (request: Request, ...args: A) => Response | Promise<Response>

export interface Cors {
  /** The listed origins, which pass the CSRF origin check; none for `'*'`. */
  trusted: readonly string[]
  /** The wrap of the app's handlers, `seal` adding to the preflight what the server adds to its other answers (security headers, HSTS). */
  wrapWith: (seal: (res: Response, request: Request) => Response) => CorsWrap
  /** Answers a matching `OPTIONS` preflight with `204` and CORS headers, or `undefined` if not an allowed preflight. */
  preflight: (request: Request) => Response | undefined
  /** Decorates a response (including error responses) with this policy's CORS headers and `Vary: Origin`. */
  apply: (res: Response, request: Request) => Response
}

const PREFLIGHT_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE'
const READ_METHODS = 'GET, HEAD'
// Ten minutes: Chromium caps the preflight cache at two hours, Firefox at one day.
const PREFLIGHT_MAX_AGE = '600'

function assertOrigin(origin: string): void {
  if (URL.parse(origin)?.origin !== origin)
    throw new Error(`prunelle: cors.origins holds "${origin}", which is not an origin: write it as scheme://host[:port], with no path or trailing slash.`)
}

/** `handler` behind the `cors` setting, or `handler` itself without one. */
export function withCorsSetting(config: CorsConfig | undefined, seal: (res: Response, request: Request) => Response, handler: (request: Request) => Promise<Response>): (request: Request) => Promise<Response> {
  const wrapped = createCors(config)?.wrapWith(seal)(handler)
  return wrapped === undefined ? handler : async request => wrapped(request)
}

export function createCors(config: CorsConfig | undefined): Cors | undefined {
  if (config === undefined)
    return undefined
  const { origins } = config
  const anyOrigin = origins === '*'
  if (!anyOrigin && !Array.isArray(origins))
    throw new Error(`prunelle: cors.origins is ${JSON.stringify(origins)}, which is not a list: write origins: ['https://front.example'], or '*' to let any origin read.`)
  if (anyOrigin && config.credentials === true)
    throw new Error('prunelle: cors.credentials cannot go with origins: \'*\', as browsers refuse that pair: list the origins that may send credentials.')
  const trusted = anyOrigin ? [] : [...origins]
  for (const origin of trusted)
    assertOrigin(origin)
  const allowed = new Set(trusted)
  const exposed = config.exposeHeaders !== undefined && config.exposeHeaders.length > 0 ? config.exposeHeaders.join(', ') : undefined
  const allowedMethods = config.methods !== undefined && config.methods.length > 0
    ? config.methods.map(m => m.toUpperCase()).join(', ')
    : (anyOrigin ? READ_METHODS : PREFLIGHT_METHODS)
  const configuredAllowHeaders = config.allowHeaders !== undefined && config.allowHeaders.length > 0
    ? config.allowHeaders.join(', ')
    : undefined

  const allowFor = (origin: string | null): string | undefined => {
    if (anyOrigin)
      return '*'
    return origin !== null && allowed.has(origin) ? origin : undefined
  }
  // Every answer to a listed origin depends on the Origin header, so every answer says so, or a cache would hand one origin's answer to another.
  const decorate = (headers: Headers, allow: string | undefined): void => {
    if (!anyOrigin)
      headers.set('vary', mergeVaryValue(headers.get('vary'), 'Origin'))
    if (allow === undefined || headers.has('access-control-allow-origin'))
      return
    headers.set('access-control-allow-origin', allow)
    if (config.credentials === true)
      headers.set('access-control-allow-credentials', 'true')
  }
  const buildPreflight = (request: Request, allow: string): Response => {
    const headers = new Headers({ 'access-control-allow-methods': allowedMethods, 'access-control-max-age': PREFLIGHT_MAX_AGE })
    const allowHeaders = configuredAllowHeaders ?? request.headers.get('access-control-request-headers')
    if (allowHeaders !== null)
      headers.set('access-control-allow-headers', allowHeaders)
    decorate(headers, allow)
    return new Response(null, { status: 204, headers })
  }
  // A copy, as a response may come with immutable headers (a fetched or a shared one).
  const withHeaders = (res: Response, allow: string | undefined): Response => {
    const alreadyDecorated = res.headers.has('access-control-allow-origin')
    const out = new Response(res.body, res)
    decorate(out.headers, allow)
    if (!alreadyDecorated && allow !== undefined && exposed !== undefined && !out.headers.has('access-control-expose-headers'))
      out.headers.set('access-control-expose-headers', exposed)
    return out
  }
  const answer = async (pending: Promise<Response>, allow: string | undefined): Promise<Response> => withHeaders(await pending, allow)
  const preflight = (request: Request): Response | undefined => {
    if (request.method !== 'OPTIONS' || !request.headers.has('access-control-request-method'))
      return undefined
    const allow = allowFor(request.headers.get('origin'))
    return allow === undefined ? undefined : buildPreflight(request, allow)
  }
  const apply = (res: Response, request: Request): Response => withHeaders(res, allowFor(request.headers.get('origin')))

  return {
    trusted,
    preflight,
    apply,
    wrapWith: seal => handler => (request, ...args) => {
      const pre = preflight(request)
      if (pre !== undefined)
        return seal(pre, request)
      const allow = allowFor(request.headers.get('origin'))
      const res = handler(request, ...args)
      return res instanceof Response ? withHeaders(res, allow) : answer(res, allow)
    },
  }
}
