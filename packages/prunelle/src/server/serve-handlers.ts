// The handlers `Bun.serve()` runs for an app: its native route table of files and fast pages, its fetch fallback and its error answer. `serve()` starts a server with them, `reloadInto()` swaps them into one already listening.

import type { WebSocketHandler } from 'bun'
import type { createAssets, ServedFile } from './assets'
import type { CorsWrap } from './cors'
import type { NotifyError } from './errors'
import type { RequestIdResolver } from './health'
import type { PrunelleServer } from './http'
import type { ObserveHandler } from './request-log'
import type { RequestPath } from './request-path'
import type { FastHandler } from './routing'
import type { WebSocketHandlers, WebSocketUpgradeOutcome } from './websocket'
import { ACTION_ERROR_COOKIE } from './action-flash'
import { clientAddress } from './forward'
import { withRequestId } from './health'
import { hasRegionHeader } from './region'
import { literalPath } from './request-path'
import { toBunRouteKey } from './routing'
import { isWebSocketUpgrade } from './websocket'
import { FORWARD_TOKEN_ENV } from './workers'

export interface ServeHandlerSources {
  files: ReturnType<typeof createAssets>
  fastPrerenderedMap: ReadonlyMap<string, ServedFile>
  fastStaticPages: ReadonlyMap<string, FastHandler>
  fastCachedPages?: ReadonlyMap<string, (req: Request, requestId?: string) => Response | undefined> | undefined
  pluginRouter: { match: (path: RequestPath) => unknown }
  wsRouter?: { match: (path: RequestPath) => unknown } | undefined
  runUpgrade?: ((req: Request, remoteIp: string | undefined) => Promise<WebSocketUpgradeOutcome>) | undefined
  websocket?: WebSocketHandler<WebSocketHandlers> | undefined
  healthPath?: string | undefined
  healthHandler?: ((request: Request, requestId?: string) => Response | Promise<Response>) | undefined
  resolveRequestId?: RequestIdResolver | undefined
  /** Answers through the app's whole pipeline, `setIdleTimeout` setting the request's idle timeout in seconds: 0 for a long-lived stream, or a route's `export const idleTimeout`. */
  runRequest: (req: Request, remoteIp: string | undefined, setIdleTimeout: (seconds: number) => void) => Response | Promise<Response>
  runFast: (handler: FastHandler, req: Request, remoteIp: string | undefined) => Response | Promise<Response>
  notifyError: NotifyError
  serverError: () => Response
  fileGone: () => Response
  /** Wraps every handler but the health probe's, when the access log or an `onRequestEnd` hook listens. */
  observe?: ObserveHandler | undefined
  /** True when the app registers at least one server action (so `__pru_action_err` flash cookies can exist). */
  hasActions?: boolean | undefined
  /** Route paths whose manifest entry has `usesRegion: true` (so `x-pru-region` must be checked). */
  regionPaths?: ReadonlySet<string> | undefined
  /** Answers the preflight and adds the CORS headers on every handler, the health probe's included. */
  cors?: CorsWrap | undefined
}

export const isRead = (request: Request): boolean => request.method === 'GET' || request.method === 'HEAD'

export const hasActionErrorCookie = (request: Request): boolean => (request.headers.get('cookie') ?? '').includes(`${ACTION_ERROR_COOKIE}=`)

// A read the pre-rendered and fast static paths may answer: nothing to flash back to the page, and not a partial <Region> request.
export const isPlainRead = (request: Request): boolean => isRead(request) && !hasActionErrorCookie(request) && !hasRegionHeader(request)

