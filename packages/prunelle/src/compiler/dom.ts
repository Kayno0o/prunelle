// Prunelle Client DOM compiler: compiles TSX to hoisted template() clones, child-path walks,
// delegated events, compiler-safe destructured props, reactive spreads, and shared balanced hydration markers.

import type { ArrowFunctionExpression, BlockStatement, Function as OxcFunction, JSXChild, JSXElement, JSXFragment, Node } from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import type { LoopHoistContext, WalkItem } from './emit'
import type { LocalTypeMap } from './expr-context'
import type { ExprContext, HydrationMarker, MapCallMatch } from './shared'

import { analyzeModule, getExprContext, loadDeclarations, parseTsx } from './analyze'
import { walk } from './ast'
import { createDevSourceAttr } from './dev-source'
import { coalesceLeafEffects, collectStaticStyleNames, compileElementAttributes, compileRawTextChildren, formatSetTextOp, pushTextSlotOp, resolveComponentCallee } from './dom-attrs'
import { addSlot, asGetter, asThunk, emitWalkStatements, MATHML_CHILD_TAGS, moduleHeader, requestWalkChild, resolveElementAliases, runtimeAlias, SVG_CHILD_TAGS, unwrapStaticKeyOps } from './emit'
import { SourceEditor } from './patch'
import { compileParamList, createPropCompiler, hasLazyJsxDecl, isStaticPropExpr, withoutBindings } from './props'
import { extractBlockKeyExpr, extractKeyExpr, literalArrayConsts, rewriteFreeIdentifiers } from './scope'
import { cleanJsxText, compilesToBranch, containsJsx, decodeHtmlEntities, escapeStaticText, filterMeaningfulChildren, isComponentTag, isJsxNode, jsxTagName, matchJsxMapCall, planChildSlots, RAW_TEXT_ELEMENTS, resolvePrunelleTag, unwrapParens, unwrapTsExpr, VOID_ELEMENTS } from './shared'

export interface CompileDomOptions {
  analysis?: ModuleAnalysis | undefined
  /** Imported `interface` / `type` declarations resolved by the module graph so SSR and DOM slot planning agree across files. */
  externalTypes?: LocalTypeMap | undefined
  /** Project root for dev-only `data-pru-src="file:line:col"` attributes; omit in production. */
  devSourceRoot?: string | undefined
}

export interface CompileDomResult {
  code: string
  analysis: ModuleAnalysis
}

interface DomCompilerCtx {
  code: string
  analysis: ModuleAnalysis
  jsxNodes: WeakSet<Node>
  exprContext: ExprContext
  staticArrays: ReadonlySet<string>
  staticStyleNames: ReadonlySet<string>
  devSrc: (el: JSXElement, tag: string) => string
  templates: { name: string, html: string, isSvg?: boolean, ns?: 1 | 2 | undefined, tag?: string | undefined }[]
  delegatedEvents: Set<string>
  svgDepth: number
  mathDepth: number
  clientOnlyDepth: number
  currentRowSig: string | undefined
  loopHoist: LoopHoistContext | undefined
  alias: (name: string) => string
  use: (name: string) => string
  freshVar: (prefix?: string) => string
  nextVarId: () => number
  compileExpression: (node: Node, scopeRewrites: ReadonlyMap<string, string>) => string
  compileLoopRow: ReturnType<typeof createPropCompiler>['compileLoopRow']
  withPrelude: ReturnType<typeof createPropCompiler>['withPrelude']
}

interface ElementTreeState {
  ops: string[]
  depKeys: Map<number, string>
  walkPlan: WalkItem[]
  childRefs: Map<string, string>
  textSlotsByParent: Map<string, Set<number>>
  rangeSlotsByParent: Map<string, Set<number>>
  varAliases: Map<string, string>
}

function requestTreeChild(ctx: DomCompilerCtx, tree: ElementTreeState, parentVar: string, index: number): string {
  return requestWalkChild(tree, parentVar, index, ctx.freshVar)
}

function withRowSig<T>(ctx: DomCompilerCtx, sig: string | undefined, fn: () => T): T {
  const prev = ctx.currentRowSig
  ctx.currentRowSig = sig
  try { return fn() }
  finally { ctx.currentRowSig = prev }
}

