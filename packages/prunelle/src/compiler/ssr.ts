// Prunelle SSR compiler: compiles TSX directly to flat string concatenation, inline for-loops,
// static attribute literal folding, compile-time static island props, and shared balanced hydration markers.

import type {
  ArrowFunctionExpression,
  ExportDefaultDeclaration,
  Function as OxcFunction,
  JSXElement,
  JSXFragment,
  Node,
  Program,
} from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import type { LocalTypeMap } from './expr-context'
import type { SsrEnv } from './ssr-emit'
import { analyzeModule, getExprContext, parseTsx } from './analyze'
import { walk } from './ast'
import { createDevSourceAttr } from './dev-source'
import { runtimeAlias } from './emit'
import { alignLines, lineMarker, SourceEditor } from './patch'
import { containsJsx, isJsxNode, unwrapParens } from './shared'
import { precomputeSsrSubtreeFlags } from './ssr-helpers'
import { compileRootJsx } from './ssr-emit'

export interface IslandBinding {
  id: string
  chunk: string
  defaultHydrate?: string | undefined
}

export interface CompileSsrOptions {
  islands?: ReadonlyMap<string, IslandBinding> | undefined
  isIsland?: boolean | undefined
  /** Hydration markers everywhere, nowhere, or only inside these source spans. */
  emitMarkers?: boolean | readonly (readonly [number, number])[] | undefined
  analysis?: ModuleAnalysis | undefined
  /** Imported `interface` / `type` declarations resolved by the module graph so SSR and DOM slot planning agree across files. */
  externalTypes?: LocalTypeMap | undefined
  /** Project root for dev-only `data-pru-src="file:line:col"` attributes; omit in production. */
  devSourceRoot?: string | undefined
  /** Emit TypeScript annotations on compiler-synthesized helpers so Bun 1.5 AOT compiles `.tsx` routes under strict tsconfig without errors. */
  preserveTypes?: boolean | undefined
}

export interface CompileResult {
  code: string
  analysis: ModuleAnalysis
}

function markerTest(markers: NonNullable<CompileSsrOptions['emitMarkers']>): (offset: number) => boolean {
  return typeof markers === 'boolean' ? () => markers : offset => markers.some(([start, end]) => offset >= start && offset < end)
}

function compileSsrSubExpression(
  code: string,
  node: Node,
  jsxNodes: WeakSet<Node>,
  mark: (offset: number) => string,
  compileRoot: (n: JSXElement | JSXFragment) => string,
): string {
  if (!containsJsx(node, jsxNodes))
    return mark(node.start) + code.slice(node.start, node.end)
  const sub = new SourceEditor(code.slice(node.start, node.end))
  const offset = node.start
  walk(node, (child) => {
    if (isJsxNode(child)) {
      sub.replace(child.start - offset, child.end - offset, compileRoot(child) + mark(child.end))
      return false
    }
    return undefined
  })
  return mark(node.start) + sub.toString()
}

function createIdCounter(code: string): () => number {
  const used = new Set<number>()
  for (const m of code.matchAll(/\b_[A-Za-z_]+(\d+)\b/g))
    used.add(Number(m[1]))
  let n = 0
  return () => {
    while (used.has(n))
      n++
    return n++
  }
}

function isNestedFn(type: string): boolean {
  return type === 'FunctionDeclaration' || type === 'FunctionExpression' || type === 'ArrowFunctionExpression'
}

function isReferencedOutside(program: Program, name: string, start: number, end: number): boolean {
  let found = false
  walk(program, (child) => {
    if (found)
      return false
    if (child.type === 'Identifier' && child.name === name && (child.start < start || child.end > end)) {
      found = true
      return false
    }
    return undefined
  })
  return found
}

function isAwaitFreeJsxBody(fn: OxcFunction | ArrowFunctionExpression): boolean {
  const body = fn.body
  if (body === null)
    return false
  if (body.type !== 'BlockStatement')
    return isJsxNode(unwrapParens(body)) && !containsAwaitOrSpecial(body, false)
  return !containsAwaitOrSpecial(body, true)
}

function containsAwaitOrSpecial(root: Node, requireJsxReturn: boolean): boolean {
  let unsafe = false
  let returnCount = 0
  walk(root, (child) => {
    if (unsafe)
      return false
    if (child !== root && isNestedFn(child.type))
      return false
    if (
      child.type === 'AwaitExpression'
      || (child.type === 'ForOfStatement' && child.await === true)
      || (child.type === 'VariableDeclaration' && child.kind === 'await using')
      || child.type === 'ThisExpression'
      || (child.type === 'Identifier' && child.name === 'arguments')
    ) {
      unsafe = true
      return false
    }
    if (requireJsxReturn && child.type === 'ReturnStatement') {
      if (child.argument === null || !isJsxNode(unwrapParens(child.argument))) {
        unsafe = true
        return false
      }
      returnCount++
    }
    return undefined
  })
  return unsafe || (requireJsxReturn && returnCount === 0)
}

