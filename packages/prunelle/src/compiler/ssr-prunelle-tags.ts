// The SSR compiler's emission of `<Suspense>` and `<Catch>`, whose children must reach the component unrendered.

import type { JSXChild, JSXElement, JSXFragment, Node } from 'oxc-parser'
import type { StringParts } from './ssr-helpers'
import { cleanJsxText, decodeHtmlEntities, filterMeaningfulChildren, isComponentTag, isJsxNode, jsxTagName, matchJsxMapCall } from './shared'

/** What the two emitters borrow from the running `compileSsr()`. */
export interface PrunelleTagEmitter {
  use: (name: string) => string
  compileSubExpression: (node: Node) => string
  compileChildren: (children: readonly JSXChild[], slotMarkers?: boolean, inFragment?: boolean) => string
  compileJsx: (node: JSXElement | JSXFragment) => string
  compileComponentRaw: (node: JSXElement, tag: string) => string
  markersAt: (offset: number) => boolean
  directAwaitNodes: WeakSet<Node>
  jsxNodes: WeakSet<Node>
}

// `<Suspense fallback={...}><AsyncComp .../></Suspense>` passes the raw component call or Promise.
export function emitSuspense(em: PrunelleTagEmitter, node: JSXElement, tag: string, propEntries: string[], parts: StringParts, onRaw?: (expr: string) => void): void {
  const meaningful = filterMeaningfulChildren(node.children)
  const only = meaningful.length === 1 ? meaningful[0]! : undefined
  if (only?.type === 'JSXElement' && isComponentTag(jsxTagName(only.openingElement.name))) {
    propEntries.push(`children: ${em.compileComponentRaw(only, jsxTagName(only.openingElement.name))}`)
  }
  else if (only?.type === 'JSXExpressionContainer' && only.expression.type !== 'JSXEmptyExpression') {
    propEntries.push(`children: ${em.compileSubExpression(only.expression)}`)
  }
  else if (only?.type === 'JSXText') {
    propEntries.push(`children: ${JSON.stringify(decodeHtmlEntities(cleanJsxText(only.value)))}`)
  }
  else if (only !== undefined && isJsxNode(only)) {
    propEntries.push(`children: ${em.use('raw')}(${em.compileJsx(only)})`)
  }
  const propsObj = propEntries.length > 0 ? `{ ${propEntries.join(', ')} }` : '{}'
  const callExpr = `${tag}(${propsObj})`
  if (onRaw !== undefined)
    onRaw(callExpr)
  else
    parts.pushExpr(`${em.use('ssrChild')}(${callExpr})`)
}

export function emitRegion(em: PrunelleTagEmitter, node: JSXElement, propEntries: string[], parts: StringParts, onRaw?: (expr: string) => void): void {
  const meaningful = filterMeaningfulChildren(node.children)
  const hasChildren = meaningful.length > 0
  const markers = onRaw === undefined && em.markersAt(node.start)
  let thunkArg = ''
  if (hasChildren) {
    const only = meaningful.length === 1 ? meaningful[0]! : undefined
    let childExpr: string
    if (onRaw !== undefined && only?.type === 'JSXElement' && isComponentTag(jsxTagName(only.openingElement.name))) {
      childExpr = em.compileComponentRaw(only, jsxTagName(only.openingElement.name))
    }
    else {
      const singleLoop = only?.type === 'JSXExpressionContainer' && only.expression.type !== 'JSXEmptyExpression' && matchJsxMapCall(only.expression, em.jsxNodes) !== undefined
      childExpr = `${em.use('ssrRawChild')}(${em.compileChildren(node.children, markers, markers && (meaningful.length > 1 || singleLoop))})`
    }
    thunkArg = `, () => ${childExpr}`
  }
  const propsObj = propEntries.length > 0 ? `{ ${propEntries.join(', ')} }` : '{}'
  const callExpr = `${em.use('ssrRegion')}(${propsObj}${thunkArg})`
  if (onRaw !== undefined)
    onRaw(callExpr)
  else
    parts.pushExpr(`${em.use('ssrChild')}(${callExpr})`)
}

// `<Catch>` reads its children inside a try, so they reach it as a thunk; in an island it renders in a range of its own, which the browser swaps.
export function emitCatch(em: PrunelleTagEmitter, node: JSXElement, _tag: string, propEntries: string[], parts: StringParts, onRaw?: (expr: string) => void): void {
  const meaningful = filterMeaningfulChildren(node.children)
  const awaits = node.children.some(c => em.directAwaitNodes.has(c))
  const markers = onRaw === undefined && em.markersAt(node.start)
  let thunkArg = ''
  if (meaningful.length > 0) {
    const only = meaningful.length === 1 ? meaningful[0]! : undefined
    let childExpr: string
    if (onRaw !== undefined && only?.type === 'JSXElement' && isComponentTag(jsxTagName(only.openingElement.name))) {
      childExpr = em.compileComponentRaw(only, jsxTagName(only.openingElement.name))
    }
    else {
      const singleLoop = only?.type === 'JSXExpressionContainer' && only.expression.type !== 'JSXEmptyExpression' && matchJsxMapCall(only.expression, em.jsxNodes) !== undefined
      childExpr = `${em.use('raw')}(${em.compileChildren(node.children, markers, markers && (meaningful.length > 1 || singleLoop))})`
    }
    thunkArg = `, ${awaits ? `async () => (${childExpr})` : `() => (${childExpr})`}`
  }
  if (markers)
    parts.pushStatic('<!--k[-->')
  const propsObj = propEntries.length > 0 ? `{ ${propEntries.join(', ')} }` : '{}'
  const callExpr = `${awaits ? 'await ' : ''}${em.use('ssrCatch')}(${propsObj}${thunkArg})`
  if (onRaw !== undefined)
    onRaw(callExpr)
  else
    parts.pushExpr(`${em.use('ssrChild')}(${callExpr})`)
  if (markers)
    parts.pushStatic('<!--k]-->')
}
