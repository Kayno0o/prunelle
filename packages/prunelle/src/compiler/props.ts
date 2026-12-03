// Compiles a component's destructured props: reads stay reactive through `__p`, and the function is rewritten around it.

import type { ArrowFunctionExpression, Function as OxcFunction, Node, ObjectPattern, ParamPattern } from 'oxc-parser'
import type { PatternContext } from './props-pattern'
import { SourceEditor } from './patch'
import { patternReads } from './props-pattern'
import { collectMutatedNames, isSafeLazyJsxRef } from './scope'
import { collectPatternNames, containsJsx, isJsxNode, unwrapParens, unwrapTsExpr } from './shared'

function patchParamDefaults(
  param: Node | null | undefined,
  rewrites: ReadonlyMap<string, string>,
  targetEditor: SourceEditor,
  offset: number,
  compileExpression: (node: Node, rewrites: ReadonlyMap<string, string>) => string,
): void {
  if (param === null || param === undefined)
    return
  switch (param.type) {
    case 'AssignmentPattern':
      patchParamDefaults(param.left, rewrites, targetEditor, offset, compileExpression)
      targetEditor.replace(param.right.start - offset, param.right.end - offset, compileExpression(param.right, rewrites))
      return
    case 'RestElement':
      patchParamDefaults(param.argument, rewrites, targetEditor, offset, compileExpression)
      return
    case 'TSParameterProperty':
      patchParamDefaults(param.parameter, rewrites, targetEditor, offset, compileExpression)
      return
    case 'ArrayPattern': {
      let cur = rewrites
      for (const el of param.elements) {
        patchParamDefaults(el, cur, targetEditor, offset, compileExpression)
        if (el !== null)
          cur = withoutBindings(cur, [el])
      }
      return
    }
    case 'ObjectPattern': {
      let cur = rewrites
      for (const prop of param.properties) {
        if (prop.type === 'RestElement') {
          patchParamDefaults(prop.argument, cur, targetEditor, offset, compileExpression)
        }
        else {
          if (prop.computed)
            targetEditor.replace(prop.key.start - offset, prop.key.end - offset, compileExpression(prop.key, cur))
          patchParamDefaults(prop.value, cur, targetEditor, offset, compileExpression)
        }
        cur = withoutBindings(cur, [prop])
      }
    }
  }
}

export function compileParamList(
  code: string,
  params: readonly ParamPattern[],
  scopeRewrites: ReadonlyMap<string, string>,
  compileExpression: (node: Node, rewrites: ReadonlyMap<string, string>) => string,
): string {
  let cur = scopeRewrites
  const out: string[] = []
  for (const p of params) {
    const sub = new SourceEditor(code.slice(p.start, p.end))
    patchParamDefaults(p, cur, sub, p.start, compileExpression)
    out.push(sub.toString())
    cur = withoutBindings(cur, [p])
  }
  return out.join(', ')
}

export function withoutBindings(rewrites: ReadonlyMap<string, string>, patterns: readonly Node[]): Map<string, string> {
  const names = new Set<string>()
  for (const pattern of patterns)
    collectPatternNames(pattern, names)
  const kept = new Map(rewrites)
  for (const name of names)
    kept.delete(name)
  return kept
}

/** True when a JSX prop expression is statically stable (non-rewritten identifier, literal, function, or constant array/object) and needs no reactive getter. */
export function isStaticPropExpr(rawNode: Node, scopeRewrites: ReadonlyMap<string, string>): boolean {
  const node = unwrapTsExpr(rawNode)
  switch (node.type) {
    case 'Literal':
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return true
    case 'Identifier':
      return !scopeRewrites.has(node.name)
    case 'UnaryExpression':
      return (node.operator === '-' || node.operator === '+' || node.operator === '!' || node.operator === '~' || node.operator === 'void')
        && isStaticPropExpr(node.argument, scopeRewrites)
    case 'TemplateLiteral':
      return node.expressions.every(e => isStaticPropExpr(e, scopeRewrites))
    case 'ArrayExpression':
      return node.elements.every(el => el === null || (el.type !== 'SpreadElement' && isStaticPropExpr(el, scopeRewrites)))
    case 'ObjectExpression':
      return node.properties.every((prop) => {
        if (prop.type !== 'Property' || prop.kind !== 'init')
          return false
        if (prop.computed && !isStaticPropExpr(prop.key, scopeRewrites))
          return false
        return isStaticPropExpr(prop.value, scopeRewrites)
      })
    default:
      return false
  }
}

