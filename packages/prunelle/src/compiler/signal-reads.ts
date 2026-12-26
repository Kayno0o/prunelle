// Refuses a local signal(), computed(), resource(), or signal-valued field read without `.value`, in JSX or in plain code, following each name through its scopes.

import type { Node, Program } from 'oxc-parser'
import { visitorKeys } from 'oxc-parser'
import { walk } from './ast'
import { guarded, mistake } from './mistakes'
import { calleeName, EVENT_ATTR, isComponentTag, jsxTagName, unwrapTsExpr } from './shared'

export const RESOURCE_SIGNAL_FIELDS: ReadonlySet<string> = new Set(['loading', 'error'])
export const USE_ACTION_SIGNAL_FIELDS: ReadonlySet<string> = new Set(['pending', 'error', 'fieldErrors', 'data', 'progress'])
export const USE_LIVE_SIGNAL_FIELDS: ReadonlySet<string> = new Set(['status', 'last', 'error'])
export const USE_NAVIGATION_SIGNAL_FIELDS: ReadonlySet<string> = new Set(['url', 'pathname', 'search', 'hash', 'params', 'navigating', 'to'])

const PRUNELLE_SIGNAL_SOURCES = new Set(['prunelle', 'prunelle/reactivity'])
const SIGNAL_TYPE_NAMES = new Set(['Signal', 'ReadonlySignal', 'Resource'])
const EQUALITY_OPS = new Set(['===', '!==', '==', '!='])
const PRIMITIVE_COERCE_CALLEES = new Set([
  'String', 'Number', 'Boolean', 'BigInt', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'encodeURIComponent', 'decodeURIComponent', 'Number.isNaN', 'Number.isFinite', 'Number.parseInt', 'Number.parseFloat',
])

const CLIENT_FIELD_HOOKS: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>> = new Map([
  ['@prunellejs/live/client', new Map([['useLive', USE_LIVE_SIGNAL_FIELDS]])],
  ['@prunellejs/spa/client', new Map([['useNavigation', USE_NAVIGATION_SIGNAL_FIELDS]])],
])

export interface ReactiveImportCallees {
  signalCallees: Set<string>
  signalFieldCallees: Map<string, ReadonlySet<string>>
  storeCallees: Set<string>
}

const EMPTY_FIELD_MAP: ReadonlyMap<string, ReadonlySet<string>> = new Map()

/** Collects local callee names (direct, aliased, and namespace) for prunelle signals, stores, and hooks returning signal-valued fields. */
export function collectReactiveImportCallees(program: Program): ReactiveImportCallees {
  const signalCallees = new Set<string>()
  const signalFieldCallees = new Map<string, ReadonlySet<string>>()
  const storeCallees = new Set<string>()
  for (const stmt of program.body) {
    if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type')
      continue
    const src = stmt.source.value
    const isPrunelle = PRUNELLE_SIGNAL_SOURCES.has(src)
    const clientHooks = CLIENT_FIELD_HOOKS.get(src)
    if (!isPrunelle && clientHooks === undefined)
      continue
    for (const spec of stmt.specifiers) {
      if (spec.type === 'ImportSpecifier') {
        if (spec.importKind === 'type')
          continue
        const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
        const local = spec.local.name
        if (isPrunelle) {
          if (imported === 'signal' || imported === 'computed' || imported === 'resource' || imported === 'searchParam')
            signalCallees.add(local)
          if (imported === 'resource')
            signalFieldCallees.set(local, RESOURCE_SIGNAL_FIELDS)
          else if (imported === 'useAction')
            signalFieldCallees.set(local, USE_ACTION_SIGNAL_FIELDS)
          else if (imported === 'store')
            storeCallees.add(local)
        }
        else {
          const fields = clientHooks?.get(imported)
          if (fields !== undefined)
            signalFieldCallees.set(local, fields)
        }
      }
      else if (spec.type === 'ImportNamespaceSpecifier') {
        const ns = spec.local.name
        if (isPrunelle) {
          signalCallees.add(`${ns}.signal`)
          signalCallees.add(`${ns}.computed`)
          signalCallees.add(`${ns}.resource`)
          signalCallees.add(`${ns}.searchParam`)
          signalFieldCallees.set(`${ns}.resource`, RESOURCE_SIGNAL_FIELDS)
          signalFieldCallees.set(`${ns}.useAction`, USE_ACTION_SIGNAL_FIELDS)
          storeCallees.add(`${ns}.store`)
        }
        else if (clientHooks !== undefined) {
          for (const [hook, fields] of clientHooks)
            signalFieldCallees.set(`${ns}.${hook}`, fields)
        }
      }
    }
  }
  return { signalCallees, signalFieldCallees, storeCallees }
}

