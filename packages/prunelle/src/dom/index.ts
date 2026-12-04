// Prunelle minimal DOM & hydration core. Every island imports it, so what only some islands need lives apart: attribute bindings in prunelle/internal/dom-attrs, claiming SSR lists and inserts in dom-claim, lists in dom-loop, inserts and spreads in dom-extras.

import type { HmrHost } from '../reactivity/hmr'
import { batch, createOwner, disposeOwner, getOwner, onCleanup, runWithOwner } from '../reactivity/index'
import { assertRenderable } from '../unrenderable'
import { trustedHtml } from './trusted'

export { domEffect as effect } from '../reactivity/index'

let hydrating = false
let mounting = false
let hydrateNode: Node | null = null
let hydrateRoot: Element | null = null
let mismatchHook: ((parent: Node, stale: Node, node: Node) => void) | null = null

export function setMismatchHook(fn: typeof mismatchHook): typeof mismatchHook {
  const prev = mismatchHook
  mismatchHook = fn
  return prev
}

export function isRangeEnd(node: Node): boolean {
  return node.nodeType === 8 && (node as Comment).data === 'k]'
}

export function hydrateCursor(): Node | null {
  return hydrating ? hydrateNode : null
}

export function isHydrating(): boolean {
  return hydrating
}

/** True while a client-only island renders for the first time. */
export function isMounting(): boolean {
  return mounting
}

/** Points the hydration cursor at `node` (claiming SSR nodes when `on`) and returns the cursor it replaced, for the caller to restore. */
export function moveCursor(on: boolean, node: Node | null): [boolean, Node | null] {
  const prev: [boolean, Node | null] = [hydrating, hydrateNode]
  hydrating = on
  hydrateNode = node
  return prev
}

export function hydrate(container: Element, render: () => Node | DocumentFragment | null, idPrefix?: string): () => void {
  const owner = createOwner(undefined)
  if (idPrefix !== undefined)
    owner.id = { p: idPrefix, n: 0 }
  const prevHydrating = hydrating
  const prevNode = hydrateNode
  const prevRoot = process.env.NODE_ENV !== 'production' ? hydrateRoot : null
  hydrating = true
  hydrateNode = container.firstChild
  if (process.env.NODE_ENV !== 'production')
    hydrateRoot = container

  try {
    const node = runWithOwner(owner, process.env.NODE_ENV !== 'production' ? (globalThis as HmrHost).__pruHmr?.wrap(render) ?? render : render)
    if (node !== null && node.parentNode === null)
      container.appendChild(node)
  }
  catch (err) {
    disposeOwner(owner)
    throw err
  }
  finally {
    hydrating = prevHydrating
    hydrateNode = prevNode
    if (process.env.NODE_ENV !== 'production')
      hydrateRoot = prevRoot
  }

  const dispose = () => disposeOwner(owner)
  return process.env.NODE_ENV !== 'production' ? (globalThis as HmrHost).__pruHmr?.keep(dispose) ?? dispose : dispose
}

export function mount(container: Element, render: () => Node | DocumentFragment | null, idPrefix?: string): () => void {
  const owner = createOwner(undefined)
  if (idPrefix !== undefined)
    owner.id = { p: idPrefix, n: 0 }
  const prevHydrating = hydrating
  const prevMounting = mounting
  hydrating = false
  mounting = true
  try {
    const node = runWithOwner(owner, process.env.NODE_ENV !== 'production' ? (globalThis as HmrHost).__pruHmr?.wrap(render) ?? render : render)
    container.textContent = ''
    if (node !== null)
      container.appendChild(node)
  }
  catch (err) {
    disposeOwner(owner)
    throw err
  }
  finally {
    hydrating = prevHydrating
    mounting = prevMounting
  }
  const dispose = () => disposeOwner(owner)
  return process.env.NODE_ENV !== 'production' ? (globalThis as HmrHost).__pruHmr?.keep(dispose) ?? dispose : dispose
}

