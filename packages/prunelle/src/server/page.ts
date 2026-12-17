// What a route file is to the server: the page, layout and middleware modules it loads, and the answers derived from their exports.

import type { BuildManifest, RouteManifestEntry } from '../build/index'
import type { Html } from '../jsx-runtime'
import type { Cookies } from './cookies'
import type { CorsConfig } from './cors'
import type { Middleware, RequestContext } from './http'
import type { PrunelleLocals } from './public'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cancelQuietly } from './discard'

export interface LoadedPageModule {
  default?: (props: Record<string, unknown>) => Html | string | Promise<Html | string>
  /** Compiler-emitted synchronous sibling for an `async` default component with zero `await`s. */
  __pruSyncDefault?: (props: Record<string, unknown>) => Html | string
  load?: (ctx: RequestContext) => unknown | Promise<unknown>
  clientData?: readonly string[] | ((data: unknown) => unknown) | undefined
  csrf?: boolean | undefined
  /** Optional file-level maximum request body size in bytes for API method exports in this route. */
  maxBodySize?: number | undefined
  /** Optional file-level per-route CORS policy for this route. */
  cors?: CorsConfig | undefined
  /** The language the page is written in, for its `<html lang>`, when it differs from `lang` in prunelle.config.ts. */
  lang?: string | undefined
  /** `false` renders the page without the `_layout.tsx` files above it; the build already left them out of the route. */
  layouts?: false | undefined
  /** A Standard Schema for the page's query string: `load()` reads the parsed value as `ctx.query`, and an invalid query answers 400. */
  query?: unknown
  /** How long this route's request may stay silent before the connection closes, in seconds or a duration string (`'5m'`), `0` for no limit; the server's is 30 s. */
  idleTimeout?: number | string | undefined
  GET?: (ctx: RequestContext) => Response | Promise<Response>
  POST?: (ctx: RequestContext) => Response | Promise<Response>
  PUT?: (ctx: RequestContext) => Response | Promise<Response>
  PATCH?: (ctx: RequestContext) => Response | Promise<Response>
  DELETE?: (ctx: RequestContext) => Response | Promise<Response>
  HEAD?: (ctx: RequestContext) => Response | Promise<Response>
  OPTIONS?: (ctx: RequestContext) => Response | Promise<Response>
  [key: string]: unknown
}

export interface LoadedLayoutModule {
  default: (props: { children: Html, url?: URL, params?: Record<string, string>, locals?: PrunelleLocals, cookies?: Cookies }) => Html | string | Promise<Html | string>
  /** Compiler-emitted synchronous sibling for an `async` default layout with zero `await`s. */
  __pruSyncDefault?: (props: { children: Html, url?: URL, params?: Record<string, string>, locals?: PrunelleLocals, cookies?: Cookies }) => Html | string
}

export interface LoadedMiddlewareModule {
  default: Middleware
}

const HTTP_METHOD_EXPORTS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const

export function mergedHeadTags(manifest: BuildManifest, entry: RouteManifestEntry): string[] | undefined {
  return entry.headTags !== undefined && entry.headTags.length > 0
    ? [...(manifest.headTags ?? []), ...entry.headTags]
    : manifest.headTags
}

/** Whether the app ships a `/favicon.ico` in `public/` (or via `emitPublic`), so SSR should not inject an empty `data:,` icon. */
export function hasPublicFavicon(
  manifest: BuildManifest,
  publicMap?: ReadonlyMap<string, unknown>,
  publicDir?: string,
): boolean {
  if (publicMap?.has('/favicon.ico'))
    return true
  if (manifest.publicFiles?.some(f => f === 'favicon.ico' || f === '/favicon.ico'))
    return true
  return publicDir !== undefined && existsSync(join(publicDir, 'favicon.ico'))
}

export function allowedMethodsHeader(mod: LoadedPageModule): string {
  const allowed = new Set<string>()
  if (typeof mod.default === 'function') {
    allowed.add('GET')
    allowed.add('HEAD')
  }
  for (const m of HTTP_METHOD_EXPORTS) {
    if (typeof mod[m] === 'function')
      allowed.add(m)
  }
  if (allowed.has('GET'))
    allowed.add('HEAD')
  return [...allowed].join(', ')
}

export function stripHeadBody(res: Response): Response {
  if (res.body !== null)
    void cancelQuietly(res.body)
  return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers })
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// The keys of `obj` the island reads, as an object even when it holds none of them: the island reads `data.x` as the server did, on an object.
function pickObjectKeys(obj: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const k of keys) {
    if (Object.hasOwn(obj, k))
      Object.defineProperty(picked, k, { value: obj[k], enumerable: true, writable: true, configurable: true })
  }
  return picked
}

export function pickPageIslandProps(data: unknown, entry: RouteManifestEntry, mod: LoadedPageModule): Record<string, unknown> {
  if (data === undefined)
    return {}
  if (typeof mod.clientData === 'function') {
    const subset = mod.clientData(data)
    return subset === undefined ? {} : { data: subset }
  }
  if (Array.isArray(mod.clientData)) {
    if (!isPlainObject(data) || mod.clientData.length === 0)
      return {}
    return { data: pickObjectKeys(data, mod.clientData) }
  }
  if (entry.islandDataKeys !== undefined) {
    if (entry.islandDataKeys.length === 0)
      return {}
    if (isPlainObject(data))
      return { data: pickObjectKeys(data, entry.islandDataKeys) }
  }
  return { data }
}