interface SignalTypeInfo {
  optional: boolean
  isResource: boolean
}

type PropSignalMap = Map<string, SignalTypeInfo>

function signalTypeOf(tsNode: Node | null | undefined): SignalTypeInfo | undefined {
  if (tsNode === null || tsNode === undefined)
    return undefined
  if (tsNode.type === 'TSParenthesizedType')
    return signalTypeOf(tsNode.typeAnnotation)
  if (tsNode.type === 'TSTypeReference' && tsNode.typeName.type === 'Identifier' && SIGNAL_TYPE_NAMES.has(tsNode.typeName.name))
    return { optional: false, isResource: tsNode.typeName.name === 'Resource' }
  if (tsNode.type === 'TSUnionType') {
    let found: SignalTypeInfo | undefined
    let hasNullish = false
    for (const part of tsNode.types) {
      if (part.type === 'TSUndefinedKeyword' || part.type === 'TSNullKeyword') {
        hasNullish = true
        continue
      }
      const sig = signalTypeOf(part)
      if (sig === undefined)
        return undefined
      found = sig
    }
    return found === undefined ? undefined : { optional: found.optional || hasNullish, isResource: found.isResource }
  }
  return undefined
}

function collectObjectSignalProps(members: readonly Node[]): PropSignalMap {
  const out: PropSignalMap = new Map()
  for (const m of members) {
    if (m.type !== 'TSPropertySignature' || m.computed || m.typeAnnotation === null || m.typeAnnotation === undefined)
      continue
    const key = m.key.type === 'Identifier' ? m.key.name : m.key.type === 'Literal' ? String(m.key.value) : undefined
    if (key === undefined)
      continue
    const info = signalTypeOf(m.typeAnnotation.typeAnnotation)
    if (info !== undefined)
      out.set(key, { optional: info.optional || m.optional === true, isResource: info.isResource })
  }
  return out
}

function collectLocalSignalPropTypes(program: Program): Map<string, PropSignalMap> {
  const types = new Map<string, PropSignalMap>()
  for (const stmt of program.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (decl?.type === 'TSInterfaceDeclaration') {
      const props = collectObjectSignalProps(decl.body.body)
      if (props.size > 0)
        types.set(decl.id.name, props)
    }
    else if (decl?.type === 'TSTypeAliasDeclaration' && decl.typeAnnotation.type === 'TSTypeLiteral') {
      const props = collectObjectSignalProps(decl.typeAnnotation.members)
      if (props.size > 0)
        types.set(decl.id.name, props)
    }
  }
  return types
}

function signalPropsForType(tsNode: Node | null | undefined, localTypes: ReadonlyMap<string, PropSignalMap>): PropSignalMap | undefined {
  if (tsNode === null || tsNode === undefined)
    return undefined
  if (tsNode.type === 'TSTypeLiteral') {
    const props = collectObjectSignalProps(tsNode.members)
    return props.size > 0 ? props : undefined
  }
  if (tsNode.type === 'TSTypeReference' && tsNode.typeName.type === 'Identifier')
    return localTypes.get(tsNode.typeName.name)
  return undefined
}

const SIGNAL_TYPE_HINT_RE = /\b(?:Signal|ReadonlySignal|Computed|Resource|SearchParam)\b/

function hasSignalTypeAnnotations(program: Program, code?: string): boolean {
  if (code !== undefined && !SIGNAL_TYPE_HINT_RE.test(code))
    return false
  let found = false
  walk(program, (node) => {
    if (found)
      return false
    if (node.type === 'TSTypeReference' && node.typeName.type === 'Identifier' && SIGNAL_TYPE_NAMES.has(node.typeName.name)) {
      found = true
      return false
    }
    return undefined
  })
  return found
}

interface ScopeEntry {
  isSignal: boolean
  optional?: boolean | undefined
  fields?: ReadonlySet<string> | undefined
  optionalFields?: ReadonlySet<string> | undefined
}

const PLAIN_ENTRY: ScopeEntry = { isSignal: false }
const SIGNAL_ENTRY: ScopeEntry = { isSignal: true }

