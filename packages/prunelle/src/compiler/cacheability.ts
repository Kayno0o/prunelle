// Static cacheability detection, `export const cache` AST parsing, and private-read validation for cached routes.

import type { ArrowFunctionExpression, Function as OxcFunction, Node, Program } from 'oxc-parser'
import type { RouteCacheSpec } from '../server/route-cache-spec'
import type { ModuleAnalysis } from './analyze'
import type { PrivateGraphView, PrivateReadHit } from './cacheability-private'
import { buildRouteCacheSpec, parseCacheDuration } from '../server/route-cache-spec'
import { walk } from './ast'
import {
  checkHeaderCall,
  findExportedFunction,
  findModulePrivateHits,
  memberPropName,
  PRIVATE_SERVER_IMPORTS,
  propKeyName,
  staticStringOrNumber,
  walkTrackedFunction,
} from './cacheability-private'
import { EVENT_ATTR, jsxTagName, resolvePrunelleTag, unwrapTsExpr } from './shared'

const CACHE_HELP = 'write a duration such as \'30s\', \'5m\', \'1h\', \'1d\', a positive number of seconds, or { maxAge: \'1h\', staleWhileRevalidate?: \'1d\', staleIfError?: \'1d\', tags?: [\'posts\'] }'
const DYNAMIC_PROPS = new Set(['params', 'url', 'locals', 'cookies', 'headers', 'request', 'consent', 'ip'])
const DYNAMIC_IMPORTS = new Set(['bun:sqlite', 'node:sqlite', 'sqlite', 'bun:sql'])
const SYNC_IO_CALLEES = new Set(['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'accessSync'])
const DYNAMIC_TAGS = new Set(['ConsentGate', 'ConsentBanner', 'ConsentPreferences', 'Suspense'])
const CLIENT_CALLBACK_CALLEES = new Set(['onMount', 'effect', 'onCleanup', 'listen', 'every'])

export interface CacheExportResult {
  hasExport: boolean
  spec?: RouteCacheSpec | undefined
  problem?: string | undefined
  offset: number
}

export interface PrivateReadProblem {
  file: string
  offset: number
  message: string
}

interface IslandView {
  readonly targets: ReadonlyMap<string, unknown>
}

function parseCacheObjectNode(node: Extract<Node, { type: 'ObjectExpression' }>): { spec: RouteCacheSpec } | { problem: string } {
  let maxAgeMs: number | undefined
  let swrMs: number | undefined
  let staleIfErrorMs = 0
  let swrKeyCount = 0
  let tags: string[] = []
  for (const prop of node.properties) {
    if (prop.type !== 'Property' || prop.kind !== 'init')
      return { problem: `cache object must use static properties: ${CACHE_HELP}` }
    const key = propKeyName(prop)
    if (key === undefined)
      return { problem: `cache object has a dynamic key: ${CACHE_HELP}` }
    if (key === 'tags') {
      const names = staticTagNames(prop.value)
      if (names === undefined)
        return { problem: 'cache.tags must be a list of tag names written in the route, such as tags: [\'posts\']: invalidateCache({ tag }) and prunelle check read them from the source' }
      tags = names
      continue
    }
    if (key !== 'maxAge' && key !== 'staleWhileRevalidate' && key !== 'swr' && key !== 'staleIfError')
      return { problem: `unknown cache option "${key}": ${CACHE_HELP}` }
    const parsed = staticStringOrNumber(prop.value)
    if (!parsed.ok)
      return { problem: parsed.isLiteral ? `cache.${key} must be a duration string or number of seconds: ${CACHE_HELP}` : `cache.${key} set at runtime: ${CACHE_HELP}` }
    const ms = parseCacheDuration(parsed.value, key !== 'maxAge')
    if (ms === undefined)
      return { problem: `invalid cache.${key} value ${JSON.stringify(parsed.value)}: ${CACHE_HELP}` }
    if (key === 'maxAge') {
      maxAgeMs = ms
    }
    else if (key === 'staleIfError') {
      staleIfErrorMs = ms
    }
    else {
      swrKeyCount++
      swrMs = ms
    }
  }
  if (maxAgeMs === undefined)
    return { problem: `cache object is missing "maxAge": ${CACHE_HELP}` }
  if (swrKeyCount > 1)
    return { problem: `specify either "staleWhileRevalidate" or "swr", not both: ${CACHE_HELP}` }
  return { spec: buildRouteCacheSpec(maxAgeMs, swrMs ?? maxAgeMs, tags, staleIfErrorMs) }
}

function staticTagNames(node: Node): string[] | undefined {
  const list = unwrapTsExpr(node)
  if (list.type !== 'ArrayExpression')
    return undefined
  const names: string[] = []
  for (const item of list.elements) {
    const name = item === null || item.type === 'SpreadElement' ? undefined : staticStringOrNumber(item)
    if (name?.ok !== true || typeof name.value !== 'string' || name.value === '')
      return undefined
    names.push(name.value)
  }
  return names
}

/** Parses and validates `export const cache = ...` (or `const cache = ...; export { cache }`) from a module AST. */
export function parseCacheExport(program: Program): CacheExportResult {
  const localInits = new Map<string, Node>()
  let exportedLocal: string | undefined
  let exportInit: Node | undefined
  let offset = 0
  let hasExport = false

  for (const stmt of program.body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) {
        if (d.id.type === 'Identifier' && d.init !== null)
          localInits.set(d.id.name, d.init)
      }
      continue
    }
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.exportKind === 'type')
      continue
    if (stmt.declaration?.type === 'VariableDeclaration') {
      for (const d of stmt.declaration.declarations) {
        if (d.id.type === 'Identifier' && d.id.name === 'cache') {
          hasExport = true
          offset = d.start
          exportInit = d.init ?? undefined
        }
      }
    }
    else if (stmt.declaration !== null && 'id' in stmt.declaration && stmt.declaration.id?.type === 'Identifier' && stmt.declaration.id.name === 'cache') {
      return { hasExport: true, offset: stmt.declaration.start, problem: `invalid cache export: ${CACHE_HELP}` }
    }
    for (const spec of stmt.specifiers) {
      const exp = spec.exported.type === 'Identifier' ? spec.exported.name : spec.exported.value
      if (exp === 'cache' && spec.exportKind !== 'type') {
        hasExport = true
        offset = spec.start
        if (stmt.source === null && spec.local.type === 'Identifier')
          exportedLocal = spec.local.name
      }
    }
  }

  if (!hasExport)
    return { hasExport: false, offset: 0 }
  const init = exportInit ?? (exportedLocal !== undefined ? localInits.get(exportedLocal) : undefined)
  if (init === undefined)
    return { hasExport: true, offset, problem: `cache set at runtime: ${CACHE_HELP}` }

  const inner = unwrapTsExpr(init)
  if (inner.type === 'ObjectExpression') {
    const res = parseCacheObjectNode(inner)
    return 'spec' in res ? { hasExport: true, offset, spec: res.spec } : { hasExport: true, offset, problem: res.problem }
  }
  const scalar = staticStringOrNumber(inner)
  if (!scalar.ok)
    return { hasExport: true, offset, problem: scalar.isLiteral ? `invalid cache export: ${CACHE_HELP}` : `cache set at runtime: ${CACHE_HELP}` }
  const ms = parseCacheDuration(scalar.value)
  if (ms === undefined)
    return { hasExport: true, offset, problem: `invalid cache duration ${JSON.stringify(scalar.value)}: ${CACHE_HELP}` }
  return { hasExport: true, offset, spec: buildRouteCacheSpec(ms) }
}

