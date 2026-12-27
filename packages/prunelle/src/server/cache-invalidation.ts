// `invalidateCache()`: drops cached route renders in this process and, through the shared store, in every other.

import type { AppRuntimeContext } from '../plugins/context'
import type { RouteCache } from './route-cache'
import type { SharedStore } from './shared-store-key'
import { getAppContext } from '../plugins/context'
import { serviceKey } from '../plugins/services'
import { SHARED_STORE } from './shared-store-key'

/** A path (`'/posts/hello'`), the pages under one (`'/posts/*'`), or a tag the route declares in `export const cache = { maxAge, tags }`. */
export type CacheTarget = string | { tag: string }

type Invalidate = (targets: readonly CacheTarget[]) => Promise<void>

const CACHE_INVALIDATION = serviceKey<Invalidate>('prunelle.cacheInvalidation')
const CHANNEL = 'cache'
const BASE = 'http://prunelle.invalid'

// Compared without a trailing slash, so `/posts/a` also drops the render of `/posts/a/`, and `/` becomes the empty prefix of every path.
const trimmed = (pathname: string): string => pathname.endsWith('/') ? pathname.slice(0, -1) : pathname

function pathnameOf(target: string): string {
  if (!target.startsWith('/'))
    throw new Error(`prunelle: invalidateCache() takes a path starting with "/", not "${target}": write '/${target}', '/${target}/*' for the pages under it, or { tag: '...' }.`)
  if (target.includes('?'))
    throw new Error(`prunelle: invalidateCache() takes a path without its query, not "${target}": a path drops the renders of every query; write '%3F' for a literal "?" in a slug.`)
  // A path is read as written, so a slug such as "100%" or "a#b" names its own page; a "%" opening a valid escape (such as "%3F") stays an escape.
  return trimmed(new URL(target.replace(/%(?![0-9a-f]{2})/gi, '%25').replaceAll('#', '%23'), BASE).pathname)
}

/** Whether a render of `pathname`, from a route declaring `tags`, is one of `targets`; throws on a target that names nothing. */
export function cacheTargetMatcher(targets: readonly CacheTarget[]): (pathname: string, tags: readonly string[]) => boolean {
  const paths = new Set<string>()
  const prefixes: string[] = []
  const tags = new Set<string>()
  for (const target of targets) {
    if (typeof target !== 'string') {
      if (typeof target.tag !== 'string' || target.tag === '')
        throw new Error('prunelle: invalidateCache() got an empty tag: name one a route declares in `export const cache = { maxAge, tags }`.')
      tags.add(target.tag)
      continue
    }
    const star = target.indexOf('*')
    if (star !== -1 && (star !== target.length - 1 || !target.endsWith('/*')))
      throw new Error(`prunelle: invalidateCache() takes a "*" only at the end, after a "/", not "${target}": write '/posts/*' for every page under /posts.`)
    if (star === -1)
      paths.add(pathnameOf(target))
    else
      prefixes.push(pathnameOf(target.slice(0, -1)))
  }
  return (pathname, routeTags) => {
    const path = trimmed(pathname)
    return paths.has(path)
      || prefixes.some(prefix => path === prefix || path.startsWith(`${prefix}/`))
      || routeTags.some(tag => tags.has(tag))
  }
}

/** Gives the server's `invalidateCache()` its route cache, and the store that carries it to the other processes once the plugins opened it. */
export function serveCacheInvalidation(appCtx: AppRuntimeContext, routeCache: RouteCache | undefined): void {
  let failing = false
  appCtx.provide(CACHE_INVALIDATION, (targets) => {
    const match = cacheTargetMatcher(targets)
    routeCache?.invalidate(match)
    const shared = appCtx.inject(SHARED_STORE)
    if (shared === undefined)
      return Promise.resolve()
    return shared.publish(CHANNEL, JSON.stringify(targets)).then(() => {
      failing = false
    }, (error: unknown) => {
      if (!failing)
        console.error('prunelle: invalidateCache() dropped the renders of this process, but could not reach the others through the shared store:', error)
      failing = true
    })
  })
}

/** Drops in this process the renders another process's `invalidateCache()` named. */
export function receiveCacheInvalidation(shared: SharedStore | undefined, routeCache: RouteCache | undefined): void {
  if (shared === undefined || routeCache === undefined)
    return
  shared.subscribe(CHANNEL, (payload) => {
    try {
      routeCache.invalidate(cacheTargetMatcher(JSON.parse(payload) as CacheTarget[]))
    }
    catch (error) {
      console.error('prunelle: a cache invalidation from another process could not be read:', error)
    }
  })
}

/** Drops the cached renders of the `export const cache` routes any target matches, in this process at once and eventually in every other process sharing `store` (once the promise settles, the invalidation has been published for peer processes to apply); it never rejects, logging a store it cannot reach. */
export function invalidateCache(...targets: [CacheTarget, ...CacheTarget[]]): Promise<void> {
  const invalidate = getAppContext()?.inject(CACHE_INVALIDATION)
  if (invalidate === undefined)
    throw new Error('prunelle: invalidateCache() ran outside the app\'s server: call it from an action, a route, load() or a plugin\'s server code.')
  return invalidate(targets)
}

/** Drops cached renders when running inside a Prunelle server context, or no-ops in standalone unit invocations. */
export function invalidateCacheIfReady(targets: readonly CacheTarget[]): Promise<void> {
  if (targets.length === 0)
    return Promise.resolve()
  const invalidate = getAppContext()?.inject(CACHE_INVALIDATION)
  return invalidate === undefined ? Promise.resolve() : invalidate(targets)
}