function compileComponentCall(ctx: DomCompilerCtx, node: JSXElement, scopeRewrites: ReadonlyMap<string, string>): string {
  return withRowSig(ctx, undefined, () => {
    const tag = jsxTagName(node.openingElement.name)
  // `Catch` itself stays server-side, so the `prunelle` an island imports does not pull the DOM runtime into every client build.
  const callee = resolvePrunelleTag(tag, ctx.analysis.imports) === 'Catch' ? ctx.use('catchBoundary') : resolveComponentCallee(tag, scopeRewrites)
  const attrs = node.openingElement.attributes
  const hasSpread = attrs.some(a => a.type === 'JSXSpreadAttribute')
  const segments: string[] = []
  let currentObj: string[] = []
  const flushObj = () => {
    if (currentObj.length > 0) {
      segments.push(`{ ${currentObj.join(', ')} }`)
      currentObj = []
    }
  }

  for (const attr of attrs) {
    if (attr.type === 'JSXSpreadAttribute') {
      flushObj()
      segments.push(`(${ctx.compileExpression(attr.argument, scopeRewrites)})`)
      continue
    }
    const name = jsxTagName(attr.name)
    if (name === 'key' || name === '$hydrate') continue
    const propKey = /^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)
    if (attr.value === null) currentObj.push(`${propKey}: true`)
    else if (attr.value.type === 'Literal') currentObj.push(`${propKey}: ${JSON.stringify(attr.value.value)}`)
    else if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
      const expr = attr.value.expression
      const exprCode = ctx.compileExpression(expr, scopeRewrites)
      currentObj.push(isStaticPropExpr(expr, scopeRewrites) ? `${propKey}: ${exprCode}` : `get ${propKey}() { return ${exprCode} }`)
    }
  }

  const meaningful = filterMeaningfulChildren(node.children)
  const wrapChild = (expr: string): string => tag === 'Fragment' ? asGetter('children', expr) : `get children() { return globalThis.__pruP ? {} : ${expr} }`
  let hoisted = ''
  if (meaningful.length === 1) {
    const child = meaningful[0]!
    if (child.type === 'JSXText')
      currentObj.push(`children: ${JSON.stringify(decodeHtmlEntities(cleanJsxText(child.value)))}`)
    else if (isJsxNode(child))
      currentObj.push(wrapChild(compileRootJsx(ctx, child, scopeRewrites)))
    else if (child.type === 'JSXExpressionContainer' && tag !== 'Fragment' && isConditionalExpr(ctx, child.expression)) {
      const valueVar = ctx.freshVar('_c')
      hoisted = `const ${valueVar} = ${compileChildValue(ctx, child.expression, scopeRewrites, true)};`
      currentObj.push(`get children() { return ${valueVar}() }`)
    }
    else if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression') {
      currentObj.push(tag === 'Fragment' || matchJsxMapCall(child.expression, ctx.jsxNodes) !== undefined
        ? wrapChild(compileFragmentChildren(ctx, node.children, scopeRewrites))
        : asGetter('children', ctx.compileExpression(child.expression, scopeRewrites)))
    }
  }
  else if (meaningful.length > 1) {
    currentObj.push(wrapChild(compileFragmentChildren(ctx, node.children, scopeRewrites)))
  }

  flushObj()
  const props = !hasSpread || segments.length === 1 ? segments[0] ?? '{}' : `${ctx.use('mergeProps')}(${segments.join(', ')})`
  return hoisted ? `(() => { ${hoisted} return ${callee}(${props}); })()` : `${callee}(${props})`
  })
}

// A conditional that only renders text re-renders cheaply, without branch().
function isConditionalExpr(ctx: DomCompilerCtx, expr: Node): boolean {
  return compilesToBranch(expr, ctx.jsxNodes, ctx.exprContext)
}