const unwrapParam = (param: Node): Node => (param.type === 'AssignmentPattern' ? param.left : param)

function collectTransitiveDeps(graph: PrivateGraphView, rootFile: string): string[] {
  const visited = new Set<string>([rootFile])
  const queue = [...graph.localDeps(rootFile)]
  const deps: string[] = []
  for (let i = 0; i < queue.length; i++) {
    const dep = queue[i]!
    if (visited.has(dep)) continue
    visited.add(dep)
    deps.push(dep)
    for (const next of graph.localDeps(dep))
      if (!visited.has(next)) queue.push(next)
  }
  return deps
}

/** Validates every route exporting `export const cache = ...` against private per-visitor reads in `load()`, the page, ancestor `_layout.tsx` files, and their transitive local dependencies. */
export function findCachedRoutePrivateReads(options: {
  graph: PrivateGraphView
  pageFiles: readonly string[]
  layoutsFor: (pageFile: string) => readonly string[]
  toRel: (file: string) => string
  tool: 'prunelle check' | 'prunelle build'
}): PrivateReadProblem[] {
  const { graph, pageFiles, layoutsFor, toRel, tool } = options
  const problems: PrivateReadProblem[] = []
  const pushHits = (file: string, hits: readonly PrivateReadHit[], msg: (what: string) => string): void => {
    for (const hit of hits)
      problems.push({ file, offset: hit.offset, message: msg(hit.what) })
  }

  for (const pageFile of pageFiles) {
    const analysis = graph.analyses.get(pageFile)
    if (analysis?.cache === undefined)
      continue
    const pageRel = toRel(pageFile)
    const sharedTail = 'cached responses are shared across visitors, so per-visitor data would leak.'
    pushHits(pageFile, findModulePrivateHits(analysis, true, true, pageFile, graph), w => `${tool}: cached route reads ${w}: ${sharedTail} Remove \`export const cache\` or stop reading ${w}.`)
    for (const depFile of collectTransitiveDeps(graph, pageFile)) {
      const dep = graph.analyses.get(depFile)
      if (dep !== undefined)
        pushHits(depFile, findModulePrivateHits(dep, false, false, depFile, graph), w => `${tool}: cached route "${pageRel}" imports module reading ${w}: ${sharedTail} Remove \`export const cache\` from ${pageRel} or stop reading ${w}.`)
    }
    const layoutMsg = (w: string) => `${tool}: cached route "${pageRel}" inherits layout reading ${w}: ${sharedTail} Remove \`export const cache\` from ${pageRel}, move it into a route group with a public layout, or stop reading ${w}.`
    for (const layoutFile of layoutsFor(pageFile)) {
      const layoutAnalysis = graph.analyses.get(layoutFile)
      if (layoutAnalysis === undefined)
        continue
      pushHits(layoutFile, findModulePrivateHits(layoutAnalysis, true, true, layoutFile, graph), layoutMsg)
      for (const depFile of collectTransitiveDeps(graph, layoutFile)) {
        const dep = graph.analyses.get(depFile)
        if (dep !== undefined)
          pushHits(depFile, findModulePrivateHits(dep, false, false, depFile, graph), layoutMsg)
      }
    }
  }
  return problems
}

