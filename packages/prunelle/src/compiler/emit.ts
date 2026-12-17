// Static tables, module header, and loop-event hoisting helpers of a DOM-compiled file.

import type { ArrowFunctionExpression, Node, Program } from 'oxc-parser'
import { walk } from './ast'
import { collectPatternNames, containsJsx, unwrapParens, unwrapTsExpr } from './shared'

export const SVG_CHILD_TAGS = new Set([
  'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse',
  'g', 'defs', 'use', 'text', 'tspan', 'textPath', 'clipPath', 'mask',
  'linearGradient', 'radialGradient', 'stop', 'pattern', 'symbol', 'image',
  'marker', 'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer',
  'feComposite', 'feConvolveMatrix', 'feDiffuseLighting', 'feDisplacementMap',
  'feDistantLight', 'feDropShadow', 'feFlood', 'feFuncA', 'feFuncB', 'feFuncG',
  'feFuncR', 'feGaussianBlur', 'feImage', 'feMerge', 'feMergeNode',
  'feMorphology', 'feOffset', 'fePointLight', 'feSpecularLighting',
  'feSpotLight', 'feTile', 'feTurbulence', 'foreignObject', 'animate',
  'animateMotion', 'animateTransform', 'set', 'mpath', 'desc', 'metadata', 'switch',
])

export const MATHML_CHILD_TAGS = new Set([
  'mi', 'mn', 'mo', 'ms', 'mtext', 'mrow', 'mfrac', 'msqrt', 'mroot',
  'msup', 'msub', 'msubsup', 'munder', 'mover', 'munderover', 'mtable',
  'mtr', 'mtd', 'mspace', 'mpadded', 'mphantom', 'menclose', 'mstyle',
  'merror', 'mmultiscripts', 'mprescripts',
])

export const DELEGATED_EVENTS = new Set([
  'beforeinput', 'click', 'dblclick', 'focusin', 'focusout',
  'input', 'keydown', 'keyup', 'mousedown', 'mouseup',
  'pointerdown', 'pointerup', 'touchstart', 'touchend',
])

// Helpers kept out of the dom core, which every island loads: a page pays for them only when one of its islands binds them.
const ATTR_HELPERS = ['setAttr', 'setClass', 'setHtmlClass', 'setProp', 'setSafeAttr', 'setSelectValues', 'setStyle']
const CLAIM_HELPERS = ['claimRange', 'eachStatic', 'frag', 'fragText', 'skipRange', 'skipText']
const EXTRA_HELPERS = ['branch', 'catchBoundary', 'fallback', 'fragInsert', 'fragRange', 'insert', 'insertStatic', 'mergeProps', 'omit', 'propDefault', 'setInnerHtml', 'show', 'spread', 'spreadChildren']
const LOOP_HELPERS = ['loop', 'loopClient']

function takeHelpers(used: Set<string>, names: readonly string[]): string[] {
  return names.filter(name => used.delete(name))
}

/** The local name a runtime helper is imported under: `__esc`, with underscores added when the app's own source already uses that name. */
export function runtimeAlias(code: string): (name: string) => string {
  const mentioned = new Set(code.match(/__[\w$]+/g))
  return (name) => {
    let alias = `__${name}`
    while (mentioned.has(alias))
      alias += '_'
    return alias
  }
}