export function serveHandlers(server: () => PrunelleServer | undefined, sources: ServeHandlerSources) {
  const { files, fastPrerenderedMap, fastStaticPages, fastCachedPages, pluginRouter, wsRouter, runUpgrade, websocket, healthPath, healthHandler, resolveRequestId, runRequest, runFast, notifyError, serverError, fileGone, observe, cors } = sources
  const hasActions = sources.hasActions !== false
  const regionPaths = sources.regionPaths
  const forwardToken = process.env[FORWARD_TOKEN_ENV]
  const ipOf = (req: Request): string | undefined => {
    const live = server()
    return live === undefined ? undefined : clientAddress(req, live, forwardToken)
  }
  const fetchReq = (req: Request) => runRequest(req, ipOf(req), seconds => server()?.timeout(req, seconds))
  // A file that fails to open answers here, where the request is known: gone since the build is a 404, anything else is reported with it.
  const onFileErr = (err: unknown, req: Request, reqId: string | undefined, tagged: (res: Response) => Response): Response => {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT')
      return tagged(fileGone())
    notifyError(err, req, 'route', reqId)
    return tagged(serverError())
  }
  const serveFile = (req: Request, file: ServedFile): Response | Promise<Response> => {
    const reqId = resolveRequestId?.(req)
    const tagged = (res: Response): Response => reqId === undefined ? res : withRequestId(res, reqId)
    try {
      const out = files.serveFile(req, file)
      if (out instanceof Promise)
        return out.then(tagged, err => onFileErr(err, req, reqId, tagged))
      return tagged(out)
    }
    catch (err) {
      return onFileErr(err, req, reqId, tagged)
    }
  }

  const routes: Record<string, (req: Request) => Response | Promise<Response>> = {}
  const registerServeRoute = (path: string, handler: (req: Request) => Response | Promise<Response>, observed = true): void => {
    const key = toBunRouteKey(path)
    if (key === undefined || key in routes)
      return
    const answered = cors?.(handler) ?? handler
    routes[key] = observed && observe !== undefined ? observe(answered) : answered
  }
  const fetchAnswered = cors?.(fetchReq) ?? fetchReq

  // A container probes its health every few seconds: logging each probe would bury the requests.
  if (healthPath !== undefined && healthHandler !== undefined)
    registerServeRoute(healthPath, req => healthHandler(req), false)

  for (const [path, asset] of files.assetMap)
    registerServeRoute(path, req => isRead(req) ? serveFile(req, asset) : fetchReq(req))

  for (const [path, pub] of files.publicMap) {
    const lit = literalPath(path)
    if (pluginRouter.match(lit) === undefined && wsRouter?.match(lit) === undefined)
      registerServeRoute(path, req => isRead(req) ? serveFile(req, pub) : fetchReq(req))
  }

  for (const [path, pre] of fastPrerenderedMap) {
    const checkRegion = regionPaths === undefined || regionPaths.has(path)
    registerServeRoute(path, req =>
      isRead(req) && (!hasActions || !hasActionErrorCookie(req)) && (!checkRegion || !hasRegionHeader(req))
        ? serveFile(req, pre)
        : fetchReq(req))
  }

  for (const [path, handler] of fastStaticPages) {
    const skipIp = handler.skipIp === true
    registerServeRoute(path, req =>
      isRead(req) && (!hasActions || !hasActionErrorCookie(req))
        ? runFast(handler, req, skipIp ? undefined : ipOf(req))
        : fetchReq(req))
  }

  if (fastCachedPages !== undefined) {
    for (const [path, hit] of fastCachedPages) {
      const checkRegion = regionPaths === undefined || regionPaths.has(path)
      registerServeRoute(path, req =>
        isRead(req) && !hasActionErrorCookie(req) && (!checkRegion || !hasRegionHeader(req))
          ? (hit(req) ?? fetchReq(req))
          : fetchReq(req))
    }
  }

  const baseFetch = observe?.(fetchAnswered) ?? fetchAnswered
  const fetch = runUpgrade === undefined
    ? baseFetch
    : async (req: Request): Promise<Response | undefined> => {
      if (isWebSocketUpgrade(req)) {
        const outcome = await runUpgrade(req, ipOf(req))
        if (!outcome.upgraded)
          return outcome.response
        const srv = server()
        const upgradeOpts = outcome.headers !== undefined ? { data: outcome.handlers, headers: outcome.headers } : { data: outcome.handlers }
        if (srv !== undefined && srv.upgrade(req, upgradeOpts))
          return undefined
        return new Response('Upgrade Required', { status: 426, headers: { upgrade: 'websocket' } })
      }
      return baseFetch(req)
    }

  return {
    routes,
    fetch,
    ...(websocket !== undefined ? { websocket } : {}),
    error(err: Error) {
      const fallbackReq = new Request('http://localhost/')
      const reqId = resolveRequestId?.(fallbackReq)
      if ('code' in err && err.code === 'ENOENT')
        return reqId !== undefined ? withRequestId(fileGone(), reqId) : fileGone()
      notifyError(err, fallbackReq, 'route', reqId)
      return reqId !== undefined ? withRequestId(serverError(), reqId) : serverError()
    },
  }
}
