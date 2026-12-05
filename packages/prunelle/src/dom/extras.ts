// Optional DOM helpers (spread, omit, insert, show, setInnerHtml) split into a separate module
// so Bun.build({ splitting: true }) keeps them out of minimal islands that don't use them.

import type { CatchProps } from '../context'
import type { Owned } from '../reactivity/graph'
import type { Owner } from '../reactivity/index'
import { DOM_PROPS, isBlockedAttr } from '../attrs'
import { batch, createOwner, disposeOwner, domEffect, getOwner, onCleanup, onEffectError, runOwned, runWithOwner, signal, untrack } from '../reactivity/index'
import { assertRenderable } from '../unrenderable'
import { setAttr, setClass, setProp, setStyle } from './attrs'
import { claimInsert } from './claim'
import { claimRange, delegate, hydrateCursor, isHydrating, moveCursor, skipRange } from './index'
import { trustedHtml } from './trusted'

// A literal rather than a split string, so the bundler drops it from an island that imports this module for its chunk alone (#3683).
const DELEGATED_EVENTS = /* @__PURE__ */ new Set(['beforeinput', 'click', 'dblclick', 'focusin', 'focusout', 'input', 'keydown', 'keyup', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'touchstart', 'touchend'])

const RAW_HTML = /* @__PURE__ */ Symbol.for('pru.html')

function isRawHtml(value: unknown): value is { __html: string } {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[RAW_HTML] === true && '__html' in value
}

export function setInnerHtml(el: Element, value: unknown): void {
  let html: string
  if (value == null || value === false)
    html = ''
  else if (isRawHtml(value))
    html = String(value.__html)
  else if (typeof value === 'object' && '__html' in value)
    throw new TypeError('prunelle: innerHTML takes the HTML string, got a { __html } object; pass the string, or raw(html) for a value typed Html.')
  else
    html = String(value)
  if (el.innerHTML !== html)
    el.innerHTML = trustedHtml(html)
}

const EVENT_PROP = /^on([A-Z]\w*)$/

/** Merges prop objects while preserving getter descriptors so reactive props stay lazy across component spreads. */
export function mergeProps(...sources: (Record<string, unknown> | null | undefined)[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i]
    if (src == null || typeof src !== 'object')
      continue
    const keys = Object.keys(src)
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j]!
      const desc = Object.getOwnPropertyDescriptor(src, key)
      if (desc !== undefined)
        Object.defineProperty(out, key, desc)
    }
  }
  return out
}

/** A destructured prop's default: computed at most once per component call, at call time when the prop is already undefined, else on the first read after it turns undefined. */
export function propDefault<T>(fn: () => T, now: boolean): () => T {
  let value: T
  let done = false
  const get = (): T => {
    if (!done) {
      value = untrack(fn)
      done = true
    }
    return value
  }
  if (now)
    get()
  return get
}

export function omit(props: Record<string, unknown>, excluded: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const skip = new Set(excluded)
  for (const key of Object.keys(props)) {
    if (skip.has(key))
      continue
    const desc = Object.getOwnPropertyDescriptor(props, key)
    if (desc !== undefined)
      Object.defineProperty(out, key, desc)
  }
  return out
}

function applySpreadProp(el: Element, name: string, value: unknown): void {
  if (name === 'class')
    setClass(el, value)
  else if (name === 'style')
    setStyle(el as HTMLElement, value)
  else if (DOM_PROPS.has(name))
    setProp(el, name, value)
  else
    setAttr(el, name, value)
}

function clearRemovedProps(el: Element, props: Record<string, unknown>, prevVals: Map<string, unknown>): void {
  for (const k of prevVals.keys()) {
    if (Object.hasOwn(props, k))
      continue
    prevVals.delete(k)
    if (k === 'class' || k === 'className') {
      const other = k === 'class' ? 'className' : 'class'
      if (Object.hasOwn(props, other))
        prevVals.delete(other)
      else
        setClass(el, '')
    }
    else if (k === 'style') {
      setStyle(el as HTMLElement, null)
    }
    else {
      const name = k === 'htmlFor' ? 'for' : k
      if (name === 'for') {
        const other = k === 'for' ? 'htmlFor' : 'for'
        if (Object.hasOwn(props, other)) {
          prevVals.delete(other)
          continue
        }
      }
      if (DOM_PROPS.has(name))
        setProp(el, name, name === 'value' ? '' : false)
      setAttr(el, name, null)
    }
  }
}