export interface DestructuredParam {
  pattern: ObjectPattern
  defaultExpr: Node | undefined
  replaceStart: number
  replaceEnd: number
  typeAnn: string
}

export interface PropCompilerContext extends PatternContext {
  editor: SourceEditor
}

export interface PropCompiler {
  patternReads: (pattern: Node, source: string, outerRewrites: ReadonlyMap<string, string>, hoisted?: string[]) => Map<string, string>
  compileLoopRow: (opts: {
    firstParam: ParamPattern | undefined
    idxParam: string | undefined
    keyAst: Node | undefined
    rowSig: string
    scopeRewrites: ReadonlyMap<string, string>
    keyRewrites: ReadonlyMap<string, string>
  }) => { keyFn: string, rowRewrites: Map<string, string>, prelude: string }
  withPrelude: (compiledBody: string, body: Node, prelude: string) => string
  extractDestructuredParam: (firstParam: ParamPattern | undefined) => DestructuredParam | undefined
  buildCompiledFunction: (fn: ArrowFunctionExpression | OxcFunction, outerRewrites: ReadonlyMap<string, string>) => string
  processFunction: (fn: ArrowFunctionExpression | OxcFunction) => void
}

function extractDestructuredParam(code: string, firstParam: ParamPattern | undefined): DestructuredParam | undefined {
  if (firstParam === undefined)
    return undefined
  if (firstParam.type === 'ObjectPattern') {
    const typeAnn = firstParam.typeAnnotation ? code.slice(firstParam.typeAnnotation.start, firstParam.typeAnnotation.end) : ''
    return { pattern: firstParam, defaultExpr: undefined, replaceStart: firstParam.start, replaceEnd: firstParam.end, typeAnn }
  }
  if (firstParam.type === 'AssignmentPattern' && firstParam.left.type === 'ObjectPattern') {
    const pat = firstParam.left
    const typeAnn = pat.typeAnnotation ? code.slice(pat.typeAnnotation.start, pat.typeAnnotation.end) : ''
    return { pattern: pat, defaultExpr: firstParam.right, replaceStart: firstParam.start, replaceEnd: firstParam.end, typeAnn }
  }
  return undefined
}

function computePropRewrites(
  ctx: PropCompilerContext,
  destructured: { pattern: ObjectPattern, defaultExpr: Node | undefined },
  pVar: string,
  outerRewrites: ReadonlyMap<string, string>,
  body: Node | null,
): { rewrites: Map<string, string>, prelude: string } {
  const rewrites = new Map(outerRewrites)
  const hoisted: string[] = []
  const propReads = patternReads(ctx, destructured.pattern, pVar, outerRewrites, hoisted)
  const mutated = collectMutatedNames(body, new Set(propReads.keys()))
  for (const [name, read] of propReads) {
    if (mutated.has(name)) {
      // A mutated destructured prop becomes a local `let` binding initialized once, avoiding invalid assignment targets like `(a === undefined ? b : a) = c`.
      hoisted.push(`let ${name} = ${read};`)
      rewrites.delete(name)
    }
    else {
      rewrites.set(name, read)
    }
  }
  return { rewrites, prelude: hoisted.join(' ') }
}

// Puts the hoisted default statements at the start of a body, giving an expression body a block to hold them.
function withPrelude(compiledBody: string, body: Node, prelude: string): string {
  if (prelude === '')
    return compiledBody
  return body.type === 'BlockStatement' ? `{ ${prelude}${compiledBody.slice(1)}` : `{ ${prelude} return (${compiledBody}); }`
}

