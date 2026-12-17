// OXC-based static analysis for TSX/TS files: automatic island detection, actions, prerender, Head/Suspense.

import type { CallExpression, ExportNamedDeclaration, Function as OxcFunction, Node, Program, Statement, VariableDeclaration } from 'oxc-parser'
import { parseSync } from 'oxc-parser'
import { computeJsxNodes, walk } from './ast'
import type { RouteCacheSpec } from '../server/route-cache'
import type { BindingFacts, Interactivity } from './interactivity'
import type { CompilerWarning } from './mistakes'
import type { ExprContext } from './shared'
import { checkBrowserGlobals } from './browser-globals'
import { parseCacheExport } from './cacheability'
import { analyzeDefaultDataKeys } from './data-keys'
import { checkCompliance } from './compliance'
import { assertNoForeignImport } from './foreign-imports'
import { checkMissingImports } from './missing-imports'
import { resolveInteractivity } from './interactivity'
import { findNodeEnvReads } from './node-env'
import { assertNoKayImport, asyncInteractiveError, checkExportHydrate, checkHabits, checkHydrateMode, checkMistakes, frontmatterMistake, guarded, islandRemoved, mistake, serverOnlyTagError, staticStringValue, wholeLoadShippedWarning } from './mistakes'
import { walkScoped } from './scope'
import { calleeName, decodeHtmlEntities, EVENT_ATTR, formatCodeFrame, formatDiagnostic, formatLoc, isComponentTag, isJsxNode, jsxTagName, resolvePrunelleTag, unwrapTsExpr } from './shared'
import { checkKeyDefaults } from './key-defaults'
import { checkBodyPropsDestructure } from './props-body'
import { checkReactiveCallbacks } from './callback-mistakes'
import { checkBareSignals } from './signal-reads'
import type { BindingUnit } from './spread-handlers'
import { bindingUnits, checkStaticSpreadHandlers, collectUnitInits, findSpreadInteractiveAttr } from './spread-handlers'

const REACTIVE_IMPORTS = new Set(['signal', 'computed', 'effect', 'onMount', 'onCleanup', 'linked', 'persisted', 'listen', 'every', 'selector', 'store', 'useAction', 'resource', 'searchParam', 'patchSearchParams'])
// Primitives whose result is reactive state another module can import and read.
const STATE_PRIMITIVES = new Set(['signal', 'computed', 'selector', 'store', 'resource', 'searchParam'])
const PRUNELLE_SOURCES = new Set(['prunelle', 'prunelle/reactivity'])
const PRUNELLE_SSR_SOURCES = new Set(['prunelle', 'prunelle/internal/ssr'])
const PRUNELLE_SERVER_SOURCES = new Set(['prunelle/server'])
const RENDER_CONTEXT_IMPORTS = new Set(['Head', 'Region', 'Suspense', 'ConsentGate', 'ConsentBanner', 'ConsentPreferences', 'createContext', 'provideContext', 'useContext', 'useId'])
const SERVER_ONLY_TAGS = new Set(['Head', 'Region', 'Suspense', 'ConsentGate', 'ConsentBanner', 'ConsentPreferences', 'CookieTable'])

export interface ImportInfo {
  source: string
  specifiers: { local: string, imported: string }[]
  start: number
  end: number
}

export interface ReexportInfo {
  exported: string
  local: string
  source: string
  start: number
}

