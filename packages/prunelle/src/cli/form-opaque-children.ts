// Which children of a form hide the controls they render from `prunelle check`'s field matching (#401).
import type { Node, Program } from 'oxc-parser'
import { walk } from '../compiler/ast'
import { unwrapTsExpr } from '../compiler/shared'

function containsJsx(node: Node): boolean {
  let found = false
  walk(node, (n) => {
    if (n.type === 'JSXElement' || n.type === 'JSXFragment') found = true
    return found ? false : undefined
  })
  return found
}

const jsxBindingsByProgram = new WeakMap<Program, ReadonlySet<string>>()

/** The names a file binds to JSX: a variable holding an element, or a function returning one. */
function jsxBindings(program: Program): ReadonlySet<string> {
  const cached = jsxBindingsByProgram.get(program)
  if (cached !== undefined) return cached
  const names = new Set<string>()
  walk(program, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init !== null && containsJsx(node.init)) names.add(node.id.name)
    else if (node.type === 'FunctionDeclaration' && node.id !== null && node.body !== null && containsJsx(node.body)) names.add(node.id.name)
    return undefined
  })
  jsxBindingsByProgram.set(program, names)
  return names
}

/** A child like `{props.children}`, `{fields}` or `{renderFields()}`, `fields` and `renderFields` bound to JSX in the file: the check cannot see which controls it renders. Text such as `{errors.email}` or `{t('title')}` is not. */
export function hasOpaqueChild(children: readonly Node[], program: Program): boolean {
  return children.some((child) => {
    if (child.type !== 'JSXExpressionContainer' || child.expression.type === 'JSXEmptyExpression') return false
    const expr = unwrapTsExpr(child.expression)
    if (expr.type === 'Identifier') return expr.name === 'children' || jsxBindings(program).has(expr.name)
    if (expr.type === 'MemberExpression') return !expr.computed && expr.property.type === 'Identifier' && expr.property.name === 'children'
    return expr.type === 'CallExpression' && expr.callee.type === 'Identifier' && jsxBindings(program).has(expr.callee.name)
  })
}
