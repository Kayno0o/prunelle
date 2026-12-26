// What plugins see of a running server: each `server(api)` hook, and the middleware, routes, rewrites and shutdown hooks those hooks register.

import type { BuildManifest } from '../build/index'
import type { AppRuntimeContext } from '../plugins/context'
import type { PrunellePlugin, MiddlewareOptions, PluginRouteOptions, PluginWebSocketOptions, ServerPluginAPI, WebSocketUpgradeHandler } from '../plugins/index'
import type { Cors } from './cors'
import type { HealthCheckEntry } from './health'
import type { RequestHook } from './request-log'
import type { NotifyError } from './errors'
import type { EmbeddedServerConfig, Middleware, RequestContext } from './http'
import type { RouteResponseSchema, RouteSecurity } from './route-contract'
import type { StandardSchemaV1 } from './standard-schema'

import type { TrustProxy } from './security'
import { DEFAULT_WS_IDLE_TIMEOUT, DEFAULT_WS_MAX_PAYLOAD_LENGTH } from './websocket'
import { runWithAppContext } from '../plugins/context'
import { enforceRequirements } from '../plugins/requires'
import { normalizeConsentConfig, registerConsentRoute } from './consent'
import { createCors } from './cors'
import { registerCspReportRoute } from './csp-report'
import { nodeEnv } from './env'
import { appSurface } from './surface'
import { assertRateLimit, createServerRateLimitStore, hitFor, tooManyRequests } from './rate-limit'
import { assertMaxBodySize, assertResponseSchema, assertStandardSchemaOption, normalizeSecurity } from './route-contract'
import { validateRouteInput } from './route-input'
import { openSharedStore } from './shared-store'
import { SHARED_STORE } from './shared-store-key'

declare const PRUNELLE_SERVER_SHARED_STORE: boolean | undefined
declare const PRUNELLE_SERVER_CONSENT: boolean | undefined
declare const PRUNELLE_SERVER_CSP_REPORTS: boolean | undefined
import type { RequestPath } from './request-path'
import type { RouteMatch } from './router'
import { shadowedPages, shadowMessage } from './plugin-route-shadow'
import { Router } from './router'

export interface PluginRouteDef {
  plugin: string
  handler: (ctx: RequestContext) => Response | Promise<Response>
  csrf: boolean
  trustedOrigins: Set<string> | undefined
  trustProxy: TrustProxy
  /** The catch-all takes an encoded separator for this method (`PluginRouteOptions.encodedSlashes`). */
  encodedSlashes: boolean
  /** The path as the plugin registered it (`/reset/:token`), told to `onRequestEnd` hooks as the route. */
  path: string
  schema?: StandardSchemaV1 | undefined
  response?: RouteResponseSchema | undefined
  security?: readonly RouteSecurity[] | undefined
  maxBodySize?: number | undefined
  cors?: Cors | undefined
  rateLimited: boolean
}

export interface PluginWebSocketDef {
  plugin: string
  handler: WebSocketUpgradeHandler
  csrf: boolean
  trustedOrigins: Set<string> | undefined
  trustProxy: TrustProxy
  path: string
}

interface ScopedMiddleware {
  mw: Middleware
  scope: 'all' | 'rendered' | 'dynamic' | string
  exact?: boolean | undefined
}

/** What a request reaches, as middleware scopes see it: a page built ahead of time, a page with no `load` that renders the same for everyone, or anything else answered per request. */
export type RequestKind = 'prerendered' | 'static' | 'dynamic'

const isKindScope = (scope: string): boolean => scope === 'all' || scope === 'rendered' || scope === 'dynamic'

export interface ServerPluginHostOptions {
  plugins: readonly PrunellePlugin[]
  config: EmbeddedServerConfig
  manifest: BuildManifest
  appCtx: AppRuntimeContext
  root: string
  outDir: string
  assetPrefix: string
  site: string | undefined
  dev: boolean
  devExposed: boolean
  trustProxy: TrustProxy
  trustedOriginsList: readonly string[]
  trustedOrigins: Set<string> | undefined
  notifyError: NotifyError
}