/** Compiles a `.map()` JSX loop into either `__eachStatic` or keyed `__loop`, reusable for both element children and fragments. */
function compileLoopCall(
  ctx: DomCompilerCtx,
  match: MapCallMatch,
  scopeRewrites: ReadonlyMap<string, string>,
  skipArg = '',
  noHydrate = false,
): { isStatic: boolean, hoisted: string[], call: (p: string, a: string, end?: string) => string } {
  const rawEach = ctx.compileExpression(match.target, scopeRewrites)
  const eachCode = match.optional ? `(${rawEach}) ?? false` : rawEach
  const params = match.params
  const firstParam = params[0]
  const secondParam = params[1]
  const idxParam = secondParam?.type === 'Identifier'
    ? secondParam.name
    : secondParam?.type === 'AssignmentPattern' && secondParam.left.type === 'Identifier'
      ? secondParam.left.name
      : undefined

  // Fast path: a const array literal (e.g. `NAV.map(...)`) renders once through `eachStatic`.
  const isStaticArr = !match.optional && match.target.type === 'Identifier' && ctx.staticArrays.has(match.target.name) && !scopeRewrites.has(match.target.name)
  if (isStaticArr) {
    const rawParams = compileParamList(ctx.code, params, scopeRewrites, ctx.compileExpression)
    const shadowed = withoutBindings(scopeRewrites, params)
    const prevHoist = ctx.loopHoist
    ctx.loopHoist = undefined
    let rowBody: string
    try {
      rowBody = withRowSig(ctx, undefined, () => match.isJsxBody ? compileRootJsx(ctx, match.body as JSXElement | JSXFragment, shadowed) : ctx.compileExpression(match.body, shadowed))
    }
    finally {
      ctx.loopHoist = prevHoist
    }
    return {
      isStatic: true,
      hoisted: [],
      call: (p, a) => `${ctx.use('eachStatic')}(${p}, ${a}, ${eachCode}, (${rawParams}) => ${rowBody}${skipArg})`,
    }
  }

  const keyAst = match.isJsxBody ? extractKeyExpr(match.body) : extractBlockKeyExpr(match.body as BlockStatement)
  const rowSig = ctx.freshVar('_r')
  const idxSig = idxParam !== undefined ? ctx.freshVar('_i') : undefined
  const keyRewrites = withoutBindings(scopeRewrites, params)
  const { keyFn, rowRewrites, prelude, invariantKey } = ctx.compileLoopRow({ firstParam, idxParam, keyAst, rowSig, idxSig, body: match.body, scopeRewrites, keyRewrites })
  if (idxParam !== undefined && idxSig !== undefined)
    rowRewrites.set(idxParam, `${idxSig}.value`)

  const t = unwrapTsExpr(match.target)
  const isEmptyInit = !match.optional && t.type === 'MemberExpression' && !t.computed && !t.optional && t.object.type === 'Identifier' && t.property.type === 'Identifier' && t.property.name === 'value' && !scopeRewrites.has(t.object.name) && ctx.exprContext.emptyInitSignals.has(t.object.name)
  const isClientOnly = noHydrate && skipArg === '' && isEmptyInit
  const prevHoist = ctx.loopHoist
  ctx.loopHoist = invariantKey
  if (isClientOnly)
    ctx.clientOnlyDepth++
  let rawRowBody: string
  try {
    rawRowBody = withRowSig(ctx, match.isJsxBody ? rowSig : undefined, () => match.isJsxBody ? compileRootJsx(ctx, match.body as JSXElement | JSXFragment, rowRewrites) : ctx.compileExpression(match.body, rowRewrites))
  }
  finally {
    if (isClientOnly)
      ctx.clientOnlyDepth--
    ctx.loopHoist = prevHoist
  }
  const rowBody = unwrapStaticKeyOps(ctx.withPrelude(rawRowBody, match.body, prelude), ctx.alias, ctx.use)
  const rowParams = idxSig !== undefined ? `${rowSig}, ${idxSig}` : rowSig
  return {
    isStatic: false,
    hoisted: invariantKey?.hoistedHandlers ?? [],
    call: (p, a, end) => a === 'null' && skipArg === '' && isEmptyInit
      ? `${ctx.use('loopClient')}(${p}, () => ${eachCode}, ${keyFn}, (${rowParams}) => ${rowBody})`
      : `${ctx.use('loop')}(${p}, ${a}, () => ${eachCode}, ${keyFn}, (${rowParams}) => ${rowBody}${end !== undefined ? `, 0, ${end}` : skipArg})`,
  }
}

function compileFragLoop(ctx: DomCompilerCtx, match: MapCallMatch, scopeRewrites: ReadonlyMap<string, string>): string {
  const compiled = compileLoopCall(ctx, match, scopeRewrites)
  const pVar = ctx.freshVar('_p')
  const mVar = ctx.freshVar('_m')
  const body = compiled.hoisted.length > 0 ? `{ ${compiled.hoisted.join(' ')} ${compiled.call(pVar, mVar)}; }` : compiled.call(pVar, mVar)
  return `${ctx.use('fragRange')}((${pVar}, ${mVar}) => ${body}${compiled.isStatic ? '' : ', true'})`
}