export interface ModuleAnalysis extends Interactivity {
  filename: string
  program: Program
  hasAsyncDefault: boolean
  hasLoadExport: boolean
  hasJsx: boolean
  /** True when the AST contains a JSX spread attribute (`<el {...props} />`). */
  hasJsxSpread: boolean
  /** Precomputed set of AST nodes containing JSX (itself included), for O(1) subtree checks during codegen. */
  jsxNodes: WeakSet<Node>
  /** Lazily cached expression type/primitivity context shared between SSR and DOM compilers. */
  exprContext?: ExprContext | undefined
  hasPrerender: boolean
  /** The language tag of a literal `export const lang = 'fr'`. */
  lang?: string | undefined
  /** True for a literal `export const layouts = false`: the page renders without the `_layout.tsx` files above it. */
  noLayouts?: boolean | undefined
  /** True when the module explicitly exports `prerender = false`. */
  prerenderFalse: boolean
  /** Parsed `export const cache = ...` policy when present and valid. */
  cache?: RouteCacheSpec | undefined
  hasPaths: boolean
  usesRenderContext: boolean
  defaultHydrate: string | undefined
  /** Per component tag, the `$hydrate` modes of its uses (`''` for a use with none, which takes the island file's own mode). */
  hydrateUses: Map<string, Set<string>>
  /** `$hydrate` modes the module writes; `*` stands for one computed at runtime. */
  hydrateModes: Set<string>
  /** Component tags the module renders, `NS.Tag` included. */
  jsxTags: Set<string>
  /** Top-level names bound to an async function, `default` for an anonymous async default export. */
  asyncLocals: Set<string>
  /** Exported names bound to reactive state (`export const count = signal(0)` or `{ count: signal(0) }`). */
  stateExports: string[]
  /** Exported names bound directly to a `signal()` or `computed()` (read via `.value`). */
  signalExports: string[]
  /** Static top-level keys of `data` read by the default export (when statically bounded; `undefined` if `data` escapes). */
  defaultDataKeys?: string[] | undefined
  exportedActions: string[]
  imports: ImportInfo[]
  /** Static `import('...')` calls outside `load()` / `clientData()`. */
  dynamicImports: { source: string, start: number }[]
  reexports: ReexportInfo[]
  exportedNames: string[]
  /** Facts per top-level binding, which `prunelle build` and `prunelle check` re-resolve once imported state is known. */
  bindings: BindingFacts[]
  /** Each export by name, with the top-level binding it exports. */
  exportLocals: Map<string, string>
  /** Code that compiles but usually means something else, worded for build and `prunelle check` to print. */
  warnings: CompilerWarning[]
  /** Offsets of the `process.env.NODE_ENV` reads, warned about once the island plan says which run on the server only. */
  nodeEnvReads: number[]
}

function exportedName(node: { type: string, name?: string, value?: string }): string | undefined {
  return node.type === 'Identifier' ? node.name : node.value
}

// The server-only code behind a module's `load` / `clientData` exports: a function declaration or declarator initialiser, in any export form.
export function loadDeclarations(program: Program): Node[] {
  const SERVER_ROUTE_EXPORTS = new Set(['load', 'clientData'])
  const localNames = new Set<string>()
  const found: Node[] = []
  const collect = (stmt: Statement | ExportNamedDeclaration['declaration'], names: Set<string>): void => {
    if (stmt?.type === 'FunctionDeclaration' && stmt.id !== null && names.has(stmt.id.name))
      found.push(stmt)
    else if (stmt?.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) {
        if (d.id.type === 'Identifier' && names.has(d.id.name) && d.init !== null)
          found.push(d.init)
      }
    }
  }
  for (const stmt of program.body) {
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.source !== null)
      continue
    if (stmt.declaration !== null)
      collect(stmt.declaration, SERVER_ROUTE_EXPORTS)
    for (const spec of stmt.specifiers) {
      const exp = exportedName(spec.exported)
      if (exp !== undefined && SERVER_ROUTE_EXPORTS.has(exp) && spec.local.type === 'Identifier')
        localNames.add(spec.local.name)
    }
  }
  if (localNames.size > 0) {
    for (const stmt of program.body)
      collect(stmt, localNames)
  }
  return found
}

// An entity cannot hide in `&&` or `a & b`: only `&name;`, `&#n;` or `&#xh;` decodes.
const ENTITY_HINT_RE = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i

// JSX string attributes hold HTML entities as text children do (TypeScript and Babel decode both): decoded once here, every compile target reads the value. `innerHTML` stays as written, since it is markup.
function decodeAttributeEntities(program: Program): void {
  walk(program, (node) => {
    if (node.type !== 'JSXAttribute' || node.value?.type !== 'Literal' || typeof node.value.value !== 'string')
      return
    if (node.name.type === 'JSXIdentifier' && node.name.name === 'innerHTML')
      return
    node.value.value = decodeHtmlEntities(node.value.value)
  })
}

const FRONTMATTER_RE = /^\s*---[ \t]*\r?\n/

