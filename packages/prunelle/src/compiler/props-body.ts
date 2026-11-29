// Warns on `const { a } = props` in a component that runs in the browser: only a destructured parameter is rewritten to stay reactive, and a read of stable objects in the body can be meant.

import type { Function as FunctionNode, Node, Program } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import { containsJsx, unwrapTsExpr } from './shared'

function isFunction(node: Node | null | undefined): node is FunctionNode {
  return node !== null && node !== undefined && (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression')
}

// The functions a top-level statement declares: `function C`, `export default function`, `const C = () => ...`.
function declaredFunctions(stmt: Node): FunctionNode[] {
  const decl = stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration' ? stmt.declaration : stmt
  if (decl === null || decl === undefined)
    return []
  if (isFunction(decl))
    return [decl]
  if (decl.type !== 'VariableDeclaration')
    return []
  const found: FunctionNode[] = []
  for (const d of decl.declarations) {
    const init = d.init === null ? undefined : unwrapTsExpr(d.init)
    if (isFunction(init))
      found.push(init)
  }
  return found
}

/** Warns on a top-level statement of a browser component's body that destructures its first parameter, with the parameter form as the fix. */
export function checkBodyPropsDestructure(
  program: Program,
  code: string,
  browserSpans: readonly [number, number][],
  jsxNodes: WeakSet<Node>,
  filename: string,
  warnings: CompilerWarning[],
): void {
  if (browserSpans.length === 0)
    return
  for (const stmt of program.body) {
    for (const fn of declaredFunctions(stmt)) {
      if (!browserSpans.some(([s, e]) => fn.start >= s && fn.end <= e))
        continue
      const rawParam = fn.params[0]
      const param = rawParam?.type === 'AssignmentPattern' ? rawParam.left : rawParam
      if (param?.type !== 'Identifier' || fn.body?.type !== 'BlockStatement' || !containsJsx(fn.body, jsxNodes))
        continue
      for (const inner of fn.body.body) {
        if (inner.type !== 'VariableDeclaration')
          continue
        for (const d of inner.declarations) {
          const init = d.init === null ? undefined : unwrapTsExpr(d.init)
          if (d.id.type !== 'ObjectPattern' || init?.type !== 'Identifier' || init.name !== param.name)
            continue
          warnings.push({ start: d.start, message: `prunelle compiler: \`${inner.kind} ${code.slice(d.start, d.end)}\` in ${filename} reads the props once, so a change to them never reaches this component: destructure in the parameter list, (${code.slice(d.id.start, d.id.end)}), which stays reactive, or read props.<name> where it is used.` })
        }
      }
    }
  }
}