function compileShowBranch(ctx: DomCompilerCtx, node: Node, mapMatch: MapCallMatch | undefined, scopeRewrites: ReadonlyMap<string, string>): string {
  return withRowSig(ctx, undefined, () => mapMatch !== undefined
    ? compileFragLoop(ctx, mapMatch, scopeRewrites)
    : isJsxNode(node) ? compileRootJsx(ctx, node, scopeRewrites) : ctx.compileExpression(node, scopeRewrites))
}

function emitTextSlotOp(
  ctx: DomCompilerCtx,
  tree: ElementTreeState,
  elVar: string,
  domIndex: number,
  marker: HydrationMarker,
  open: string,
  close: string,
  exprCode: string,
  expr: Node,
  scopeRewrites: ReadonlyMap<string, string>,
): { html: string, nextIndex: number } {
  const txtVar = ctx.freshVar('_txt')
  let html: string
  let nextIndex: number
  if (marker === 'none') {
    html = ' '
    nextIndex = domIndex + 1
    // Inside a client-only loop (e.g. `loopClient`), every row is freshly cloned from a template with this exact `' '` text node, so `firstChild` is guaranteed to be that Text node.
    tree.ops.push(ctx.clientOnlyDepth > 0 ? `const ${txtVar} = ${elVar}.firstChild;` : `const ${txtVar} = ${ctx.use('firstText')}(${elVar});`)
  }
  else {
    const markerVar = requestTreeChild(ctx, tree, elVar, domIndex)
    if (marker === 'text') {
      html = `${open} ${close}`
      addSlot(tree.textSlotsByParent, elVar, domIndex + 1)
      nextIndex = domIndex + 3
    }
    else {
      html = `${open} `
      nextIndex = domIndex + 2
    }
    tree.ops.push(`const ${txtVar} = ${ctx.use('textAfter')}(${markerVar});`)
  }
  pushTextSlotOp(tree.ops, tree.depKeys, txtVar, exprCode, expr, scopeRewrites, ctx.use, ctx.exprContext, ctx.loopHoist)
  return { html, nextIndex }
}

