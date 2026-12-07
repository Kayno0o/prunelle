// Core WebSocket types and Bun.serve() adapter for Prunelle plugins (`api.ws()`).

import type { ServerWebSocket, WebSocketHandler } from 'bun'
import type { AppRuntimeContext } from '../plugins/context'
import type { ActionRegistry } from './action-registry'
import type { NormalizedConsentConfig } from './consent'
import type { CookieStore } from './cookies'
import type { NotifyError } from './errors'
import type { createRequestIdResolver } from './health'
import type { Middleware, RequestContext } from './http'
import type { ServerPluginHost } from './plugin-host'
import type { RateLimit } from './rate-limit'
import type { OriginRefusal, TrustProxy } from './security'
import type { StreamTracker } from './stream'
import { runWithAppContext } from '../plugins/context'
import { makeRequestContext, runChain } from './http'
import { decodeRequestPath, literalPath } from './request-path'
import { markUrlDerivedLocals } from './route-cache'
import { fastPathname } from './routing'
import { verifyOrigin } from './security'

export const DEFAULT_WS_MAX_PAYLOAD_LENGTH = 64 * 1024
export const DEFAULT_WS_IDLE_TIMEOUT = 120

export interface WebSocketConnection {
  send(data: string | Uint8Array): number
  close(code?: number, reason?: string): void
  ping?(data?: string | Uint8Array): number
  getBufferedAmount(): number
  readonly readyState: number
}

export interface WebSocketHandlers {
  open?: ((ws: WebSocketConnection) => void) | undefined
  message?: ((ws: WebSocketConnection, data: string | Uint8Array) => void | Promise<void>) | undefined
  close?: ((ws: WebSocketConnection, code: number, reason: string) => void) | undefined
  drain?: ((ws: WebSocketConnection) => void) | undefined
}

export type WebSocketUpgradeResult = Response | WebSocketHandlers

export type WebSocketUpgradeHandler = (
  ctx: RequestContext,
) => WebSocketUpgradeResult | Promise<WebSocketUpgradeResult>

export interface PluginWebSocketOptions {
  /** Check Origin / Sec-Fetch-Site / Referer on upgrade (default: true). Set `false` to opt out. */
  csrf?: boolean | undefined
  /** Additional trusted origins merged with `PrunelleConfig.trustedOrigins` for this endpoint's origin check. */
  trustedOrigins?: readonly string[] | undefined
  /** Override `PrunelleConfig.trustProxy` for this endpoint's origin check. */
  trustProxy?: TrustProxy | undefined
  /** Rate limit applied to upgrade requests before middleware and the upgrade handler. */
  rateLimit?: RateLimit<RequestContext> | undefined
  /** Maximum incoming message size in bytes (default: 65536). */
  maxPayloadLength?: number | undefined
  /** Seconds before an idle socket is closed (default: 120). */
  idleTimeout?: number | undefined
}

export type WebSocketUpgradeOutcome =
  | { readonly upgraded: false, readonly response: Response }
  | { readonly upgraded: true, readonly handlers: WebSocketHandlers, readonly headers?: Headers | undefined }

export function isWebSocketUpgrade(request: Request): boolean {
  return request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket'
}

export interface BunWebSocketOptions {
  appCtx: AppRuntimeContext
  streams: StreamTracker
  maxPayloadLength: number
  idleTimeout: number
}

/** Builds the Bun.serve `websocket` handler that dispatches each socket to the plugin handlers returned at upgrade time. */
export function createBunWebSocketHandler(options: BunWebSocketOptions): WebSocketHandler<WebSocketHandlers> {
  const { appCtx, streams, maxPayloadLength, idleTimeout } = options
  const untrackMap = new WeakMap<ServerWebSocket<WebSocketHandlers>, () => void>()

  const dropTracking = (ws: ServerWebSocket<WebSocketHandlers>): void => {
    const untrack = untrackMap.get(ws)
    if (untrack !== undefined) {
      untrackMap.delete(ws)
      untrack()
    }
  }

  return {
    maxPayloadLength,
    idleTimeout,
    sendPings: true,
    open(ws) {
      const untrack = streams.trackPage(() => ws.close(1001, 'Server shutting down'))
      untrackMap.set(ws, untrack)
      try {
        runWithAppContext(appCtx, () => ws.data.open?.(ws))
      }
      catch (error) {
        console.error('prunelle: WebSocket open handler threw:', error)
        dropTracking(ws)
        ws.close(1011, 'Internal error')
      }
    },
    message(ws, data) {
      const fn = ws.data.message
      if (fn === undefined)
        return
      try {
        const result = runWithAppContext(appCtx, () => fn(ws, data))
        if (result instanceof Promise) {
          result.catch((error: unknown) => {
            console.error('prunelle: WebSocket message handler rejected:', error)
          })
        }
      }
      catch (error) {
        console.error('prunelle: WebSocket message handler threw:', error)
      }
    },
    close(ws, code, reason) {
      dropTracking(ws)
      try {
        runWithAppContext(appCtx, () => ws.data.close?.(ws, code, reason))
      }
      catch (error) {
        console.error('prunelle: WebSocket close handler threw:', error)
      }
    },
    drain(ws) {
      try {
        runWithAppContext(appCtx, () => ws.data.drain?.(ws))
      }
      catch (error) {
        console.error('prunelle: WebSocket drain handler threw:', error)
      }
    },
  }
}