/** The import lines, hoisted templates and delegation call a compiled module starts with. Marks the helpers it needs in `used`. */
export function moduleHeader(used: Set<string>, templates: readonly { name: string, html: string, isSvg?: boolean, ns?: 1 | 2 | undefined }[], delegatedEvents: ReadonlySet<string>, alias: (name: string) => string = name => `__${name}`): string {
  let header = ''
  if (templates.length > 0)
    used.add('template')
  if (delegatedEvents.size > 0)
    used.add('delegate')

  if (used.size > 0) {
    const usedLoops = takeHelpers(used, LOOP_HELPERS)
    const usedAttrs = takeHelpers(used, ATTR_HELPERS)
    const usedClaims = takeHelpers(used, CLAIM_HELPERS)
    const usedExtras = takeHelpers(used, EXTRA_HELPERS)
    for (const [names, module] of [[[...used].sort(), 'dom'], [usedAttrs, 'dom-attrs'], [usedClaims, 'dom-claim'], [usedExtras, 'dom-extras']] as const) {
      if (names.length > 0)
        header += `import { ${names.map(name => `${name} as ${alias(name)}`).join(', ')} } from 'prunelle/internal/${module}';\n`
    }
    // Bun groups modules by the islands reaching them: an island binding attributes or claims reaches the extras too, so the extras other islands use share that chunk instead of costing the page a request of their own (#3683).
    if (usedExtras.length === 0 && usedAttrs.length + usedClaims.length > 0)
      header += `import 'prunelle/internal/dom-extras';\n`
    if (usedLoops.length > 0)
      header += `import { ${usedLoops.map(name => `${name} as ${alias(name)}`).join(', ')} } from 'prunelle/internal/dom-loop';\n`
  }
  for (const t of templates) {
    const nsArg = t.ns === 2 ? ', 2' : (t.ns === 1 || t.isSvg ? ', true' : '')
    header += `const ${t.name} = /* @__PURE__ */ ${alias('template')}(${JSON.stringify(t.html)}${nsArg});\n`
  }
  if (delegatedEvents.size > 0)
    header += `${alias('delegate')}(${JSON.stringify([...delegatedEvents].sort())});\n`
  return header
}

/** Turns `(() => { ... return _e0; })()` into a bare arrow `() => { ... return _e0; }` to avoid double-wrapped closures. */
export function asThunk(expr: string): string {
  return expr.startsWith('(() => {') && expr.endsWith('})()') ? `() => ${expr.slice(7, -3)}` : `() => ${expr}`
}

/** Turns `(() => { ... return _e0; })()` into a getter body `get prop() { ... return _e0; }` to avoid an extra IIFE. */
export function asGetter(prop: string, expr: string): string {
  return expr.startsWith('(() => {') && expr.endsWith('})()') ? `get ${prop}() ${expr.slice(7, -3)}` : `get ${prop}() { return ${expr} }`
}

function scanBalancedCloseBrace(src: string, openIdx: number, restStart: number): { closeIdx: number, hasTopSemi: boolean } | undefined {
  let depth = 0
  let paren = 0
  let hasTopSemi = false
  let quote = ''
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!
    if (quote !== '') {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') {
      depth++
    }
    else if (ch === '}') {
      if (--depth === 0)
        return { closeIdx: i, hasTopSemi }
    }
    else if (ch === '(') {
      paren++
    }
    else if (ch === ')') {
      paren--
    }
    else if (ch === ';' && i >= restStart && depth === 1 && paren === 0) {
      const next = src.slice(i + 1).trimStart()
      if (!next.startsWith('}'))
        hasTopSemi = true
    }
  }
  return undefined
}

/** Unwraps hoisted-key bindings inside a compiled loop row so static key reads run once without an effect or `insert()`. */
export function unwrapStaticKeyOps(rowBody: string, alias: (name: string) => string, use: (name: string) => string): string {
  const insertName = alias('insert')
  let out = rowBody
  if (out.includes(`${insertName}(`))
    out = out.replace(new RegExp(`\\b${insertName}\\((\\w+), \\(\\) => ([A-Za-z_$][\\w$]*), `, 'g'), (_, el: string, name: string) => `${use('insertStatic')}(${el}, ${name}, `)
  const effName = alias('effect')
  const setTextName = alias('setText')
  if (out.includes(`${effName}(`) && out.includes(`${setTextName}(`)) {
    out = out.replace(new RegExp(`\\b${effName}\\(\\(\\) => ${setTextName}\\((\\w+), (_k\\d+)\\)\\);`, 'g'), `${setTextName}($1, $2);`)
    const headRe = new RegExp(`\\b${effName}\\(\\(\\) => \\{ ${setTextName}\\((\\w+), (_k\\d+)\\); `, 'g')
    let match: RegExpExecArray | null
    let result = ''
    let cursor = 0
    while ((match = headRe.exec(out)) !== null) {
      const openIdx = out.indexOf('{', match.index)
      const restStart = match.index + match[0].length
      const scanned = scanBalancedCloseBrace(out, openIdx, restStart)
      if (scanned === undefined || out.slice(scanned.closeIdx, scanned.closeIdx + 3) !== '});')
        continue
      const rest = out.slice(restStart, scanned.closeIdx).trim().replace(/;$/, '')
      if (rest === '')
        continue
      result += out.slice(cursor, match.index)
      result += `${setTextName}(${match[1]}, ${match[2]}); ${effName}(() => ${scanned.hasTopSemi ? `{ ${rest}; }` : rest});`
      cursor = scanned.closeIdx + 3
      headRe.lastIndex = cursor
    }
    if (cursor > 0)
      out = result + out.slice(cursor)
  }
  return out
}