function middlewareAppliesToPath(entry: ScopedMiddleware, path: string, kind: RequestKind): boolean {
  const { scope, exact } = entry
  if (scope === 'all')
    return true
  if (scope === 'rendered')
    return kind !== 'prerendered'
  if (scope === 'dynamic')
    return kind === 'dynamic'
  const normScope = scope.length > 1 && scope.endsWith('/') ? scope.slice(0, -1) : scope
  const normPath = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
  if (exact === true)
    return normPath === normScope
  if (normScope === '/')
    return normPath.startsWith('/')
  return normPath === normScope || normPath.startsWith(`${normScope}/`)
}

/** Whether a path scope covers some URL of a route pattern: `/m/vip` covers `/m/:id` for `/m/vip`, and `/m` covers it whole. */
function scopeMayCover(scope: string, routePath: string, exact?: boolean): boolean {
  const scopeSegs = scope.split('/').filter(s => s.length > 0)
  const routeSegs = routePath.split('/').filter(s => s.length > 0)
  if (exact === true && scopeSegs.length !== routeSegs.length) {
    if (!(routeSegs.length > 0 && routeSegs.at(-1)!.startsWith('*') && routeSegs.length - 1 <= scopeSegs.length))
      return false
  }
  for (const [i, seg] of scopeSegs.entries()) {
    const routeSeg = routeSegs[i]
    if (routeSeg === undefined) return false
    if (routeSeg.startsWith('*')) return true
    if (!routeSeg.startsWith(':') && routeSeg !== seg) return false
  }
  return true
}

/** The methods of `match` that may answer `path`: for a path with an encoded separator, only those that set `encodedSlashes`; none left is no match. */
export function takesEncoded(match: RouteMatch<Map<string, PluginRouteDef>> | undefined, path: RequestPath): RouteMatch<Map<string, PluginRouteDef>> | undefined {
  if (match === undefined || path.encoded === undefined || path.encoded.size === 0)
    return match
  const data = new Map([...match.data].filter(([, def]) => def.encodedSlashes))
  return data.size === 0 ? undefined : { data, params: match.params }
}

export function allowedPluginMethodsHeader(methods: ReadonlyMap<string, PluginRouteDef>): string {
  const allowed = new Set<string>()
  for (const m of methods.keys()) {
    if (m === 'ALL')
      continue
    allowed.add(m)
  }
  if (allowed.has('GET'))
    allowed.add('HEAD')
  return [...allowed].join(', ')
}

function assertRouteFree(pluginName: string, upperMethod: string, normPath: string, byMethod: ReadonlyMap<string, PluginRouteDef>): void {
  const directConflict = byMethod.get(upperMethod)
  if (directConflict !== undefined)
    throw new Error(`prunelle: plugin "${pluginName}" registered ${upperMethod} ${normPath}, which collides with "${directConflict.plugin}". Mount one of the plugins on a different path.`)
  if (upperMethod === 'ALL' && byMethod.size > 0) {
    const [existingMethod, existingDef] = byMethod.entries().next().value!
    throw new Error(`prunelle: plugin "${pluginName}" registered ALL ${normPath}, which collides with ${existingMethod} ${normPath} from "${existingDef.plugin}". Mount one of the plugins on a different path.`)
  }
  const allConflict = byMethod.get('ALL')
  if (allConflict !== undefined)
    throw new Error(`prunelle: plugin "${pluginName}" registered ${upperMethod} ${normPath}, which collides with ALL ${normPath} from "${allConflict.plugin}". Mount one of the plugins on a different path.`)
}

function createMiddlewareLookup(scopedMiddlewares: readonly ScopedMiddleware[]) {
  const allMiddlewares: readonly Middleware[] = scopedMiddlewares.map(m => m.mw)
  const hasPathScopedMiddlewares = scopedMiddlewares.some(m => !isKindScope(m.scope))
  // With no path-scoped middleware the list depends on the kind alone, so it is worked out once per kind.
  const byKind: Record<RequestKind, readonly Middleware[]> = {
    prerendered: scopedMiddlewares.filter(m => middlewareAppliesToPath(m, '/', 'prerendered')).map(m => m.mw),
    static: scopedMiddlewares.filter(m => middlewareAppliesToPath(m, '/', 'static')).map(m => m.mw),
    dynamic: allMiddlewares,
  }
  const middlewaresFor = (path: string, kind: RequestKind = 'dynamic'): readonly Middleware[] => {
    if (!hasPathScopedMiddlewares)
      return byKind[kind]
    return scopedMiddlewares.filter(m => middlewareAppliesToPath(m, path, kind)).map(m => m.mw)
  }
  const middlewaresForPaths = (paths: readonly string[], kind: RequestKind = 'dynamic'): readonly Middleware[] => {
    if (!hasPathScopedMiddlewares)
      return byKind[kind]
    return scopedMiddlewares
      .filter(m => paths.some(path => middlewareAppliesToPath(m, path, kind)))
      .map(m => m.mw)
  }
  // A middleware scoped to a path guards that part of the site; one scoped to a request kind (sessions, locales, analytics) runs everywhere and only feeds `ctx.locals`.
  const isGatedByPlugin = (routePath: string): boolean =>
    hasPathScopedMiddlewares && scopedMiddlewares.some(m => !isKindScope(m.scope) && scopeMayCover(m.scope, routePath, m.exact))
  return { allMiddlewares, hasPathScopedMiddlewares, middlewaresFor, middlewaresForPaths, isGatedByPlugin }
}

