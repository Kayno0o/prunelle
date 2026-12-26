// The SSR compiler's emission of `<Suspense>` and `<Catch>`, whose children must reach the component unrendered.

import type { JSXAttribute, JSXChild, JSXElement, JSXFragment, Node } from 'oxc-parser'
import type { StringParts } from './ssr-helpers'
import { cleanJsxText, decodeHtmlEntities, filterMeaningfulChildren, isComponentTag, isJsxNode, jsxTagName, matchJsxMapCall } from './shared'
import { staticLiteralOrTemplate } from './ssr-helpers'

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

function staticHeadAttrValue(attrValue: JSXAttribute['value']): { ok: true, value: string } | { ok: false } {
  if (attrValue === null)
    return { ok: true, value: '' }
  if (attrValue.type === 'Literal' && typeof attrValue.value === 'string')
    return { ok: true, value: attrValue.value }
  if (attrValue.type === 'JSXExpressionContainer' && attrValue.expression.type !== 'JSXEmptyExpression') {
    const lit = staticLiteralOrTemplate(attrValue.expression)
    if (lit.ok && typeof lit.value === 'string')
      return { ok: true, value: lit.value }
  }
  return { ok: false }
}

function staticHeadDedupeKey(tag: string, attrs: JSXElement['openingElement']['attributes']): { ok: true, key: string } | { ok: false } {
  let name = ''
  let property = ''
  let rel = ''
  for (const attr of attrs) {
    if (attr.type === 'JSXSpreadAttribute')
      return { ok: false }
    const attrName = jsxTagName(attr.name).toLowerCase()
    if (attrName !== 'name' && attrName !== 'property' && attrName !== 'rel')
      continue
    const parsed = staticHeadAttrValue(attr.value)
    if (!parsed.ok)
      return { ok: false }
    const val = parsed.value.trim().toLowerCase()
    if (attrName === 'name')
      name = val
    else if (attrName === 'property')
      property = val
    else
      rel = val
  }
  if (tag === 'meta') {
    if (name === 'description' || name.startsWith('og:') || name.startsWith('twitter:'))
      return { ok: true, key: `meta:${name}` }
    if (property.startsWith('og:') || property.startsWith('twitter:'))
      return { ok: true, key: `meta:${property}` }
    return { ok: true, key: '' }
  }
  if (tag === 'link' && rel.split(/\s+/).includes('canonical'))
    return { ok: true, key: 'link:canonical' }
  return { ok: true, key: '' }
}

/** Emits `ssrHead(title, entries)` for `<Head>` blocks with static child tags so SSR skips HTML regex parsing; returns false to fall back to `Head()`. */
export function emitHead(em: PrunelleTagEmitter, node: JSXElement, parts: StringParts, onRaw?: (expr: string) => void): boolean {
  if (node.openingElement.attributes.length > 0 || node.children.some(c => em.directAwaitNodes.has(c)))
    return false
  const meaningful = filterMeaningfulChildren(node.children)
  if (meaningful.length === 0)
    return false

  let titleExpr: string | undefined
  const entries: Array<[key: string, expr: string]> = []
  for (const child of meaningful) {
    if (child.type !== 'JSXElement')
      return false
    const tag = jsxTagName(child.openingElement.name)
    if (isComponentTag(tag))
      return false
    const lower = tag.toLowerCase()
    if (lower === 'title') {
      if (titleExpr === undefined)
        titleExpr = em.compileJsx(child)
      continue
    }
    if (lower === 'meta' || lower === 'link') {
      const dedupe = staticHeadDedupeKey(lower, child.openingElement.attributes)
      if (!dedupe.ok)
        return false
      entries.push([dedupe.key, em.compileJsx(child)])
      continue
    }
    if (child.openingElement.attributes.some(a => a.type === 'JSXSpreadAttribute'))
      return false
    entries.push(['', em.compileJsx(child)])
  }

  const headFn = em.use('ssrHead')
  let callExpr: string
  if (entries.length === 0) {
    callExpr = `${headFn}(${titleExpr ?? 'undefined'})`
  }
  else {
    const flat: string[] = []
    for (const [k, expr] of entries) {
      flat.push(JSON.stringify(k))
      flat.push(expr)
    }
    callExpr = `${headFn}(${titleExpr ?? 'undefined'}, [${flat.join(', ')}])`
  }
  if (onRaw !== undefined)
    onRaw(`${em.use('raw')}(${callExpr})`)
  else
    parts.pushExpr(callExpr)
  return true
}