/** Emits a synchronous `__pruSyncDefault` sibling when `export default async` contains zero `await`s and returns JSX directly, keeping `export default` async intact. */
function maybeEmitSyncDefault(preserveTypes: boolean, program: Program, code: string, editor: SourceEditor, nextId: () => number): void {
  if (code.includes('__pruSyncDefault'))
    return
  let exportDecl: ExportDefaultDeclaration | undefined
  for (const stmt of program.body) {
    if (stmt.type === 'ExportDefaultDeclaration') {
      exportDecl = stmt
      break
    }
  }
  if (exportDecl === undefined)
    return
  const decl = exportDecl.declaration
  const restParam = preserveTypes ? '..._a: Parameters<typeof __pruSyncDefault>' : '..._a'
  if (decl.type === 'FunctionDeclaration' && decl.async === true && !decl.generator && decl.body !== null) {
    if (decl.id !== null && isReferencedOutside(program, decl.id.name, decl.start, decl.end))
      return
    if (!isAwaitFreeJsxBody(decl))
      return
    const fnKw = code.indexOf('function', decl.start)
    if (fnKw === -1 || fnKw >= decl.body.start)
      return
    editor.replace(exportDecl.start, fnKw, 'export const __pruSyncDefault = ')
    if (code[decl.end] !== ';')
      editor.replace(decl.end, decl.end, ';')
    if (decl.id !== null) {
      const defVar = `_pruDef${nextId()}`
      editor.append(`\nconst ${defVar} = async function ${decl.id.name}(${restParam}) { return __pruSyncDefault(..._a); }; export default ${defVar};\n`)
    }
    else {
      editor.append(`\nexport default async function (${restParam}) { return __pruSyncDefault(..._a); }\n`)
    }
  }
  else if (decl.type === 'ArrowFunctionExpression' && decl.async === true) {
    if (!isAwaitFreeJsxBody(decl) || code.slice(decl.start, decl.start + 5) !== 'async')
      return
    editor.replace(exportDecl.start, decl.start + 5, 'export const __pruSyncDefault =')
    editor.append(`\nexport default async (${restParam}) => __pruSyncDefault(..._a);\n`)
  }
}

export function compileSsr(filename: string, code: string, options: CompileSsrOptions = {}): CompileResult {
  const program = options.analysis?.program ?? parseTsx(filename, code)
  const analysis = options.analysis ?? analyzeModule(filename, code, program)

  if (!analysis.hasJsx)
    return { code, analysis }

  const editor = new SourceEditor(code)
  // Generated code keeps each expression on its source line: Bun maps a stack trace by the code this compiler hands it, not by a source map of its own.
  const mark = lineMarker(code)
  const used = new Set<string>()
  const alias = runtimeAlias(code)
  const jsxNodes = analysis.jsxNodes
  const { directAwaitNodes, dynamicChildNodes } = precomputeSsrSubtreeFlags(program)

  const preserveTypes = options.preserveTypes === true && /\.tsx?$/.test(filename)
  const env: SsrEnv = {
    filename,
    preserveTypes,
    analysis,
    islands: options.islands,
    devSrc: createDevSourceAttr(filename, code, options.devSourceRoot),
    markersAt: markerTest(options.emitMarkers ?? options.isIsland ?? analysis.isInteractive),
    jsxNodes,
    exprContext: getExprContext(analysis, options.externalTypes),
    directAwaitNodes,
    dynamicChildNodes,
    use: (name) => {
      used.add(name)
      return alias(name)
    },
    nextId: createIdCounter(code),
    mark,
    compileSubExpression: node => compileSsrSubExpression(code, node, jsxNodes, mark, n => compileRootJsx(env, n)),
    activeSelectValue: undefined,
  }

  walk(program, (node) => {
    if (isJsxNode(node)) {
      editor.replace(node.start, node.end, compileRootJsx(env, node) + mark(node.end))
      return false
    }
    return undefined
  })

  maybeEmitSyncDefault(preserveTypes, program, code, editor, env.nextId)

  if (used.size > 0) {
    const specifiers = [...used].sort().map(name => `${name} as ${alias(name)}`).join(', ')
    // Last, where it moves no line: an import is hoisted wherever it is written.
    editor.append(`\nimport { ${specifiers} } from 'prunelle/internal/ssr';\n`)
  }

  return { code: alignLines(editor.toString()), analysis }
}
