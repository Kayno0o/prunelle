// Warns on a browser global read while a component renders or its module loads: the server has no `window`, so the first request throws.

import type { ArrowFunctionExpression, Node, Function as OxcFunction, Program, Statement } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import { walk } from './ast'
import { walkScoped } from './scope'
import { collectPatternNames, containsJsx, unwrapTsExpr } from './shared'

// Globals a browser defines and Bun does not, chosen so that no common local name (`open`, `close`, `Node`) is among them.
const BROWSER_GLOBALS = new Set([
  'window', 'document', 'localStorage', 'sessionStorage', 'location', 'history', 'screen', 'indexedDB', 'caches', 'customElements',
  'matchMedia', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'getSelection',
  'innerWidth', 'innerHeight', 'scrollX', 'scrollY', 'devicePixelRatio', 'visualViewport',
  'IntersectionObserver', 'ResizeObserver', 'MutationObserver', 'HTMLElement', 'Notification',
])

// Most modules name none of them, which a scan of the text settles before any walk.
const MENTIONS_RE = new RegExp(`\\b(?:${[...BROWSER_GLOBALS].join('|')})\\b`)

// Array methods whose callback runs at once, so while the component renders.
const EAGER_CALLBACK_METHODS = new Set(['map', 'flatMap', 'filter', 'forEach', 'reduce', 'some', 'every', 'find', 'findIndex', 'sort', 'toSorted'])

const DEFINED_TYPEOF_VALUES = new Set(['object', 'function'])

type FunctionNode = ArrowFunctionExpression | OxcFunction

interface Read { name: string, start: number }

interface GuardSpan {
  start: number
  end: number
  globals: ReadonlySet<string>
}

interface GuardPolarity {
  positive: Set<string>
  negative: Set<string>
}

function topLevelFunctions(program: Program): Map<string, FunctionNode> {
  const fns = new Map<string, FunctionNode>()
  for (const stmt of program.body) {
    if (stmt.type === 'ExportDefaultDeclaration') {
      const decl = unwrapTsExpr(stmt.declaration)
      if (decl.type === 'FunctionDeclaration' || decl.type === 'FunctionExpression')
        fns.set(decl.id?.name ?? 'default', decl)
      else if (decl.type === 'ArrowFunctionExpression')
        fns.set('default', decl)
      continue
    }
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    if (decl?.type === 'FunctionDeclaration' && decl.id !== null) {
      fns.set(decl.id.name, decl)
    }
    else if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations) {
        const init = d.init === null ? undefined : unwrapTsExpr(d.init)
        if (d.id.type === 'Identifier' && (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression'))
          fns.set(d.id.name, init)
      }
    }
  }
  return fns
}

