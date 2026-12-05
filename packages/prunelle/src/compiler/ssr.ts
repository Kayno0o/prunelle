// Prunelle SSR compiler: compiles TSX directly to flat string concatenation, inline for-loops,
// static attribute literal folding, compile-time static island props, and shared balanced hydration markers.

import type {
  JSXElement,
  JSXFragment,
  Node,
} from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import type { LocalTypeMap } from './expr-context'
import type { SsrEnv } from './ssr-emit'
import { analyzeModule, getExprContext, parseTsx } from './analyze'
import { walk } from './ast'
import { createDevSourceAttr } from './dev-source'
import { runtimeAlias } from './emit'
import { alignLines, lineMarker, SourceEditor } from './patch'
import { containsJsx, isJsxNode } from './shared'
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

  const env: SsrEnv = {
    filename,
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

  if (used.size > 0) {
    const specifiers = [...used].sort().map(name => `${name} as ${alias(name)}`).join(', ')
    // Last, where it moves no line: an import is hoisted wherever it is written.
    editor.append(`\nimport { ${specifiers} } from 'prunelle/internal/ssr';\n`)
  }

  return { code: alignLines(editor.toString()), analysis }
}