export function spread(el: Element, getProps: () => Record<string, unknown> | null | undefined): void {
  const prevVals = new Map<string, unknown>()
  let lastRef: unknown
  const elRec = el as unknown as Record<string, unknown>
  // Delegated events share document-level dispatch with compiled handlers so stopPropagation() runs child->parent.
  // Stores [written handler, handler present before spread] so static handlers are restored or left intact.
  const delegated = new Map<string, [unknown, unknown]>()
  const releaseDelegated = (type: string, entry: [unknown, unknown]): void => {
    const key = `$$${type}`
    if (elRec[key] === entry[0]) {
      if (entry[1] !== undefined)
        elRec[key] = entry[1]
      else
        delete elRec[key]
    }
  }
  // One listener per non-delegated event type, calling whichever handler the props hold now.
  const handlers = new Map<string, (e: Event) => void>()
  const listen = (e: Event): void => {
    const handler = handlers.get(e.type)
    if (handler !== undefined)
      batch(() => handler(e))
  }

  onCleanup(() => {
    for (const type of handlers.keys())
      el.removeEventListener(type, listen)
    handlers.clear()
    for (const [type, entry] of delegated)
      releaseDelegated(type, entry)
    delegated.clear()
    prevVals.clear()
  })

  domEffect(() => {
    const types = new Set<string>()
    const props = getProps() ?? {}
    const nextKeys = Object.keys(props)
    if (process.env.NODE_ENV !== 'production') {
      for (const [a, b] of [['class', 'className'], ['for', 'htmlFor']] as const) {
        if (Object.hasOwn(props, a) && Object.hasOwn(props, b))
          throw new TypeError(`prunelle: a spread holds both ${a} and ${b}: keep one, they set the same attribute.`)
      }
    }

    clearRemovedProps(el, props, prevVals)

    for (let i = 0; i < nextKeys.length; i++) {
      const k = nextKeys[i]!
      if (k === 'key' || k === '$hydrate' || k === 'children')
        continue
      if (k === 'dangerouslySetInnerHTML')
        throw new TypeError('prunelle: dangerouslySetInnerHTML in a spread: write innerHTML={html} on the element.')
      const v = props[k]
      if (k === 'ref') {
        if (typeof v === 'function' && v !== lastRef) {
          lastRef = v
          untrack(() => (v as (node: Element) => void)(el))
        }
        continue
      }
      const event = typeof v === 'function' ? EVENT_PROP.exec(k) : null
      if (event !== null) {
        const type = event[1]!.toLowerCase()
        types.add(type)
        if (DELEGATED_EVENTS.has(type)) {
          const key = `$$${type}`
          const entry = delegated.get(type)
          if (entry === undefined) {
            delegated.set(type, [v, elRec[key]])
            delegate([type])
            elRec[key] = v
          }
          else if (elRec[key] === entry[0] && entry[0] !== v) {
            elRec[key] = v
            entry[0] = v
          }
        }
        else {
          if (!handlers.has(type))
            el.addEventListener(type, listen)
          handlers.set(type, v as (e: Event) => void)
        }
        continue
      }
      const name = k === 'className' ? 'class' : k === 'htmlFor' ? 'for' : k
      if (isBlockedAttr(name))
        continue
      // A reactive store() style object may mutate in place while keeping the same reference; setStyle diffs per property.
      const isStyleObj = name === 'style' && v !== null && typeof v === 'object'
      if (!isStyleObj && prevVals.has(k) && Object.is(prevVals.get(k), v))
        continue
      prevVals.set(k, v)
      applySpreadProp(el, name, v)
    }

    for (const [type, entry] of delegated) {
      if (!types.has(type)) {
        delegated.delete(type)
        releaseDelegated(type, entry)
      }
    }
    for (const type of handlers.keys()) {
      if (!types.has(type)) {
        handlers.delete(type)
        el.removeEventListener(type, listen)
      }
    }
  })
}