function globalObjName(node: Node): string | undefined {
  const obj = unwrapTsExpr(node)
  if (obj.type === 'Identifier')
    return obj.name
  if (obj.type === 'MemberExpression' && obj.object.type === 'Identifier' && obj.object.name === 'globalThis')
    return memberPropName(obj)
  return undefined
}

function isNonDeterministicOrSyncIo(node: Node): boolean {
  if (node.type === 'NewExpression' && node.arguments.length === 0)
    return globalObjName(node.callee) === 'Date'
  if (node.type !== 'CallExpression')
    return false
  const callee = unwrapTsExpr(node.callee)
  if (callee.type === 'Identifier')
    return (callee.name === 'Date' && node.arguments.length === 0) || SYNC_IO_CALLEES.has(callee.name) || callee.name === 'randomUUID'
  if (callee.type !== 'MemberExpression')
    return false
  const prop = memberPropName(callee)
  if (prop === undefined)
    return false
  if (SYNC_IO_CALLEES.has(prop))
    return true
  const owner = globalObjName(callee.object)
  if (owner === 'Bun')
    return prop === 'nanoseconds' || prop === 'randomUUIDv7'
  if (owner === 'Math')
    return prop === 'random'
  if (owner === 'crypto')
    return prop === 'randomUUID' || prop === 'getRandomValues'
  return prop === 'now' && (owner === 'Date' || owner === 'performance')
}