function warnMismatch(node: Node, expectedTag: string, steppedOver: boolean): void {
  const island = hydrateRoot?.getAttribute('c') ?? hydrateRoot?.tagName.toLowerCase() ?? 'unknown'
  const found = node.nodeType === 1
    ? `<${(node as Element).tagName.toLowerCase()}>`
    : node.nodeType === 3
      ? `#text(${JSON.stringify((node as Text).data.slice(0, 30))})`
      : node.nodeType === 8
        ? `<!--${(node as Comment).data}-->`
        : `nodeType(${node.nodeType})`
  console.warn(`prunelle: hydration mismatch in island "${island}": expected <${expectedTag}>, found ${found}; ${steppedOver ? `hydrating the next <${expectedTag}>` : 'falling back to fresh clone'}.`)
}

export function template(html: string, isSvg?: boolean): () => Node {
  let cached: Node | undefined
  const expectedTag = /^<([A-Za-z][^\s/>]*)/.exec(html)?.[1]?.toLowerCase()

  const clone = (): Node => {
    if (cached === undefined) {
      const t = document.createElement('template')
      t.innerHTML = trustedHtml(isSvg ? `<svg>${html}</svg>` : html)
      cached = isSvg ? t.content.firstChild!.firstChild! : t.content.firstChild!
    }
    return cached.cloneNode(true)
  }

  return (): Node => {
    if (hydrating && hydrateNode !== null) {
      const stale = hydrateNode
      // Stop at a closing range marker so a mismatch inside a branch never steals or replaces nodes outside it.
      if (isRangeEnd(stale)) {
        if (process.env.NODE_ENV !== 'production' && expectedTag !== undefined)
          warnMismatch(stale, expectedTag, false)
        hydrating = false
        hydrateNode = null
        return clone()
      }
      // A node injected before the markup (an extension, a password manager) is stepped over; no matching node at all means the server rendered something else.
      let node: Node | null = stale
      while (node !== null && !isRangeEnd(node) && expectedTag !== undefined && node.nodeName.toLowerCase() !== expectedTag)
        node = node.nextSibling
      if (node !== null && isRangeEnd(node))
        node = null
      // The text of an array between two elements is the server's own, and no template claims it.
      if (process.env.NODE_ENV !== 'production' && node !== stale && !(node !== null && stale.nodeType === 3 && stale.nextSibling === node))
        warnMismatch(stale, expectedTag!, node !== null)
      const parent = stale.parentNode
      if (node === null) {
        hydrating = false
        // Where the server's nodes go on, for the range that claimed them to clear.
        hydrateNode = stale.nextSibling
        node = clone()
        parent?.replaceChild(node, stale)
      }
      else {
        hydrateNode = node.nextSibling
      }
      if (node !== stale && parent !== null)
        mismatchHook?.(parent, stale, node)
      return node
    }

    return clone()
  }
}

// Moves the hydration cursor past the SSR range of a root fragment's dynamic child (`<!--k[-->...<!--k]-->` or `<!---->text<!---->`) and returns its opening marker; null when not hydrating.
export function claimRange(): Node | null {
  const start = hydrating ? hydrateNode : null
  if (start === null || start.nodeType !== 8)
    return null
  hydrateNode = skipRange(start)?.nextSibling ?? null
  return start
}

// A text child of a root fragment, claimed from the SSR markup while hydrating; a dynamic one sits between `<!---->` markers.
export function fragText(data: string, dynamic?: boolean): Text {
  if (dynamic) {
    const start = claimRange()
    if (start !== null)
      return textAfter(start)
  }
  else if (hydrating && hydrateNode !== null && hydrateNode.nodeType === 3) {
    const text = hydrateNode as Text
    hydrateNode = text.nextSibling
    return text
  }
  return document.createTextNode(data)
}

export function frag(...nodes: (Node | null)[]): Node | null {
  const first = nodes.find(n => n?.parentNode && n.parentNode.nodeType !== 11)
  if (first) {
    const parent = first.parentNode!
    let prev: Node | null = null
    for (const n of nodes) {
      if (!n)
        continue
      if (n.parentNode === parent) {
        prev = n
        continue
      }
      const tail = n.nodeType === 11 ? n.lastChild : n
      parent.insertBefore(n, prev ? prev.nextSibling : first)
      if (prev && tail)
        prev = tail
    }
    return null
  }
  let f: DocumentFragment | null = null
  for (const n of nodes) {
    if (n)
      (f ??= document.createDocumentFragment()).appendChild(n)
  }
  return f
}

export function firstText(el: Node): Text {
  const first = el.firstChild
  if (first !== null && first.nodeType === 3)
    return first as Text
  const text = document.createTextNode('')
  el.insertBefore(text, first)
  return text
}

