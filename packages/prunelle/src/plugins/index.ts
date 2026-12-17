// Prunelle public Plugin API & config helpers.
// Strict architectural rule: every non-core capability (@prunellejs/tailwind, @prunellejs/spa, @prunellejs/i18n, etc.)
// is built strictly through these public hooks - never hardcoded in @prunellejs/core.

export { defineConfig, definePlugin, pickRuntimeConfig, resolveServerConfig } from './config'
export { createAppContext, getAppContext, runWithAppContext } from './context'
export type { AppRuntimeContext, CreateAppContextOptions } from './context'
export { loadConfig } from './load'
export { resolvePlugins } from './order'
export { CONTENT_COLLECTIONS_SERVICE, CONTENT_IMAGE_RESOLVER_SERVICE, I18N_CONFIG_SERVICE, JOBS_SERVICE, registerUserDataService, USER_DATA_SERVICE, WEB_MANIFEST_SERVICE, serviceKey } from './services'
export type { ActiveI18nConfig, ContentCollectionDescriptor, ContentCollectionEntrySummary, ContentCollectionsService, ContentImageResolver, ContentImageResult, JobsEnqueueOptions, JobsQueueOptions, JobsService, ServiceKey, UserDataService, WebManifestIcon, WebManifestInfo } from './services'
export type { ComplianceConfig, ComplianceRule } from '../compiler/compliance'
export type { ConsentConfig } from '../server/consent'
export type { AppSurface, BuildPluginContext, BuildPluginTarget, CheckPluginContext, CheckRoute, CookieDeclaration, CorsConfig, DocumentHeadContext, FinalizeBuildContext, PluginWebSocketOptions, ProcessingDeclaration, PrunelleConfig, PrunellePlugin, MiddlewareOptions, PluginRouteOptions, RequestPhase, RequestRecord, RequiresPluginContext, RouteHandlerContext, RouteResponseSchema, RouteSecurity, RouteSecurityObject, ServerErrorInfo, ServerPluginAPI, ServerRuntimeConfig, SurfaceAction, SurfaceInput, SurfaceMethod, SurfaceRoute, LogConfig, WebSocketConnection, WebSocketHandlers, WebSocketUpgradeHandler, WebSocketUpgradeResult } from './types'
