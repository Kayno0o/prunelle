// Static form validation for `prunelle check` and `prunelle build`:
// - Checks `<form action={fn}>` fields against the action's Standard Schema JSON Schema (unknown fields, missing required fields, `<select>` enum options)
// - Warns once per schema vendor lacking JSON Schema output
// - Warns on unguarded public form actions without `protect` / `rateLimit` / `_middleware.ts`

import type { JSXAttribute, JSXElement, Node, Program } from 'oxc-parser'
import type { ModuleGraph } from '../build/graph'
import type { ModuleAnalysis } from '../compiler/analyze'
import type { ComplianceConfig, FormWarningRule } from '../compiler/compliance'
import type { ServerAction } from '../server/action'
import { readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { isInNodeModules, isTsFile, relPosix } from '../build/files'
import { resolveExportTarget } from '../build/island-promote'
import { isInside } from '../build/is-inside'
import { resolvePrunelleSpecifier } from '../build/resolve'
import { walk } from '../compiler/ast'
import { isIgnoredAt, isRuleIgnored, parsePrunelleIgnores } from '../compiler/compliance'
import { calleeName, formatDiagnostic, formatLoc, isComponentTag, jsxTagName, resolvePrunelleTag, unwrapTsExpr } from '../compiler/shared'
import { staticLiteralOrTemplate, staticOptionText } from '../compiler/ssr-helpers'
import { closestName } from '../plugins/config'
import { isServerAction } from '../server/action'
import { FORM_TIMESTAMP_FIELD, honeypotFieldName, MAX_FORM_AGE_MS } from '../server/action-protect'
import { extractFormSchema, isRecord, lookupFieldConstraint } from '../server/form-schema'

export interface FormCheckInput {
  root: string
  routesDir: string
  routeFiles: readonly string[]
  graph: ModuleGraph
  /** Optional pre-read source map (falls back to `graph.source(file)`). */
  sources?: ReadonlyMap<string, string> | undefined
  /** `compliance.ignore` silences a form warning across the app. */
  compliance?: ComplianceConfig | undefined
}

/** Emits a form warning unless `compliance.ignore` or a `prunelle-ignore` comment at that place silences it; says whether it did. */
type WarnAt = (rule: FormWarningRule, file: string, offset: number, message: string) => boolean

export interface FormCheckResult {
  errors: string[]
  warnings: string[]
}

interface ActionRef { file: string, exportName: string }
interface SelectOptionInfo { value: string, file: string, offset: number }
interface CollectedField { name: string, tag: string, file: string, offset: number, options?: SelectOptionInfo[] | undefined }
interface CollectedForm { action: ActionRef, file: string, offset: number, fields: CollectedField[], hasOpaqueFields: boolean }
interface PropsScope { bindings: ReadonlyMap<string, string>, propsParam?: string | undefined, destructured: ReadonlyMap<string, string> }
interface ModuleActionResolver { resolveExpr(node: Node): ActionRef | undefined }

const PRUNELLE_SPECIFIER_RE = /^prunelle(?:\/|$)/
const EMPTY_MAP: ReadonlyMap<string, string> = new Map()
const EMPTY_PROPS_SCOPE: PropsScope = { bindings: EMPTY_MAP, destructured: EMPTY_MAP }
const UI_FORM_CONTROL_TAGS = new Set(['Checkbox', 'RadioGroup', 'Switch', 'Select'])
const NON_INPUT_UI_TAGS = new Set([
  'Button', 'Icon', 'Stack', 'Cluster', 'Notice', 'Badge', 'Card', 'CardHeader', 'CardBody', 'CardFooter',
  'Divider', 'Spinner', 'Field', 'Grid', 'Sidebar', 'Split', 'Accordion', 'AccordionItem', 'Popover', 'Progress',
  'Tabs', 'Dialog', 'ControlledDialog', 'Drawer', 'ControlledDrawer', 'Menu', 'DataTable', 'CommandPalette',
  'Toaster', 'Alert', 'Tooltip', 'Separator', 'Spacer', 'Box', 'Flex', 'Container', 'Heading', 'Text', 'Avatar',
  'Skeleton', 'Image', 'Picture', 'Link',
])

async function tryDirectImport(file: string, hash: string): Promise<Record<string, unknown> | undefined> {
  try { return await import(`${file}?pru-form=${hash}`) as Record<string, unknown> }
  catch { return undefined }
}

// An action module's exports, or why it would not import.
type LoadedModule = { mod: Record<string, unknown> } | { failure: string }

const messageOf = (error: unknown): string => error instanceof AggregateError && error.errors.length > 0
  ? error.errors.map(messageOf).join('; ')
  : error instanceof Error ? error.message : String(error)

async function loadActionModule(file: string, cache: Map<string, LoadedModule>): Promise<LoadedModule> {
  const cached = cache.get(file)
  if (cached !== undefined) return cached
  const loaded = await importActionModule(file)
  cache.set(file, loaded)
  return loaded
}

async function importActionModule(file: string): Promise<LoadedModule> {
  let hash = '0'
  try { hash = Bun.hash(readFileSync(file)).toString(36) }
  catch (error) { return { failure: messageOf(error) } }

  const direct = await tryDirectImport(file, hash)
  if (direct !== undefined) return { mod: direct }

  try {
    const built = await Bun.build({
      entrypoints: [file],
      target: 'bun',
      plugins: [{
        name: 'prunelle-form-check-resolve',
        setup(b) {
          b.onResolve({ filter: PRUNELLE_SPECIFIER_RE }, (args) => {
            const resolved = resolvePrunelleSpecifier(args.path)
            return resolved !== undefined ? { path: resolved, external: true } : undefined
          })
        },
      }],
    })
    const output = built.outputs[0]
    if (!built.success || output === undefined) return { failure: built.logs.map(log => log.message).join('; ') || 'it does not bundle' }
    const js = await output.text()
    return { mod: await import(`data:text/javascript;base64,${Buffer.from(js, 'utf8').toString('base64')}`) as Record<string, unknown> }
  }
  catch (error) { return { failure: messageOf(error) } }
}

function isExportedAction(graph: ModuleGraph, target: ActionRef): boolean {
  const analysis = graph.analyses.get(target.file)
  return analysis !== undefined && analysis.exportedActions.includes(target.exportName)
}

/** The declaring module of an export among the files the graph already analyzed. */
function safeExportTarget(graph: ModuleGraph, file: string, exportName: string): ActionRef {
  return resolveExportTarget(graph, f => graph.analyses.get(f), file, exportName) ?? { file, exportName }
}

function createActionResolver(file: string, analysis: ModuleAnalysis, graph: ModuleGraph): ModuleActionResolver {
  const directActions = new Map<string, ActionRef>()
  const namespaceImports = new Map<string, string>()
  const useActionVars = new Map<string, ActionRef>()
  const useActionCallees = new Set<string>()
  const prunelleNamespaces = new Set<string>()

  for (const name of analysis.exportedActions)
    directActions.set(name, { file, exportName: name })

  for (const imp of analysis.imports) {
    if (imp.source === 'prunelle') {
      for (const spec of imp.specifiers) {
        if (spec.imported === 'useAction') useActionCallees.add(spec.local)
        else if (spec.imported === '*') prunelleNamespaces.add(spec.local)
      }
      continue
    }
    const target = graph.resolve(file, imp.source)
    if (target === undefined || !isTsFile(target) || !graph.analyses.has(target)) continue
    for (const spec of imp.specifiers) {
      if (spec.imported === '*') { namespaceImports.set(spec.local, target); continue }
      const resolved = safeExportTarget(graph, target, spec.imported)
      if (isExportedAction(graph, resolved)) directActions.set(spec.local, resolved)
    }
  }

  const resolveBase = (node: Node): ActionRef | undefined => {
    const inner = unwrapTsExpr(node)
    if (inner.type === 'Identifier') return directActions.get(inner.name)
    if (inner.type === 'MemberExpression' && !inner.computed && inner.object.type === 'Identifier' && inner.property.type === 'Identifier') {
      if (inner.property.name === 'action' && useActionVars.has(inner.object.name))
        return useActionVars.get(inner.object.name)
      const nsFile = namespaceImports.get(inner.object.name)
      if (nsFile !== undefined) {
        const resolved = safeExportTarget(graph, nsFile, inner.property.name)
        if (isExportedAction(graph, resolved)) return resolved
      }
    }
    return undefined
  }

  const isUseActionCall = (node: Node): boolean => {
    if (node.type !== 'CallExpression') return false
    const name = calleeName(node.callee)
    return useActionCallees.has(name) || (name.endsWith('.useAction') && prunelleNamespaces.has(name.slice(0, -'.useAction'.length)))
  }

  walk(analysis.program, (node) => {
    if (node.type !== 'VariableDeclarator' || node.init === null) return
    const init = unwrapTsExpr(node.init)
    if (isUseActionCall(init) && init.type === 'CallExpression' && init.arguments.length >= 1) {
      const arg = init.arguments[0]
      const target = arg !== undefined && arg.type !== 'SpreadElement' ? resolveBase(arg) : undefined
      if (target === undefined) return
      if (node.id.type === 'Identifier') { useActionVars.set(node.id.name, target); return }
      if (node.id.type === 'ObjectPattern') {
        for (const prop of node.id.properties) {
          if (prop.type === 'Property' && !prop.computed && prop.key.type === 'Identifier' && prop.key.name === 'action' && prop.value.type === 'Identifier')
            directActions.set(prop.value.name, target)
        }
      }
      return
    }
    if (node.id.type === 'Identifier') {
      const ref = resolveBase(init)
      if (ref !== undefined) directActions.set(node.id.name, ref)
    }
  })

  return { resolveExpr: resolveBase }
}

function findAttr(attrs: readonly JSXElement['openingElement']['attributes'][number][], name: string): JSXAttribute | undefined {
  for (const attr of attrs)
    if (attr.type === 'JSXAttribute' && jsxTagName(attr.name).toLowerCase() === name) return attr
  return undefined
}

function extractPropsScope(fnNode: Node, bindings: ReadonlyMap<string, string>): PropsScope {
  if (bindings.size === 0) return EMPTY_PROPS_SCOPE
  const inner = unwrapTsExpr(fnNode)
  if (inner.type !== 'FunctionDeclaration' && inner.type !== 'FunctionExpression' && inner.type !== 'ArrowFunctionExpression')
    return EMPTY_PROPS_SCOPE
  const rawFirst = inner.params[0]
  if (rawFirst === undefined) return EMPTY_PROPS_SCOPE
  const first = rawFirst.type === 'AssignmentPattern' ? rawFirst.left : rawFirst
  if (first.type === 'Identifier') return { bindings, propsParam: first.name, destructured: EMPTY_MAP }
  if (first.type !== 'ObjectPattern') return EMPTY_PROPS_SCOPE
  const destructured = new Map<string, string>()
  for (const prop of first.properties) {
    if (prop.type !== 'Property' || prop.computed) continue
    const key = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' && typeof prop.key.value === 'string' ? prop.key.value : undefined
    const val = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
    if (key !== undefined && val.type === 'Identifier') destructured.set(val.name, key)
  }
  return { bindings, destructured }
}

function resolveStaticStringAttr(attr: JSXAttribute | undefined, props: PropsScope): { known: true, value: string } | { known: false } {
  if (attr === undefined || attr.value === null) return { known: false }
  if (attr.value.type === 'Literal' && typeof attr.value.value === 'string') return { known: true, value: attr.value.value }
  if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const expr = unwrapTsExpr(attr.value.expression)
    const lit = staticLiteralOrTemplate(expr)
    if (lit.ok && typeof lit.value === 'string') return { known: true, value: lit.value }
    if (expr.type === 'Identifier') {
      const propKey = props.destructured.get(expr.name)
      if (propKey !== undefined && props.bindings.has(propKey)) return { known: true, value: props.bindings.get(propKey)! }
    }
    if (expr.type === 'MemberExpression' && !expr.computed && expr.object.type === 'Identifier' && props.propsParam !== undefined && expr.object.name === props.propsParam && expr.property.type === 'Identifier' && props.bindings.has(expr.property.name))
      return { known: true, value: props.bindings.get(expr.property.name)! }
  }
  return { known: false }
}