// Each name a scope binds, with whether it holds a signal/computed/resource and any signal-valued fields on it.
type Scope = Map<string, ScopeEntry>

function bindPattern(scope: Scope, pattern: Node | null | undefined, entry: ScopeEntry = PLAIN_ENTRY): void {
  if (pattern === null || pattern === undefined)
    return
  if (pattern.type === 'Identifier') {
    scope.set(pattern.name, entry)
    return
  }
  if (pattern.type === 'ObjectPattern' && (entry.fields !== undefined || entry.optionalFields !== undefined)) {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') {
        bindPattern(scope, prop.argument)
        continue
      }
      const key = !prop.computed
        ? (prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : undefined)
        : undefined
      const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
      const nextEntry = key !== undefined && entry.fields?.has(key)
        ? SIGNAL_ENTRY
        : key !== undefined && entry.optionalFields?.has(key)
          ? { isSignal: true, optional: true }
          : PLAIN_ENTRY
      bindPattern(scope, target, nextEntry)
    }
    return
  }
  walk(pattern, (node) => {
    if (node.type === 'Identifier')
      scope.set(node.name, PLAIN_ENTRY)
    if (node.type === 'AssignmentPattern')
      bindPattern(scope, node.left)
    else if (node.type === 'Property')
      bindPattern(scope, node.value)
    return node.type !== 'AssignmentPattern' && node.type !== 'Property'
  })
}

function bindTypedParam(scope: Scope, param: Node, localTypes: ReadonlyMap<string, PropSignalMap>): void {
  const target = param.type === 'AssignmentPattern' ? param.left : param
  const ann = 'typeAnnotation' in target ? (target.typeAnnotation as { typeAnnotation?: Node } | null | undefined)?.typeAnnotation : undefined
  if (ann !== undefined) {
    const direct = signalTypeOf(ann)
    if (direct !== undefined) {
      const entry: ScopeEntry = { isSignal: true, optional: direct.optional, fields: direct.isResource ? RESOURCE_SIGNAL_FIELDS : undefined }
      bindPattern(scope, target, entry)
      return
    }
    const propMap = signalPropsForType(ann, localTypes)
    if (propMap !== undefined) {
      const req = new Set<string>()
      const opt = new Set<string>()
      for (const [k, info] of propMap)
        (info.optional ? opt : req).add(k)
      bindPattern(scope, target, {
        isSignal: false,
        fields: req.size > 0 ? req : undefined,
        optionalFields: opt.size > 0 ? opt : undefined,
      })
      return
    }
  }
  bindPattern(scope, param)
}

interface SignalLookup {
  entryOf: (name: string) => ScopeEntry | undefined
  isSignal: (name: string, allowOptional?: boolean) => boolean
  memberKind: (obj: string, prop: string) => 'required' | 'optional' | undefined
  isSignalMember: (obj: string, prop: string, allowOptional?: boolean) => boolean
  hasLocal: (name: string) => boolean
}

function resolveInitEntry(
  init: Node | undefined,
  scope: Scope,
  outer: SignalLookup,
  signalCallees: ReadonlySet<string>,
  signalFieldCallees: ReadonlyMap<string, ReadonlySet<string>>,
): ScopeEntry {
  if (init === undefined)
    return PLAIN_ENTRY
  if (init.type === 'CallExpression') {
    const callee = calleeName(init.callee)
    const isSignal = callee !== '' && signalCallees.has(callee)
    const fields = callee !== '' ? signalFieldCallees.get(callee) : undefined
    return isSignal || fields !== undefined ? { isSignal, fields } : PLAIN_ENTRY
  }
  if (init.type === 'Identifier') {
    const found = scope.get(init.name) ?? outer.entryOf(init.name)
    return found !== undefined && (found.isSignal || found.fields !== undefined || found.optionalFields !== undefined) ? found : PLAIN_ENTRY
  }
  if (init.type === 'MemberExpression' && !init.computed && init.object.type === 'Identifier' && init.property.type === 'Identifier') {
    const localObj = scope.get(init.object.name)
    if (localObj !== undefined) {
      if (localObj.fields?.has(init.property.name))
        return SIGNAL_ENTRY
      if (localObj.optionalFields?.has(init.property.name))
        return { isSignal: true, optional: true }
      return PLAIN_ENTRY
    }
    const kind = outer.memberKind(init.object.name, init.property.name)
    if (kind !== undefined)
      return kind === 'optional' ? { isSignal: true, optional: true } : SIGNAL_ENTRY
  }
  return PLAIN_ENTRY
}

