// The app's server actions: their live URLs, the middleware each one runs behind, and invocation with its folder's `_middleware.ts` chain.

import type { ActionResult, ServerAction } from './action'
import type { Middleware, RequestContext } from './http'
import { invokeActionCore } from './action'
import { runChain } from './http'
import { runInRequest } from './request-scope'

export interface RegisteredAction {
  act: ServerAction<unknown, unknown>
  /** Plugin middlewares, then the `_middleware.ts` chain of the action's folder. */
  middlewares: Middleware[]
}

export interface ActionRegistry {
  /** Gives `act` its name and live URL and records the middlewares a request to it runs behind. */
  register: (act: ServerAction<unknown, unknown>, name: string, url: string, dirMiddlewares: Middleware[], pluginMiddlewares: readonly Middleware[]) => void
  byUrl: (url: string) => RegisteredAction | undefined
  /** Whether a registered action counts its calls with `rateLimit`. */
  rateLimited: () => boolean
  /** The largest body any action accepts, `floor` (the global cap) when none takes more. */
  maxBodySize: (floor: number) => number
  /** Runs an action with schema validation behind its folder's `_middleware.ts` chain, as an island call would. */
  invoke: <I, O>(act: ServerAction<I, O>, input: I, ctx: RequestContext) => Promise<ActionResult<O>>
  /** Runs `fn` as part of the request `ctx`, so the actions it calls run in that request. */
  run: <T>(ctx: RequestContext, fn: () => T) => T
}

export function createActionRegistry(): ActionRegistry {
  const handlers = new Map<string, RegisteredAction>()
  const dirMiddlewaresByRef = new WeakMap<ServerAction<unknown, unknown>, Middleware[]>()
  const dirMiddlewaresByUrl = new Map<string, Middleware[]>()

  async function invoke<I, O>(act: ServerAction<I, O>, input: I, ctx: RequestContext): Promise<ActionResult<O>> {
    const dirMiddlewares = dirMiddlewaresByRef.get(act as unknown as ServerAction<unknown, unknown>)
      ?? (act.url ? dirMiddlewaresByUrl.get(act.url) : undefined)
      ?? []
    if (dirMiddlewares.length === 0)
      return invokeActionCore(act, input, ctx)

    let actionResult: ActionResult<O> | undefined
    const res = await runChain(ctx, dirMiddlewares, async () => {
      actionResult = await invokeActionCore(act, input, ctx)
      return new Response(null, { status: actionResult.ok ? 200 : actionResult.status })
    })
    if (actionResult !== undefined)
      return actionResult
    // A directory `_middleware.ts` short-circuited the request (e.g. 401/403 auth guard).
    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('application/json')) {
      const body = await res.clone().json().catch(() => null) as Record<string, unknown> | null
      if (body !== null) {
        return {
          ok: false,
          status: res.status,
          error: typeof body.error === 'string' ? body.error : res.statusText || 'Forbidden',
        }
      }
    }
    const text = await res.clone().text().catch(() => '')
    return {
      ok: false,
      status: res.status,
      error: text || res.statusText || 'Forbidden',
    }
  }

  const registry: ActionRegistry = {
    register(act, name, url, dirMiddlewares, pluginMiddlewares) {
      ;(act as { url: string }).url = url
      Object.defineProperty(act, 'name', { value: name, configurable: true })
      dirMiddlewaresByRef.set(act, dirMiddlewares)
      dirMiddlewaresByUrl.set(url, dirMiddlewares)
      handlers.set(url, { act, middlewares: [...pluginMiddlewares, ...dirMiddlewares] })
    },
    byUrl: url => handlers.get(url),
    rateLimited: () => [...handlers.values()].some(({ act }) => act.rateLimit !== undefined),
    maxBodySize: floor => Math.max(floor, ...[...handlers.values()].map(({ act }) => act.maxBodySize ?? 0)),
    invoke,
    run: (ctx, fn) => runInRequest({ ctx, actions: registry }, fn),
  }
  return registry
}