function buildElementHtml(
  ctx: DomCompilerCtx,
  tree: ElementTreeState,
  el: JSXElement,
  elVar: string,
  scopeRewrites: ReadonlyMap<string, string>,
): string {
  const tag = jsxTagName(el.openingElement.name)
  const rawTextTag = RAW_TEXT_ELEMENTS.has(tag) || tag === 'textarea' || (tag === 'title' && ctx.svgDepth === 0) ? tag as 'style' | 'script' | 'textarea' | 'title' : undefined
  const postChildOps: string[] = []
  const attrHtml = compileElementAttributes({
    el, tag, inSvg: ctx.svgDepth > 0, elVar, scopeRewrites, staticStyleNames: ctx.staticStyleNames, code: ctx.code, jsxNodes: ctx.jsxNodes, loopHoist: ctx.loopHoist, ops: tree.ops, depKeys: tree.depKeys,
    postChildOps, delegatedEvents: ctx.delegatedEvents, use: ctx.use, freshVar: ctx.freshVar, compileExpression: ctx.compileExpression,
  })

  let html = `<${tag}${ctx.devSrc(el, tag)}${attrHtml}>`
  if (VOID_ELEMENTS.has(tag))
    return html

  if (rawTextTag !== undefined) {
    html += compileRawTextChildren(el, rawTextTag, elVar, scopeRewrites, tree.ops, ctx.use, ctx.compileExpression)
    for (const op of postChildOps)
      tree.ops.push(op)
    return `${html}</${tag}>`
  }

  const planned = planChildSlots(el.children, { jsxNodes: ctx.jsxNodes, exprContext: ctx.exprContext })
  let domIndex = 0
  let prevWasStaticText = false

  const claimRangeAnchor = (marker: HydrationMarker, open: string, close: string): [startVar: string, endVar: string | undefined] => {
    if (marker !== 'range')
      return ['null', undefined]
    const startVar = requestTreeChild(ctx, tree, elVar, domIndex)
    const endVar = requestTreeChild(ctx, tree, elVar, domIndex + 1)
    html += open + close
    addSlot(tree.rangeSlotsByParent, elVar, domIndex + 1)
    domIndex += 2
    return [startVar, endVar]
  }

  // A value that reads no signal is inserted once, without an effect.
  const emitInsert = (valueCode: string, marker: HydrationMarker, open: string, close: string, isStatic = false): void => {
    const call = isStatic ? `${ctx.use('insertStatic')}(${elVar}, ${valueCode}` : `${ctx.use('insert')}(${elVar}, ${valueCode}`
    if (marker === 'none') {
      tree.ops.push(`${call}, null, null);`)
    }
    else if (marker === 'range-open') {
      const startVar = requestTreeChild(ctx, tree, elVar, domIndex)
      html += open
      domIndex++
      tree.ops.push(`${call}, null, ${startVar});`)
    }
    else {
      const startVar = requestTreeChild(ctx, tree, elVar, domIndex)
      const endVar = requestTreeChild(ctx, tree, elVar, domIndex + 1)
      html += open + close
      addSlot(tree.rangeSlotsByParent, elVar, domIndex + 1)
      domIndex += 2
      tree.ops.push(`${call}, ${endVar}, ${startVar});`)
    }
  }


  const prevSvgDepth = ctx.svgDepth
  const prevMathDepth = ctx.mathDepth
  if (tag === 'svg') { ctx.svgDepth = 1; ctx.mathDepth = 0 }
  else if (tag === 'math') { ctx.svgDepth = 0; ctx.mathDepth = 1 }
  else if (tag === 'foreignObject') { ctx.svgDepth = 0; ctx.mathDepth = 0 }

  try {
    for (const { slot, marker, open, close, nodeCapable } of planned) {
      if (slot.kind === 'static-text') {
        html += escapeStaticText(slot.fromLiteral ? slot.text : decodeHtmlEntities(slot.text))
        if (!prevWasStaticText) {
          domIndex++
          prevWasStaticText = true
        }
        continue
      }

      prevWasStaticText = false

      if (slot.kind === 'element') {
        const subOpsBefore = tree.ops.length
        const subWalkBefore = tree.walkPlan.length
        const placeholderVar = `__SUB_${ctx.nextVarId()}`
        const subHtml = buildElementHtml(ctx, tree, slot.node, placeholderVar, scopeRewrites)
        if (tree.ops.length > subOpsBefore || tree.walkPlan.length > subWalkBefore)
          tree.varAliases.set(placeholderVar, requestTreeChild(ctx, tree, elVar, domIndex))
        html += subHtml
        domIndex++
        continue
      }

      if (slot.kind === 'component' || slot.kind === 'fragment') {
        const renderedCode = slot.kind === 'component'
          ? compileComponentCall(ctx, slot.node, scopeRewrites)
          : compileRootJsx(ctx, slot.node, scopeRewrites)
        emitInsert(asThunk(renderedCode), marker, open, close)
        continue
      }

      if (slot.kind === 'loop') {
        const [anchorVar, endVar] = claimRangeAnchor(marker, open, close)
        const skipArg = marker === 'none' && domIndex > 0 ? `, ${domIndex}` : ''
        const compiled = compileLoopCall(ctx, slot.match, scopeRewrites, skipArg, anchorVar === 'null')
        for (const h of compiled.hoisted)
          tree.ops.push(h)
        tree.ops.push(`${compiled.call(elVar, anchorVar, compiled.isStatic ? undefined : endVar)};`)
        continue
      }

      if (slot.kind === 'and-show') {
        const [anchorVar, endVar] = claimRangeAnchor(marker, open, close)
        const whenCode = ctx.compileExpression(slot.expr.left, scopeRewrites)
        const trueCode = compileShowBranch(ctx, slot.right, slot.rightMap, scopeRewrites)
        tree.ops.push(`${ctx.use('show')}(${elVar}, ${anchorVar}, () => ${whenCode}, ${asThunk(trueCode)}${endVar !== undefined ? `, undefined, ${endVar}` : ''});`)
        continue
      }

      if (slot.kind === 'ternary-show') {
        const [anchorVar, endVar] = claimRangeAnchor(marker, open, close)
        const whenCode = ctx.compileExpression(slot.expr.test, scopeRewrites)
        const trueCode = compileShowBranch(ctx, slot.cons, slot.consMap, scopeRewrites)
        const falseCode = compileShowBranch(ctx, slot.alt, slot.altMap, scopeRewrites)
        tree.ops.push(`${ctx.use('show')}(${elVar}, ${anchorVar}, () => ${whenCode}, ${asThunk(trueCode)}, ${asThunk(falseCode)}${endVar !== undefined ? `, ${endVar}` : ''});`)
        continue
      }

      if (nodeCapable && isConditionalExpr(ctx, slot.expr)) {
        emitInsert(compileChildValue(ctx, slot.expr, scopeRewrites), marker, open, close)
        continue
      }
      const exprCode = ctx.compileExpression(slot.expr, scopeRewrites)
      if (nodeCapable) {
        const isStatic = isStaticPropExpr(slot.expr, scopeRewrites)
        emitInsert(isStatic ? exprCode : `() => ${exprCode}`, marker, open, close, isStatic)
      }
      else {
        const res = emitTextSlotOp(ctx, tree, elVar, domIndex, marker, open, close, exprCode, slot.expr, scopeRewrites)
        html += res.html
        domIndex = res.nextIndex
      }
    }
  }
  finally {
    ctx.svgDepth = prevSvgDepth
    ctx.mathDepth = prevMathDepth
  }

  for (const op of postChildOps)
    tree.ops.push(op)

  return `${html}</${tag}>`
}