export function parseTsx(filename: string, code: string): Program {
  const lang = /\.[cm]?ts$/i.test(filename) ? 'ts' : 'tsx'
  const result = parseSync(filename, code, { lang, sourceType: 'module' })
  if (result.errors.length > 0) {
    const frontmatter = FRONTMATTER_RE.exec(code)
    if (frontmatter !== null)
      throw frontmatterMistake(filename, frontmatter[0].indexOf('---'))
    const first = result.errors[0]!
    const label = first.labels?.[0]
    const offset = label?.start ?? 0
    const loc = formatLoc(filename, code, offset)
    const frame = formatCodeFrame(code, offset, label?.end)
    const header = formatDiagnostic(loc, `prunelle compiler: syntax error: ${first.message}`)
    throw new Error(frame ? `${header}\n${frame}` : header)
  }
  if (ENTITY_HINT_RE.test(code))
    decodeAttributeEntities(result.program)
  return result.program
}

function isAsyncFunction(node: Node | null | undefined): boolean {
  if (node === null || node === undefined)
    return false
  const inner = unwrapTsExpr(node)
  return (inner.type === 'FunctionDeclaration' || inner.type === 'FunctionExpression' || inner.type === 'ArrowFunctionExpression') && inner.async === true
}

// The variable an action() call is assigned to (`const save = action(...)`), to name it in an error.
function actionVariable(program: Program, call: CallExpression): string | undefined {
  let name: string | undefined
  walk(program, (node) => {
    if (node.type === 'VariableDeclarator' && node.init === call && node.id.type === 'Identifier')
      name = node.id.name
    return name === undefined ? undefined : false
  })
  return name
}

// The mode a `$hydrate` attribute names: its string, or `*` when an expression picks it at runtime.
function hydrateMode(value: Node | null | undefined): string {
  return staticStringValue(value?.type === 'JSXExpressionContainer' ? value.expression : value) ?? '*'
}

function isActionCall(node: Node, actionLocalName: string | undefined, serverNamespaces: ReadonlySet<string>): node is CallExpression {
  if (node.type !== 'CallExpression')
    return false
  const name = calleeName(node.callee)
  return (actionLocalName !== undefined && name === actionLocalName)
    || (name.endsWith('.action') && serverNamespaces.has(name.slice(0, -'.action'.length)))
}


/** What a module's imports declare, read before its body so import order never matters. */
interface ImportScan {
  imports: ImportInfo[]
  /** Prunelle's reactive primitives by local name, with the reason a use of one gives. */
  reactiveLocals: Map<string, string>
  stateCallees: Set<string>
  signalCallees: Set<string>
  effectCallees: Set<string>
  serverOnlyLocals: Map<string, string>
  prunelleNamespaces: Set<string>
  serverNamespaces: Set<string>
  actionLocalName: string | undefined
  usesRenderContext: boolean
}

function scanImports(program: Program, filename: string): ImportScan {
  const scan: ImportScan = { imports: [], reactiveLocals: new Map(), stateCallees: new Set(), signalCallees: new Set(), effectCallees: new Set(), serverOnlyLocals: new Map(), prunelleNamespaces: new Set(), serverNamespaces: new Set(), actionLocalName: undefined, usesRenderContext: false }
  for (const stmt of program.body) {
    if (stmt.type === 'ExportAllDeclaration' || (stmt.type === 'ExportNamedDeclaration' && stmt.source !== null))
      guarded(stmt.source!.start, () => assertNoKayImport(stmt.source!.value, filename))
    if (stmt.type !== 'ImportDeclaration')
      continue
    guarded(stmt.source.start, () => assertNoKayImport(stmt.source.value, filename))
    // Entire `import type { ... } from '...'` declarations have zero runtime effect.
    if (stmt.importKind === 'type')
      continue
    const source = stmt.source.value
    const specifiers: { local: string, imported: string }[] = []
    for (const spec of stmt.specifiers) {
      if (spec.type === 'ImportSpecifier') {
        const imported = spec.importKind === 'type' ? undefined : exportedName(spec.imported)
        if (imported === undefined)
          continue
        specifiers.push({ local: spec.local.name, imported })
        scanPrunelleImport(scan, source, imported, spec.local.name, filename, spec.start)
      }
      else if (spec.type === 'ImportDefaultSpecifier') {
        specifiers.push({ local: spec.local.name, imported: 'default' })
      }
      else {
        specifiers.push({ local: spec.local.name, imported: '*' })
        if (PRUNELLE_SOURCES.has(source))
          scan.prunelleNamespaces.add(spec.local.name)
        if (PRUNELLE_SERVER_SOURCES.has(source))
          scan.serverNamespaces.add(spec.local.name)
      }
    }
    scan.imports.push({ source, specifiers, start: stmt.start, end: stmt.end })
  }
  return scan
}

