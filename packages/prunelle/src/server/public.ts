// `prunelle/server`: what an app's routes, actions and middleware use, and `createServer` to run a built app inside another program. Anything not listed here stays internal.

export { action, getActionError } from './action'
export { route } from './route-contract'
export type { RouteHandler, RouteHandlerContext, RouteOptions, RouteResponseSchema, RouteSecurity, RouteSecurityObject } from './route-contract'
export type { CorsConfig } from './cors'
export { invalidateCache } from './cache-invalidation'
export type { CacheTarget } from './cache-invalidation'
export type { ActionContext, ActionErrorFlash, ActionOptions, ActionProtectOptions, ActionResult, ServerAction } from './action'
export { deriveKey, safeEqual, signPayload, startSecret, verifyPayload } from './app-secret'
export { verifyWebhook } from './webhook'
export type { VerifyWebhookOptions, WebhookScheme } from './webhook'
export type { ConsentConfig, RequestConsent } from './consent'
export type { CookieOptions, Cookies } from './cookies'
export { defineEnv, devFromEnv, nodeEnv } from './env'
export { currentRequest, perRequest } from './request-scope'
export type { PerRequestFn } from './request-scope'
export { serveFile } from './serve-file'
export type { ServeFileOptions } from './serve-file'
export { sanitizeMarkdownHtml } from './sanitize-html'
export { notFound, wantsJson } from './http'
export type { ExtractRouteParams, PrunelleApp, LayoutProps, LoaderData, LoaderFn, Middleware, NotFoundResult, PageProps, RequestContext, RouteContext, RoutePattern, ServerOptions } from './http'

// Both declared here, the file `prunelle/server` resolves to: an augmentation reaches an interface only where it is declared, not through a re-export.
/** Request-scoped locals shared across middlewares, plugins, actions, layouts and pages; augment it with `declare module 'prunelle/server' { interface PrunelleLocals { ... } }`. */
export interface PrunelleLocals {}
/** The app's route patterns, filled in by the `prunelle-routes.d.ts` that `prunelle dev`, `build` and `check` write beside the routes folder. */
export interface PrunelleRoutes {}
export { createServer } from './loader'
export { getAppContext } from '../plugins/context'
export type { AppRuntimeContext } from '../plugins/context'
export { createRateLimitStore, rateLimitAddress, rateLimitKey } from './rate-limit'
export type { RateLimit, RateLimiter, RateLimitStore, RateLimitStoreOptions } from './rate-limit'
export { readStringFields } from './request-body'
export { parseStoreSpec, SHARED_STORE } from './shared-store'
export type { SharedStore } from './shared-store'
export { DEFAULT_CSP, extendCsp, getClientIp, isHttpsRequest, isLoopbackHost, isTrustedOrigin, safeRedirect, verifyOrigin } from './security'
export type { CspDirectives, SecurityHeadersOptions, TrustProxy } from './security'
export { formatIssuePath, formatSchemaIssues, validateSchema, validateSchemaSync } from './standard-schema'
export type { InferInput, InferOutput, StandardSchemaIssue, StandardSchemaV1, ValidationFailure, ValidationResult, ValidationSuccess } from './standard-schema'
export { esc, escAttr, escJson, escXml, raw } from '../ssr/index'
export type { PluginWebSocketOptions, WebSocketConnection, WebSocketHandlers, WebSocketUpgradeHandler, WebSocketUpgradeOutcome, WebSocketUpgradeResult } from './websocket'