function bindStatements(
  scope: Scope,
  statements: readonly Node[],
  outer: SignalLookup,
  signalCallees: ReadonlySet<string>,
  signalFieldCallees: ReadonlyMap<string, ReadonlySet<string>>,
  importedSignals?: ReadonlySet<string>,
): void {
  for (const stmt of statements) {
    const decl = (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration') ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        const init = d.init === null ? undefined : unwrapTsExpr(d.init)
        bindPattern(scope, d.id, resolveInitEntry(init, scope, outer, signalCallees, signalFieldCallees))
      }
    }
    else if ((decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') && decl.id !== null) {
      scope.set(decl.id.name, PLAIN_ENTRY)
    }
    else if (decl?.type === 'ImportDeclaration') {
      for (const spec of decl.specifiers)
        scope.set(spec.local.name, importedSignals?.has(spec.local.name) === true ? SIGNAL_ENTRY : PLAIN_ENTRY)
    }
  }
}

// The names a node opens a scope for, or undefined when it opens none.
function scopeOf(
  node: Node,
  outer: SignalLookup,
  signalCallees: ReadonlySet<string>,
  signalFieldCallees: ReadonlyMap<string, ReadonlySet<string>>,
  localTypes: ReadonlyMap<string, PropSignalMap>,
  importedSignals?: ReadonlySet<string>,
): Scope | undefined {
  const scope: Scope = new Map()
  switch (node.type) {
    case 'Program':
      bindStatements(scope, node.body, outer, signalCallees, signalFieldCallees, importedSignals)
      return scope
    case 'BlockStatement':
    case 'StaticBlock':
      bindStatements(scope, node.body, outer, signalCallees, signalFieldCallees)
      return scope
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      if (node.type === 'FunctionExpression' && node.id !== null)
        scope.set(node.id.name, PLAIN_ENTRY)
      for (const param of node.params)
        bindTypedParam(scope, param, localTypes)
      return scope
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement': {
      const head = node.type === 'ForStatement' ? node.init : node.left
      if (head?.type === 'VariableDeclaration')
        bindStatements(scope, [head], outer, signalCallees, signalFieldCallees)
      return scope
    }
    case 'CatchClause':
      bindPattern(scope, node.param)
      return scope
    case 'SwitchStatement':
      for (const c of node.cases)
        bindStatements(scope, c.consequent, outer, signalCallees, signalFieldCallees)
      return scope
    default:
      return undefined
  }
}

// Visits every node of the program with the signals in scope there.
function walkWithSignals(
  program: Program,
  signalCallees: ReadonlySet<string>,
  signalFieldCallees: ReadonlyMap<string, ReadonlySet<string>>,
  importedSignals: ReadonlySet<string>,
  importedSignalMembers: ReadonlyMap<string, ReadonlySet<string>>,
  localTypes: ReadonlyMap<string, PropSignalMap>,
  visit: (node: Node, lookup: SignalLookup) => void,
): void {
  const scopes: Scope[] = []
  const lookup: SignalLookup = {
    entryOf(name: string): ScopeEntry | undefined {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const found = scopes[i]!.get(name)
        if (found !== undefined)
          return found
      }
      return undefined
    },
    isSignal(name: string, allowOptional = false): boolean {
      const found = lookup.entryOf(name)
      return found !== undefined && found.isSignal && (!allowOptional || found.optional !== true)
    },
    memberKind(obj: string, prop: string): 'required' | 'optional' | undefined {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const found = scopes[i]!.get(obj)
        if (found !== undefined) {
          if (found.fields?.has(prop))
            return 'required'
          if (found.optionalFields?.has(prop))
            return 'optional'
          if (i > 0)
            return undefined
          break
        }
      }
      return importedSignalMembers.get(obj)?.has(prop) === true ? 'required' : undefined
    },
    isSignalMember(obj: string, prop: string, allowOptional = false): boolean {
      const kind = lookup.memberKind(obj, prop)
      return kind === 'required' || (kind === 'optional' && !allowOptional)
    },
    hasLocal(name: string): boolean {
      return lookup.entryOf(name) !== undefined
    },
  }
  const visitor = (node: Node): boolean | void => {
    visit(node, lookup)
    const scope = scopeOf(node, lookup, signalCallees, signalFieldCallees, localTypes, importedSignals)
    if (scope === undefined)
      return
    scopes.push(scope)
    for (const key of visitorKeys[node.type] ?? [])
      walk((node as unknown as Record<string, unknown>)[key], visitor)
    scopes.pop()
    return false
  }
  walk(program, visitor)
}