// Removes rendered nodes; an array is a run of siblings, removed whole with what inner inserts added between its ends since.
function clearRendered(current: Node | Node[] | null): void {
  if (Array.isArray(current) && current.length > 1) {
    const last = current[current.length - 1]!
    let node: Node | null = current[0]!
    if (last.parentNode !== null && node.parentNode === last.parentNode) {
      while (node !== null) {
        const next: Node | null = node === last ? null : node.nextSibling
        node.parentNode!.removeChild(node)
        node = next
      }
      return
    }
  }
  clearInserted(current)
}

function clearInserted(current: Node | Node[] | null): void {
  if (current === null)
    return
  if (Array.isArray(current)) {
    for (let i = 0; i < current.length; i++)
      current[i]!.parentNode?.removeChild(current[i]!)
  }
  else {
    current.parentNode?.removeChild(current)
  }
}

// Inserts the nodes and texts of a rendered array before the marker; nested arrays flatten and fragments contribute their children.
function insertAll(parent: Node, marker: Node | null, items: unknown[], ssrNodes?: Node[]): Node[] {
  const f = document.createDocumentFragment()
  const nodes: Node[] = []
  const append = (list: unknown[]): void => {
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      if (Array.isArray(item)) {
        append(item)
      }
      else if (item instanceof Node) {
        if (item.nodeType === 11)
          nodes.push(...Array.from(item.childNodes))
        else
          nodes.push(item)
        f.appendChild(item)
      }
      else if (item != null && typeof item !== 'boolean' && item !== '') {
        const t = document.createTextNode(String(item))
        nodes.push(t)
        f.appendChild(t)
      }
    }
  }
  append(items)
  if (ssrNodes !== undefined) {
    const kept = new Set(nodes)
    clearInserted(ssrNodes.filter(n => !kept.has(n)))
  }
  parent.insertBefore(f, marker)
  return nodes
}

function claimTextNode(claimed: Node | null, str: string): Text | undefined {
  if (claimed === null || claimed.nodeType !== 3)
    return undefined
  const text = claimed as Text
  if (text.data === str)
    return text
  if (str.length > 0 && text.data.endsWith(str))
    return text.splitText(text.data.length - str.length)
  return undefined
}

export function insert(parent: Node, value: () => unknown, marker: Node | null = null, startMarker?: Node | null): void {
  domEffect(inserter(parent, value, marker, startMarker))
}

// A child the compiler proved reads no signal (a hoisted loop key, a plain const): rendered once, with no effect to allocate or dispose.
export function insertStatic(parent: Node, value: unknown, marker: Node | null = null, startMarker?: Node | null): void {
  inserter(parent, () => value, marker, startMarker)()
}