function isKnownNonInputExternal(tag: string, attrs: readonly JSXElement['openingElement']['attributes'][number][], analysis: ModuleAnalysis): boolean {
  const hasNameAttr = findAttr(attrs, 'name') !== undefined
  const dotIdx = tag.indexOf('.')
  for (const imp of analysis.imports) {
    if (imp.source.startsWith('.') || imp.source.startsWith('/')) continue
    for (const spec of imp.specifiers) {
      let importedName: string | undefined
      if (dotIdx === -1 && spec.local === tag && spec.imported !== '*')
        importedName = spec.imported === 'default' ? tag : spec.imported
      else if (dotIdx !== -1 && spec.imported === '*' && spec.local === tag.slice(0, dotIdx))
        importedName = tag.slice(dotIdx + 1)
      if (importedName === undefined) continue
      if (imp.source === '@prunellejs/icons' || imp.source.startsWith('@prunellejs/icons/') || imp.source === '@prunellejs/images' || imp.source.startsWith('@prunellejs/images/'))
        return true
      if (imp.source === '@prunellejs/ui' || imp.source.startsWith('@prunellejs/ui/'))
        return !UI_FORM_CONTROL_TAGS.has(importedName) && (importedName !== 'Button' || !hasNameAttr)
      return (NON_INPUT_UI_TAGS.has(importedName) || NON_INPUT_UI_TAGS.has(tag)) && (importedName !== 'Button' || !hasNameAttr)
    }
  }
  return false
}