function scanPrunelleImport(scan: ImportScan, source: string, imported: string, local: string, filename: string, start: number): void {
  guarded(start, () => assertNoForeignImport(source, imported, filename))
  if (PRUNELLE_SOURCES.has(source)) {
    if (REACTIVE_IMPORTS.has(imported))
      scan.reactiveLocals.set(local, `uses ${imported}`)
    if (imported === 'island')
      guarded(start, () => { throw islandRemoved(filename, start) })
    if (STATE_PRIMITIVES.has(imported))
      scan.stateCallees.add(local)
    if (imported === 'signal' || imported === 'computed' || imported === 'resource' || imported === 'searchParam')
      scan.signalCallees.add(local)
    if (imported === 'persisted') {
      for (const method of ['local', 'session', 'cookie']) {
        scan.stateCallees.add(`${local}.${method}`)
        scan.signalCallees.add(`${local}.${method}`)
      }
    }
    if (imported === 'effect')
      scan.effectCallees.add(local)
    if (SERVER_ONLY_TAGS.has(imported))
      scan.serverOnlyLocals.set(local, imported)
  }
  if (PRUNELLE_SSR_SOURCES.has(source) && RENDER_CONTEXT_IMPORTS.has(imported))
    scan.usesRenderContext = true
  if (PRUNELLE_SERVER_SOURCES.has(source) && imported === 'action')
    scan.actionLocalName = local
}

/** A module's top-level declarations and exports. */
interface DeclarationScan {
  localInits: Map<string, Node>
  /** Each export by name, with the top-level binding it exports (`default` for an anonymous default export). */
  exportLocals: Map<string, string>
  asyncLocals: Set<string>
  defaultLocal: string | undefined
  hasAsyncDefault: boolean
  hasLoadExport: boolean
  hasPaths: boolean
  hasPrerender: boolean
  lang?: string | undefined
  noLayouts?: boolean | undefined
  prerenderFalse: boolean
  defaultHydrate: string | undefined
  exportedActions: string[]
  /** The action() calls prunelle gives a URL to: the initialisers of top-level `export const`s. */
  registeredActions: Set<Node>
  reexports: ReexportInfo[]
  exportedNames: string[]
}

function scanDeclarations(program: Program, filename: string, imports: ImportScan): DeclarationScan {
  const scan: DeclarationScan = { localInits: new Map(), exportLocals: new Map(), asyncLocals: new Set(), defaultLocal: undefined, hasAsyncDefault: false, hasLoadExport: false, hasPaths: false, hasPrerender: false, prerenderFalse: false, defaultHydrate: undefined, exportedActions: [], registeredActions: new Set(), reexports: [], exportedNames: [] }
  const collectInits = (decl: VariableDeclaration): void => {
    for (const d of decl.declarations) {
      if (d.id.type === 'Identifier' && d.init !== null)
        scan.localInits.set(d.id.name, d.init)
    }
  }
  // `import X from './x'; export default X` (or `export { X }`, or `export const Y = X`) re-exports './x', so islands and state behind it are followed like `export { default } from './x'`; a namespace import follows like `export * as X from './x'`.
  const reexportImported = (exported: string, local: string, start: number): void => {
    for (const imp of imports.imports) {
      const spec = imp.specifiers.find(s => s.local === local)
      if (spec !== undefined) {
        scan.reexports.push({ exported, local: spec.imported, source: imp.source, start })
        return
      }
    }
  }
  const addExport = (exported: string, local: string | undefined): void => {
    scan.exportedNames.push(exported)
    if (local !== undefined)
      scan.exportLocals.set(exported, local)
    if (exported === 'load')
      scan.hasLoadExport = true
    if (exported === 'paths')
      scan.hasPaths = true
  }
  for (const stmt of program.body) {
    if (stmt.type === 'VariableDeclaration')
      collectInits(stmt)
    else if (stmt.type === 'FunctionDeclaration' && stmt.async === true && stmt.id !== null)
      scan.asyncLocals.add(stmt.id.name)
    else if (stmt.type === 'ExportAllDeclaration' && stmt.exportKind !== 'type')
      scan.reexports.push({ exported: (stmt.exported === null ? undefined : exportedName(stmt.exported)) ?? '*', local: '*', source: stmt.source.value, start: stmt.start })
    else if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = unwrapTsExpr(stmt.declaration)
      const named = (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') ? decl.id?.name : undefined
      addExport('default', decl.type === 'Identifier' ? decl.name : named ?? 'default')
      if (isAsyncFunction(decl))
        scan.hasAsyncDefault = true
      else if (decl.type === 'Identifier') {
        scan.defaultLocal = decl.name
        reexportImported('default', decl.name, stmt.start)
      }
      else
        scan.localInits.set('default', decl)
    }
    else if (stmt.type === 'ExportNamedDeclaration' && stmt.exportKind !== 'type') {
      for (const spec of stmt.specifiers) {
        const exported = spec.exportKind === 'type' ? undefined : exportedName(spec.exported)
        const local = exportedName(spec.local)
        if (exported === undefined || local === undefined)
          continue
        addExport(exported, stmt.source === null ? local : undefined)
        if (stmt.source !== null)
          scan.reexports.push({ exported, local, source: stmt.source.value, start: stmt.start })
        else
          reexportImported(exported, local, stmt.start)
        if (stmt.source === null && exported === 'default')
          scan.defaultLocal = local
      }
      if (stmt.declaration !== null)
        scanExportedDeclaration(scan, stmt.declaration, filename, imports, collectInits, addExport, reexportImported)
    }
  }
  const hydrateLocal = scan.defaultHydrate === undefined ? scan.exportLocals.get('hydrate') : undefined
  if (hydrateLocal !== undefined)
    scan.defaultHydrate = checkExportHydrate(scan.localInits.get(hydrateLocal), filename)
  return scan
}