function buildCompiledFunction(ctx: PropCompilerContext, fn: ArrowFunctionExpression | OxcFunction, outerRewrites: ReadonlyMap<string, string>): string {
  const { code, freshVar, compileExpression } = ctx
  const fnEditor = new SourceEditor(code.slice(fn.start, fn.end))
  const offset = fn.start
  const destructured = extractDestructuredParam(code, fn.params[0])
  const pVar = freshVar('__p')
  const baseRewrites = new Map(outerRewrites)
  if (fn.type !== 'ArrowFunctionExpression' && fn.id !== null)
    baseRewrites.delete(fn.id.name)
  let propRewrites = baseRewrites
  let prelude = ''

  if (destructured !== undefined) {
    const defSuffix = destructured.defaultExpr !== undefined
      ? ` = ${compileExpression(destructured.defaultExpr, baseRewrites)}`
      : ''
    fnEditor.replace(destructured.replaceStart - offset, destructured.replaceEnd - offset, `${pVar}${destructured.typeAnn}${defSuffix}`)
    ;({ rewrites: propRewrites, prelude } = computePropRewrites(ctx, destructured, pVar, baseRewrites, fn.body))
  }

  for (let i = 1; i < fn.params.length; i++) {
    const extraParam = fn.params[i]!
    patchParamDefaults(extraParam, propRewrites, fnEditor, offset, compileExpression)
    propRewrites = withoutBindings(propRewrites, [extraParam])
  }

  if (fn.body !== null)
    fnEditor.replace(fn.body.start - offset, fn.body.end - offset, withPrelude(compileExpression(fn.body, propRewrites), fn.body, prelude))
  return fnEditor.toString()
}

// Compiles each statement of a component body with the prop reads active, deferring a JSX-valued `const` that only JSX slots read.
function compileBodyStatements(ctx: PropCompilerContext, body: Extract<Node, { type: 'BlockStatement' }>, propRewrites: Map<string, string>): void {
  const { editor, jsxNodes, compileExpression } = ctx
  const shadowed = new Set<string>()
  for (const stmt of body.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id !== null)
      shadowed.add(stmt.id.name)
    else if (stmt.type === 'ClassDeclaration' && stmt.id !== null)
      shadowed.add(stmt.id.name)
  }
  const stmts = body.body
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!
    const active = new Map<string, string>()
    for (const [k, v] of propRewrites) {
      if (!shadowed.has(k))
        active.set(k, v)
    }
    // Defer `const badge = <span />` to `const badge = () => _t0()` when only used in JSX slots so SSR hydration claims the outer element before the slot's nodes.
    if (
      stmt.type === 'VariableDeclaration' && stmt.kind === 'const' && stmt.declarations.length === 1
      && stmt.declarations[0]!.id.type === 'Identifier' && stmt.declarations[0]!.init !== null
    ) {
      const decl = stmt.declarations[0]!
      const jsxInit = unwrapParens(decl.init!)
      const varName = (decl.id as Extract<Node, { type: 'Identifier' }>).name
      if (isJsxNode(jsxInit) && isSafeLazyJsxRef(varName, stmts.slice(i + 1))) {
        editor.replace(stmt.start, stmt.end, `const ${varName} = () => ${compileExpression(jsxInit, active)};`)
        propRewrites.set(varName, `${varName}()`)
        shadowed.delete(varName)
        continue
      }
    }
    if (active.size > 0 || containsJsx(stmt, jsxNodes))
      editor.replace(stmt.start, stmt.end, compileExpression(stmt, active))
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations)
        collectPatternNames(d.id, shadowed)
    }
  }
}

