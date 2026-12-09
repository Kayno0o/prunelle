// Runtime tracking of private per-visitor request reads on cached routes so private HTML is never stored or shared.

import type { RequestContext } from './http'

const PRIVATE_HEADER_NAMES = new Set(['cookie', 'authorization'])
const BULK_HEADER_KEYS = new Set<PropertyKey>(['entries', 'values', 'keys', 'forEach', 'toJSON', 'getSetCookie', Symbol.iterator])

export interface PrivateReadTracker {
  readonly ctx: RequestContext
  readonly locals: RequestContext['locals']
  readonly consent: RequestContext['consent']
  readonly didReadPrivate: () => boolean
}

function wrapTrackedHeaders(headers: Headers, mark: () => void): Headers {
  return new Proxy(headers, {
    get(target, prop) {
      if (prop === 'get' || prop === 'has') {
        const fn = target[prop].bind(target) as (name: string) => unknown
        return (name: string) => {
          if (PRIVATE_HEADER_NAMES.has(String(name).toLowerCase()))
            mark()
          return fn(name)
        }
      }
      if (BULK_HEADER_KEYS.has(prop) || (typeof prop === 'string' && PRIVATE_HEADER_NAMES.has(prop.toLowerCase())))
        mark()
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
    ownKeys(target) {
      mark()
      return Reflect.ownKeys(target)
    },
  })
}

const urlDerivedLocals = new WeakMap<object, ReadonlySet<PropertyKey>>()

/** Records the `ctx.locals` keys plugin rewrites set (`locale` from `/fr/...`): a rewrite reads the URL, which keys the cache, so reading them later is not private. */
export function markUrlDerivedLocals(locals: object): void {
  urlDerivedLocals.set(locals, new Set(Reflect.ownKeys(locals)))
}

/** Tracks runtime reads of per-visitor request data on a cached route so private HTML is never stored or shared. */
export function trackPrivateReads(ctx: RequestContext): PrivateReadTracker {
  let readPrivate = false
  const mark = (): void => { readPrivate = true }
  const fromUrl = urlDerivedLocals.get(ctx.locals)
  const markUnlessFromUrl = (prop: PropertyKey): void => {
    if (fromUrl?.has(prop) !== true)
      mark()
  }
  const locals = new Proxy(ctx.locals, {
    get(target, prop, receiver) {
      markUnlessFromUrl(prop)
      return Reflect.get(target, prop, receiver)
    },
    has(target, prop) {
      markUnlessFromUrl(prop)
      return Reflect.has(target, prop)
    },
    ownKeys(target) {
      mark()
      return Reflect.ownKeys(target)
    },
  })
  const consent: RequestContext['consent'] = ctx.consent !== undefined
    ? new Proxy(ctx.consent, {
        get(target, prop) {
          mark()
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
        },
      })
    : ctx.consent
  let headersProxy: Headers | undefined
  const request = new Proxy(ctx.request, {
    get(target, prop) {
      if (prop === 'headers')
        return headersProxy ??= wrapTrackedHeaders(target.headers, mark)
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
  const trackedCtx: RequestContext = {
    url: ctx.url,
    params: ctx.params,
    requestId: ctx.requestId,
    region: ctx.region,
    json: ctx.json,
    text: ctx.text,
    redirect: ctx.redirect,
    deny: ctx.deny,
    status: ctx.status,
    get request() { return request },
    get cookies() { mark(); return ctx.cookies },
    get locals() { return locals },
    get consent() { mark(); return consent },
    get ip() { mark(); return ctx.ip },
  }
  return { ctx: trackedCtx, locals, consent, didReadPrivate: () => readPrivate }
}