function scanExportedDeclaration(scan: DeclarationScan, decl: NonNullable<ExportNamedDeclaration['declaration']>, filename: string, imports: ImportScan, collectInits: (decl: VariableDeclaration) => void, addExport: (exported: string, local: string) => void, reexportImported: (exported: string, local: string, start: number) => void): void {
  if (decl.type === 'FunctionDeclaration' && decl.id !== null) {
    if (decl.async === true)
      scan.asyncLocals.add(decl.id.name)
    addExport(decl.id.name, decl.id.name)
  }
  else if (decl.type === 'ClassDeclaration' && decl.id !== null) {
    addExport(decl.id.name, decl.id.name)
  }
  else if (decl.type === 'VariableDeclaration') {
    collectInits(decl)
    for (const d of decl.declarations) {
      if (d.id.type !== 'Identifier')
        continue
      const name = d.id.name
      addExport(name, name)
      if (d.init?.type === 'Identifier')
        reexportImported(name, d.init.name, d.start)
      if (name === 'prerender' && d.init?.type === 'Literal') {
        if (d.init.value === true) scan.hasPrerender = true
        else if (d.init.value === false) scan.prerenderFalse = true
      }
      if (name === 'lang' && d.init?.type === 'Literal' && typeof d.init.value === 'string')
        scan.lang = d.init.value
      if (name === 'layouts' && d.init?.type === 'Literal' && d.init.value === false)
        scan.noLayouts = true
      if (name === 'hydrate' && d.init !== null)
        scan.defaultHydrate = checkExportHydrate(d.init, filename)
      if (d.init !== null && isActionCall(d.init, imports.actionLocalName, imports.serverNamespaces)) {
        scan.exportedActions.push(name)
        scan.registeredActions.add(d.init)
      }
    }
  }
}

/** What the walk over a module's body finds. */
interface BodyScan {
  hasJsx: boolean
  hasJsxSpread: boolean
  usesRenderContext: boolean
  /** Per component tag, the `$hydrate` modes of its uses (`''` for a use with none, which takes the island file's own mode). */
  hydrateUses: Map<string, Set<string>>
  hydrateModes: Set<string>
  jsxTags: Set<string>
  dynamicImports: { source: string, start: number }[]
  bindings: BindingFacts[]
  units: BindingUnit[]
}

const TS_EXPR_WRAPPERS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSInstantiationExpression'])

