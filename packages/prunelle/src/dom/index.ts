// Prunelle minimal DOM & hydration core. Every island imports it, so what only some islands need lives apart: attribute bindings in prunelle/internal/dom-attrs, claiming SSR lists and inserts in dom-claim, lists in dom-loop, inserts and spreads in dom-extras.

import type { HmrHost } from '../reactivity/hmr'
import { beginBatch, createOwner, disposeOwner, endBatch, getOwner, onCleanup, runWithOwner } from '../reactivity/index'
import { assertRenderable } from '../unrenderable'
import { trustedHtml } from './trusted'

export { domEffect as effect } from '../reactivity/index'

declare const PRUNELLE_SVG: boolean | undefined
declare const PRUNELLE_USE_ID: boolean | undefined
declare const PRUNELLE_LOOP_HYDRATE: boolean | undefined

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
  if ((typeof PRUNELLE_USE_ID === 'undefined' || PRUNELLE_USE_ID) && idPrefix !== undefined)
    owner.id = { p: idPrefix, n: 0 }
  const prevHydrating = hydrating
  const prevNode = hydrateNode
  let prevRoot: Element | null | undefined
  hydrating = true
  hydrateNode = container.firstChild
  if (process.env.NODE_ENV !== 'production') {
    prevRoot = hydrateRoot
    hydrateRoot = container
  }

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
      hydrateRoot = prevRoot ?? null
  }

  const dispose = () => disposeOwner(owner)
  return process.env.NODE_ENV !== 'production' ? (globalThis as HmrHost).__pruHmr?.keep(dispose) ?? dispose : dispose
}

let eagerIdSeq = 0

// Hydrates static eager `<pru-island>` elements for this chunk directly when a route skips `runtime.js` (#362).
// Islands already claimed by `runtime.js` (`_s`) or carrying a non-load strategy (`h`) are skipped.
export function hydrateEager(url: string, Comp: (props: Record<string, unknown>) => Node | DocumentFragment | null): void {
  if (typeof document === 'undefined')
    return
  const proto = url.indexOf('://')
  const slash = proto >= 0 ? url.indexOf('/', proto + 3) : -1
  const path = slash >= 0 ? url.slice(slash) : url
  const list = document.getElementsByTagName('pru-island')
  for (let i = 0; i < list.length; i++) {
    const el = list[i]!
    const ie = el as HTMLElement & { _s?: boolean, _d?: () => void }
    if (ie._s || el.hasAttribute('h'))
      continue
    const c = el.getAttribute('c')
    if (c !== path && c !== url)
      continue
    ie._s = true
    try {
      const raw = el.getAttribute('p')
      const props = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>
      const idPrefix = (typeof PRUNELLE_USE_ID === 'undefined' || PRUNELLE_USE_ID) ? (el.getAttribute('i') ?? `c${eagerIdSeq++}-`) : undefined
      ie._d = hydrate(el, () => Comp(props), idPrefix)
      el.setAttribute('data-hydrated', '')
    }
    catch (err) {
      console.error(`[pru-island] failed to hydrate ${c}:`, err)
    }
  }
}

export function mount(container: Element, render: () => Node | DocumentFragment | null, idPrefix?: string): () => void {
  const owner = createOwner(undefined)
  if ((typeof PRUNELLE_USE_ID === 'undefined' || PRUNELLE_USE_ID) && idPrefix !== undefined)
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
  console.warn(`prunelle: hydration mismatch in island "${island}": expected <${expectedTag.toLowerCase()}>, found ${found}; ${steppedOver ? `hydrating the next <${expectedTag.toLowerCase()}>` : 'falling back to fresh clone'}.`)
}

const TAG_RE = /^<([A-Za-z][^\s/>]*)/

function parseTemplate(html: string, ns?: boolean | number): Node {
  const t = document.createElement('template')
  if ((typeof PRUNELLE_SVG === 'undefined' || PRUNELLE_SVG) && ns) {
    const wrap = ns === 2 ? 'math' : 'svg'
    t.innerHTML = trustedHtml(`<${wrap}>${html}</${wrap}>`)
    return t.content.firstChild!.firstChild!
  }
  t.innerHTML = trustedHtml(html)
  return t.content.firstChild!
}