export interface UpgradeHandlerDeps {
  appCtx: AppRuntimeContext
  pluginHost: ServerPluginHost
  pluginMiddlewaresFor: (effectiveScopedPath: string, rawScopedPath: string) => readonly Middleware[]
  actions: ActionRegistry
  resolveRequestId: ReturnType<typeof createRequestIdResolver>
  trustProxy: TrustProxy
  httpsSite: boolean
  consent: NormalizedConsentConfig | undefined
  refuseCrossSite: (request: Request, check: OriginRefusal, cookieStore?: CookieStore, requestId?: string) => Response
  finish: (res: Response, request: Request, cookieStore?: CookieStore, requestId?: string, serverTiming?: string) => Response
  notifyError: NotifyError
  serverError: () => Response
}

const badRequest = (): Response => new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } })
const notFoundResponse = (): Response => new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })

/** Runs the full WebSocket upgrade pipeline: path decode, rewrites, origin check, plugin middlewares, and the matched `api.ws` handler. */
export function createUpgradeHandler(deps: UpgradeHandlerDeps) {
  const { appCtx, pluginHost, pluginMiddlewaresFor, actions, resolveRequestId, trustProxy, httpsSite, consent, refuseCrossSite, finish, notifyError, serverError } = deps
  const wsRouter = pluginHost.wsRouter

  return (request: Request, remoteIp?: string): Promise<WebSocketUpgradeOutcome> => runWithAppContext(appCtx, async (): Promise<WebSocketUpgradeOutcome> => {
    const requestId = resolveRequestId(request)
    try {
      const rawPathname = fastPathname(request.url)
      const requestPath = rawPathname.includes('%') ? decodeRequestPath(rawPathname) : literalPath(rawPathname)
      if (requestPath === undefined)
        return { upgraded: false, response: finish(badRequest(), request, undefined, requestId) }

      const url = new URL(request.url)
      const { ctx, cookieStore } = makeRequestContext(request, {}, { trustProxy, httpsSite, remoteIp, url, consent, requestId })

      let effectivePath = rawPathname
      for (const rewrite of pluginHost.rewrites) {
        const nextPath = rewrite(effectivePath, ctx)
        if (nextPath !== undefined)
          effectivePath = nextPath
      }
      if (pluginHost.rewrites.length > 0)
        markUrlDerivedLocals(ctx.locals)

      let effective = requestPath
      if (effectivePath !== rawPathname) {
        const rewritten = decodeRequestPath(effectivePath)
        if (rewritten === undefined)
          return { upgraded: false, response: finish(badRequest(), request, cookieStore, requestId) }
        effective = rewritten
      }

      const wsMatch = (effective !== requestPath ? wsRouter.match(requestPath) : undefined) ?? wsRouter.match(effective)
      if (wsMatch === undefined)
        return { upgraded: false, response: finish(notFoundResponse(), request, cookieStore, requestId) }

      const wsDef = wsMatch.data
      if (wsDef.csrf) {
        const originCheck = verifyOrigin(request, wsDef.trustedOrigins, wsDef.trustProxy, url, true)
        if (!originCheck.ok)
          return { upgraded: false, response: refuseCrossSite(request, originCheck, cookieStore, requestId) }
      }

      ctx.params = wsMatch.params
      const pluginMws = pluginMiddlewaresFor(effective.scopedPath, requestPath.scopedPath)
      let accepted: WebSocketHandlers | undefined
      const sentinel = new Response(null, { status: 200 })
      const res = await actions.run(ctx, () => runChain(ctx, pluginMws, async () => {
        const result = await wsDef.handler(ctx)
        if (result instanceof Response)
          return result
        accepted = result
        return sentinel
      }))

      if (accepted !== undefined && res === sentinel) {
        let headers: Headers | undefined
        if (cookieStore.hasChanges) {
          headers = new Headers()
          cookieStore.applyTo(headers)
        }
        return { upgraded: true, handlers: accepted, headers }
      }
      return { upgraded: false, response: finish(res, ctx.request, cookieStore, requestId) }
    }
    catch (error) {
      notifyError(error, request, 'plugin', requestId)
      return { upgraded: false, response: finish(serverError(), request, undefined, requestId) }
    }
  })
}