// Walks each top-level binding for JSX, mistakes, action() placement and what makes it run in the browser.
function scanBody(program: Program, filename: string, code: string, imports: ImportScan, decls: DeclarationScan, warnings: CompilerWarning[], loadCode: ReadonlySet<Node>): BodyScan {
  const units = bindingUnits(program)
  const body: BodyScan = { hasJsx: false, hasJsxSpread: false, usesRenderContext: imports.usesRenderContext, hydrateUses: new Map(), hydrateModes: new Set(), jsxTags: new Set(), dynamicImports: [], bindings: [], units }
  const tracked = new Set(units.flatMap(u => [u.name, ...u.aliases ?? []]))
  for (const imp of imports.imports) {
    for (const spec of imp.specifiers)
      tracked.add(spec.local)
  }
  const checkActions = imports.actionLocalName !== undefined || imports.serverNamespaces.size > 0
  const isEffect = (callee: string): boolean => imports.effectCallees.has(callee) || (callee.endsWith('.effect') && imports.prunelleNamespaces.has(callee.slice(0, -'.effect'.length)))
  const ref = (binding: BindingFacts, name: string, offset: number): void => {
    if (tracked.has(name) && !binding.refs.has(name))
      binding.refs.set(name, offset)
  }
  const addMember = (binding: BindingFacts, name: string, member: string): void => {
    if (!tracked.has(name))
      return
    const set = binding.memberRefs.get(name) ?? new Set<string>()
    set.add(member)
    binding.memberRefs.set(name, set)
  }
  const resolveTag = (tag: string): string | undefined => resolvePrunelleTag(tag, imports.imports)
  for (const unit of units) {
    const binding: BindingFacts = { name: unit.name, start: unit.node.start, end: unit.node.end, fact: undefined, refs: new Map(), valueRefs: new Map(), memberRefs: new Map(), tags: new Set(), serverOnlyTag: undefined }
    body.bindings.push(binding)
    const freeIds = new Map<number, string>()
    const memberObjStarts = new Set<number>()
    const isLoadUnit = loadCode.has(unit.node) || (unit.node.type === 'VariableDeclarator' && unit.node.init !== null && loadCode.has(unit.node.init))
    walkScoped(unit.node, {
      onIdentifier(id) {
        if (tracked.has(id.name)) {
          freeIds.set(id.start, id.name)
          if (!binding.refs.has(id.name))
            binding.refs.set(id.name, id.start)
          if (!binding.valueRefs.has(id.name))
            binding.valueRefs.set(id.name, id.start)
        }
        if (!isLoadUnit) {
          const reason = imports.reactiveLocals.get(id.name)
          if (reason !== undefined)
            binding.fact ??= { reason, offset: id.start }
        }
      },
    })
    let unitInits: ReadonlyMap<string, Node> | undefined
    walk(unit.node, (node): boolean | void => {
      if (node.type.startsWith('TS') && !TS_EXPR_WRAPPERS.has(node.type))
        return false
      if (isJsxNode(node))
        body.hasJsx = true
      if (node.type === 'JSXElement')
        checkMistakes(node, filename, code, warnings, resolveTag)
      else if (node.type === 'ExpressionStatement' || node.type === 'CallExpression')
        checkHabits(node, isEffect, filename)
      if (checkActions && isActionCall(node, imports.actionLocalName, imports.serverNamespaces) && !decls.registeredActions.has(node))
        guarded(node.start, () => { throw mistake('action() not declared as export const', filename, `write export const ${actionVariable(program, node) ?? 'name'} = ${imports.actionLocalName ?? 'action'}(...) at the top level, only those get a URL`) })
      if (node.type === 'ImportExpression' && !isLoadUnit) {
        const src = staticStringValue(node.source)
        if (src !== undefined)
          body.dynamicImports.push({ source: src, start: node.start })
      }
      else if (node.type === 'JSXOpeningElement') {
        scanOpeningElement(node, binding, body, imports, unitInits ??= collectUnitInits(unit.node, decls.localInits), filename)
        const tag = jsxTagName(node.name)
        if (isComponentTag(tag))
          ref(binding, tag.split('.')[0]!, node.start)
      }
      else if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && freeIds.has(node.object.start) && node.property.type === 'Identifier') {
        memberObjStarts.add(node.object.start)
        addMember(binding, node.object.name, node.property.name)
        scanPrunelleMember(node, binding, body, imports, filename, isLoadUnit)
      }
    })
    for (const [start, name] of freeIds) {
      if (!memberObjStarts.has(start))
        addMember(binding, name, '*')
    }
    body.bindings.push(...unit.aliases?.map(name => ({ ...binding, name })) ?? [])
  }
  return body
}