function inserter(parent: Node, value: () => unknown, marker: Node | null, startMarker: Node | null | undefined): () => void {
  let current: Node | Node[] | null = null
  let textNode: Text | undefined
  let firstRun = true

  return () => {
    let next: unknown
    let claimedNode: Node | null = null
    let ssrNodes: Node[] | undefined
    let consumed = false
    if (firstRun) {
      firstRun = false
      let effStart = startMarker
      if (effStart === undefined && marker !== null && marker.nodeType === 8) {
        const close = skipRange(marker)
        if (close !== null) {
          effStart = marker
          marker = close
        }
      }
      if (isHydrating()) {
        const res = claimInsert(parent, marker, value, effStart)
        marker = res.marker
        next = res.result
        claimedNode = res.claimed
        ssrNodes = res.nodes
        consumed = res.consumed
      }
      else {
        next = value()
      }
    }
    else {
      next = value()
    }
    // An insert born in a fragment follows its marker into the parent the fragment was appended to.
    const host = marker?.parentNode ?? parent

    if (next === null && consumed && ssrNodes !== undefined) {
      current = ssrNodes
      return
    }

    if (next == null || typeof next === 'boolean') {
      clearRendered(current)
      if (ssrNodes !== undefined)
        clearInserted(ssrNodes)
      current = null
      if (textNode !== undefined)
        textNode.data = ''
      return
    }

    if (typeof next === 'string' || typeof next === 'number' || typeof next === 'bigint') {
      const str = String(next)
      if (current !== null) {
        clearRendered(current)
        current = null
      }
      if (textNode === undefined) {
        const claimed = claimTextNode(claimedNode, str)
        if (claimed !== undefined) {
          textNode = claimed
          if (ssrNodes !== undefined)
            clearInserted(ssrNodes.filter(n => n !== claimed))
        }
        else {
          if (ssrNodes !== undefined)
            clearInserted(ssrNodes)
          textNode = document.createTextNode(str)
          host.insertBefore(textNode, marker)
        }
      }
      else if (textNode.data !== str) {
        textNode.data = str
      }
      return
    }

    if (process.env.NODE_ENV !== 'production') {
      if (isRawHtml(next))
        throw new TypeError('prunelle: raw() HTML cannot be a dynamic child in the browser; set it with innerHTML={html} on an element.')
      assertRenderable(next, 'text')
    }

    if (textNode !== undefined) {
      textNode.remove()
      textNode = undefined
    }

    if (next instanceof Node) {
      if (current === next)
        return
      if (current === null && next.parentNode === host) {
        if (ssrNodes !== undefined)
          clearInserted(ssrNodes.filter(n => n !== next))
        current = next
        return
      }
      clearRendered(current)
      if (ssrNodes !== undefined)
        clearInserted(ssrNodes)
      if (next.nodeType === 11) {
        const nodes = Array.from(next.childNodes)
        host.insertBefore(next, marker)
        current = nodes
      }
      else {
        host.insertBefore(next, marker)
        current = next
      }
      return
    }

    if (Array.isArray(next)) {
      clearRendered(current)
      current = insertAll(host, marker, next, ssrNodes)
    }
  }
}

// A dynamic child of a root fragment: hydrates against its SSR range, or renders between two comments that travel with the fragment, so whoever removes the fragment's nodes removes what it renders later.
export function fragRange(run: (parent: Node, marker: Node | null) => void, needsRemove?: boolean): Node | null {
  const start = claimRange()
  if (start !== null) {
    run(start.parentNode!, start)
    return null
  }
  const f = document.createDocumentFragment()
  f.appendChild(document.createComment(''))
  const m = f.appendChild(document.createComment(''))
  const p = needsRemove
    ? { insertBefore: (n: Node, r: Node | null) => (m.parentNode || f).insertBefore(n, r), removeChild: (n: Node) => n.parentNode && n.parentNode.removeChild(n) }
    : { insertBefore: (n: Node, r: Node | null) => (m.parentNode || f).insertBefore(n, r) }
  run(p as unknown as Node, m)
  return f
}

export function fragInsert(value: () => unknown): Node | null {
  const start = claimRange()
  if (start !== null) {
    insert(start.parentNode!, value, skipRange(start), start)
    return null
  }
  const f = document.createDocumentFragment()
  f.appendChild(document.createComment(''))
  insert(f, value, f.appendChild(document.createComment('')))
  return f
}

// The nearest <Catch> around an effect that threw takes its error.
function catchInOwners(node: Owned, err: unknown): boolean {
  for (let o = node.o; o !== undefined; o = o.o) {
    if (o.eh !== undefined) {
      o.eh(err)
      return true
    }
  }
  return false
}

