// The generic oxc AST walk every compiler pass shares, kept apart from the analyzer so the passes it calls can import it without a cycle.

import type { Node, Program } from 'oxc-parser'
import { visitorKeys } from 'oxc-parser'

export type AstNode = Node

function visitJsxNode(ast: Node, jsxNodes: WeakSet<Node>): boolean {
  const type = ast.type
  let found = type === 'JSXElement' || type === 'JSXFragment'
  const keys = visitorKeys[type]
  if (keys !== undefined) {
    const rec = ast as unknown as Record<string, unknown>
    for (let i = 0; i < keys.length; i++) {
      const val = rec[keys[i]!]
      if (val === null || typeof val !== 'object')
        continue
      if (Array.isArray(val)) {
        for (let j = 0; j < val.length; j++) {
          const item = val[j]
          if (item !== null && typeof item === 'object' && typeof (item as Node).type === 'string' && visitJsxNode(item as Node, jsxNodes))
            found = true
        }
      }
      else if (typeof (val as Node).type === 'string' && visitJsxNode(val as Node, jsxNodes)) {
        found = true
      }
    }
  }
  if (found)
    jsxNodes.add(ast)
  return found
}

export function computeJsxNodes(program: Program): WeakSet<Node> {
  const jsxNodes = new WeakSet<Node>()
  visitJsxNode(program, jsxNodes)
  return jsxNodes
}

function walkCollectJsxNode(ast: Node, jsxNodes: WeakSet<Node>, visit: (node: Node) => boolean | void): boolean {
  if (visit(ast) === false)
    return false
  const type = ast.type
  let found = type === 'JSXElement' || type === 'JSXFragment'
  const keys = visitorKeys[type]
  if (keys !== undefined) {
    const rec = ast as unknown as Record<string, unknown>
    for (let i = 0; i < keys.length; i++) {
      const val = rec[keys[i]!]
      if (val === null || typeof val !== 'object')
        continue
      if (Array.isArray(val)) {
        for (let j = 0; j < val.length; j++) {
          const item = val[j]
          if (item !== null && typeof item === 'object' && typeof (item as Node).type === 'string' && walkCollectJsxNode(item as Node, jsxNodes, visit))
            found = true
        }
      }
      else if (typeof (val as Node).type === 'string' && walkCollectJsxNode(val as Node, jsxNodes, visit)) {
        found = true
      }
    }
  }
  if (found)
    jsxNodes.add(ast)
  return found
}

/** Visits `node` depth first while populating `jsxNodes` bottom-up in the same traversal. */
export function walkCollectJsx(node: Node, jsxNodes: WeakSet<Node>, visit: (node: Node) => boolean | void): boolean {
  return walkCollectJsxNode(node, jsxNodes, visit)
}

function walkNode(ast: Node, visit: (node: Node) => boolean | void): void {
  if (visit(ast) === false)
    return
  const keys = visitorKeys[ast.type]
  if (keys === undefined)
    return
  const rec = ast as unknown as Record<string, unknown>
  for (let i = 0; i < keys.length; i++) {
    const val = rec[keys[i]!]
    if (val === null || typeof val !== 'object')
      continue
    if (Array.isArray(val)) {
      for (let j = 0; j < val.length; j++) {
        const item = val[j]
        if (item !== null && typeof item === 'object' && typeof (item as Node).type === 'string')
          walkNode(item as Node, visit)
      }
    }
    else if (typeof (val as Node).type === 'string') {
      walkNode(val as Node, visit)
    }
  }
}

/** Visits `node` and its children depth first; a visitor returning `false` skips the children of that node. */
export function walk(node: unknown, visit: (node: Node) => boolean | void): void {
  if (node === null || typeof node !== 'object')
    return
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++)
      walk(node[i], visit)
    return
  }
  if (typeof (node as Node).type === 'string')
    walkNode(node as Node, visit)
}