function scanOpeningElement(node: Extract<Node, { type: 'JSXOpeningElement' }>, binding: BindingFacts, body: BodyScan, imports: ImportScan, unitInits: ReadonlyMap<string, Node>, filename: string): void {
  const tag = jsxTagName(node.name)
  const isComponent = isComponentTag(tag)
  if (isComponent) {
    body.jsxTags.add(tag)
    binding.tags.add(tag)
    binding.serverOnlyTag ??= imports.serverOnlyLocals.get(tag)
    const [ns, member] = tag.split('.')
    if (member !== undefined && imports.prunelleNamespaces.has(ns!) && RENDER_CONTEXT_IMPORTS.has(member)) {
      body.usesRenderContext = true
      if (SERVER_ONLY_TAGS.has(member))
        binding.serverOnlyTag ??= member
    }
  }
  let useMode = ''
  for (const attr of node.attributes) {
    if (attr.type === 'JSXSpreadAttribute') {
      body.hasJsxSpread = true
      if (!isComponent && tag !== '') {
        const found = findSpreadInteractiveAttr(attr.argument, unitInits)
        if (found !== undefined)
          binding.fact ??= { reason: `uses ${found}`, offset: attr.start }
      }
      continue
    }
    if (attr.name.type !== 'JSXIdentifier')
      continue
    const attrName = attr.name.name
    if (isComponent && attrName === '$hydrate') {
      const mode = hydrateMode(attr.value)
      guarded(attr.start, () => checkHydrateMode(mode, `$hydrate="${mode}"`, filename))
      body.hydrateModes.add(mode)
      useMode = mode
    }
    // A handler or ref on a component tag is a prop for that component; only a DOM element binds it in the browser.
    if (!isComponent && tag !== '' && (EVENT_ATTR.test(attrName) || attrName === 'ref'))
      binding.fact ??= { reason: `uses ${attrName}`, offset: attr.start }
  }
  if (isComponent)
    body.hydrateUses.set(tag, (body.hydrateUses.get(tag) ?? new Set()).add(useMode))
}

// `prunelle.signal(...)`, `prunelle.Head` and the like, through a namespace import of prunelle.
function scanPrunelleMember(node: Extract<Node, { type: 'MemberExpression' }>, binding: BindingFacts, body: BodyScan, imports: ImportScan, filename: string, isLoadUnit = false): void {
  if (node.computed || node.object.type !== 'Identifier' || !imports.prunelleNamespaces.has(node.object.name) || node.property.type !== 'Identifier')
    return
  const member = node.property.name
  const callee = `${node.object.name}.${member}`
  if (member === 'island')
    guarded(node.start, () => { throw islandRemoved(filename, node.start) })
  if (!isLoadUnit && REACTIVE_IMPORTS.has(member))
    binding.fact ??= { reason: `calls ${callee}`, offset: node.start }
  if (STATE_PRIMITIVES.has(member))
    imports.stateCallees.add(callee)
  if (member === 'signal' || member === 'computed' || member === 'resource' || member === 'searchParam')
    imports.signalCallees.add(callee)
  if (RENDER_CONTEXT_IMPORTS.has(member))
    body.usesRenderContext = true
}

function containsStateInit(init: Node | undefined, callees: ReadonlySet<string>, containers: boolean): boolean {
  if (init === undefined)
    return false
  const inner = unwrapTsExpr(init)
  if (inner.type === 'CallExpression')
    return callees.has(calleeName(inner.callee))
  if (!containers)
    return false
  if (inner.type === 'ObjectExpression')
    return inner.properties.some(p => p.type === 'Property' && containsStateInit(p.value, callees, true))
  return inner.type === 'ArrayExpression' && inner.elements.some(el => el !== null && el.type !== 'SpreadElement' && containsStateInit(el, callees, true))
}

function stateExportsOf(decls: DeclarationScan, callees: ReadonlySet<string>, containers: boolean): string[] {
  return [...decls.exportLocals].filter(([, local]) => containsStateInit(decls.localInits.get(local), callees, containers)).map(([exported]) => exported)
}

export { getExprContext } from './expr-context'