export interface WalkItem { parentVar: string, index: number, varName: string }

/** Emits the `const _eN = ...` sibling walks from each parent to the nodes the ops touch, skipping the text and range slots the server brackets with markers. */
export function emitWalkStatements(
  rootVar: string,
  walkPlan: readonly WalkItem[],
  textSlotsByParent: ReadonlyMap<string, ReadonlySet<number>>,
  rangeSlotsByParent: ReadonlyMap<string, ReadonlySet<number>>,
  use: (name: string) => string,
): string[] {
    // Emit parent->child sibling walks grouped by parentVar (breadth-first / parent-first order)
    const walkStmts: string[] = []
    const byParent = new Map<string, { index: number, varName: string }[]>()
    for (const item of walkPlan) {
      let arr = byParent.get(item.parentVar)
      if (arr === undefined) {
        arr = []
        byParent.set(item.parentVar, arr)
      }
      arr.push({ index: item.index, varName: item.varName })
    }

    const emittedParents = new Set<string>([rootVar])
    const queue = [rootVar]
    while (queue.length > 0) {
      const pVar = queue.shift()!
      const list = byParent.get(pVar)
      if (list === undefined)
        continue
      list.sort((a, b) => a.index - b.index)

      const tSlots = textSlotsByParent.get(pVar)
      const rSlots = rangeSlotsByParent.get(pVar)
      let prevVar: string | undefined
      let prevIdx = -1
      for (const { index, varName } of list) {
        let expr: string
        let pos: number
        if (prevVar === undefined) {
          expr = `${pVar}.firstChild`
          pos = 0
        }
        else {
          expr = prevVar
          pos = prevIdx
        }
        while (pos < index) {
          if (tSlots?.has(pos + 1) && pos + 2 <= index) {
            expr = `${use('skipText')}(${expr})`
            pos += 2
          }
          else if (rSlots?.has(pos + 1)) {
            expr = `${use('skipRange')}(${expr})`
            pos += 1
          }
          else {
            expr = `${expr}.nextSibling`
            pos += 1
          }
        }
        walkStmts.push(`const ${varName} = ${expr};`)
        prevVar = varName
        prevIdx = index
        if (!emittedParents.has(varName)) {
          emittedParents.add(varName)
          queue.push(varName)
        }
      }
    }
  return walkStmts
}

