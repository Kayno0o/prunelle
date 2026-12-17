// `prunelle/config`: what `prunelle.config.ts` and plugin packages use.

// Declared here, the file `prunelle/config` resolves to: an augmentation reaches an interface only where it is declared, not through a re-export.
/** The warning rules plugins report from `check(ctx)`, each a key `compliance.ignore` accepts; a plugin adds its own with `declare module 'prunelle/config' { interface PrunellePluginRules { 'pwa/manifest-missing': true } }`. */
export interface PrunellePluginRules { 'fonts/excessive-preload': true }

export type { A11yAuditOptions, A11yAuditReport, A11yImpact, A11yRouteReport, A11yViolation, A11yViolationNode, AccessibilityDeclarationOptions, AccessibilityDeclarationResult, ComplianceStatus, RgaaCriterion } from '../a11y/index'
export { isInside } from '../build/is-inside'
export type { FirstLoad, Locate } from '../build/first-load'
export type { KeyTypes } from '../build/key-types'
export { defineConfig, definePlugin } from './config'
export type { RedirectTarget } from './redirects'
export type { FontEntry } from './site-assets'
export { CONTENT_COLLECTIONS_SERVICE, CONTENT_IMAGE_RESOLVER_SERVICE, I18N_CONFIG_SERVICE, JOBS_SERVICE, PUBLIC_FILES_SERVICE, registerUserDataService, serviceKey, UI_LAYER_SERVICE, USER_DATA_SERVICE, WEB_MANIFEST_SERVICE } from './services'
export type { ActiveI18nConfig, ContentCollectionDescriptor, ContentCollectionEntrySummary, ContentCollectionsService, ContentImageResolver, ContentImageResult, JobsEnqueueOptions, JobsQueueOptions, JobsService, PublicFile, PublicFilesService, ServiceKey, UserDataService, WebManifestIcon, WebManifestInfo } from './services'
export type { RouteManifestEntry } from '../build/manifest'
export type { ComplianceConfig, ComplianceRule } from '../compiler/compliance'
export type { ConsentConfig } from '../server/consent'
export type { AppSurface, BudgetConfig, BuildPluginContext, BuildPluginTarget, CheckPluginContext, CheckRoute, CookieDeclaration, CorsConfig, DocumentHeadContext, FinalizeBuildContext, PluginWebSocketOptions, ProcessingDeclaration, PrunelleConfig, PrunellePlugin, MiddlewareOptions, PluginRouteOptions, RequestPhase, RequestRecord, RequiresPluginContext, RouteHandlerContext, RouteResponseSchema, RouteSecurity, RouteSecurityObject, ServerErrorInfo, ServerPluginAPI, ServerRuntimeConfig, SurfaceAction, SurfaceInput, SurfaceMethod, SurfaceRoute, LogConfig, WebSocketConnection, WebSocketHandlers, WebSocketUpgradeHandler, WebSocketUpgradeResult } from './types'

// Heavy build/a11y/cron helpers are loaded on first call so importing `defineConfig` from `prunelle/config` in `prunelle.config.ts` never pulls in Playwright/axe, CSS/HTML parsers, or zlib.
type A11yMod = typeof import('../a11y/index')
type FirstLoadMod = typeof import('../build/first-load')
type PrecompressMod = typeof import('../build/precompress')
type KeyTypesMod = typeof import('../build/key-types')
type StyleBundlesMod = typeof import('../build/style-bundles')
type DailyMod = typeof import('./daily')

export async function auditAccessibility(...args: Parameters<A11yMod['auditAccessibility']>): ReturnType<A11yMod['auditAccessibility']> {
  return (await import('../a11y/index')).auditAccessibility(...args)
}
export function draftAccessibilityStatement(...args: Parameters<A11yMod['draftAccessibilityStatement']>): ReturnType<A11yMod['draftAccessibilityStatement']> {
  return (require('../a11y/index') as A11yMod).draftAccessibilityStatement(...args)
}
export function formatA11yReport(...args: Parameters<A11yMod['formatA11yReport']>): ReturnType<A11yMod['formatA11yReport']> {
  return (require('../a11y/index') as A11yMod).formatA11yReport(...args)
}
export function rgaaCriteriaForAxeRule(...args: Parameters<A11yMod['rgaaCriteriaForAxeRule']>): ReturnType<A11yMod['rgaaCriteriaForAxeRule']> {
  return (require('../a11y/index') as A11yMod).rgaaCriteriaForAxeRule(...args)
}
export function distLocator(...args: Parameters<FirstLoadMod['distLocator']>): ReturnType<FirstLoadMod['distLocator']> {
  return (require('../build/first-load') as FirstLoadMod).distLocator(...args)
}
export function firstLoadUrls(...args: Parameters<FirstLoadMod['firstLoadUrls']>): ReturnType<FirstLoadMod['firstLoadUrls']> {
  return (require('../build/first-load') as FirstLoadMod).firstLoadUrls(...args)
}
export function measureFirstLoad(...args: Parameters<FirstLoadMod['measureFirstLoad']>): ReturnType<FirstLoadMod['measureFirstLoad']> {
  return (require('../build/first-load') as FirstLoadMod).measureFirstLoad(...args)
}
export async function brotliSize(...args: Parameters<PrecompressMod['brotliSize']>): ReturnType<PrecompressMod['brotliSize']> {
  return (await import('../build/precompress')).brotliSize(...args)
}
export function writeKeyTypes(...args: Parameters<KeyTypesMod['writeKeyTypes']>): ReturnType<KeyTypesMod['writeKeyTypes']> {
  return (require('../build/key-types') as KeyTypesMod).writeKeyTypes(...args)
}
export function minifyCss(...args: Parameters<StyleBundlesMod['minifyCss']>): ReturnType<StyleBundlesMod['minifyCss']> {
  return (require('../build/style-bundles') as StyleBundlesMod).minifyCss(...args)
}
export function scheduleDaily(...args: Parameters<DailyMod['scheduleDaily']>): ReturnType<DailyMod['scheduleDaily']> {
  return (require('./daily') as DailyMod).scheduleDaily(...args)
}
