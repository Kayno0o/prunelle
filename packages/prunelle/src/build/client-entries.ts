// The generated entry files of the client build (the island runtime, the region bundle, one per island) and the hydrate strategies its loader keeps.

import type { CallExpression, Node } from 'oxc-parser'
import type { BundleEnv } from './bundle'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseSync } from 'oxc-parser'
import { walk } from '../compiler/ast'
import { MATHML_CHILD_TAGS, SVG_CHILD_TAGS } from '../compiler/emit'
import { getExprContext } from '../compiler/expr-context'
import { literalArrayConsts } from '../compiler/scope'
import { filterMeaningfulChildren, isComponentTag, jsxTagName, unwrapTsExpr } from '../compiler/shared'
import { classifyJsxChild, compilesToBranch, matchJsxMapCall } from '../compiler/slots'
import { isTsFile } from './files'
import { readsDeclaredEnv } from './public-env'

const LEADING_DOT_SLASH_RE = /^\.\//
const NOT_NEWLINE_RE = /[^\n]/g
const COMPUTED_RE = /\b(?:computed|resource|store|createStore)\s*(?:<|\()/
const STORE_RE = /\b(?:store|createStore)\s*(?:<|\()/
const CATCH_RE = /<Catch\b|\b(?:catchBoundary|onEffectError)\b/
const RECORD_WRITES_RE = /\b(?:useAction|recordWrites)\s*(?:<|\()/
const SVG_SRC_RE = /<svg\b|<math\b|http:\/\/www\.w3\.org\/2000\/svg|http:\/\/www\.w3\.org\/1998\/Math\/MathML|createElementNS\b/
const SVG_CHILD_HINT_RE = /<(?:path|circle|rect|line|polyline|polygon|ellipse|g|defs|use|symbol|text|tspan|linearGradient|radialGradient|stop|clipPath|mask|filter|pattern|marker|foreignObject|image|switch|animate|animateTransform|set|desc|metadata|fe[A-Z]|m(?:i|n|o|s|text|row|frac|sqrt|root|sup|sub|subsup|under|over|underover|table|tr|td|space|padded|phantom|enclose|style|error|multiscripts|prescripts)\b)/
const DYNAMIC_ISLANDS_RE = /\bpru-island\b|\bdefineIslandElement\b/
const SIGNAL_EQUALS_FALLBACK_RE = /\bsignal\s*(?:<[^>]*>)?\s*\([^)]*,/
const SELECTOR_FN_FALLBACK_RE = /\bselector\s*(?:<[^>]*>)?\s*\([^)]*,/
// A JSX file with no analysis keeps computed support on any conditional, which may compile to branch(); compiled code on a branch() call.
const CONDITIONAL_FALLBACK_RE = /&&|\|\||\?/
const BRANCH_CALL_RE = /\bbranch\s*(?:as\s+\w+\s*)?[(,}]/
const JSX_FILE_RE = /\.[jt]sx$/

export interface ClientRuntimeFeatures {
  hasComputed: boolean
  hasStore: boolean
  hasCatch: boolean
  hasRecordWrites: boolean
  hasReviveProps: boolean
  hasLoopMulti: boolean
  hasLoopIndex: boolean
  hasLoopHydrate: boolean
  hasSvg: boolean
  hasUseId: boolean
  hasUserEffect: boolean
  hasSignalEquals: boolean
  hasSelectorFn: boolean
  hasKeyShortcuts: boolean
  hasDynamicIslands: boolean
  /** Some client file reads a variable `publicEnv` declares. */
  hasPublicEnv: boolean
}

function isPlainStaticPropExpr(expr: Parameters<typeof unwrapTsExpr>[0]): boolean {
  const cur = unwrapTsExpr(expr)
  if (cur.type === 'Literal')
    return !(cur.value instanceof RegExp) && typeof cur.value !== 'bigint'
  if (cur.type === 'Identifier')
    return cur.name === 'undefined' || cur.name === 'NaN' || cur.name === 'Infinity'
  if (cur.type === 'UnaryExpression')
    return (cur.operator === '-' || cur.operator === '+' || cur.operator === '!') && isPlainStaticPropExpr(cur.argument)
  if (cur.type === 'TemplateLiteral')
    return cur.expressions.every(e => isPlainStaticPropExpr(e))
  return false
}

function isSingleElementJsxExpr(node: Parameters<typeof unwrapTsExpr>[0]): boolean {
  const cur = unwrapTsExpr(node)
  if (cur.type === 'JSXElement')
    return !isComponentTag(jsxTagName(cur.openingElement.name))
  if (cur.type === 'ConditionalExpression')
    return isSingleElementJsxExpr(cur.consequent) && isSingleElementJsxExpr(cur.alternate)
  return false
}

function isSingleElementMapBody(body: Parameters<typeof unwrapTsExpr>[0], isJsxBody: boolean): boolean {
  if (isJsxBody)
    return isSingleElementJsxExpr(body)
  if (body.type !== 'BlockStatement')
    return false
  let foundReturn = false
  let multi = false
  walk(body, (n) => {
    if (multi)
      return false
    if (n !== body && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression'))
      return false
    if (n.type === 'ReturnStatement') {
      foundReturn = true
      if (n.argument == null || !isSingleElementJsxExpr(n.argument)) {
        multi = true
        return false
      }
    }
    return undefined
  })
  return foundReturn && !multi
}

function resolveClientImport(env: BundleEnv, from: string, source: string): string | undefined {
  const local = env.graph.resolve(from, source)
  if (local !== undefined)
    return local
  if (source.startsWith('.'))
    return undefined
  try {
    const resolved = Bun.resolveSync(source, dirname(from))
    return isTsFile(resolved) ? resolved : undefined
  }
  catch {
    return undefined
  }
}

function collectClientFiles(env: BundleEnv, pluginClientEntries: readonly string[]): { files: Set<string>, hasExternalDep: boolean } {
  const files = new Set<string>()
  const queue: string[] = []
  let hasExternalDep = false
  const enqueue = (file: string): void => {
    if (files.has(file) || env.actionsByFile.has(file))
      return
    files.add(file)
    if (!env.graph.analyses.has(file)) {
      if (!isTsFile(file) || !existsSync(file)) {
        hasExternalDep = true
        return
      }
      try {
        env.graph.load(file)
      }
      catch {
        hasExternalDep = true
        return
      }
    }
    queue.push(file)
  }
  // Modules a barrel re-exports and no island names: the island reach lists them, the browser never runs them.
  const barrelSkipped = new Set<string>()
  const followImports = (file: string): void => {
    const analysis = env.graph.analyses.get(file)
    if (analysis === undefined) {
      hasExternalDep = true
      return
    }
    for (const imp of analysis.imports) {
      if (imp.source === 'prunelle' || imp.source.startsWith('prunelle/') || imp.source.endsWith('.css'))
        continue
      const target = resolveClientImport(env, file, imp.source)
      if (target === undefined) {
        if (!imp.source.startsWith('.'))
          hasExternalDep = true
        continue
      }
      if (env.actionsByFile.has(target))
        continue
      // Follow named imports through package barrels (e.g. `@prunellejs/ui`) so unused peer exports don't trigger features.
      if (imp.specifiers.length > 0 && imp.specifiers.every(s => s.imported !== '*' && s.imported !== 'default')) {
        let barrelOk = true
        try {
          const targetAnalysis = env.graph.load(target)
          if (targetAnalysis.reexports.length > 0 && targetAnalysis.imports.length === 0) {
            for (const spec of imp.specifiers)
              enqueue(env.graph.exportTarget(target, spec.imported).file)
            for (const re of targetAnalysis.reexports) {
              const skipped = env.graph.resolve(target, re.source)
              if (skipped !== undefined)
                barrelSkipped.add(skipped)
            }
            continue
          }
        }
        catch {
          barrelOk = false
        }
        if (!barrelOk) {
          hasExternalDep = true
          continue
        }
      }
      enqueue(target)
    }
  }
  const drain = (): void => {
    while (queue.length > 0)
      followImports(queue.pop()!)
  }
  for (const entry of pluginClientEntries)
    enqueue(entry)
  for (const target of env.islands.targets.values())
    enqueue(target.file)
  drain()
  const unnamed = unusedBarrelModules(env, barrelSkipped, files)
  for (const file of env.islands.reach) {
    if (!unnamed.has(file))
      enqueue(file)
  }
  drain()
  return { files, hasExternalDep }
}

/** What the barrels the walk narrowed re-export beyond the names islands import, with the modules only those pull in. */
function unusedBarrelModules(env: BundleEnv, skipped: ReadonlySet<string>, used: ReadonlySet<string>): Set<string> {
  const unused = new Set<string>()
  const stack = [...skipped]
  while (stack.length > 0) {
    const file = stack.pop()!
    if (used.has(file) || unused.has(file))
      continue
    unused.add(file)
    stack.push(...env.graph.localDeps(file))
  }
  return unused
}

function scanClientImportFeatures(
  analysis: NonNullable<ReturnType<BundleEnv['graph']['analyses']['get']>>,
  src: string,
  flags: ClientRuntimeFeatures,
): { signalLocals: Set<string>, selectorLocals: Set<string>, prunelleNamespaces: Set<string> } {
  const signalLocals = new Set<string>()
  const selectorLocals = new Set<string>()
  const prunelleNamespaces = new Set<string>()
  for (const imp of analysis.imports) {
    const isCore = imp.source === 'prunelle'
    const isPrunelle = isCore || imp.source.startsWith('prunelle/')
    if (!isPrunelle)
      continue
    for (const spec of imp.specifiers) {
      if (spec.imported === 'useId')
        flags.hasUseId = true
      if (isCore && (spec.imported === 'effect' || spec.imported === 'resource'))
        flags.hasUserEffect = true
      if (isCore && spec.imported === 'signal')
        signalLocals.add(spec.local)
      if (isCore && spec.imported === 'selector')
        selectorLocals.add(spec.local)
      if ((isCore || imp.source === 'prunelle/internal/dom') && spec.imported === 'mount')
        flags.hasDynamicIslands = true
      if (imp.source === 'prunelle/internal/dom-loop' && (spec.imported === 'loop' || spec.imported === '*'))
        flags.hasLoopHydrate = true
      if (spec.imported === '*') {
        if (src.includes('useId'))
          flags.hasUseId = true
        if (isCore) {
          prunelleNamespaces.add(spec.local)
          if (/\.(?:effect|resource)\s*\(/.test(src))
            flags.hasUserEffect = true
          if (/\.mount\s*\(/.test(src))
            flags.hasDynamicIslands = true
        }
      }
    }
  }
  return { signalLocals, selectorLocals, prunelleNamespaces }
}

type ClientAnalysis = NonNullable<ReturnType<BundleEnv['graph']['analyses']['get']>>

function matchesCoreCall(
  callee: Parameters<typeof unwrapTsExpr>[0],
  locals: ReadonlySet<string>,
  namespaces: ReadonlySet<string>,
  memberName: string,
): boolean {
  if (callee.type === 'Identifier')
    return locals.has(callee.name)
  return callee.type === 'MemberExpression'
    && !callee.computed
    && callee.object.type === 'Identifier'
    && namespaces.has(callee.object.name)
    && callee.property.type === 'Identifier'
    && callee.property.name === memberName
}

function checkCallOptionFeatures(
  node: CallExpression,
  signalLocals: ReadonlySet<string>,
  selectorLocals: ReadonlySet<string>,
  prunelleNamespaces: ReadonlySet<string>,
  flags: ClientRuntimeFeatures,
): void {
  if (node.arguments.length < 2 && !node.arguments.some(a => a.type === 'SpreadElement'))
    return
  if (!flags.hasSignalEquals && matchesCoreCall(node.callee, signalLocals, prunelleNamespaces, 'signal'))
    flags.hasSignalEquals = true
  if (!flags.hasSelectorFn && matchesCoreCall(node.callee, selectorLocals, prunelleNamespaces, 'selector'))
    flags.hasSelectorFn = true
}

function isClientOnlyMapTarget(
  target: Parameters<typeof unwrapTsExpr>[0],
  node: unknown,
  soleChildExprs: ReadonlySet<unknown> | undefined,
  staticArrays: ReadonlySet<string>,
  emptyInitSignals: ReadonlySet<string>,
): boolean {
  if (target.type === 'Identifier' && staticArrays.has(target.name))
    return true
  const t = unwrapTsExpr(target)
  const isEmptySig = t.type === 'MemberExpression' && !t.computed && !t.optional && t.object.type === 'Identifier' && t.property.type === 'Identifier' && t.property.name === 'value' && emptyInitSignals.has(t.object.name)
  return isEmptySig && soleChildExprs?.has(node) === true
}

function recordSoleChildExpr(node: Extract<Parameters<typeof unwrapTsExpr>[0], { type: 'JSXElement' }>, out: Set<unknown>): void {
  if (isComponentTag(jsxTagName(node.openingElement.name)))
    return
  const kids = filterMeaningfulChildren(node.children)
  if (kids.length === 1 && kids[0]!.type === 'JSXExpressionContainer' && kids[0]!.expression.type !== 'JSXEmptyExpression')
    out.add(unwrapTsExpr(kids[0]!.expression))
}

// A child the DOM compiler renders through branch(): a conditional `expr` child of an element, or the one conditional child of a component.
function hasBranchChild(parent: Extract<Node, { type: 'JSXElement' | 'JSXFragment' }>, analysis: ClientAnalysis): boolean {
  const kids = filterMeaningfulChildren(parent.children)
  const soleOfComponent = kids.length === 1 && parent.type === 'JSXElement' && isComponentTag(jsxTagName(parent.openingElement.name))
  return kids.some(kid => kid.type === 'JSXExpressionContainer' && kid.expression.type !== 'JSXEmptyExpression'
    && (soleOfComponent || classifyJsxChild(kid, analysis.jsxNodes)?.kind === 'expr')
    && compilesToBranch(kid.expression, analysis.jsxNodes, getExprContext(analysis)))
}

function scanClientAstFeatures(
  analysis: ClientAnalysis,
  src: string,
  signalLocals: ReadonlySet<string>,
  selectorLocals: ReadonlySet<string>,
  prunelleNamespaces: ReadonlySet<string>,
  flags: ClientRuntimeFeatures,
  checkMap: boolean,
): void {
  const checkSvg = !flags.hasSvg && analysis.hasJsx && SVG_CHILD_HINT_RE.test(src)
  const checkSigEq = !flags.hasSignalEquals && (signalLocals.size > 0 || prunelleNamespaces.size > 0) && src.includes(',')
  const checkSelFn = !flags.hasSelectorFn && (selectorLocals.size > 0 || prunelleNamespaces.size > 0) && src.includes(',')
  const hasMapCall = src.includes('.map(')
  const checkLoopIdx = !flags.hasLoopIndex && hasMapCall
  const checkLoopHyd = !flags.hasLoopHydrate && hasMapCall
  const checkLoop = checkMap || checkLoopIdx || checkLoopHyd
  const checkBranch = !flags.hasComputed && analysis.hasJsx
  if (!checkLoop && !checkSvg && !checkSigEq && !checkSelFn && !checkBranch)
    return
  let soleChildExprs: Set<unknown> | undefined
  let emptyInitSignals: ReadonlySet<string> | undefined
  let staticArrays: ReadonlySet<string> | undefined
  const isDone = (): boolean =>
    (!checkMap || flags.hasLoopMulti) && (!checkLoopIdx || flags.hasLoopIndex) && (!checkLoopHyd || flags.hasLoopHydrate)
    && (!checkSvg || flags.hasSvg) && (!checkSigEq || flags.hasSignalEquals) && (!checkSelFn || flags.hasSelectorFn) && (!checkBranch || flags.hasComputed)
  const inspectMap = (node: Parameters<typeof matchJsxMapCall>[0]): void => {
    const match = matchJsxMapCall(node, analysis.jsxNodes)
    if (match === undefined)
      return
    if (!flags.hasLoopMulti && !isSingleElementMapBody(match.body, match.isJsxBody))
      flags.hasLoopMulti = true
    if (!flags.hasLoopIndex && (match.params.length >= 2 || match.params.some(p => p.type === 'RestElement')))
      flags.hasLoopIndex = true
    if (checkLoopHyd && !flags.hasLoopHydrate) {
      staticArrays ??= literalArrayConsts(analysis.program)
      emptyInitSignals ??= getExprContext(analysis).emptyInitSignals
      if (!isClientOnlyMapTarget(match.target, node, soleChildExprs, staticArrays, emptyInitSignals))
        flags.hasLoopHydrate = true
    }
  }
  walk(analysis.program, (node) => {
    if (isDone())
      return false
    if (checkLoopHyd && !flags.hasLoopHydrate && node.type === 'JSXElement')
      recordSoleChildExpr(node, soleChildExprs ??= new Set())
    if (checkSvg && !flags.hasSvg && node.type === 'JSXOpeningElement') {
      const tag = jsxTagName(node.name)
      if (tag === 'svg' || tag === 'math' || SVG_CHILD_TAGS.has(tag) || MATHML_CHILD_TAGS.has(tag))
        flags.hasSvg = true
    }
    if (node.type === 'CallExpression' && ((checkSigEq && !flags.hasSignalEquals) || (checkSelFn && !flags.hasSelectorFn)))
      checkCallOptionFeatures(node, signalLocals, selectorLocals, prunelleNamespaces, flags)
    if (checkLoop && (!flags.hasLoopMulti || !flags.hasLoopIndex || !flags.hasLoopHydrate))
      inspectMap(node)
    if (checkBranch && !flags.hasComputed && (node.type === 'JSXElement' || node.type === 'JSXFragment') && hasBranchChild(node, analysis))
      flags.hasComputed = true
    return undefined
  })
}

/** The source with each comment blanked to spaces; a file that does not parse keeps its text, so a flag is never switched off on a guess. */
function withoutComments(file: string, src: string): string {
  try {
    const { comments } = parseSync(file, src, { lang: /\.[cm]?ts$/i.test(file) ? 'ts' : 'tsx', sourceType: 'module' })
    let out = src
    for (const c of comments)
      out = `${out.slice(0, c.start)}${out.slice(c.start, c.end).replace(NOT_NEWLINE_RE, ' ')}${out.slice(c.end)}`
    return out
  }
  catch {
    return src
  }
}

function* sourcesOf(env: BundleEnv, files: Iterable<string>): Generator<string> {
  for (const file of files)
    yield env.graph.analyses.has(file) ? env.graph.source(file) : existsSync(file) ? readFileSync(file, 'utf8') : ''
}

/** Static client-bundle feature flags so `Bun.build({ define })` dead-code-eliminates unused reactivity/loader paths. */
// A client file the module graph did not analyze: each flag its text may need stays on.
function scanUnanalyzedFeatures(file: string, src: string, flags: ClientRuntimeFeatures): void {
  if (!flags.hasLoopMulti && src.includes('.map('))
    flags.hasLoopMulti = true
  if (!flags.hasLoopIndex && src.includes('.map('))
    flags.hasLoopIndex = true
  if (!flags.hasLoopHydrate && (src.includes('.map(') || src.includes('dom-loop')))
    flags.hasLoopHydrate = true
  if (!flags.hasUseId && /\buseId\b/.test(src))
    flags.hasUseId = true
  if (!flags.hasUserEffect && /\b(?:effect|resource)\s*\(/.test(src))
    flags.hasUserEffect = true
  if (!flags.hasSignalEquals && SIGNAL_EQUALS_FALLBACK_RE.test(src))
    flags.hasSignalEquals = true
  if (!flags.hasSelectorFn && SELECTOR_FN_FALLBACK_RE.test(src))
    flags.hasSelectorFn = true
  if (!flags.hasComputed && (JSX_FILE_RE.test(file) ? CONDITIONAL_FALLBACK_RE : BRANCH_CALL_RE).test(src))
    flags.hasComputed = true
}

export function clientRuntimeFeatures(env: BundleEnv, pluginClientEntries: readonly string[], hasScriptProps: boolean): ClientRuntimeFeatures {
  const { files, hasExternalDep } = collectClientFiles(env, pluginClientEntries)
  const fallback = hasExternalDep || env.isDev
  const flags: ClientRuntimeFeatures = {
    hasComputed: fallback,
    hasStore: fallback,
    hasCatch: fallback,
    hasRecordWrites: fallback,
    hasReviveProps: hasScriptProps || env.isDev,
    hasLoopMulti: fallback,
    hasLoopIndex: fallback,
    hasLoopHydrate: fallback,
    hasSvg: fallback,
    hasUseId: fallback,
    hasUserEffect: fallback,
    hasSignalEquals: fallback,
    hasSelectorFn: fallback,
    hasKeyShortcuts: fallback,
    hasDynamicIslands: fallback,
    hasPublicEnv: false,
  }
  for (const file of files) {
    const analysis = env.graph.analyses.get(file)
    const src = analysis !== undefined ? env.graph.source(file) : (existsSync(file) ? readFileSync(file, 'utf8') : '')
    let code: string | undefined
    // A match counts when it survives blanking the comments, which costs a parse and so only runs on a match.
    const inCode = (re: RegExp): boolean => re.test(src) && re.test(code ??= withoutComments(file, src))
    if (!flags.hasComputed && inCode(COMPUTED_RE))
      flags.hasComputed = true
    if (!flags.hasStore && inCode(STORE_RE))
      flags.hasStore = true
    if (!flags.hasCatch && inCode(CATCH_RE))
      flags.hasCatch = true
    if (!flags.hasRecordWrites && inCode(RECORD_WRITES_RE))
      flags.hasRecordWrites = true
    if (!flags.hasSvg && inCode(SVG_SRC_RE))
      flags.hasSvg = true
    if (!flags.hasKeyShortcuts && src.includes('aria-keyshortcuts'))
      flags.hasKeyShortcuts = true
    if (!flags.hasDynamicIslands && inCode(DYNAMIC_ISLANDS_RE))
      flags.hasDynamicIslands = true
    if (analysis === undefined) {
      scanUnanalyzedFeatures(file, src, flags)
      continue
    }
    const { signalLocals, selectorLocals, prunelleNamespaces } = scanClientImportFeatures(analysis, src, flags)
    scanClientAstFeatures(analysis, src, signalLocals, selectorLocals, prunelleNamespaces, flags, !flags.hasLoopMulti && src.includes('.map('))
  }
  flags.hasPublicEnv = readsDeclaredEnv(env.publicEnv, sourcesOf(env, files))
  if (!flags.hasKeyShortcuts) {
    for (const file of env.graph.analyses.keys()) {
      if (env.graph.source(file).includes('aria-keyshortcuts')) {
        flags.hasKeyShortcuts = true
        break
      }
    }
  }
  return flags
}

/** The lazy strategies some island of the app hydrates with, so the loader keeps only theirs. A mode computed at runtime (`*`) may be any of them. */
export function hydrateStrategies(analyses: Iterable<{ defaultHydrate?: string | undefined, hydrateModes: Set<string> }>): { strategies: Record<'visible' | 'idle' | 'interaction' | 'media', boolean>, hasClientOnlyHydrate: boolean } {
  const strategies = { visible: false, idle: false, interaction: false, media: false }
  let hasClientOnlyHydrate = false
  for (const analysis of analyses) {
    for (const mode of [analysis.defaultHydrate, ...analysis.hydrateModes]) {
      const any = mode === '*'
      hasClientOnlyHydrate ||= any || mode === 'client'
      strategies.visible ||= any || mode === 'visible'
      strategies.idle ||= any || mode === 'idle'
      strategies.interaction ||= any || mode === 'interaction'
      strategies.media ||= any || (mode?.startsWith('media(') ?? false)
    }
  }
  return { strategies, hasClientOnlyHydrate }
}

/** Whether any island in the app receives JSX children / slots, or uses page-level / dynamic `<script data-pru-props>`. */
export function islandLoaderFeatures(env: BundleEnv): { hasSlots: boolean, hasScriptProps: boolean } {
  let hasScriptProps = false
  for (const target of env.islands.targets.values()) {
    if (target.exportName === 'default') {
      hasScriptProps = true
      break
    }
  }
  let hasSlots = false
  for (const [file, bindings] of env.islands.pageBindings) {
    if (hasSlots && hasScriptProps)
      break
    const analysis = env.graph.analyses.get(file)
    if (analysis === undefined)
      continue
    walk(analysis.program, (node) => {
      if (hasSlots && hasScriptProps)
        return false
      if (!analysis.jsxNodes.has(node))
        return false
      if (node.type !== 'JSXElement')
        return undefined
      const tag = jsxTagName(node.openingElement.name)
      if (!bindings.has(tag))
        return undefined
      if (!hasSlots && (filterMeaningfulChildren(node.children).length > 0
        || node.openingElement.attributes.some(a => a.type === 'JSXSpreadAttribute' || (a.type === 'JSXAttribute' && jsxTagName(a.name) === 'children')))) {
        hasSlots = true
      }
      if (!hasScriptProps) {
        for (const attr of node.openingElement.attributes) {
          if (attr.type === 'JSXSpreadAttribute') {
            hasScriptProps = true
            break
          }
          const name = jsxTagName(attr.name)
          if (name === 'key' || name === '$hydrate' || name === 'children')
            continue
          if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression' && !isPlainStaticPropExpr(attr.value.expression)) {
            hasScriptProps = true
            break
          }
        }
      }
      return undefined
    })
  }
  return { hasSlots, hasScriptProps }
}

export interface ClientEntryFiles {
  entryPoints: string[]
  /** In-memory virtual entry sources passed directly to `Bun.build({ files })`, avoiding `.prunelle-cache/entries/` disk writes. */
  files: Record<string, string>
  islandEntryToKey: Map<string, string>
  runtimeEntryPath: string | undefined
  /** The core `<Region>` client bundle, built apart so only the routes that render a `<Region>` load it. */
  regionEntryPath: string | undefined
}

export function writeClientEntries(env: BundleEnv, entriesDir: string, options: { pluginClientEntries: string[], hasRegions: boolean, hasClientOnlyHydrate: boolean, directEager?: boolean | undefined, standaloneCss: string[], publicEnvUrl?: string | undefined }): ClientEntryFiles {
  const { pluginClientEntries, hasRegions, hasClientOnlyHydrate, directEager, publicEnvUrl } = options
  const out: ClientEntryFiles = { entryPoints: [], files: {}, islandEntryToKey: new Map(), runtimeEntryPath: undefined, regionEntryPath: undefined }
  if (env.islands.targets.size > 0 || pluginClientEntries.length > 0) {
    const runtimeLines: string[] = []
    if (env.islands.targets.size > 0) {
      runtimeLines.push(`import { defineIslandElement } from 'prunelle/internal/island';`)
      runtimeLines.push(`defineIslandElement();`)
    }
    for (const pe of pluginClientEntries)
      runtimeLines.push(`import ${JSON.stringify(pe)};`)
    out.runtimeEntryPath = join(entriesDir, 'runtime.ts')
    out.files[out.runtimeEntryPath] = `${runtimeLines.join('\n')}\n`
    out.entryPoints.push(out.runtimeEntryPath)
  }
  if (hasRegions) {
    out.regionEntryPath = join(entriesDir, 'regions.ts')
    out.files[out.regionEntryPath] = `import { initRegions } from 'prunelle/internal/regions';\ninitRegions();\n`
    out.entryPoints.push(out.regionEntryPath)
  }

  out.entryPoints.push(...options.standaloneCss)

  // Each island hands the loader the DOM runtime its chunk imports anyway, so a page whose islands all wait downloads the loader alone.
  const domExports = `export { hydrate${hasClientOnlyHydrate ? ', mount' : ''} } from 'prunelle/internal/dom';\n${env.isDev ? `export { hotMount } from 'prunelle/internal/hot';\n` : ''}`
  for (const [key, target] of env.islands.targets) {
    const entryPath = join(entriesDir, `${target.id}.ts`)
    const prefix = publicEnvUrl === undefined ? '' : `import ${JSON.stringify(publicEnvUrl)};\n`
    if (directEager === true) {
      const importComp = target.exportName === 'default'
        ? `import _d from ${JSON.stringify(target.file)};\n`
        : `import { ${target.exportName} as _d } from ${JSON.stringify(target.file)};\n`
      out.files[entryPath] = `${prefix}${importComp}import { hydrate, hydrateEager${hasClientOnlyHydrate ? ', mount' : ''} } from 'prunelle/internal/dom';\nexport { _d as default, hydrate${hasClientOnlyHydrate ? ', mount' : ''} };\nhydrateEager(import.meta.url, _d);\n`
    }
    else {
      const exportStmt = target.exportName === 'default'
        ? `export { default } from ${JSON.stringify(target.file)};\n`
        : `export { ${target.exportName} as default } from ${JSON.stringify(target.file)};\n`
      // Imported first, so the global it sets exists before any island code runs.
      out.files[entryPath] = prefix + exportStmt + domExports
    }
    out.entryPoints.push(entryPath)
    out.islandEntryToKey.set(entryPath, key)
  }
  return out
}

/** For each JS entry of the client build with static imports, every chunk it imports, transitively: the page preloads them beside the entry, so the browser fetches them at once rather than one level at a time. */
export function entryStaticImports(metafile: Bun.BuildOutput['metafile'], assetPrefix: string): Record<string, string[]> {
  const deps = new Map<string, string[]>()
  const entries: string[] = []
  for (const [outKey, info] of Object.entries(metafile?.outputs ?? {})) {
    const rel = outKey.replace(LEADING_DOT_SLASH_RE, '')
    if (!rel.endsWith('.js'))
      continue
    deps.set(rel, (info.imports ?? []).filter(imp => imp.kind === 'import-statement').map(imp => imp.path.replace(LEADING_DOT_SLASH_RE, '')))
    if (info.entryPoint !== undefined)
      entries.push(rel)
  }
  const out: Record<string, string[]> = {}
  for (const entry of entries) {
    const seen = new Set<string>()
    const stack = [...deps.get(entry)!]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (seen.has(cur) || cur === entry)
        continue
      seen.add(cur)
      stack.push(...deps.get(cur) ?? [])
    }
    if (seen.size > 0)
      out[`${assetPrefix}/${entry}`] = [...seen].sort().map(rel => `${assetPrefix}/${rel}`)
  }
  return out
}