export function textAfter(marker: Node): Text {
  const next = marker.nextSibling
  if (next !== null && next.nodeType === 3)
    return next as Text
  const text = document.createTextNode('')
  marker.parentNode!.insertBefore(text, next)
  return text
}

/** Advance past an optional SSR text node (`<!-->text<!-->` or `<!--><!-->`) to the closing comment marker. */
export function skipText(marker: Node): Node | null {
  const next = marker.nextSibling
  return next !== null && next.nodeType === 3 ? next.nextSibling : next
}

/** Advance past an SSR-bracketed dynamic range (`<!--k[-->...<!--k]-->` or `<!---->...<!---->`) to its closing comment marker. */
export function skipRange(marker: Node): Node | null {
  const balanced = marker.nodeType === 8 && (marker as Comment).data === 'k['
  let depth = balanced ? 1 : 0
  let cur = marker.nextSibling
  while (cur !== null) {
    if (cur.nodeType === 8) {
      if (!balanced)
        return cur
      const data = (cur as Comment).data
      if (data === 'k[')
        depth++
      else if (data === 'k]' && --depth === 0)
        return cur
    }
    cur = cur.nextSibling
  }
  return null
}

export function setText(node: Text, value: unknown): void {
  if (process.env.NODE_ENV !== 'production')
    assertRenderable(value, 'text')
  const str = value == null || typeof value === 'boolean' ? '' : String(value)
  if (node.data !== str)
    node.data = str
}

// ---- Delegated events

const delegated = new WeakMap<Document, Set<string>>()

function dispatchEvent(event: Event): void {
  // A swapped island's chunk carries its own copy of this runtime, and with it another listener on the document.
  if (process.env.NODE_ENV !== 'production') {
    const seen = event as Event & Record<symbol, boolean>
    if (seen[Symbol.for('prunelle.dispatched')])
      return
    seen[Symbol.for('prunelle.dispatched')] = true
  }
  const key = `$$${event.type}`
  let current: EventTarget | undefined
  let prevDesc: PropertyDescriptor | undefined
  let errors: unknown[] | undefined

  try {
    const path = event.composedPath?.()
    const usePath = path !== undefined && path.length > 0
    let i = 0
    let node = (usePath ? path[0] : event.target) as (EventTarget & Record<string, ((e: Event) => void) | undefined>) | null | undefined
    while (node != null) {
      const handler = node[key]
      if (typeof handler === 'function') {
        if (current === undefined) {
          prevDesc = Object.getOwnPropertyDescriptor(event, 'currentTarget')
          Object.defineProperty(event, 'currentTarget', { configurable: true, get: () => current ?? null })
        }
        current = node
        try {
          batch(() => handler(event))
        }
        catch (err) {
          ;(errors ??= []).push(err)
        }
        if (event.cancelBubble)
          break
      }
      node = (usePath ? path[++i] : (node as unknown as Node).parentNode) as (EventTarget & Record<string, ((e: Event) => void) | undefined>) | null | undefined
    }
  }
  finally {
    if (current !== undefined) {
      if (prevDesc !== undefined)
        Object.defineProperty(event, 'currentTarget', prevDesc)
      else
        delete (event as unknown as Record<string, unknown>).currentTarget
    }
  }
  // Every handler ran: the first error is thrown as before, the others are reported.
  if (errors !== undefined) {
    for (let i = 1; i < errors.length; i++)
      reportError(errors[i])
    throw errors[0]
  }
}

export function delegate(events: string[]): void {
  if (typeof document === 'undefined')
    return
  let set = delegated.get(document)
  if (set === undefined) {
    set = new Set()
    delegated.set(document, set)
  }
  for (let i = 0; i < events.length; i++) {
    const type = events[i]!
    if (!set.has(type)) {
      set.add(type)
      document.addEventListener(type, dispatchEvent)
    }
  }
}

export function on(el: Node, event: string, handler: ((e: Event) => void) | false | null | undefined): void {
  if (typeof handler !== 'function')
    return
  const fn = (e: Event) => {
    batch(() => handler(e))
  }
  el.addEventListener(event, fn)
  if (getOwner() !== undefined)
    onCleanup(() => el.removeEventListener(event, fn))
}