function createRouteTables(
  trustedOrigins: Set<string> | undefined,
  trustProxy: TrustProxy,
  rateLimits: ReturnType<typeof createServerRateLimitStore>,
) {
  const router = new Router<Map<string, PluginRouteDef>>()
  const routeEntries = new Map<string, Map<string, PluginRouteDef>>()
  const wsRouter = new Router<PluginWebSocketDef>()
  const wsEntries = new Map<string, PluginWebSocketDef>()
  let wsMaxPayloadLength = DEFAULT_WS_MAX_PAYLOAD_LENGTH
  let wsIdleTimeout = DEFAULT_WS_IDLE_TIMEOUT

  const registerRouteFor = (pluginName: string): ServerPluginAPI['route'] => {
    const register = (
      method: string,
      path: string,
      handler: (ctx: RequestContext) => Response | Promise<Response>,
      routeOptions?: PluginRouteOptions,
    ): void => {
      const upperMethod = method.toUpperCase()
      const normPath = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
      const routeLabel = `${upperMethod} ${normPath} from "${pluginName}"`
      const encodedSlashes = routeOptions?.encodedSlashes === true
      if (encodedSlashes && !normPath.split('/').some(seg => seg.startsWith('*')))
        throw new Error(`prunelle: plugin "${pluginName}" set encodedSlashes on ${upperMethod} ${normPath}, which has no catch-all: only a \`*name\` segment takes an encoded /, so end the path with one, or drop the option.`)
      const schema = routeOptions?.schema === undefined ? undefined : assertStandardSchemaOption(routeOptions.schema, `${routeLabel} schema`)
      if (routeOptions?.response !== undefined)
        assertResponseSchema(routeOptions.response, routeLabel)
      const security = normalizeSecurity(routeOptions?.security, routeLabel)
      const maxBodySize = routeOptions?.maxBodySize === undefined ? undefined : assertMaxBodySize(routeOptions.maxBodySize, routeLabel)
      const compiledCors = createCors(routeOptions?.cors)
      let byMethod = routeEntries.get(normPath)
      if (byMethod === undefined) {
        byMethod = new Map()
        routeEntries.set(normPath, byMethod)
        router.add(normPath, byMethod, { encodedSlashes })
      }
      else {
        assertRouteFree(pluginName, upperMethod, normPath, byMethod)
        // The path matches encoded separators once any method takes them; takesEncoded still refuses them to the others.
        if (encodedSlashes)
          router.add(normPath, byMethod, { encodedSlashes })
      }
      const extraOrigins = [...(routeOptions?.trustedOrigins ?? []), ...(compiledCors?.trusted ?? [])]
      const routeTrustedOrigins = extraOrigins.length > 0 ? new Set([...(trustedOrigins ?? []), ...extraOrigins]) : trustedOrigins
      let validated: (ctx: RequestContext) => Response | Promise<Response> = handler
      if (schema !== undefined) {
        validated = async (ctx) => {
          const invalid = await validateRouteInput(schema, ctx, { allowForm: true })
          return invalid ?? handler(ctx)
        }
      }
      const limit = routeOptions?.rateLimit
      let limited = validated
      if (limit !== undefined) {
        assertRateLimit(limit, routeLabel)
        const limiter = rateLimits.limiter(limit, `route:${upperMethod} ${normPath}`)
        limited = async (ctx) => {
          const retryAfter = await hitFor(limiter, limit, ctx)
          return retryAfter > 0 ? tooManyRequests(retryAfter) : validated(ctx)
        }
      }
      byMethod.set(upperMethod, {
        plugin: pluginName,
        handler: limited,
        csrf: routeOptions?.csrf ?? true,
        trustedOrigins: routeTrustedOrigins,
        trustProxy: routeOptions?.trustProxy ?? trustProxy,
        encodedSlashes,
        path: normPath,
        schema,
        response: routeOptions?.response,
        security,
        maxBodySize,
        cors: compiledCors,
        rateLimited: limit !== undefined,
      })
    }
    return register as ServerPluginAPI['route']
  }

  const registerWsFor = (pluginName: string) => (
    path: string,
    handler: WebSocketUpgradeHandler,
    wsOptions?: PluginWebSocketOptions,
  ): void => {
    const normPath = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
    const existing = wsEntries.get(normPath)
    if (existing !== undefined)
      throw new Error(`prunelle: plugin "${pluginName}" registered WS ${normPath}, which collides with "${existing.plugin}". Mount one of the plugins on a different path.`)
    let routeTrustedOrigins = trustedOrigins
    if (wsOptions?.trustedOrigins !== undefined && wsOptions.trustedOrigins.length > 0)
      routeTrustedOrigins = new Set([...(trustedOrigins ?? []), ...wsOptions.trustedOrigins])
    const limit = wsOptions?.rateLimit
    let limited: WebSocketUpgradeHandler = handler
    if (limit !== undefined) {
      assertRateLimit(limit, `WS ${normPath} from "${pluginName}"`)
      const limiter = rateLimits.limiter(limit, `ws:${normPath}`)
      limited = async (ctx) => {
        const retryAfter = await hitFor(limiter, limit, ctx)
        return retryAfter > 0 ? tooManyRequests(retryAfter) : handler(ctx)
      }
    }
    if (wsOptions?.maxPayloadLength !== undefined && wsOptions.maxPayloadLength > wsMaxPayloadLength)
      wsMaxPayloadLength = wsOptions.maxPayloadLength
    if (wsOptions?.idleTimeout !== undefined && wsOptions.idleTimeout > wsIdleTimeout)
      wsIdleTimeout = wsOptions.idleTimeout
    const def: PluginWebSocketDef = {
      plugin: pluginName,
      handler: limited,
      csrf: wsOptions?.csrf ?? true,
      trustedOrigins: routeTrustedOrigins,
      trustProxy: wsOptions?.trustProxy ?? trustProxy,
      path: normPath,
    }
    wsEntries.set(normPath, def)
    wsRouter.add(normPath, def)
  }

  const maxBodySize = (floor: number): number => {
    let max = floor
    for (const byMethod of routeEntries.values()) {
      for (const def of byMethod.values()) {
        if (def.maxBodySize !== undefined && def.maxBodySize > max)
          max = def.maxBodySize
      }
    }
    return max
  }

  return {
    router,
    wsRouter,
    routeEntries,
    wsEntries,
    registerRouteFor,
    registerWsFor,
    maxBodySize,
    getWsConfig: () => ({ hasWebSockets: wsEntries.size > 0, wsMaxPayloadLength, wsIdleTimeout }),
  }
}