function findLocalComponentNode(program: Program, localName: string): Node | undefined {
  for (const stmt of program.body) {
    if (stmt.type === 'ExportDefaultDeclaration' && localName === 'default')
      return unwrapTsExpr(stmt.declaration)
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (decl?.type === 'FunctionDeclaration' && decl.id?.name === localName) return decl
    if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations)
        if (d.id.type === 'Identifier' && d.id.name === localName && d.init !== null) return unwrapTsExpr(d.init)
    }
  }
  return undefined
}

function resolveComponentTarget(
  tag: string,
  file: string,
  analysis: ModuleAnalysis,
  graph: ModuleGraph,
): { file: string, node: Node, key: string } | undefined {
  const local = findLocalComponentNode(analysis.program, tag)
  if (local !== undefined) return { file, node: local, key: `${file}\0${tag}` }

  const dotIdx = tag.indexOf('.')
  for (const imp of analysis.imports) {
    const targetFile = graph.resolve(file, imp.source)
    if (targetFile === undefined || !isTsFile(targetFile) || !graph.analyses.has(targetFile)) continue
    for (const spec of imp.specifiers) {
      const exported = dotIdx === -1 && spec.local === tag && spec.imported !== '*'
        ? spec.imported
        : dotIdx !== -1 && spec.imported === '*' && spec.local === tag.slice(0, dotIdx)
          ? tag.slice(dotIdx + 1)
          : undefined
      if (exported === undefined) continue
      const resolved = graph.exportTarget(targetFile, exported)
      const targetAnalysis = graph.analyses.get(resolved.file)
      if (targetAnalysis === undefined) continue
      const localName = targetAnalysis.exportLocals.get(resolved.exportName) ?? resolved.exportName
      const fnNode = findLocalComponentNode(targetAnalysis.program, localName)
      if (fnNode !== undefined) return { file: resolved.file, node: fnNode, key: `${resolved.file}\0${localName}` }
    }
  }
  return undefined
}