export function template(html: string, ns?: boolean | number): () => Node {
  let cached: Node | undefined
  let expectedTag: string | null | undefined

  return (): Node => {
    if (!hydrating && cached)
      return cached.cloneNode(true)
    if (hydrating) {
      if (!hydrateNode) {
        hydrating = false
      }
      else {
        if (expectedTag === undefined) {
          const raw = TAG_RE.exec(html)?.[1] ?? null
          expectedTag = (typeof PRUNELLE_SVG === 'undefined' || PRUNELLE_SVG) && (ns === true || ns === 1) ? raw : raw?.toLowerCase() ?? null
        }
        const stale = hydrateNode
        // Stop at a closing range marker so a mismatch inside a branch never steals or replaces nodes outside it.
        if (isRangeEnd(stale)) {
          if (process.env.NODE_ENV !== 'production' && expectedTag)
            warnMismatch(stale, expectedTag, false)
          hydrating = false
          hydrateNode = null
        }
        else {
          // A node injected before the markup (an extension, a password manager) is stepped over; no matching node at all means the server rendered something else.
          let node: Node | null = stale
          while (node && !isRangeEnd(node) && expectedTag && (node.nodeType !== 1 || (node as Element).localName !== expectedTag))
            node = node.nextSibling
          if (node && isRangeEnd(node))
            node = null
          // The text of an array between two elements is the server's own, and no template claims it.
          if (process.env.NODE_ENV !== 'production' && node !== stale && !(node && stale.nodeType === 3 && stale.nextSibling === node))
            warnMismatch(stale, expectedTag!, !!node)
          const parent = stale.parentNode
          if (!node) {
            hydrating = false
            // Where the server's nodes go on, for the range that claimed them to clear.
            hydrateNode = stale.nextSibling
            node = (cached ??= (typeof PRUNELLE_SVG === 'undefined' || PRUNELLE_SVG) ? parseTemplate(html, ns) : parseTemplate(html)).cloneNode(true)
            parent?.replaceChild(node, stale)
          }
          else {
            hydrateNode = node.nextSibling
          }
          if ((typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE) && node !== stale && parent)
            mismatchHook?.(parent, stale, node)
          return node
        }
      }
    }

    return (cached ??= (typeof PRUNELLE_SVG === 'undefined' || PRUNELLE_SVG) ? parseTemplate(html, ns) : parseTemplate(html)).cloneNode(true)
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

type DelegatedNode = EventTarget & Record<string, unknown>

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
  let firstErr: unknown
  let hasErr = false

  try {
    const target = event.target as (Node & { shadowRoot?: ShadowRoot | null }) | null
    const rawPath = target?.shadowRoot ? event.composedPath?.() : undefined
    const path = rawPath?.length ? rawPath : undefined
    let i = 0
    let node = (path ? path[0] : target) as DelegatedNode | null | undefined
    while (node != null) {
      const handler = node[key]
      if (typeof handler === 'function') {
        if (current === undefined) {
          prevDesc = Object.getOwnPropertyDescriptor(event, 'currentTarget')
          Object.defineProperty(event, 'currentTarget', { configurable: true, get: () => current ?? null })
        }
        current = node
        const data = node[`${key}Data`]
        let threw = true
        beginBatch()
        try {
          if (data !== undefined)
            (handler as (d: unknown, e: Event) => void)(data, event)
          else
            (handler as (e: Event) => void)(event)
          threw = false
          endBatch(false)
        }
        catch (err) {
          if (threw)
            endBatch(true)
          if (!hasErr) {
            hasErr = true
            firstErr = err
          }
          else {
            reportError(err)
          }
        }
        if (event.cancelBubble)
          break
      }
      node = (path !== undefined
        ? path[++i]
        : (node as unknown as Node).parentNode ?? ((node as unknown as Node).nodeType === 11 ? (node as unknown as ShadowRoot).host : null)) as DelegatedNode | null | undefined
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
  if (hasErr)
    throw firstErr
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