// `<Catch>` in the browser, which the compiler calls in place of `Catch`: an error of `children`, while they render or in a later effect, swaps in `fallback` until `retry()`.
export function catchBoundary(props: CatchProps): Node | null {
  onEffectError(catchInOwners)
  const tries = signal(0)
  let failed: { error: unknown } | undefined
  const fail = (error: unknown): void => {
    failed = { error }
    tries.value++
  }
  const retry = (): void => {
    failed = undefined
    tries.value++
  }
  return fragInsert(() => {
    void tries.value
    if (failed === undefined) {
      const owner = createOwner(getOwner())
      owner.eh = fail
      const from = isHydrating() ? hydrateCursor() : undefined
      try {
        return runOwned(owner, () => props.children)
      }
      catch (error) {
        disposeOwner(owner)
        failed = { error }
        // The fallback hydrates from where the children started: the server rendered it in their place.
        if (from !== undefined)
          moveCursor(true, from)
      }
    }
    const { error } = failed
    const fallback = props.fallback
    return untrack(() => typeof fallback === 'function' ? fallback(error, retry) : fallback)
  })
}

export function show(
  parent: Node,
  marker: Node | null,
  when: () => unknown,
  renderTrue: () => unknown,
  renderFalse?: () => unknown,
): void {
  const parentOwner = getOwner()
  let branch: 0 | 1 | 2 = 0
  let owner: Owner | undefined
  let nodes: Node[] = []
  let firstRun = true

  const clear = () => {
    if (owner !== undefined) {
      disposeOwner(owner)
      owner = undefined
    }
    clearRendered(nodes)
    nodes = []
  }

  domEffect(() => {
    const cond = Boolean(when())
    const nextBranch: 1 | 2 = cond ? 1 : 2
    if (branch === nextBranch)
      return

    let startMarker: Node | null | undefined
    if (firstRun) {
      firstRun = false
      if (marker !== null && marker.nodeType === 8 && (marker as Comment).data === 'k[') {
        const close = skipRange(marker)
        if (close !== null) {
          startMarker = marker
          marker = close
        }
      }
    }

    const fn = cond ? renderTrue : renderFalse
    if (fn === undefined) {
      clear()
      branch = nextBranch
      if (startMarker !== undefined && startMarker !== null) {
        let n = startMarker.nextSibling
        while (n !== null && n !== marker) {
          const next = n.nextSibling
          n.parentNode?.removeChild(n)
          n = next
        }
      }
      return
    }

    // The new branch renders before the old one goes: one that throws leaves the old branch shown, and the next run tries it again.
    const nextOwner = createOwner(parentOwner)
    let res: ReturnType<typeof claimInsert<unknown>>
    try {
      res = claimInsert(parent, marker, () => untrack(() => runWithOwner(nextOwner, fn)), startMarker)
    }
    catch (err) {
      disposeOwner(nextOwner)
      throw err
    }
    clear()
    owner = nextOwner
    branch = nextBranch
    marker = res.marker
    const rendered = res.result
    const clearStale = (keep?: Node) => {
      if (res.nodes !== undefined)
        clearInserted(keep === undefined ? res.nodes : res.nodes.filter(n => n !== keep))
    }
    if (rendered == null || typeof rendered === 'boolean') {
      if (rendered === null && res.consumed) {
        nodes = res.nodes ?? []
      }
      else {
        clearStale()
        nodes = []
      }
      return
    }

    if (typeof rendered === 'string' || typeof rendered === 'number' || typeof rendered === 'bigint') {
      const str = String(rendered)
      if (str === '') {
        clearStale()
        return
      }
      const claimedText = claimTextNode(res.claimed, str)
      if (claimedText !== undefined) {
        clearStale(claimedText)
        nodes = [claimedText]
      }
      else {
        clearStale()
        const text = document.createTextNode(str)
        parent.insertBefore(text, marker)
        nodes = [text]
      }
      return
    }

    if (rendered instanceof Node) {
      if (rendered.nodeType === 11) {
        clearStale()
        nodes = Array.from(rendered.childNodes)
        parent.insertBefore(rendered, marker)
      }
      else {
        clearStale(rendered)
        nodes = [rendered]
        if (rendered.parentNode !== parent)
          parent.insertBefore(rendered, marker)
      }
      return
    }

    if (Array.isArray(rendered))
      nodes = insertAll(parent, marker, rendered, res.nodes)
  })
}