function collectSelectOptions(selectEl: JSXElement, file: string): SelectOptionInfo[] {
  const options: SelectOptionInfo[] = []
  walk(selectEl.children, (node) => {
    if (node.type !== 'JSXElement') return undefined
    const tag = jsxTagName(node.openingElement.name)
    if (tag === 'select') return false
    if (tag !== 'option') return undefined
    const valueAttr = findAttr(node.openingElement.attributes, 'value')
    if (valueAttr !== undefined) {
      if (valueAttr.value?.type === 'Literal' && typeof valueAttr.value.value === 'string') {
        options.push({ value: valueAttr.value.value, file, offset: valueAttr.start })
      }
      else if (valueAttr.value?.type === 'JSXExpressionContainer' && valueAttr.value.expression.type !== 'JSXEmptyExpression') {
        const lit = staticLiteralOrTemplate(valueAttr.value.expression)
        if (lit.ok && (typeof lit.value === 'string' || typeof lit.value === 'number'))
          options.push({ value: String(lit.value), file, offset: valueAttr.start })
      }
      return false
    }
    const text = staticOptionText(node.children)
    if (text !== undefined) options.push({ value: text, file, offset: node.start })
    return false
  })
  return options
}

function controlFormMatch(
  attrs: readonly JSXElement['openingElement']['attributes'][number][],
  propsScope: PropsScope,
  formId: string | undefined,
  hasDynamicId: boolean,
  externalOnly: boolean,
): 'match' | 'skip' | 'opaque' {
  const formAttr = findAttr(attrs, 'form')
  if (formAttr === undefined) return externalOnly ? 'skip' : 'match'
  const target = resolveStaticStringAttr(formAttr, propsScope)
  if (!target.known) return 'opaque'
  if (formId !== undefined && target.value === formId) return 'match'
  return hasDynamicId ? 'opaque' : 'skip'
}

