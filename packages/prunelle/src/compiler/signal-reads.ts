// Refuses a local signal(), computed(), resource(), or signal-valued field read without `.value`, in JSX or in plain code, following each name through its scopes.

import type { Node, Program } from 'oxc-parser'
import { visitorKeys } from 'oxc-parser'
import { walk } from './ast'
import { guarded, mistake } from './mistakes'
import { calleeName, EVENT_ATTR, isComponentTag, jsxTagName, unwrapTsExpr } from './shared'

export const RESOURCE_SIGNAL_FIELDS: ReadonlySet<string> = new Set(['loading', 'error'])
export const USE_ACTION_SIGNAL_FIELDS: ReadonlySet<string> = new Set(['pending', 'error', 'fieldErrors', 'data', 'progress'])
export const USE_LIVE_SIGNAL_FIELDS: ReadonlySet<string> = new Set(['status', 'last', 'error'])
export const USE_NAVIGATION_SIGNAL_FIELDS: ReadonlySet<string> = new Set(['url', 'pathname', 'navigating'])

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
    const clientHooks = CLIENT_FIELD_HOOKS.get(src)
    if (src !== 'prunelle' && clientHooks === undefined)
      continue
    for (const spec of stmt.specifiers) {
      if (spec.type === 'ImportSpecifier') {
        if (spec.importKind === 'type')
          continue
        const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
        const local = spec.local.name
        if (src === 'prunelle') {
          if (imported === 'signal' || imported === 'computed' || imported === 'resource')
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
        if (src === 'prunelle') {
          signalCallees.add(`${ns}.signal`)
          signalCallees.add(`${ns}.computed`)
          signalCallees.add(`${ns}.resource`)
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

interface ScopeEntry {
  isSignal: boolean
  fields?: ReadonlySet<string> | undefined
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
  if (pattern.type === 'ObjectPattern' && entry.fields !== undefined) {
    for (const prop of pattern.properties) {
      if (prop.type === 'RestElement') {
        bindPattern(scope, prop.argument)
        continue
      }
      const key = !prop.computed
        ? (prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : undefined)
        : undefined
      const target = prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
      bindPattern(scope, target, key !== undefined && entry.fields.has(key) ? SIGNAL_ENTRY : PLAIN_ENTRY)
    }
    return
  }
  walk(pattern, (node) => {
    if (node.type === 'Identifier')
      scope.set(node.name, PLAIN_ENTRY)
    // A default value or a computed key reads names, it binds none.
    if (node.type === 'AssignmentPattern')
      bindPattern(scope, node.left)
    else if (node.type === 'Property')
      bindPattern(scope, node.value)
    return node.type !== 'AssignmentPattern' && node.type !== 'Property'
  })
}

function bindStatements(
  scope: Scope,
  statements: readonly Node[],
  signalCallees: ReadonlySet<string>,
  signalFieldCallees: ReadonlyMap<string, ReadonlySet<string>>,
  importedSignals?: ReadonlySet<string>,
): void {
  for (const stmt of statements) {
    const decl = (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration') ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        const init = d.init === null ? undefined : unwrapTsExpr(d.init)
        const callee = init?.type === 'CallExpression' ? calleeName(init.callee) : ''
        const isSignal = callee !== '' && signalCallees.has(callee)
        const fields = callee !== '' ? signalFieldCallees.get(callee) : undefined
        bindPattern(scope, d.id, isSignal || fields !== undefined ? { isSignal, fields } : PLAIN_ENTRY)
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
  signalCallees: ReadonlySet<string>,
  signalFieldCallees: ReadonlyMap<string, ReadonlySet<string>>,
  importedSignals?: ReadonlySet<string>,
): Scope | undefined {
  const scope: Scope = new Map()
  switch (node.type) {
    case 'Program':
      bindStatements(scope, node.body, signalCallees, signalFieldCallees, importedSignals)
      return scope
    case 'BlockStatement':
    case 'StaticBlock':
      bindStatements(scope, node.body, signalCallees, signalFieldCallees)
      return scope
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      if (node.type === 'FunctionExpression' && node.id !== null)
        scope.set(node.id.name, PLAIN_ENTRY)
      for (const param of node.params)
        bindPattern(scope, param)
      return scope
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement': {
      const head = node.type === 'ForStatement' ? node.init : node.left
      if (head?.type === 'VariableDeclaration')
        bindStatements(scope, [head], signalCallees, signalFieldCallees)
      return scope
    }
    case 'CatchClause':
      bindPattern(scope, node.param)
      return scope
    case 'SwitchStatement':
      for (const c of node.cases)
        bindStatements(scope, c.consequent, signalCallees, signalFieldCallees)
      return scope
    default:
      return undefined
  }
}

interface SignalLookup {
  isSignal: (name: string) => boolean
  isSignalMember: (obj: string, prop: string) => boolean
}

// Visits every node of the program with the signals in scope there.
function walkWithSignals(
  program: Program,
  signalCallees: ReadonlySet<string>,
  signalFieldCallees: ReadonlyMap<string, ReadonlySet<string>>,
  importedSignals: ReadonlySet<string>,
  importedSignalMembers: ReadonlyMap<string, ReadonlySet<string>>,
  visit: (node: Node, lookup: SignalLookup) => void,
): void {
  const scopes: Scope[] = []
  const lookup: SignalLookup = {
    isSignal(name: string): boolean {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const found = scopes[i]!.get(name)
        if (found !== undefined)
          return found.isSignal
      }
      return false
    },
    isSignalMember(obj: string, prop: string): boolean {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const found = scopes[i]!.get(obj)
        if (found !== undefined) {
          if (found.fields !== undefined)
            return found.fields.has(prop)
          if (i > 0)
            return false
          break
        }
      }
      return importedSignalMembers.get(obj)?.has(prop) === true
    },
  }
  const visitor = (node: Node): boolean | void => {
    visit(node, lookup)
    const scope = scopeOf(node, signalCallees, signalFieldCallees, importedSignals)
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

// The signal an expression reads without `.value` where it would print or test it.
function bareSignal(expr: Node, lookup: SignalLookup): { name: string, start: number } | undefined {
  const node = unwrapTsExpr(expr)
  if (node.type === 'Identifier')
    return lookup.isSignal(node.name) ? { name: node.name, start: node.start } : undefined
  if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.property.type === 'Identifier') {
    if (lookup.isSignalMember(node.object.name, node.property.name))
      return { name: `${node.object.name}.${node.property.name}`, start: node.start }
    return undefined
  }
  if (node.type === 'LogicalExpression' || node.type === 'BinaryExpression')
    return bareSignal(node.left, lookup) ?? bareSignal(node.right, lookup)
  if (node.type === 'ConditionalExpression')
    return bareSignal(node.test, lookup) ?? bareSignal(node.consequent, lookup) ?? bareSignal(node.alternate, lookup)
  if (node.type === 'UnaryExpression')
    return node.operator === 'typeof' || node.operator === 'void' ? undefined : bareSignal(node.argument, lookup)
  if (node.type === 'TemplateLiteral') {
    for (const part of node.expressions) {
      const found = bareSignal(part, lookup)
      if (found !== undefined)
        return found
    }
  }
  return undefined
}

// The expressions JSX prints or tests: children on elements, fragments and components, and attributes on elements other than handlers and refs.
function jsxReads(node: Node): Node[] {
  if (node.type !== 'JSXElement' && node.type !== 'JSXFragment')
    return []
  const reads: Node[] = []
  for (const child of node.children) {
    if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression')
      reads.push(child.expression)
  }
  if (node.type !== 'JSXElement' || isComponentTag(jsxTagName(node.openingElement.name)))
    return reads
  for (const attr of node.openingElement.attributes) {
    if (attr.type !== 'JSXAttribute' || attr.name.type !== 'JSXIdentifier')
      continue
    const name = attr.name.name
    if (name !== '' && name !== 'ref' && name !== 'key' && !EVENT_ATTR.test(name) && attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression')
      reads.push(attr.value.expression)
  }
  return reads
}

// `const { value } = count` copies a signal's value once, so the copy never updates.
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

/** Throws when JSX or plain code prints or tests a local or imported signal/computed/resource (or signal-valued hook field) without `.value`, or copies its value out by destructuring. */
export function checkBareSignals(
  program: Program,
  signalCallees: ReadonlySet<string>,
  filename: string,
  importedSignals: ReadonlySet<string> = new Set(),
  importedSignalMembers: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): void {
  const checkLocal = importedSignals.size === 0 && importedSignalMembers.size === 0
  const signalFieldCallees = checkLocal ? collectReactiveImportCallees(program).signalFieldCallees : EMPTY_FIELD_MAP
  if (signalCallees.size === 0 && signalFieldCallees.size === 0 && importedSignals.size === 0 && importedSignalMembers.size === 0)
    return
  // One read sits under several checks, `{!open}` under both the JSX child and the `!`, and is reported once.
  const reported = new Set<number>()
  const checkExpr = (expr: Node, lookup: SignalLookup): void => {
    const found = bareSignal(expr, lookup)
    if (found === undefined || reported.has(found.start))
      return
    reported.add(found.start)
    guarded(found.start, () => { throw mistake(`${found.name} without .value`, filename, `write ${found.name}.value`) })
  }
  walkWithSignals(program, signalCallees, signalFieldCallees, importedSignals, importedSignalMembers, (node, lookup) => {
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
        checkExpr(node.test, lookup)
        return
      case 'ForStatement':
        if (node.test !== null) checkExpr(node.test, lookup)
        return
      case 'SwitchStatement':
        checkExpr(node.discriminant, lookup)
        return
      case 'TemplateLiteral':
        for (const expr of node.expressions)
          checkExpr(expr, lookup)
        return
      case 'UnaryExpression':
        if (node.operator === '!') checkExpr(node.argument, lookup)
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