// Names the module binds at its top level, which shadow a global of the same name everywhere in it.
export function topLevelNames(program: Program): Set<string> {
  const names = new Set<string>()
  for (const stmt of program.body) {
    const decl = (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration') ? stmt.declaration : stmt
    if (decl?.type === 'ImportDeclaration') {
      for (const spec of decl.specifiers)
        names.add(spec.local.name)
    }
    else if (decl?.type === 'VariableDeclaration') {
      for (const d of decl.declarations)
        collectPatternNames(d.id, names)
    }
    else if ((decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') && decl.id !== null) {
      names.add(decl.id.name)
    }
  }
  return names
}

function typeofBrowserGlobal(node: Node): string | undefined {
  const inner = unwrapTsExpr(node)
  if (inner.type === 'UnaryExpression' && inner.operator === 'typeof' && inner.argument.type === 'Identifier' && BROWSER_GLOBALS.has(inner.argument.name))
    return inner.argument.name
  return undefined
}

function stringLiteralValue(node: Node): string | undefined {
  const inner = unwrapTsExpr(node)
  return inner.type === 'Literal' && typeof inner.value === 'string' ? inner.value : undefined
}

function extractTypeofGuard(node: Node): GuardPolarity {
  const positive = new Set<string>()
  const negative = new Set<string>()
  const inner = unwrapTsExpr(node)
  if (inner.type === 'UnaryExpression' && inner.operator === '!') {
    const sub = extractTypeofGuard(inner.argument)
    return { positive: sub.negative, negative: sub.positive }
  }
  if (inner.type === 'LogicalExpression') {
    const left = extractTypeofGuard(inner.left)
    const right = extractTypeofGuard(inner.right)
    if (inner.operator === '&&') {
      for (const g of left.positive) positive.add(g)
      for (const g of right.positive) positive.add(g)
    }
    else if (inner.operator === '||') {
      for (const g of left.negative) negative.add(g)
      for (const g of right.negative) negative.add(g)
    }
    return { positive, negative }
  }
  if (inner.type === 'BinaryExpression' && (inner.operator === '===' || inner.operator === '==' || inner.operator === '!==' || inner.operator === '!=')) {
    const g = typeofBrowserGlobal(inner.left) ?? typeofBrowserGlobal(inner.right)
    const lit = typeofBrowserGlobal(inner.left) !== undefined ? stringLiteralValue(inner.right) : stringLiteralValue(inner.left)
    if (g !== undefined && lit !== undefined) {
      const isNeg = inner.operator === '!==' || inner.operator === '!='
      if (lit === 'undefined')
        (isNeg ? positive : negative).add(g)
      else if (DEFINED_TYPEOF_VALUES.has(lit))
        (isNeg ? negative : positive).add(g)
    }
  }
  return { positive, negative }
}

function definitelyExits(stmt: Statement): boolean {
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement')
    return true
  if (stmt.type === 'BlockStatement')
    return stmt.body.length > 0 && definitelyExits(stmt.body[stmt.body.length - 1]!)
  if (stmt.type === 'IfStatement')
    return stmt.alternate !== null && definitelyExits(stmt.consequent) && definitelyExits(stmt.alternate)
  return false
}

function collectEarlyReturnGuards(stmts: readonly Statement[], guards: GuardSpan[]): void {
  const lastEnd = stmts[stmts.length - 1]?.end
  if (lastEnd === undefined)
    return
  for (let i = 0; i < stmts.length - 1; i++) {
    const stmt = stmts[i]!
    if (stmt.type !== 'IfStatement' || !definitelyExits(stmt.consequent))
      continue
    const { negative } = extractTypeofGuard(stmt.test)
    if (negative.size > 0)
      guards.push({ start: stmts[i + 1]!.start, end: lastEnd, globals: negative })
  }
}

function collectProgramMetadata(program: Program): { eagerCallbacks: WeakSet<Node>, calleeStarts: Set<number>, guards: GuardSpan[] } {
  const eagerCallbacks = new WeakSet<Node>()
  const calleeStarts = new Set<number>()
  const guards: GuardSpan[] = []

  const addGuard = (node: Node | null | undefined, globals: ReadonlySet<string>): void => {
    if (node !== null && node !== undefined && globals.size > 0)
      guards.push({ start: node.start, end: node.end, globals })
  }

  walk(program, (node) => {
    if (node.type === 'CallExpression') {
      const callee = unwrapTsExpr(node.callee)
      if (callee.type === 'Identifier')
        calleeStarts.add(callee.start)
      else if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier' && EAGER_CALLBACK_METHODS.has(callee.property.name) && node.arguments[0] !== undefined)
        eagerCallbacks.add(unwrapTsExpr(node.arguments[0]))
    }
    else if (node.type === 'UnaryExpression' && node.operator === 'typeof' && node.argument.type === 'Identifier' && BROWSER_GLOBALS.has(node.argument.name)) {
      guards.push({ start: node.argument.start, end: node.argument.end, globals: new Set([node.argument.name]) })
    }
    else if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      const { positive, negative } = extractTypeofGuard(node.test)
      addGuard(node.consequent, positive)
      addGuard(node.alternate, negative)
    }
    else if (node.type === 'LogicalExpression') {
      const { positive, negative } = extractTypeofGuard(node.left)
      if (node.operator === '&&')
        addGuard(node.right, positive)
      else if (node.operator === '||')
        addGuard(node.right, negative)
    }
    else if (node.type === 'BlockStatement' || node.type === 'Program') {
      collectEarlyReturnGuards(node.body, guards)
    }
  })

  return { eagerCallbacks, calleeStarts, guards }
}

/** Warns on each browser global the module reads at its top level, or while one of its components renders, itself or through a top-level helper it calls. */
export function checkBrowserGlobals(program: Program, code: string, filename: string, warnings: CompilerWarning[], jsxNodes?: WeakSet<Node>): void {
  if (!MENTIONS_RE.test(code))
    return
  const shadowing = topLevelNames(program)
  const helpers = topLevelFunctions(program)
  const { eagerCallbacks, calleeStarts, guards } = collectProgramMetadata(program)

  const isNameGuarded = (offset: number, name: string): boolean =>
    guards.some(g => offset >= g.start && offset < g.end && (g.globals.has(name) || g.globals.has('window')))

  const readsOf = new Map<Node, Read[]>()
  const collect = (root: Node): Read[] => {
    const known = readsOf.get(root)
    if (known !== undefined)
      return known
    const reads: Read[] = []
    readsOf.set(root, reads)
    walkScoped(root, {
      onFunction: fn => !eagerCallbacks.has(fn),
      onIdentifier: (id) => {
        if (BROWSER_GLOBALS.has(id.name) && !shadowing.has(id.name)) {
          if (!isNameGuarded(id.start, id.name))
            reads.push({ name: id.name, start: id.start })
          return
        }
        const helper = calleeStarts.has(id.start) ? helpers.get(id.name) : undefined
        if (helper !== undefined) {
          for (const read of collect(helper)) {
            if (!isNameGuarded(id.start, read.name))
              reads.push(read)
          }
        }
      },
    })
    return reads
  }

  const reported = new Set<number>()
  const report = (reads: readonly Read[], when: string): void => {
    for (const read of reads) {
      if (reported.has(read.start))
        continue
      reported.add(read.start)
      warnings.push({ start: read.start, message: `prunelle compiler: \`${read.name}\` read ${when} in ${filename}: the server has no \`${read.name}\`, so it throws; read it in onMount() or an event handler, or check \`typeof ${read.name} !== 'undefined'\` first.` })
    }
  }
  report(collect(program), 'when the module loads')
  for (const [name, fn] of helpers) {
    if (containsJsx(fn, jsxNodes))
      report(collect(fn), `while <${name}> renders`)
  }
}