function isNullishNode(expr: Node): boolean {
  const n = unwrapTsExpr(expr)
  return (n.type === 'Literal' && n.value === null) || (n.type === 'Identifier' && n.name === 'undefined')
}

function isDirectSignalNode(expr: Node, lookup: SignalLookup): boolean {
  const n = unwrapTsExpr(expr)
  if (n.type === 'Identifier')
    return lookup.isSignal(n.name)
  return n.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier' && n.property.type === 'Identifier' && lookup.isSignalMember(n.object.name, n.property.name)
}

function bareSignalBinary(node: Extract<Node, { type: 'BinaryExpression' }>, lookup: SignalLookup, allowOptional: boolean): { name: string, start: number } | undefined {
  if (node.operator === 'in' || node.operator === 'instanceof')
    return undefined
  if (EQUALITY_OPS.has(node.operator)) {
    if (isNullishNode(node.left) || isNullishNode(node.right))
      return undefined
    if (isDirectSignalNode(node.left, lookup) && isDirectSignalNode(node.right, lookup))
      return undefined
  }
  return bareSignal(node.left, lookup, allowOptional) ?? bareSignal(node.right, lookup, allowOptional)
}

// The signal an expression reads without `.value` where it would print or test it.
function bareSignal(expr: Node, lookup: SignalLookup, allowOptional = false): { name: string, start: number } | undefined {
  const node = unwrapTsExpr(expr)
  if (node.type === 'Identifier')
    return lookup.isSignal(node.name, allowOptional) ? { name: node.name, start: node.start } : undefined
  if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.property.type === 'Identifier') {
    if (lookup.isSignalMember(node.object.name, node.property.name, allowOptional))
      return { name: `${node.object.name}.${node.property.name}`, start: node.start }
    return undefined
  }
  if (node.type === 'LogicalExpression') {
    if (node.operator === '??' && allowOptional)
      return bareSignal(node.right, lookup, allowOptional)
    return bareSignal(node.left, lookup, allowOptional) ?? bareSignal(node.right, lookup, allowOptional)
  }
  if (node.type === 'BinaryExpression')
    return bareSignalBinary(node, lookup, allowOptional)
  if (node.type === 'ConditionalExpression')
    return bareSignal(node.test, lookup, true) ?? bareSignal(node.consequent, lookup, allowOptional) ?? bareSignal(node.alternate, lookup, allowOptional)
  if (node.type === 'UnaryExpression')
    return node.operator === 'typeof' || node.operator === 'void' ? undefined : bareSignal(node.argument, lookup, node.operator === '!' ? true : allowOptional)
  if (node.type === 'TemplateLiteral') {
    for (const part of node.expressions) {
      const found = bareSignal(part, lookup, false)
      if (found !== undefined)
        return found
    }
  }
  if (node.type === 'ObjectExpression') {
    for (const prop of node.properties) {
      if (prop.type === 'Property') {
        const found = bareSignal(prop.value, lookup, false)
        if (found !== undefined)
          return found
      }
    }
  }
  return undefined
}

