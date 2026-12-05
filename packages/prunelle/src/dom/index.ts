// Prunelle minimal DOM & hydration core. Every island imports it, so what only some islands need lives apart: attribute bindings in prunelle/internal/dom-attrs, claiming SSR lists and inserts in dom-claim, lists in dom-loop, inserts and spreads in dom-extras.

import type { HmrHost } from '../reactivity/hmr'
import { beginBatch, createOwner, disposeOwner, endBatch, getOwner, onCleanup, runWithOwner } from '../reactivity/index'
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
  let expectedTag: string | null | undefined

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
      if (expectedTag === undefined)
        expectedTag = /^<([A-Za-z][^\s/>]*)/.exec(html)?.[1]?.toLowerCase() ?? null
      const stale = hydrateNode
      // Stop at a closing range marker so a mismatch inside a branch never steals or replaces nodes outside it.
      if (isRangeEnd(stale)) {
        if (process.env.NODE_ENV !== 'production' && expectedTag !== null)
          warnMismatch(stale, expectedTag, false)
        hydrating = false
        hydrateNode = null
        return clone()
      }
      // A node injected before the markup (an extension, a password manager) is stepped over; no matching node at all means the server rendered something else.
      let node: Node | null = stale
      while (node !== null && !isRangeEnd(node) && expectedTag !== null && node.nodeName.toLowerCase() !== expectedTag)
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

function ensureText(parent: Node, node: Node | null): Text {
  if (node !== null && node.nodeType === 3)
    return node as Text
  const text = document.createTextNode('')
  parent.insertBefore(text, node)
  return text
}

export const firstText = (el: Node): Text => ensureText(el, el.firstChild)

export const textAfter = (marker: Node): Text => ensureText(marker.parentNode!, marker.nextSibling)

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
    const target = event.target as (Node & { shadowRoot?: ShadowRoot | null }) | null
    const path = target?.shadowRoot != null ? event.composedPath?.() : undefined
    let i = 0
    let node = (path !== undefined && path.length > 0 ? path[0] : target) as (EventTarget & Record<string, ((e: Event) => void) | undefined>) | null | undefined
    while (node != null) {
      const handler = node[key]
      if (typeof handler === 'function') {
        if (current === undefined) {
          prevDesc = Object.getOwnPropertyDescriptor(event, 'currentTarget')
          Object.defineProperty(event, 'currentTarget', { configurable: true, get: () => current ?? null })
        }
        current = node
        try {
          let threw = true
          beginBatch()
          try {
            handler(event)
            threw = false
          }
          finally {
            endBatch(threw)
          }
        }
        catch (err) {
          ;(errors ??= []).push(err)
        }
        if (event.cancelBubble)
          break
      }
      if (path !== undefined && path.length > 0) {
        node = path[++i] as (EventTarget & Record<string, ((e: Event) => void) | undefined>) | null | undefined
      }
      else {
        const cur = node as unknown as Node
        node = (cur.parentNode ?? (cur.nodeType === 11 ? (cur as ShadowRoot).host : null)) as (EventTarget & Record<string, ((e: Event) => void) | undefined>) | null | undefined
      }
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
    beginBatch()
    let threw = true
    try {
      handler(e)
      threw = false
    }
    finally {
      endBatch(threw)
    }
  }
  el.addEventListener(event, fn)
  if (getOwner() !== undefined)
    onCleanup(() => el.removeEventListener(event, fn))
}
