// Prunelle public Plugin API & config helpers.
// Strict architectural rule: every non-core capability (@prunellejs/tailwind, @prunellejs/spa, @prunellejs/i18n, etc.)
// is built strictly through these public hooks - never hardcoded in @prunellejs/core.

export { defineConfig, definePlugin, pickRuntimeConfig, resolveServerConfig } from './config'
export { createAppContext, getAppContext, runWithAppContext } from './context'
export type { AppRuntimeContext, CreateAppContextOptions } from './context'
export { loadConfig } from './load'
export { resolvePlugins } from './order'
export { CMS_INLINE_ENABLED_SERVICE, CONTENT_COLLECTIONS_SERVICE, CONTENT_IMAGE_RESOLVER_SERVICE, I18N_CONFIG_SERVICE, JOBS_SERVICE, USER_DATA_SERVICE, WEB_MANIFEST_SERVICE, serviceKey } from './services'
export type { AccessedContentEntry, ActiveI18nConfig, ContentCollectionDescriptor, ContentCollectionEntrySummary, ContentCollectionsService, ContentImageResolver, ContentImageResult, JobsEnqueueOptions, JobsQueueOptions, JobsService, ServiceKey, UserDataService, WebManifestIcon, WebManifestInfo } from './services'
export type { ComplianceConfig, ComplianceRule } from '../compiler/compliance'
export type { ConsentConfig } from '../server/consent'
export type { AppSurface, BuildPluginContext, BuildPluginTarget, CheckPluginContext, CookieDeclaration, DocumentHeadContext, FinalizeBuildContext, ProcessingDeclaration, PrunelleConfig, PrunellePlugin, MiddlewareOptions, PluginRouteOptions, RequestPhase, RequestRecord, RequiresPluginContext, ServerErrorInfo, ServerPluginAPI, ServerRuntimeConfig, SurfaceAction, SurfaceInput, SurfaceRoute, LogConfig } from './types'