function compileElementTree(ctx: DomCompilerCtx, rootEl: JSXElement, scopeRewrites: ReadonlyMap<string, string>): string {
  const rootVar = ctx.freshVar('_e')
  const tree: ElementTreeState = {
    ops: [], depKeys: new Map(), walkPlan: [], childRefs: new Map(),
    textSlotsByParent: new Map(), rangeSlotsByParent: new Map(), varAliases: new Map(),
  }

  const rootTag = jsxTagName(rootEl.openingElement.name)
  // A root only SVG or MathML has puts its dynamic children in that namespace too.
  const prevSvgDepth = ctx.svgDepth
  const prevMathDepth = ctx.mathDepth
  if (prevSvgDepth === 0 && prevMathDepth === 0) {
    if (SVG_CHILD_TAGS.has(rootTag)) ctx.svgDepth = 1
    else if (MATHML_CHILD_TAGS.has(rootTag)) ctx.mathDepth = 1
  }
  let html: string
  try {
    html = buildElementHtml(ctx, tree, rootEl, rootVar, scopeRewrites)
  }
  finally {
    ctx.svgDepth = prevSvgDepth
    ctx.mathDepth = prevMathDepth
  }
  resolveElementAliases(tree)
  coalesceLeafEffects(tree.ops, tree.depKeys, ctx.alias, ctx.currentRowSig, ctx.freshVar)

  const tmplName = ctx.freshVar('_t')
  const ns: 1 | 2 | undefined = (ctx.mathDepth > 0 ? rootTag !== 'math' : MATHML_CHILD_TAGS.has(rootTag))
    ? 2
    : (ctx.svgDepth > 0 ? rootTag !== 'svg' : SVG_CHILD_TAGS.has(rootTag)) ? 1 : undefined
  ctx.templates.push({ name: tmplName, html, ns })

  const walkStmts = emitWalkStatements(rootVar, tree.walkPlan, tree.textSlotsByParent, tree.rangeSlotsByParent, ctx.use)
  if (walkStmts.length === 0 && tree.ops.length === 0)
    return `${tmplName}()`

  return `(() => { const ${rootVar} = ${tmplName}(); ${walkStmts.join(' ')} ${tree.ops.join(' ')} return ${rootVar}; })()`
}

// The value function of a dynamic child: `&&` and `?:` go through `branch()`, `||` and `??` through `fallback()`, and `.map()` branches through keyed `fragRange(__loop)` (#564, #568, #577).
function compileChildValue(ctx: DomCompilerCtx, expr: Node, scopeRewrites: ReadonlyMap<string, string>, wrapJsx = false): string {
  return withRowSig(ctx, undefined, () => {
    const node = unwrapParens(expr)
    const conditional = isConditionalExpr(ctx, node)
    if (conditional && node.type === 'LogicalExpression') {
      const left = `() => (${ctx.compileExpression(node.left, scopeRewrites)})`
      const right = compileChildValue(ctx, node.right, scopeRewrites, wrapJsx)
      return node.operator === '&&'
        ? `${ctx.use('branch')}(${left}, ${right})`
        : `${ctx.use('fallback')}(${left}, ${right}, ${node.operator === '??'})`
    }
    if (conditional && node.type === 'ConditionalExpression')
      return `${ctx.use('branch')}(() => (${ctx.compileExpression(node.test, scopeRewrites)}), ${compileChildValue(ctx, node.consequent, scopeRewrites, wrapJsx)}, ${compileChildValue(ctx, node.alternate, scopeRewrites, wrapJsx)})`
    const mapMatch = matchJsxMapCall(node, ctx.jsxNodes)
    if (mapMatch !== undefined) {
      const loopExpr = compileFragLoop(ctx, mapMatch, scopeRewrites)
      return wrapJsx ? `() => (globalThis.__pruP ? {} : ${loopExpr})` : asThunk(loopExpr)
    }
    if (wrapJsx && isJsxNode(node))
      return `() => (globalThis.__pruP ? {} : ${compileRootJsx(ctx, node, scopeRewrites)})`
    return `() => (${ctx.compileExpression(node, scopeRewrites)})`
  })
}