const IDENT_CHAR_RE = /[\w$]/
const ASSIGN_AFTER_RE = /^\s*(?:[+\-*/%&|^]|<<|>>|>>>|\*\*|&&|\|\||\?\?)?=(?![=>])/
const UPDATE_AFTER_RE = /^\s*(?:\+\+|--)/
const CALL_AFTER_RE = /^\s*(?:\?\.\s*)?[(`]/
const UPDATE_BEFORE_RE = /(?:\+\+|--)\s*$/
const DELETE_BEFORE_RE = /\bdelete\s+$/

export function rewriteInvariantKeyReads(compiledBody: string, expr: string, keyVar: string): { code: string, replaced: number } {
  const len = expr.length
  let out = ''
  let last = 0
  let pos = 0
  let replaced = 0
  while ((pos = compiledBody.indexOf(expr, pos)) !== -1) {
    const before = pos > 0 ? compiledBody[pos - 1]! : ''
    const after = pos + len < compiledBody.length ? compiledBody[pos + len]! : ''
    const tail = compiledBody.slice(pos + len)
    const head = compiledBody.slice(Math.max(0, pos - 16), pos)
    const blocked = (before !== '' && (IDENT_CHAR_RE.test(before) || before === '.'))
      || (after !== '' && IDENT_CHAR_RE.test(after))
      || ASSIGN_AFTER_RE.test(tail)
      || UPDATE_AFTER_RE.test(tail)
      || CALL_AFTER_RE.test(tail)
      || UPDATE_BEFORE_RE.test(head)
      || DELETE_BEFORE_RE.test(head)
    if (!blocked) {
      out += compiledBody.slice(last, pos) + keyVar
      last = pos + len
      replaced++
    }
    pos += len
  }
  return replaced > 0 ? { code: out + compiledBody.slice(last), replaced } : { code: compiledBody, replaced: 0 }
}

export interface LoopHoistContext {
  rowSig: string
  idxSig: string | undefined
  keyVar: string
  keyExpr: string
  paramName: string | undefined
  keyPropName: string | undefined
  keyIdent: string | undefined
  rowBoundNames: ReadonlySet<string>
  keyUsed: boolean
  hoistedHandlers: string[]
}

function isNonRefId(node: Node, parent: Node | undefined): boolean {
  if (parent === undefined)
    return false
  return (parent.type === 'MemberExpression' && !parent.computed && parent.property === node)
    || (parent.type === 'Property' && !parent.computed && parent.key === node && !parent.shorthand)
    || (parent.type === 'LabeledStatement' && parent.label === node)
}

function isWriteOrCallTarget(node: Node, parent: Node | undefined): boolean {
  if (parent === undefined)
    return false
  return (parent.type === 'AssignmentExpression' && parent.left === node)
    || (parent.type === 'UpdateExpression' && parent.argument === node)
    || (parent.type === 'UnaryExpression' && parent.operator === 'delete' && parent.argument === node)
    || ((parent.type === 'ForInStatement' || parent.type === 'ForOfStatement') && parent.left === node)
    || (parent.type === 'CallExpression' && parent.callee === node)
}

function checkHoistIdentifier(
  node: Extract<Node, { type: 'Identifier' }>,
  ancestors: readonly Node[],
  shadowed: ReadonlySet<string>,
  inNonArrowFn: boolean,
  loopHoist: LoopHoistContext,
  state: { unsafe: boolean, usesKey: boolean },
): void {
  const parent = ancestors[ancestors.length - 1]
  if (isNonRefId(node, parent) || shadowed.has(node.name))
    return
  if (node.name === 'arguments') {
    if (!inNonArrowFn)
      state.unsafe = true
    return
  }
  if (node.name === loopHoist.keyIdent || (node.name === loopHoist.paramName && loopHoist.keyPropName === undefined)) {
    if (isWriteOrCallTarget(node, parent))
      state.unsafe = true
    else
      state.usesKey = true
    return
  }
  if (node.name === loopHoist.paramName && loopHoist.keyPropName !== undefined) {
    const gp = ancestors[ancestors.length - 2]
    if (parent?.type === 'MemberExpression' && !parent.computed && !parent.optional && parent.object === node && parent.property.type === 'Identifier' && parent.property.name === loopHoist.keyPropName && !isWriteOrCallTarget(parent, gp))
      state.usesKey = true
    else
      state.unsafe = true
    return
  }
  if (loopHoist.rowBoundNames.has(node.name))
    state.unsafe = true
}

function analyzeHoistableHandler(
  fn: ArrowFunctionExpression,
  loopHoist: LoopHoistContext,
  jsxNodes?: WeakSet<Node>,
): { ok: true, usesKey: boolean } | { ok: false } {
  if (fn.async || fn.params.length > 1 || (fn.params.length === 1 && fn.params[0]!.type !== 'Identifier') || containsJsx(fn.body, jsxNodes))
    return { ok: false }
  const initialShadow = new Set<string>()
  if (fn.params.length === 1 && fn.params[0]!.type === 'Identifier')
    initialShadow.add(fn.params[0]!.name)
  const state = { unsafe: false, usesKey: false }
  const ancestors: Node[] = []
  const visit = (node: Node | null | undefined, shadowed: Set<string>, inNonArrowFn: boolean): void => {
    if (state.unsafe || node == null)
      return
    if (node.type === 'ThisExpression') {
      if (!inNonArrowFn)
        state.unsafe = true
      return
    }
    if (node.type === 'Identifier') {
      checkHoistIdentifier(node, ancestors, shadowed, inNonArrowFn, loopHoist, state)
      return
    }
    if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration') {
      const next = new Set(shadowed)
      if (node.type !== 'ArrowFunctionExpression' && node.id !== null)
        next.add(node.id.name)
      for (const p of node.params)
        collectPatternNames(p, next)
      ancestors.push(node)
      visit(node.body, next, inNonArrowFn || node.type !== 'ArrowFunctionExpression')
      ancestors.pop()
      return
    }
    if (node.type === 'BlockStatement') {
      const next = new Set(shadowed)
      for (const s of node.body) {
        if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id !== null)
          next.add(s.id.name)
      }
      ancestors.push(node)
      for (const s of node.body) {
        if (s.type === 'VariableDeclaration') {
          for (const d of s.declarations) {
            visit(d.init, next, inNonArrowFn)
            collectPatternNames(d.id, next)
          }
        }
        else {
          visit(s, next, inNonArrowFn)
        }
      }
      ancestors.pop()
      return
    }
    if (node.type === 'CatchClause') {
      const next = new Set(shadowed)
      if (node.param !== null)
        collectPatternNames(node.param, next)
      ancestors.push(node)
      visit(node.body, next, inNonArrowFn)
      ancestors.pop()
      return
    }
    if (node.type.startsWith('TS')) {
      const inner = (node as { expression?: Node }).expression
      if (inner !== undefined)
        visit(inner, shadowed, inNonArrowFn)
      return
    }
    ancestors.push(node)
    walk(node, (child) => {
      if (child === node)
        return undefined
      visit(child, shadowed, inNonArrowFn)
      return false
    })
    ancestors.pop()
  }
  visit(fn.body, initialShadow, false)
  return state.unsafe ? { ok: false } : { ok: true, usesKey: state.usesKey }
}

/** Hoists a delegated arrow handler in a `loop()` row above `__loop(...)` when it only captures loop-invariant outer bindings plus `_k0`. */
export function tryHoistLoopEventHandler(opts: {
  expr: Node
  loopHoist: LoopHoistContext
  code: string
  scopeRewrites: ReadonlyMap<string, string>
  jsxNodes?: WeakSet<Node> | undefined
  freshVar: (prefix?: string) => string
  compileExpression: (node: Node, rewrites: ReadonlyMap<string, string>) => string
}): { handlerVar: string, dataVar: string | undefined } | undefined {
  const { expr, loopHoist, code, scopeRewrites, jsxNodes, freshVar, compileExpression } = opts
  const fn = unwrapTsExpr(expr)
  if (fn.type !== 'ArrowFunctionExpression')
    return undefined
  const analysis = analyzeHoistableHandler(fn, loopHoist, jsxNodes)
  if (!analysis.ok)
    return undefined
  const hoistRewrites = new Map(scopeRewrites)
  for (const name of loopHoist.rowBoundNames)
    hoistRewrites.delete(name)
  if (loopHoist.keyIdent !== undefined)
    hoistRewrites.set(loopHoist.keyIdent, loopHoist.keyVar)
  else if (loopHoist.paramName !== undefined && loopHoist.keyPropName === undefined)
    hoistRewrites.set(loopHoist.paramName, loopHoist.keyVar)
  else if (loopHoist.paramName !== undefined && loopHoist.keyPropName !== undefined)
    hoistRewrites.set(loopHoist.paramName, `${loopHoist.rowSig}.value`)
  const evParamNode = fn.params.length === 1 ? fn.params[0] as Extract<Node, { type: 'Identifier' }> : undefined
  if (evParamNode !== undefined)
    hoistRewrites.delete(evParamNode.name)
  let bodyCode = compileExpression(fn.body, hoistRewrites)
  if (analysis.usesKey && loopHoist.paramName !== undefined && loopHoist.keyPropName !== undefined)
    bodyCode = rewriteInvariantKeyReads(bodyCode, loopHoist.keyExpr, loopHoist.keyVar).code
  if (new RegExp(`\\b${loopHoist.rowSig}\\b`).test(bodyCode) || (loopHoist.idxSig !== undefined && new RegExp(`\\b${loopHoist.idxSig}\\b`).test(bodyCode)))
    return undefined
  if (unwrapParens(fn.body).type === 'ObjectExpression')
    bodyCode = `(${bodyCode})`
  const hVar = freshVar('_h')
  const evParam = evParamNode !== undefined ? code.slice(evParamNode.start, evParamNode.end) : ''
  if (analysis.usesKey) {
    loopHoist.keyUsed = true
    const dVar = evParam === '_d' ? freshVar('_d') : '_d'
    const eVar = evParam === '_e' ? freshVar('_e') : '_e'
    const kInit = `${loopHoist.keyVar} = ${eVar} && ${dVar}`
    const paramsStr = evParam !== '' ? `${dVar}, ${eVar}, ${kInit}, ${evParam} = ${eVar} || ${dVar}` : `${dVar}, ${eVar}, ${kInit}`
    loopHoist.hoistedHandlers.push(`const ${hVar} = (${paramsStr}) => ${bodyCode};`)
    return { handlerVar: hVar, dataVar: loopHoist.keyVar }
  }
  loopHoist.hoistedHandlers.push(`const ${hVar} = (${evParam}) => ${bodyCode};`)
  return { handlerVar: hVar, dataVar: undefined }
}

function isPlainInitObject(node: Node): boolean {
  const cur = unwrapTsExpr(node)
  if (cur.type !== 'ObjectExpression')
    return false
  for (const prop of cur.properties) {
    if (prop.type !== 'Property' || prop.kind !== 'init')
      return false
  }
  return true
}

/** Names provably never holding a reactive `store()` proxy (local plain-object `const`s or known primitives). */
export function collectStaticStyleNames(program: Program, primitiveVars: ReadonlySet<string>): Set<string> {
  const safe = new Set<string>(primitiveVars)
  const unsafe = new Set<string>()
  const mark = (pat: Node | null | undefined): void => {
    if (pat != null)
      collectPatternNames(pat, unsafe)
  }
  walk(program, (n) => {
    if (n.type === 'VariableDeclaration') {
      for (const d of n.declarations) {
        if (n.kind === 'const' && d.id.type === 'Identifier' && d.init !== null && isPlainInitObject(d.init))
          safe.add(d.id.name)
        else if (n.kind !== 'const' || d.id.type !== 'Identifier' || !primitiveVars.has(d.id.name))
          mark(d.id)
      }
      return
    }
    if (n.type === 'ImportSpecifier' || n.type === 'ImportDefaultSpecifier' || n.type === 'ImportNamespaceSpecifier')
      mark(n.local)
    else if (n.type === 'CatchClause')
      mark(n.param)
    else if (n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration')
      mark(n.id)
    if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') {
      for (const p of n.params)
        mark(p)
    }
  })
  for (const name of unsafe)
    safe.delete(name)
  return safe
}

const SUB_VAR_RE = /__SUB_\d+/g

export function addSlot(map: Map<string, Set<number>>, parentVar: string, idx: number): void {
  let s = map.get(parentVar)
  if (s === undefined) {
    s = new Set()
    map.set(parentVar, s)
  }
  s.add(idx)
}

function remapSlotMap(map: Map<string, Set<number>>, aliases: ReadonlyMap<string, string>): void {
  if (map.size === 0)
    return
  const moved: [string, string, Set<number>][] = []
  for (const [k, v] of map) {
    const target = aliases.get(k)
    if (target !== undefined)
      moved.push([k, target, v])
  }
  for (const [from, to, v] of moved) {
    map.delete(from)
    map.set(to, v)
  }
}

export function requestWalkChild(
  tree: { childRefs: Map<string, string>, walkPlan: WalkItem[] },
  parentVar: string,
  index: number,
  freshVar: (prefix?: string) => string,
): string {
  const key = `${parentVar}:${index}`
  const existing = tree.childRefs.get(key)
  if (existing !== undefined)
    return existing
  const v = freshVar('_e')
  tree.childRefs.set(key, v)
  tree.walkPlan.push({ parentVar, index, varName: v })
  return v
}

export function resolveElementAliases(tree: {
  varAliases: Map<string, string>
  walkPlan: WalkItem[]
  ops: string[]
  textSlotsByParent: Map<string, Set<number>>
  rangeSlotsByParent: Map<string, Set<number>>
}): void {
  const { varAliases, walkPlan, ops, textSlotsByParent, rangeSlotsByParent } = tree
  if (varAliases.size === 0)
    return
  for (let i = 0; i < walkPlan.length; i++) {
    const item = walkPlan[i]!
    const mapped = varAliases.get(item.parentVar)
    if (mapped !== undefined)
      item.parentVar = mapped
  }
  remapSlotMap(textSlotsByParent, varAliases)
  remapSlotMap(rangeSlotsByParent, varAliases)
  const replaceFn = (match: string): string => varAliases.get(match) ?? match
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    if (op.includes('__SUB_'))
      ops[i] = op.replace(SUB_VAR_RE, replaceFn)
  }
}