export async function createServerPluginHost(options: ServerPluginHostOptions) {
  const { plugins, config, manifest, appCtx, trustedOrigins, trustProxy } = options
  const shared = (typeof PRUNELLE_SERVER_SHARED_STORE === 'undefined' || PRUNELLE_SERVER_SHARED_STORE) && config.store !== undefined
    ? openSharedStore(config.store, options.root)
    : undefined
  if (shared !== undefined)
    appCtx.provide(SHARED_STORE, shared)
  // The counters of every limited route and action of this server, dropped with it.
  const rateLimits = createServerRateLimitStore({ shared })
  const scopedMiddlewares: ScopedMiddleware[] = []
  const healthChecks: HealthCheckEntry[] = []
  const shutdownHooks: { plugin: string, hook: () => void | Promise<void> }[] = []
  const requestHooks: RequestHook[] = []
  const rewrites: ((pathname: string, ctx: RequestContext) => string | undefined)[] = []
  const { router, wsRouter, routeEntries, wsEntries, registerRouteFor, registerWsFor, maxBodySize, getWsConfig } = createRouteTables(trustedOrigins, trustProxy, rateLimits)

  let disposed = false
  async function dispose(): Promise<void> {
    if (disposed)
      return
    disposed = true
    rateLimits.close()
    for (const { plugin, hook } of shutdownHooks) {
      try {
        await hook()
      }
      catch (error) {
        console.error(`prunelle: the onShutdown hook of ${plugin} threw; the other hooks still run.`, error)
      }
    }
    await shared?.close()
  }

  const {
    manifest: _m,
    modules: _mods,
    assets: _a,
    publicAssets: _pa,
    publicEtags: _pe,
    prerendered: _pr,
    prerenderedFiles: _pf,
    ...forwardedConfig
  } = config as EmbeddedServerConfig & Record<string, unknown>
  const readonlyRuntimeConfig: Readonly<Record<string, unknown>> = Object.freeze({ ...forwardedConfig })

  try {
    const consentConfig = typeof PRUNELLE_SERVER_CONSENT === 'undefined' || PRUNELLE_SERVER_CONSENT
      ? normalizeConsentConfig(config.consent)
      : undefined
    if ((typeof PRUNELLE_SERVER_CONSENT === 'undefined' || PRUNELLE_SERVER_CONSENT) && consentConfig !== undefined)
      registerConsentRoute(registerRouteFor('pru:consent'), consentConfig, trustedOrigins, trustProxy)
    if ((typeof PRUNELLE_SERVER_CSP_REPORTS === 'undefined' || PRUNELLE_SERVER_CSP_REPORTS) && config.security !== false && config.security?.cspReports === true)
      registerCspReportRoute(registerRouteFor('pru:csp-report'), options.notifyError)

    if (config.prerender !== true || config.static === true) {
      const production = !options.dev && (appCtx.nodeEnv ?? nodeEnv()) === 'production'
      await runWithAppContext(appCtx, () => enforceRequirements(plugins, { root: options.root, site: options.site, consentCategories: consentConfig?.categories ?? [], store: config.store }, production))
    }
    for (const plugin of plugins) {
      let limiters = 0
      if (plugin.server !== undefined) {
        const pluginApi: ServerPluginAPI = {
          root: options.root,
          outDir: options.outDir,
          assetPrefix: options.assetPrefix,
          site: options.site,
          dev: options.dev,
          devExposed: options.devExposed,
          trustProxy,
          trustedOrigins: options.trustedOriginsList,
          config: readonlyRuntimeConfig,
          use(mw: Middleware, middlewareOptions?: MiddlewareOptions) {
            scopedMiddlewares.push({ mw, scope: middlewareOptions?.scope ?? 'all', exact: middlewareOptions?.exact })
          },
          route: registerRouteFor(plugin.name),
          ws: registerWsFor(plugin.name),
          rateLimiter(limit, name) {
            assertRateLimit(limit, `the rateLimiter of "${plugin.name}"`)
            return rateLimits.limiter(limit, `${plugin.name}:${name ?? `#${++limiters}`}`)
          },
          rewrite(fn) {
            rewrites.push(fn)
          },
          provide: appCtx.provide,
          inject: appCtx.inject,
          getBuildData<T = Record<string, unknown>>(pluginName?: string): T | undefined {
            return manifest.pluginData?.[pluginName ?? plugin.name] as T | undefined
          },
          healthCheck(name, fn) {
            healthChecks.push({ name, fn })
          },
          onShutdown(fn) {
            shutdownHooks.push({ plugin: plugin.name, hook: fn })
          },
          onRequestEnd(fn) {
            requestHooks.push({ owner: plugin.name, hook: fn })
          },
          surface: () => appSurface(manifest, config.modules, routeEntries),
        }
        await runWithAppContext(appCtx, () => plugin.server!(pluginApi))
      }
    }
    const claims = [
      ...[...routeEntries].flatMap(([path, byMethod]) => [...byMethod].map(([method, def]) => ({ plugin: def.plugin, method, path }))),
      ...[...wsEntries].map(([path, def]) => ({ plugin: def.plugin, method: 'GET', path })),
    ]
    const [shadow] = shadowedPages(manifest.routes, claims)
    if (shadow !== undefined)
      throw new Error(`prunelle: ${shadowMessage(shadow)}`)
  }
  catch (error) {
    await dispose()
    throw error
  }

  return {
    router,
    wsRouter,
    ...getWsConfig(),
    maxBodySize,
    rewrites,
    healthChecks,
    requestHooks,
    ...createMiddlewareLookup(scopedMiddlewares),
    rateLimits,
    dispose,
  }
}

export type ServerPluginHost = Awaited<ReturnType<typeof createServerPluginHost>>
