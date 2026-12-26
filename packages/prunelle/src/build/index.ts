// Public entry for `prunelle`'s build pipeline, manifest types, and bundle analysis helpers.

export type { BuildCache } from './graph'
export { createBuildCache } from './graph'
export type { ActionManifestEntry, BuildManifest, RouteManifestEntry, StatusPageKind, StatusPageManifestEntry } from './manifest'
export { analyzeBundleWeights, checkJsBudget, computeEcoIndex, countDomElements, formatBundleReport, formatBundleReportJson } from './report'
export type { BundleReport, EcoIndexGrade, RouteBundleMetrics, RouteEcoIndex, RouteIsland } from './report'
export { resolvePrunelleSpecifier } from './resolve'
export { build } from './run'
export type { BuildOptions, CompileExplainReport, CompileOptions, CompileTrimOptions } from './run'