function compileFragmentChildren(ctx: DomCompilerCtx, children: readonly JSXChild[], scopeRewrites: ReadonlyMap<string, string>): string {
  const planned = planChildSlots(children, { jsxNodes: ctx.jsxNodes, exprContext: ctx.exprContext, inFragment: true })
  if (planned.length === 0)
    return 'null'

  const hasSiblings = planned.length > 1
  // Coalesce consecutive static-text slots (e.g. `<>a{"b"}c</>`) so DOM matches the single merged SSR text node.
  const items: string[] = []
  let pendingStatic: string | undefined
  const flushStatic = () => {
    if (pendingStatic !== undefined) {
      items.push(`${ctx.use('fragText')}(${JSON.stringify(pendingStatic)})`)
      pendingStatic = undefined
    }
  }

  const emitFragRangeOp = (body: (pVar: string, mVar: string) => string, needsRemoveChild: boolean): string => {
    const pVar = ctx.freshVar('_p')
    const mVar = ctx.freshVar('_m')
    return `${ctx.use('fragRange')}((${pVar}, ${mVar}) => ${body(pVar, mVar)}${needsRemoveChild ? ', true' : ''})`
  }

  for (const { slot, marker } of planned) {
    if (slot.kind === 'static-text') {
      const decoded = slot.fromLiteral ? slot.text : decodeHtmlEntities(slot.text)
      pendingStatic = pendingStatic === undefined ? decoded : pendingStatic + decoded
      continue
    }
    flushStatic()

    if (slot.kind === 'element') items.push(compileRootJsx(ctx, slot.node, scopeRewrites))
    else if (slot.kind === 'component' || slot.kind === 'fragment') {
      const rendered = compileRootJsx(ctx, slot.node, scopeRewrites)
      items.push(hasSiblings ? `${ctx.use('fragInsert')}(${asThunk(rendered)})` : rendered)
    }
    else if (slot.kind === 'loop') items.push(compileFragLoop(ctx, slot.match, scopeRewrites))
    else if (slot.kind === 'and-show') {
      const whenCode = ctx.compileExpression(slot.expr.left, scopeRewrites)
      const trueCode = compileShowBranch(ctx, slot.right, slot.rightMap, scopeRewrites)
      items.push(emitFragRangeOp((p, m) => `${ctx.use('show')}(${p}, ${m}, () => ${whenCode}, ${asThunk(trueCode)})`, false))
    }
    else if (slot.kind === 'ternary-show') {
      const whenCode = ctx.compileExpression(slot.expr.test, scopeRewrites)
      const trueCode = compileShowBranch(ctx, slot.cons, slot.consMap, scopeRewrites)
      const falseCode = compileShowBranch(ctx, slot.alt, slot.altMap, scopeRewrites)
      items.push(emitFragRangeOp((p, m) => `${ctx.use('show')}(${p}, ${m}, () => ${whenCode}, ${asThunk(trueCode)}, ${asThunk(falseCode)})`, false))
    }
    else if (marker === 'range') items.push(`${ctx.use('fragInsert')}(${compileChildValue(ctx, slot.expr, scopeRewrites)})`)
    else {
      const exprCode = ctx.compileExpression(slot.expr, scopeRewrites)
      const tVar = ctx.freshVar('_t')
      items.push(`(() => { const ${tVar} = ${ctx.use('fragText')}("", true); ${formatSetTextOp(tVar, `(${exprCode})`, slot.expr, scopeRewrites, ctx.use, ctx.exprContext, ctx.loopHoist)} return ${tVar}; })()`)
    }
  }
  flushStatic()

  return items.length === 1 ? items[0]! : `${ctx.use('frag')}(${items.join(', ')})`
}