function recordControlField(node: JSXElement, tag: string, file: string, propsScope: PropsScope, fields: CollectedField[]): boolean {
  const attrs = node.openingElement.attributes
  const nameAttr = findAttr(attrs, 'name')
  const hasSpread = attrs.some(a => a.type === 'JSXSpreadAttribute')
  if (tag === 'button') {
    if (nameAttr === undefined) return false
    const typeVal = resolveStaticStringAttr(findAttr(attrs, 'type'), propsScope)
    if (typeVal.known && (typeVal.value.toLowerCase() === 'button' || typeVal.value.toLowerCase() === 'reset')) return false
  }
  if (nameAttr === undefined) return hasSpread && tag !== 'button'
  const resolvedName = resolveStaticStringAttr(nameAttr, propsScope)
  if (!resolvedName.known) return true
  if (resolvedName.value !== '') {
    fields.push({
      name: resolvedName.value,
      tag,
      file,
      offset: nameAttr.start,
      ...(tag === 'select' ? { options: collectSelectOptions(node, file) } : {}),
    })
  }
  return false
}

function containsJsx(node: Node): boolean {
  let found = false
  walk(node, (n) => {
    if (n.type === 'JSXElement' || n.type === 'JSXFragment') found = true
    return found ? false : undefined
  })
  return found
}

/** A child like `{props.children}`, `{fields}` or `{renderFields()}`: the check cannot see which controls it renders. */
function hasOpaqueChild(children: readonly Node[]): boolean {
  return children.some((child) => {
    if (child.type !== 'JSXExpressionContainer' || child.expression.type === 'JSXEmptyExpression') return false
    const expr = unwrapTsExpr(child.expression)
    return (expr.type === 'Identifier' || expr.type === 'MemberExpression' || expr.type === 'CallExpression') && !containsJsx(expr)
  })
}

function collectFormFields(formNode: JSXElement, enclosingRoot: Node, rootFile: string, graph: ModuleGraph): { fields: CollectedField[], hasOpaqueFields: boolean } {
  const fields: CollectedField[] = []
  let hasOpaqueFields = false
  const formAttrs = formNode.openingElement.attributes
  const idAttr = findAttr(formAttrs, 'id')
  const idVal = resolveStaticStringAttr(idAttr, EMPTY_PROPS_SCOPE)
  const formId = idVal.known && idVal.value !== '' ? idVal.value : undefined
  const hasDynamicId = (idAttr !== undefined && !idVal.known) || (idAttr === undefined && formAttrs.some(a => a.type === 'JSXSpreadAttribute'))

  const visitTree = (target: Node | readonly Node[], file: string, propsScope: PropsScope, visited: ReadonlySet<string>, externalOnly: boolean): void => {
    const analysis = graph.analyses.get(file)
    if (analysis === undefined) return

    if (!externalOnly && Array.isArray(target) && hasOpaqueChild(target)) hasOpaqueFields = true

    walk(target, (node) => {
      if (node.type === 'JSXFragment') {
        if (!externalOnly && hasOpaqueChild(node.children)) hasOpaqueFields = true
        return undefined
      }
      if (node.type !== 'JSXElement') return undefined
      if (node === formNode) return false
      const tag = jsxTagName(node.openingElement.name)
      if (!externalOnly && tag === 'form') return false
      if (!externalOnly && tag !== 'select' && hasOpaqueChild(node.children)) hasOpaqueFields = true

      if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button') {
        const match = controlFormMatch(node.openingElement.attributes, propsScope, formId, hasDynamicId, externalOnly)
        if (match === 'opaque') hasOpaqueFields = true
        else if (match === 'match' && recordControlField(node, tag, file, propsScope, fields)) hasOpaqueFields = true
        return tag === 'select' ? false : undefined
      }

      if (isComponentTag(tag)) {
        if (node.children.length > 0) visitTree(node.children, file, propsScope, visited, externalOnly)
        if (resolvePrunelleTag(tag, analysis.imports) !== undefined) return false
        const resolved = resolveComponentTarget(tag, file, analysis, graph)
        if (resolved === undefined) {
          if (!externalOnly && !isKnownNonInputExternal(tag, node.openingElement.attributes, analysis)) hasOpaqueFields = true
          return false
        }
        if (visited.has(resolved.key)) return false
        const nextBindings = new Map<string, string>()
        for (const attr of node.openingElement.attributes) {
          if (attr.type !== 'JSXAttribute') continue
          const val = resolveStaticStringAttr(attr, propsScope)
          if (val.known) nextBindings.set(jsxTagName(attr.name), val.value)
        }
        const nextVisited = new Set(visited)
        nextVisited.add(resolved.key)
        visitTree(resolved.node, resolved.file, extractPropsScope(resolved.node, nextBindings), nextVisited, externalOnly)
        return false
      }

      return undefined
    })
  }

  visitTree(formNode.children, rootFile, EMPTY_PROPS_SCOPE, new Set(), false)
  if (formId !== undefined || hasDynamicId)
    visitTree(enclosingRoot, rootFile, EMPTY_PROPS_SCOPE, new Set(), true)
  return { fields, hasOpaqueFields }
}