export function analyzeModule(filename: string, code: string, program: Program = parseTsx(filename, code)): ModuleAnalysis {
  const imports = scanImports(program, filename)
  const decls = scanDeclarations(program, filename, imports)
  const warnings: CompilerWarning[] = []
  const loadNodes = loadDeclarations(program)
  const body = scanBody(program, filename, code, imports, decls, warnings, new Set(loadNodes))
  checkBareSignals(program, imports.signalCallees, filename)
  checkMissingImports(program, filename)
  const jsxNodes = body.hasJsx ? computeJsxNodes(program) : new WeakSet<Node>()
  checkReactiveCallbacks(program, code, jsxNodes, filename, warnings)
  if (body.hasJsx) {
    checkCompliance(program, filename, code, warnings, tag => resolvePrunelleTag(tag, imports.imports), jsxNodes)
    checkBrowserGlobals(program, code, filename, warnings, jsxNodes)
  }

  for (const [name, init] of decls.localInits) {
    if (isAsyncFunction(init))
      decls.asyncLocals.add(name)
  }
  const hasAsyncDefault = decls.hasAsyncDefault || (decls.defaultLocal !== undefined && decls.asyncLocals.has(decls.defaultLocal))
  const interactivity = resolveInteractivity(body.bindings, decls.exportLocals)
  if (body.hasJsx) {
    checkBodyPropsDestructure(program, code, interactivity.browserSpans, jsxNodes, filename, warnings)
    if (code.includes('.map('))
      checkKeyDefaults(program, code, filename, warnings, interactivity.browserSpans, imports.reactiveLocals.size > 0 || imports.prunelleNamespaces.size > 0)
    if (body.hasJsxSpread)
      checkStaticSpreadHandlers(body.units, decls.localInits, interactivity, filename, warnings)
  }
  const page = interactivity.exports.get('default')
  if (hasAsyncDefault && page?.interactive === true)
    guarded(page.offset ?? 0, () => { throw asyncInteractiveError(filename, page.reason, page.offset) })
  if (interactivity.serverOnly !== undefined)
    guarded(interactivity.serverOnly.offset, () => { throw serverOnlyTagError(filename, interactivity.serverOnly!) })

  const cacheExport = parseCacheExport(program)
  const hasLoadExport = decls.hasLoadExport || loadNodes.length > 0
  const defaultDataKeys = page?.interactive === true || hasLoadExport ? analyzeDefaultDataKeys(program, decls.defaultLocal, decls.localInits) : undefined
  if (page?.interactive === true && hasLoadExport && defaultDataKeys === undefined && !decls.exportedNames.includes('clientData'))
    warnings.push(wholeLoadShippedWarning(filename, decls.localInits.get(decls.defaultLocal ?? '')?.start ?? page.offset ?? 0))
  return {
    filename,
    program,
    warnings,
    ...interactivity,
    hasAsyncDefault,
    hasLoadExport,
    hasJsx: body.hasJsx,
    hasJsxSpread: body.hasJsxSpread,
    jsxNodes,
    hasPrerender: decls.hasPrerender,
    ...(decls.lang !== undefined ? { lang: decls.lang } : {}),
    ...(decls.noLayouts === true ? { noLayouts: true } : {}),
    prerenderFalse: decls.prerenderFalse,
    ...(cacheExport.spec !== undefined ? { cache: cacheExport.spec } : {}),
    hasPaths: decls.hasPaths,
    usesRenderContext: body.usesRenderContext,
    defaultHydrate: decls.defaultHydrate,
    hydrateUses: body.hydrateUses,
    hydrateModes: body.hydrateModes,
    jsxTags: body.jsxTags,
    asyncLocals: decls.hasAsyncDefault ? new Set([...decls.asyncLocals, decls.exportLocals.get('default') ?? 'default']) : decls.asyncLocals,
    stateExports: stateExportsOf(decls, imports.stateCallees, true),
    signalExports: stateExportsOf(decls, imports.signalCallees, false),
    defaultDataKeys,
    exportedActions: decls.exportedActions,
    imports: imports.imports,
    dynamicImports: body.dynamicImports,
    reexports: decls.reexports,
    exportedNames: decls.exportedNames,
    bindings: body.bindings,
    exportLocals: decls.exportLocals,
    nodeEnvReads: findNodeEnvReads(program, code),
  }
}

export type { OxcFunction }