// Handle top-level component functions with destructured props + JSX compilation
function processFunction(ctx: PropCompilerContext, fn: ArrowFunctionExpression | OxcFunction): void {
  const { code, editor, jsxNodes, compileExpression } = ctx
  if (fn.body === null || !containsJsx(fn.body, jsxNodes))
    return

  const destructured = extractDestructuredParam(code, fn.params[0])
  let propRewrites = new Map<string, string>()
  let prelude = ''

  if (destructured !== undefined) {
    const pVar = code.includes('__p') ? ctx.freshVar('__p') : '__p'
    const defSuffix = destructured.defaultExpr !== undefined
      ? ` = ${compileExpression(destructured.defaultExpr, new Map())}`
      : ''
    editor.replace(destructured.replaceStart, destructured.replaceEnd, `${pVar}${destructured.typeAnn}${defSuffix}`)
    ;({ rewrites: propRewrites, prelude } = computePropRewrites(ctx, destructured, pVar, new Map(), fn.body))
  }

  for (let i = 1; i < fn.params.length; i++) {
    const extraParam = fn.params[i]!
    patchParamDefaults(extraParam, propRewrites, editor, 0, compileExpression)
    propRewrites = withoutBindings(propRewrites, [extraParam])
  }

  const hasLazyJsxDecl = fn.body.type === 'BlockStatement' && fn.body.body.some(s =>
    s.type === 'VariableDeclaration' && s.kind === 'const' && s.declarations.length === 1
    && s.declarations[0]!.id.type === 'Identifier' && s.declarations[0]!.init !== null
    && isJsxNode(unwrapParens(s.declarations[0]!.init)),
  )

  if ((propRewrites.size > 0 || hasLazyJsxDecl) && fn.body.type === 'BlockStatement') {
    if (prelude !== '')
      editor.replace(fn.body.start + 1, fn.body.start + 1, ` ${prelude}`)
    compileBodyStatements(ctx, fn.body, propRewrites)
  }
  else {
    editor.replace(fn.body.start, fn.body.end, withPrelude(compileExpression(fn.body, propRewrites), fn.body, prelude))
  }
}

type LoopRowOptions = Parameters<PropCompiler['compileLoopRow']>[0]

function compileLoopRow(ctx: PropCompilerContext, opts: LoopRowOptions): { keyFn: string, rowRewrites: Map<string, string>, prelude: string } {
  const { freshVar, compileExpression } = ctx
  const { firstParam, idxParam, keyAst, rowSig, scopeRewrites, keyRewrites } = opts
  const rowRewrites = new Map(scopeRewrites)
  const hoisted: string[] = []
  let keyFn: string
  if (firstParam !== undefined && firstParam.type !== 'Identifier') {
    if (keyAst !== undefined) {
      const keyItem = freshVar('_item')
      const keyScope = new Map(keyRewrites)
      for (const [name, read] of patternReads(ctx, firstParam, keyItem, scopeRewrites))
        keyScope.set(name, read)
      keyFn = `(${keyItem}${idxParam ? `, ${idxParam}` : ''}) => ${compileExpression(keyAst, keyScope)}`
    }
    else {
      keyFn = `(_item) => _item`
    }
    for (const [name, read] of patternReads(ctx, firstParam, `${rowSig}.value`, scopeRewrites, hoisted))
      rowRewrites.set(name, read)
  }
  else {
    const itemParam = firstParam?.type === 'Identifier' ? firstParam.name : '_item'
    keyFn = keyAst !== undefined
      ? `(${itemParam}${idxParam ? `, ${idxParam}` : ''}) => ${compileExpression(keyAst, keyRewrites)}`
      : `(${itemParam}) => ${itemParam}`
    rowRewrites.set(itemParam, `${rowSig}.value`)
  }
  return { keyFn, rowRewrites, prelude: hoisted.join(' ') }
}

export function createPropCompiler(ctx: PropCompilerContext): PropCompiler {
  return {
    patternReads: (pattern, source, outerRewrites, hoisted) => patternReads(ctx, pattern, source, outerRewrites, hoisted),
    compileLoopRow: opts => compileLoopRow(ctx, opts),
    withPrelude,
    extractDestructuredParam: firstParam => extractDestructuredParam(ctx.code, firstParam),
    buildCompiledFunction: (fn, outerRewrites) => buildCompiledFunction(ctx, fn, outerRewrites),
    processFunction: fn => processFunction(ctx, fn),
  }
}