function collectModuleForms(file: string, analysis: ModuleAnalysis, graph: ModuleGraph): CollectedForm[] {
  const resolver = createActionResolver(file, analysis, graph)
  const forms: CollectedForm[] = []

  walk(analysis.program, (node) => {
    if (node.type !== 'JSXElement' || jsxTagName(node.openingElement.name) !== 'form') return undefined
    const actionAttr = findAttr(node.openingElement.attributes, 'action')
    if (actionAttr?.value?.type !== 'JSXExpressionContainer' || actionAttr.value.expression.type === 'JSXEmptyExpression') return undefined
    const actionRef = resolver.resolveExpr(actionAttr.value.expression)
    if (actionRef === undefined) return undefined
    const enclosingRoot = analysis.program.body.find(stmt => node.start >= stmt.start && node.end <= stmt.end) ?? analysis.program
    const { fields, hasOpaqueFields } = collectFormFields(node, enclosingRoot, file, graph)
    forms.push({ action: actionRef, file, offset: node.start, fields, hasOpaqueFields })
    return undefined
  })

  return forms
}

function buildMiddlewareLookup(routesDir: string, routeFiles: readonly string[], graph: ModuleGraph) {
  const middlewareDirs = new Set<string>()
  const layoutByDir = new Map<string, string>()
  const pageRouteSet = new Set<string>()
  for (const file of routeFiles) {
    const base = basename(file)
    if (base === '_middleware.ts' || base === '_middleware.tsx') middlewareDirs.add(dirname(file))
    else if (base === '_layout.tsx') layoutByDir.set(dirname(file), file)
    else if (!base.startsWith('_') && graph.analyses.get(file)?.exportedNames.includes('default')) pageRouteSet.add(file)
  }

  const walkAncestorDirs = (file: string, onDir: (dir: string) => boolean | void): boolean => {
    if (!isInside(routesDir, file)) return false
    let dir = dirname(file)
    while (true) {
      if (onDir(dir) === true) return true
      if (dir === routesDir) return false
      const parent = dirname(dir)
      if (parent === dir || !isInside(routesDir, parent, { orSame: true })) return false
      dir = parent
    }
  }

  const hasAncestorMiddleware = (file: string): boolean => walkAncestorDirs(file, dir => middlewareDirs.has(dir))

  const importers = new Map<string, Set<string>>()
  const addImporter = (dep: string, owner: string): void => {
    let set = importers.get(dep)
    if (set === undefined) { set = new Set(); importers.set(dep, set) }
    set.add(owner)
  }
  for (const file of graph.analyses.keys())
    for (const dep of graph.localDeps(file)) addImporter(dep, file)
  for (const page of pageRouteSet) {
    walkAncestorDirs(page, (dir) => {
      const layout = layoutByDir.get(dir)
      if (layout !== undefined) addImporter(layout, page)
    })
  }

  // Every page that renders `file`, through imports and through the layouts above it.
  const pagesRendering = (file: string): string[] => {
    const seen = new Set<string>([file])
    const queue = [file]
    for (let i = 0; i < queue.length; i++) {
      for (const parent of importers.get(queue[i]!) ?? [])
        if (!seen.has(parent)) { seen.add(parent); queue.push(parent) }
    }
    return queue.filter(cur => pageRouteSet.has(cur))
  }

  return { hasAncestorMiddleware, pagesRendering }
}