// The expressions JSX prints or tests: children on elements, fragments and components, `key` on any tag, and attributes on elements other than handlers and refs.
function jsxReads(node: Node): Node[] {
  if (node.type !== 'JSXElement' && node.type !== 'JSXFragment')
    return []
  const reads: Node[] = []
  for (const child of node.children) {
    if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression')
      reads.push(child.expression)
  }
  if (node.type !== 'JSXElement')
    return reads
  const component = isComponentTag(jsxTagName(node.openingElement.name))
  for (const attr of node.openingElement.attributes) {
    if (attr.type !== 'JSXAttribute' || attr.name.type !== 'JSXIdentifier')
      continue
    const name = attr.name.name
    if (component && name !== 'key')
      continue
    if (name !== '' && name !== 'ref' && !EVENT_ATTR.test(name) && attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression')
      reads.push(attr.value.expression)
  }
  return reads
}

// `const { value } = count` or `const { value } = props.s` copies a signal's value once, so the copy never updates.
function destructuredSignal(node: Node, lookup: SignalLookup): string | undefined {
  if (node.type !== 'VariableDeclarator' || node.id.type !== 'ObjectPattern' || node.init === null)
    return undefined
  const init = unwrapTsExpr(node.init)
  const name = init.type === 'Identifier' && lookup.isSignal(init.name)
    ? init.name
    : init.type === 'MemberExpression' && !init.computed && init.object.type === 'Identifier' && init.property.type === 'Identifier' && lookup.isSignalMember(init.object.name, init.property.name)
      ? `${init.object.name}.${init.property.name}`
      : undefined
  if (name === undefined)
    return undefined
  const takesValue = node.id.properties.some(p => p.type === 'Property' && !p.computed && p.key.type === 'Identifier' && p.key.name === 'value')
  return takesValue ? name : undefined
}

function isPrimitiveCoerceCall(callee: Node, lookup: SignalLookup): boolean {
  const name = calleeName(callee)
  if (name === '')
    return false
  const root = name.split('.')[0]!
  if (lookup.hasLocal(root))
    return false
  return PRIMITIVE_COERCE_CALLEES.has(name) || name.startsWith('Math.')
}

/** Throws when JSX or plain code prints or tests a local or imported signal/computed/resource (or signal-valued hook field) without `.value`, or copies its value out by destructuring. */
export function checkBareSignals(
  program: Program,
  signalCallees: ReadonlySet<string>,
  filename: string,
  importedSignals: ReadonlySet<string> = new Set(),
  importedSignalMembers: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
  code?: string,
): void {
  const checkLocal = importedSignals.size === 0 && importedSignalMembers.size === 0
  const signalFieldCallees = checkLocal ? collectReactiveImportCallees(program).signalFieldCallees : EMPTY_FIELD_MAP
  const hasTypedSignals = checkLocal && hasSignalTypeAnnotations(program, code)
  if (signalCallees.size === 0 && signalFieldCallees.size === 0 && importedSignals.size === 0 && importedSignalMembers.size === 0 && !hasTypedSignals)
    return
  const localTypes = hasTypedSignals ? collectLocalSignalPropTypes(program) : new Map<string, PropSignalMap>()
  // One read sits under several checks, `{!open}` under both the JSX child and the `!`, and is reported once.
  const reported = new Set<number>()
  const checkExpr = (expr: Node, lookup: SignalLookup, allowOptional = false): void => {
    const found = bareSignal(expr, lookup, allowOptional)
    if (found === undefined || reported.has(found.start))
      return
    reported.add(found.start)
    guarded(found.start, () => { throw mistake(`${found.name} without .value`, filename, `write ${found.name}.value`) })
  }
  walkWithSignals(program, signalCallees, signalFieldCallees, importedSignals, importedSignalMembers, localTypes, (node, lookup) => {
    switch (node.type) {
      case 'JSXElement':
      case 'JSXFragment':
        for (const expr of jsxReads(node))
          checkExpr(expr, lookup)
        return
      case 'IfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'ConditionalExpression':
        checkExpr(node.test, lookup, true)
        return
      case 'ForStatement':
        if (node.test !== null) checkExpr(node.test, lookup, true)
        return
      case 'SwitchStatement':
        checkExpr(node.discriminant, lookup)
        return
      case 'TemplateLiteral':
        for (const expr of node.expressions)
          checkExpr(expr, lookup)
        return
      case 'UnaryExpression':
        if (node.operator === '!') checkExpr(node.argument, lookup, true)
        return
      case 'BinaryExpression': {
        const found = bareSignalBinary(node, lookup, false)
        if (found !== undefined && !reported.has(found.start)) {
          reported.add(found.start)
          guarded(found.start, () => { throw mistake(`${found.name} without .value`, filename, `write ${found.name}.value`) })
        }
        return
      }
      case 'CallExpression':
        if (isPrimitiveCoerceCall(node.callee, lookup)) {
          for (const arg of node.arguments) {
            if (arg.type !== 'SpreadElement')
              checkExpr(arg, lookup)
          }
        }
        return
      case 'VariableDeclarator': {
        const copied = destructuredSignal(node, lookup)
        if (copied !== undefined)
          guarded(node.start, () => { throw mistake(`{ value } = ${copied}`, filename, `read ${copied}.value where it is used, a copied value never updates`) })
        return
      }
      default:
        return
    }
  })
}
