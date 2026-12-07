// `prunelle/config`: what `prunelle.config.ts` and plugin packages use.

// Declared here, the file `prunelle/config` resolves to: an augmentation reaches an interface only where it is declared, not through a re-export.
/** The warning rules plugins report from `check(ctx)`, each a key `compliance.ignore` accepts; a plugin adds its own with `declare module 'prunelle/config' { interface PrunellePluginRules { 'pwa/manifest-missing': true } }`. */
export interface PrunellePluginRules {}

export { auditAccessibility, draftAccessibilityStatement, formatA11yReport, rgaaCriteriaForAxeRule } from '../a11y/index'
export type { A11yAuditOptions, A11yAuditReport, A11yImpact, A11yRouteReport, A11yViolation, A11yViolationNode, AccessibilityDeclarationOptions, AccessibilityDeclarationResult, ComplianceStatus, RgaaCriterion } from '../a11y/index'
export { isInside } from '../build/is-inside'
export { distLocator, firstLoadUrls, measureFirstLoad } from '../build/first-load'
export type { FirstLoad, Locate } from '../build/first-load'
export { brotliSize } from '../build/precompress'
export { writeKeyTypes } from '../build/key-types'
export type { KeyTypes } from '../build/key-types'
export { minifyCss } from '../build/style-bundles'
export { defineConfig, definePlugin } from './config'
export { scheduleDaily } from './daily'
export { CONTENT_COLLECTIONS_SERVICE, CONTENT_IMAGE_RESOLVER_SERVICE, I18N_CONFIG_SERVICE, JOBS_SERVICE, PUBLIC_FILES_SERVICE, registerUserDataService, serviceKey, UI_LAYER_SERVICE, USER_DATA_SERVICE, WEB_MANIFEST_SERVICE } from './services'
export type { ActiveI18nConfig, ContentCollectionDescriptor, ContentCollectionEntrySummary, ContentCollectionsService, ContentImageResolver, ContentImageResult, JobsEnqueueOptions, JobsQueueOptions, JobsService, PublicFile, PublicFilesService, ServiceKey, UserDataService, WebManifestIcon, WebManifestInfo } from './services'
export type { ComplianceConfig, ComplianceRule } from '../compiler/compliance'
export type { ConsentConfig } from '../server/consent'
export type { AppSurface, BudgetConfig, BuildPluginContext, BuildPluginTarget, CheckPluginContext, CookieDeclaration, DocumentHeadContext, FinalizeBuildContext, PluginWebSocketOptions, ProcessingDeclaration, PrunelleConfig, PrunellePlugin, MiddlewareOptions, PluginRouteOptions, RequestPhase, RequestRecord, RequiresPluginContext, ServerErrorInfo, ServerPluginAPI, ServerRuntimeConfig, SurfaceAction, SurfaceInput, SurfaceRoute, LogConfig, WebSocketConnection, WebSocketHandlers, WebSocketUpgradeHandler, WebSocketUpgradeResult } from './types'