function compilePattern(source: string): RegExp | undefined {
  try {
    return new RegExp(source, 'u')
  }
  catch {
    try {
      return new RegExp(source)
    }
    catch {
      return undefined
    }
  }
}

/** The `patternProperties` keys of a schema as regexes: a field name one matches is a key the schema accepts. */
function fieldPatterns(patternProperties: unknown): RegExp[] {
  if (!isRecord(patternProperties))
    return []
  return Object.keys(patternProperties).flatMap((source) => {
    const pattern = compilePattern(source)
    return pattern === undefined ? [] : [pattern]
  })
}

function checkFormAgainstAction(
  form: CollectedForm,
  act: ServerAction<unknown, unknown>,
  locAt: (file: string, offset: number) => string,
  warnedVendors: Set<string>,
  errors: string[],
  warn: WarnAt,
): void {
  const { exportName } = form.action
  if (act.schema === undefined) return

  const extracted = extractFormSchema(act.schema)
  if (!extracted.ok) {
    if (!warnedVendors.has(extracted.vendor) && warn('form/schema-unsupported', form.file, form.offset, `Action "${exportName}" uses a "${extracted.vendor}" schema that has no JSON Schema output; form field checks skipped, and an error puts no field back in the form unless the action lists them in flashFields.`))
      warnedVendors.add(extracted.vendor)
    return
  }

  const hpField = honeypotFieldName(act.protect)
  const knownFields = [...extracted.fields.keys()]
  const extra = extracted.jsonSchema.additionalProperties
  const checkUnknown = extra !== true && !isRecord(extra) && (extracted.fields.size > 0 || extra === false)
  const patterns = fieldPatterns(extracted.jsonSchema.patternProperties)
  const sentFields = new Set<string>()

  for (const field of form.fields) {
    if (field.name === FORM_TIMESTAMP_FIELD || (hpField !== undefined && field.name === hpField)) continue
    const normalized = field.name.endsWith('[]') ? field.name.slice(0, -2) : field.name
    sentFields.add(field.name)
    sentFields.add(normalized)

    const constraint = lookupFieldConstraint(extracted.fields, field.name)
    if (constraint === undefined && checkUnknown && !patterns.some(re => re.test(normalized))) {
      const near = closestName(normalized, knownFields)
      const hint = near !== undefined ? `did you mean "${near}"?` : knownFields.length > 0 ? `known fields: ${knownFields.join(', ')}.` : 'the schema accepts no fields.'
      errors.push(formatDiagnostic(locAt(field.file, field.offset), `[form/unknown-field] Form field "${field.name}" does not exist on action "${exportName}"'s schema: ${hint}`, 'error'))
      continue
    }

    if (field.options !== undefined && constraint?.enumValues !== undefined && constraint.enumValues.length > 0) {
      const allowed = new Set(constraint.enumValues)
      for (const opt of field.options) {
        if (opt.value === '' || allowed.has(opt.value)) continue
        warn('form/invalid-option', opt.file, opt.offset, `<option value="${opt.value}"> on <select name="${field.name}"> is not allowed by action "${exportName}"'s schema (allowed: ${constraint.enumValues.join(', ')}).`)
      }
    }
  }

  if (!form.hasOpaqueFields) {
    const sentList = [...sentFields]
    for (const reqField of extracted.required) {
      if (sentFields.has(reqField)) continue
      const near = closestName(reqField, sentList)
      const hint = near !== undefined ? ` (found "${near}")` : ''
      errors.push(formatDiagnostic(locAt(form.file, form.offset), `[form/missing-field] Form bound to action "${exportName}" never sends required schema field "${reqField}"${hint}.`, 'error'))
    }
  }
}