function defaultReadsDynamicProps(fn: OxcFunction | ArrowFunctionExpression): boolean {
  if (fn.params.length === 0 || fn.body === null)
    return false
  const first = unwrapParam(fn.params[0]!)
  if (first.type === 'ObjectPattern')
    return first.properties.some(prop => prop.type === 'RestElement' || !propKeyName(prop) || DYNAMIC_PROPS.has(propKeyName(prop)!))
  if (first.type !== 'Identifier')
    return true
  let readsDynamic = false
  walkTrackedFunction({ fn, trackedProps: DYNAMIC_PROPS, prefix: '', checkHeaders: true, onHit: () => { readsDynamic = true } })
  if (readsDynamic)
    return true
  walk(fn.body, (node) => {
    if (readsDynamic)
      return false
    if ((node.type === 'JSXSpreadAttribute' || node.type === 'SpreadElement') && node.argument.type === 'Identifier' && node.argument.name === first.name) {
      readsDynamic = true
      return false
    }
    return undefined
  })
  return readsDynamic
}

function moduleReadsDynamicData(analysis: ModuleAnalysis, isRouteOrLayout: boolean): boolean {
  if (analysis.imports.some(imp => DYNAMIC_IMPORTS.has(imp.source) || (imp.source === 'prunelle/server' && imp.specifiers.some(s => PRIVATE_SERVER_IMPORTS.has(s.imported)))))
    return true
  let dynamic = false
  walk(analysis.program, (node) => {
    if (dynamic)
      return false
    if (node.type === 'JSXAttribute' && node.name.type === 'JSXIdentifier' && EVENT_ATTR.test(node.name.name))
      return false
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && CLIENT_CALLBACK_CALLEES.has(node.callee.name))
      return false
    if (node.type === 'JSXOpeningElement') {
      const tag = resolvePrunelleTag(jsxTagName(node.name), analysis.imports)
      if (tag !== undefined && DYNAMIC_TAGS.has(tag)) {
        dynamic = true
        return false
      }
    }
    if (isNonDeterministicOrSyncIo(node) || (node.type === 'CallExpression' && checkHeaderCall(node) !== undefined)) {
      dynamic = true
      return false
    }
    return undefined
  })
  if (dynamic)
    return true
  if (isRouteOrLayout) {
    const defaultFn = findExportedFunction(analysis.program, 'default')
    if (defaultFn !== undefined && defaultReadsDynamicProps(defaultFn))
      return true
  }
  return false
}

function isPureIslandFile(file: string, analysis: ModuleAnalysis, islands: IslandView): boolean {
  if (analysis.isInteractive && analysis.staticJsxTags.size === 0)
    return true
  const exported = [...analysis.exports.keys()]
  return exported.length > 0 && exported.every(name => islands.targets.has(`${file}#${name}`))
}

/**
 * Statically checks whether a page route renders identically on every request:
 * static URL, non-async default component, no `load()`, no `_middleware.ts`, not `prerender = false`,
 * and no request/clock reads across the page, its `_layout.tsx` chain, or local non-island modules they import.
 */
export function isRouteCacheable(options: {
  graph: PrivateGraphView
  islands: IslandView
  file: string
  layoutSrcs: readonly string[]
  middlewareCount: number
  routePath: string
}): boolean {
  const { graph, islands, file, layoutSrcs, middlewareCount, routePath } = options
  if (middlewareCount > 0 || routePath.includes(':') || routePath.includes('*'))
    return false
  const analysis = graph.analyses.get(file)
  if (analysis === undefined || !analysis.exportedNames.includes('default') || analysis.exportedNames.includes('GET'))
    return false
  if (analysis.hasLoadExport || analysis.hasAsyncDefault || analysis.prerenderFalse)
    return false

  const seen = new Set<string>()
  const walkFile = (cur: string, isRouteOrLayout: boolean): boolean => {
    if (seen.has(cur))
      return true
    seen.add(cur)
    const mod = graph.analyses.get(cur)
    if (mod === undefined)
      return true
    if (!isRouteOrLayout && isPureIslandFile(cur, mod, islands))
      return true
    if ((isRouteOrLayout && mod.hasAsyncDefault) || moduleReadsDynamicData(mod, isRouteOrLayout))
      return false
    return graph.localDeps(cur).every(dep => walkFile(dep, false))
  }
  return layoutSrcs.every(layout => walkFile(layout, true)) && walkFile(file, true)
}