function compileRootJsx(ctx: DomCompilerCtx, node: JSXElement | JSXFragment, scopeRewrites: ReadonlyMap<string, string>): string {
  if (node.type === 'JSXFragment')
    return compileFragmentChildren(ctx, node.children, scopeRewrites)
  return isComponentTag(jsxTagName(node.openingElement.name))
    ? compileComponentCall(ctx, node, scopeRewrites)
    : compileElementTree(ctx, node, scopeRewrites)
}

export function compileDom(filename: string, code: string, options: CompileDomOptions = {}): CompileDomResult {
  const program = options.analysis?.program ?? parseTsx(filename, code)
  const analysis = options.analysis ?? analyzeModule(filename, code, program)

  if (!analysis.hasJsx && !analysis.hasLoadExport)
    return { code, analysis }

  const staticArrays = literalArrayConsts(program)
  const loadNodes = new Set<Node>(loadDeclarations(program))
  const jsxNodes = analysis.jsxNodes
  const exprContext = getExprContext(analysis, options.externalTypes)
  const staticStyleNames = collectStaticStyleNames(program, exprContext.primitiveVars)
  const devSrc = createDevSourceAttr(filename, code, options.devSourceRoot)

  const editor = new SourceEditor(code)
  const used = new Set<string>()
  const templates: { name: string, html: string, isSvg?: boolean, ns?: 1 | 2 | undefined, tag?: string | undefined }[] = []
  const delegatedEvents = new Set<string>()
  const taken = new Set(code.match(/\b_[\w$]*/g))
  const counters = new Map<string, number>()
  let varCounter = 0

  const alias = runtimeAlias(code)
  const use = (name: string): string => {
    used.add(name)
    return alias(name)
  }
  const freshVar = (prefix = '_e'): string => {
    let n = counters.get(prefix) ?? 0
    let name: string
    do {
      name = `${prefix}${n++}`
    } while (taken.has(name))
    counters.set(prefix, n)
    taken.add(name)
    return name
  }

  // Client builds keep the `load` binding, so every export form stays valid, and drop its server-only code.
  for (const node of loadNodes) {
    if (node.type === 'FunctionDeclaration' && node.id !== null)
      editor.replace(node.start, node.end, `const ${node.id.name} = undefined`)
    else
      editor.replace(node.start, node.end, 'undefined')
  }

  const { compileLoopRow, withPrelude, extractDestructuredParam, buildCompiledFunction, processFunction } = createPropCompiler({
    code,
    editor,
    jsxNodes,
    use,
    freshVar,
    compileExpression: (node, rewrites) => compileExpression(node, rewrites),
  })

  function compileNestedComponent(fn: ArrowFunctionExpression | OxcFunction, outerRewrites: ReadonlyMap<string, string>): string | undefined {
    if (!containsJsx(fn.body, jsxNodes))
      return undefined
    if (extractDestructuredParam(fn.params[0]) === undefined && !hasLazyJsxDecl(fn.body))
      return undefined
    const prevHoist = ctx.loopHoist
    ctx.loopHoist = undefined
    try {
      return withRowSig(ctx, undefined, () => buildCompiledFunction(fn, outerRewrites))
    }
    finally {
      ctx.loopHoist = prevHoist
    }
  }

  function compileExpression(node: Node, scopeRewrites: ReadonlyMap<string, string>): string {
    return withRowSig(ctx, undefined, () => rewriteFreeIdentifiers(code, node, scopeRewrites, jsxNodes, (n, r) => compileRootJsx(ctx, n, r), compileNestedComponent))
  }

  const ctx: DomCompilerCtx = {
    code, analysis, jsxNodes, exprContext, staticArrays, staticStyleNames, devSrc, templates, delegatedEvents,
    svgDepth: 0, mathDepth: 0, clientOnlyDepth: 0, currentRowSig: undefined, loopHoist: undefined, alias, use, freshVar, nextVarId: () => varCounter++, compileExpression, compileLoopRow, withPrelude,
  }

  walk(program, (node) => {
    if (loadNodes.has(node))
      return false
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      processFunction(node)
      return false
    }
    if (isJsxNode(node)) {
      editor.replace(node.start, node.end, compileRootJsx(ctx, node, new Map()))
      return false
    }
    return undefined
  })

  const header = moduleHeader(used, templates, delegatedEvents, alias)
  if (header !== '')
    editor.prepend(header)

  return { code: editor.toString(), analysis }
}