/** A `protect.minTime` form on a prerendered or cached page: its signed `_pru_ts` is rendered once and handed to every visitor. */
function frozenTimestampErrors(form: CollectedForm, pages: readonly string[], graph: ModuleGraph, loc: string, relOf: (file: string) => string): string[] {
  const errors: string[] = []
  for (const page of pages) {
    const analysis = graph.analyses.get(page)
    const frozenBy = analysis?.hasPrerender === true ? 'prerender = true' : analysis?.cache !== undefined ? 'cache' : undefined
    if (frozenBy === undefined) continue
    errors.push(formatDiagnostic(loc, `[action/min-time-frozen] Form bound to action "${form.action.exportName}" uses protect.minTime on ${relOf(page)}, which exports ${frozenBy}: its signed timestamp is rendered once for every visitor, so bots pass minTime at once and every submit is refused ${MAX_FORM_AGE_MS / 3_600_000} h after the render. Remove ${frozenBy === 'cache' ? 'the cache export' : 'prerender = true'} from ${relOf(page)}, or drop minTime and keep honeypot and rateLimit.`, 'error'))
  }
  return errors
}

/** Checks every `<form action={fn}>` across the app against its action's schema and public protection config. */
export async function checkAppForms(input: FormCheckInput): Promise<FormCheckResult> {
  const { root, routesDir, routeFiles, graph, sources } = input
  const errors: string[] = []
  const warnings: string[] = []
  const moduleCache = new Map<string, LoadedModule>()
  const unimportable = new Set<string>()
  const warnedVendors = new Set<string>()
  const { hasAncestorMiddleware, pagesRendering } = buildMiddlewareLookup(routesDir, routeFiles, graph)

  const sourceOf = (file: string): string => sources?.get(file) ?? graph.source(file)
  const locAt = (targetFile: string, offset: number): string => formatLoc(relPosix(root, targetFile), sourceOf(targetFile), offset)
  const ignoresByFile = new Map<string, ReturnType<typeof parsePrunelleIgnores>>()
  const warn: WarnAt = (rule, file, offset, message) => {
    if (isRuleIgnored(rule, input.compliance)) return false
    let ignores = ignoresByFile.get(file)
    if (ignores === undefined) { ignores = parsePrunelleIgnores(sourceOf(file)); ignoresByFile.set(file, ignores) }
    if (isIgnoredAt(ignores, rule, offset)) return false
    warnings.push(formatDiagnostic(locAt(file, offset), `[${rule}] ${message}`, 'warning'))
    return true
  }

  for (const [file, analysis] of graph.analyses) {
    if (isInNodeModules(file) || !file.endsWith('.tsx') || !analysis.hasJsx) continue
    const forms = collectModuleForms(file, analysis, graph)
    if (forms.length === 0) continue

    const pages = pagesRendering(file)
    const publicPage = pages.some(page => !hasAncestorMiddleware(page))
    for (const form of forms) {
      const loaded = await loadActionModule(form.action.file, moduleCache)
      if ('failure' in loaded) {
        if (!unimportable.has(form.action.file) && warn('form/unchecked', form.file, form.offset, `${relPosix(root, form.action.file)} fails to import (${loaded.failure}), so prunelle check cannot read its actions: the forms posting to them go unchecked for their fields and protection. Move what fails into the action's handler, or make it import without the running app.`))
          unimportable.add(form.action.file)
        continue
      }
      const act = loaded.mod[form.action.exportName]
      if (!isServerAction(act)) continue

      checkFormAgainstAction(form, act, locAt, warnedVendors, errors, warn)
      if (act.protect?.minTime !== undefined)
        errors.push(...frozenTimestampErrors(form, pages, graph, locAt(form.file, form.offset), page => relPosix(root, page)))

      if (publicPage && !hasAncestorMiddleware(form.action.file) && act.protect === undefined && act.rateLimit === undefined)
        warn('action/unguarded-public-form', form.file, form.offset, `Public form action "${form.action.exportName}" has no protection: add { protect: { rateLimit, honeypot, minTime } } to action(), guard it with _middleware.ts, or write // prunelle-ignore action/unguarded-public-form above the form when it needs none.`)
    }
  }

  return { errors, warnings }
}
