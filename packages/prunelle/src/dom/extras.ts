// Optional DOM helpers (spread, omit, insert, show, setInnerHtml) split into a separate module
// so Bun.build({ splitting: true }) keeps them out of minimal islands that don't use them.

import type { CatchProps } from '../context'
import type { Owned } from '../reactivity/graph'
import type { Owner } from '../reactivity/index'
import { DOM_PROPS, isBlockedAttr } from '../attrs'
import { batch, computed, createOwner, disposeOwner, domEffect, getOwner, onCleanup, onEffectError, runOwned, runWithOwner, signal, untrack } from '../reactivity/index'
import { assertRenderable } from '../unrenderable'
import { setAttr, setClass, setProp, setStyle } from './attrs'
import { claimInsert, claimRange, HYDRATED, skipRange, withoutHydrating } from './claim'
import { delegate, hydrateCursor, isHydrating, moveCursor } from './index'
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

// A rest prop: a live view of `props` without the destructured keys, so one object serves every read while its keys and values still follow the props. Its target is an empty object, so the descriptors it reports bind no proxy invariant.
export function omit(source: unknown, excluded: string[]): Record<string, unknown> {
  if (source == null)
    throw new TypeError(`Cannot destructure '${source}' as it is ${source}.`)
  // A string or a number is read as native destructuring reads it, through its object wrapper.
  const props = Object(source) as Record<PropertyKey, unknown>
  const skip = new Set<PropertyKey>(excluded)
  return new Proxy({}, {
    get: (_, key) => skip.has(key) ? undefined : props[key],
    has: (_, key) => !skip.has(key) && key in props,
    ownKeys: () => Reflect.ownKeys(props).filter(key => !skip.has(key)),
    getOwnPropertyDescriptor: (_, key) => {
      const desc = skip.has(key) ? undefined : Reflect.getOwnPropertyDescriptor(props, key)
      return desc && { ...desc, configurable: true }
    },
  })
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

type SpreadProps = () => Record<string, unknown> | null | undefined

export function spread(el: Element, getProps: SpreadProps): void {
  const apply = spreadApplier(el)
  domEffect(() => apply(getProps() ?? {}))
}

/** `spread` for an element with no children of its own, which shows the spreads' `children` (#506): they render in the effect of an insert, from the props the attributes come from, so a `children` getter runs once and claims the server's nodes as `{props.children}` would. */
export function spreadChildren(el: Element, getProps: SpreadProps): void {
  const apply = spreadApplier(el)
  insert(el, () => {
    const props = getProps() ?? {}
    apply(props)
    return props.children
  }, null, null)
}

// Writes a props object onto `el`, removing what the previous one set and this one lacks.
function spreadApplier(el: Element): (props: Record<string, unknown>) => void {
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

  return (props) => {
    const types = new Set<string>()
    const nextKeys = Object.keys(props)
    let hasRef = false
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
        if (typeof v === 'function') {
          hasRef = true
          if (v !== lastRef) {
            lastRef = v
            untrack(() => (v as (node: Element) => void)(el))
          }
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

    if (!hasRef)
      lastRef = undefined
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
  }
}

function clearRange(start: Node, end: Node | null): void {
  for (let n = start.nextSibling; n && n !== end;) {
    const next = n.nextSibling
    n.parentNode?.removeChild(n)
    n = next
  }
}

function clearInserted(current: Node | Node[] | null): void {
  if (!current) return
  if (!Array.isArray(current)) { current.parentNode?.removeChild(current); return }
  for (let i = 0; i < current.length; i++) current[i]!.parentNode?.removeChild(current[i]!)
}

// Removes rendered nodes; an array is a run of siblings, removed whole with what inner inserts added between its ends since.
function clearRendered(current: Node | Node[] | null): void {
  if (Array.isArray(current) && current.length > 1) {
    const last = current[current.length - 1]!
    let node: Node | null = current[0]!
    if (last.parentNode && node.parentNode === last.parentNode) {
      while (node) {
        const next: Node | null = node === last ? null : node.nextSibling
        node.parentNode!.removeChild(node)
        node = next
      }
      return
    }
  }
  clearInserted(current)
}

function claimTextNode(claimed: Node | null, str: string): Text | undefined {
  if (!claimed || claimed.nodeType !== 3) return undefined
  const text = claimed as Text
  if (text.data === str) return text
  return str && text.data.endsWith(str) ? text.splitText(text.data.length - str.length) : undefined
}

function clearStale(ssrNodes: Node[] | undefined, keep?: Node): void {
  if (ssrNodes) clearInserted(keep ? ssrNodes.filter(n => n !== keep) : ssrNodes)
}

// Inserts the nodes and texts of a rendered array before the marker; nested arrays flatten and fragments contribute their children.
function insertAll(parent: Node, marker: Node | null, items: unknown[], ssrNodes?: Node[]): Node[] {
  const f = document.createDocumentFragment()
  const nodes: Node[] = []
  let hydrated = false
  const append = (list: unknown[]): void => {
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      if (item === HYDRATED) hydrated = true
      else if (Array.isArray(item)) append(item)
      else if (item instanceof Node) {
        if (ssrNodes && f.firstChild === null && item.parentNode === parent) nodes.push(item)
        else {
          if (item.nodeType === 11) nodes.push(...Array.from(item.childNodes))
          else nodes.push(item)
          f.appendChild(item)
        }
      }
      else if (item != null && typeof item !== 'boolean' && item !== '') {
        const t = document.createTextNode(String(item))
        nodes.push(t)
        f.appendChild(t)
      }
    }
  }
  append(items)
  if (ssrNodes) {
    if (hydrated) {
      if (f.firstChild !== null) parent.insertBefore(f, marker)
      const seen = new Set(ssrNodes)
      for (const n of nodes) seen.add(n)
      return Array.from(seen)
    }
    const kept = new Set(nodes)
    clearInserted(ssrNodes.filter(n => !kept.has(n)))
  }
  if (f.firstChild !== null) parent.insertBefore(f, marker)
  return nodes
}

function mountNodes(host: Node, marker: Node | null, value: unknown, claimedNode: Node | null, ssrNodes: Node[] | undefined, consumed: boolean, wasEmpty: boolean, allowEmptyText: boolean): Node | Node[] | null {
  if (value === HYDRATED) return ssrNodes ?? null
  if (value == null || typeof value === 'boolean') {
    if (value === null && consumed && ssrNodes) return ssrNodes
    clearStale(ssrNodes)
    return null
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    const str = String(value)
    if (!str && !allowEmptyText) { clearStale(ssrNodes); return null }
    const claimed = claimTextNode(claimedNode, str)
    if (claimed) { clearStale(ssrNodes, claimed); return claimed }
    clearStale(ssrNodes)
    const text = document.createTextNode(str)
    host.insertBefore(text, marker)
    return text
  }
  if (process.env.NODE_ENV !== 'production') {
    if (isRawHtml(value)) throw new TypeError('prunelle: raw() HTML cannot be a dynamic child in the browser; set it with innerHTML={html} on an element.')
    assertRenderable(value, 'text')
  }
  if (value instanceof Node) {
    if (value.nodeType === 11) {
      clearStale(ssrNodes)
      const list = Array.from(value.childNodes)
      host.insertBefore(value, marker)
      return list
    }
    if (wasEmpty && value.parentNode === host) { clearStale(ssrNodes, value); return value }
    clearStale(ssrNodes)
    host.insertBefore(value, marker)
    return value
  }
  return Array.isArray(value) ? insertAll(host, marker, value, ssrNodes) : null
}

export function insert(parent: Node, value: () => unknown, marker: Node | null = null, startMarker?: Node | null): void {
  domEffect(inserter(parent, value, marker, startMarker))
}

// The value of a conditional child whose branches are not JSX (`cond && helper()`): its insert re-runs when the condition turns truthy or falsy, not on every change of it, so the DOM a branch built and the focus in it stay (#564). Without `no`, it is `&&` and renders the falsy condition itself.
export function branch(test: () => unknown, yes: () => unknown, no?: () => unknown): () => unknown {
  // Holds `true` while the condition is truthy, else its falsy value, which `&&` renders as it is.
  const held = computed(() => {
    const value = test()
    return value ? true : value
  })
  return () => {
    const value = held.value
    return value === true ? yes() : no ? no() : value
  }
}

// The value of `{a || b}` and `{a ?? b}`: `a` runs once per change of what it reads and renders while it holds, and `b` re-renders only when `a` stops holding, not on each change of it (#568).
export function fallback(left: () => unknown, right: () => unknown, nullish: boolean): () => unknown {
  const value = computed(left)
  const holds = computed(() => (nullish ? value.value != null : Boolean(value.value)))
  return () => (holds.value ? value.value : right())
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
      if (effStart === undefined && marker && marker.nodeType === 8) {
        const close = skipRange(marker)
        if (close) {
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
        if (effStart)
          clearRange(effStart, marker)
      }
    }
    else {
      next = value()
    }
    // An insert born in a fragment follows its marker into the parent the fragment was appended to.
    const host = marker?.parentNode ?? parent

    if (next === HYDRATED) {
      if (ssrNodes) current = ssrNodes
      return
    }
    if (next == null || typeof next === 'boolean') {
      if (next === null && consumed && ssrNodes) {
        current = ssrNodes
        return
      }
      clearRendered(current)
      clearStale(ssrNodes)
      current = null
      if (textNode) textNode.data = ''
      return
    }

    if (typeof next === 'string' || typeof next === 'number' || typeof next === 'bigint') {
      if (current) {
        clearRendered(current)
        current = null
      }
      if (textNode) {
        const str = String(next)
        if (textNode.data !== str) textNode.data = str
      }
      else {
        textNode = mountNodes(host, marker, next, claimedNode, ssrNodes, consumed, true, true) as Text
      }
      return
    }

    if (current && current === next)
      return

    if (process.env.NODE_ENV !== 'production') {
      if (isRawHtml(next))
        throw new TypeError('prunelle: raw() HTML cannot be a dynamic child in the browser; set it with innerHTML={html} on an element.')
      assertRenderable(next, 'text')
    }

    if (textNode) {
      textNode.remove()
      textNode = undefined
    }

    const wasEmpty = !current
    clearRendered(current)
    current = mountNodes(host, marker, next, claimedNode, ssrNodes, consumed, wasEmpty, true)
  }
}

// A dynamic child of a root fragment: hydrates against its SSR range, or renders between two comments that travel with the fragment, so whoever removes the fragment's nodes removes what it renders later.
export function fragRange(run: (parent: Node, marker: Node | null) => void, needsRemove?: boolean): Node | null {
  const start = claimRange()
  if (start) {
    run(start.parentNode!, start)
    return HYDRATED
  }
  return withoutHydrating(() => {
    const f = document.createDocumentFragment()
    f.appendChild(document.createComment(''))
    const m = f.appendChild(document.createComment(''))
    const p = needsRemove
      ? { insertBefore: (n: Node, r: Node | null) => (m.parentNode || f).insertBefore(n, r), removeChild: (n: Node) => n.parentNode && n.parentNode.removeChild(n) }
      : { insertBefore: (n: Node, r: Node | null) => (m.parentNode || f).insertBefore(n, r) }
    run(p as unknown as Node, m)
    return f
  })
}

export function fragInsert(value: () => unknown): Node | null {
  const start = claimRange()
  if (start) {
    insert(start.parentNode!, value, skipRange(start), start)
    return HYDRATED
  }
  return withoutHydrating(() => {
    const f = document.createDocumentFragment()
    f.appendChild(document.createComment(''))
    insert(f, value, f.appendChild(document.createComment('')))
    return f
  })
}

// The nearest <Catch> around an effect that threw takes its error.
function catchInOwners(node: Owned, err: unknown): boolean {
  for (let o = node.o; o; o = o.o) {
    if (o.eh) {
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
    if (!failed) {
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

export function show(parent: Node, marker: Node | null, when: () => unknown, renderTrue: () => unknown, renderFalse?: () => unknown, endMarker?: Node | null): void {
  const parentOwner = getOwner()
  let branch: 0 | 1 | 2 = 0
  let owner: Owner | undefined
  let nodes: Node | Node[] | null = null
  let firstRun = true

  const clear = () => {
    if (owner) {
      disposeOwner(owner)
      owner = undefined
    }
    clearRendered(nodes)
    nodes = null
  }

  domEffect(() => {
    // Signal to component `children` getters that `show()` is only probing presence, avoiding throwaway DOM/effects (#575).
    const g = globalThis as { __pruP?: number }
    g.__pruP = (g.__pruP ?? 0) + 1
    let cond: boolean
    try { cond = Boolean(withoutHydrating(when)) }
    finally { g.__pruP!-- }
    const nextBranch: 1 | 2 = cond ? 1 : 2
    if (branch === nextBranch)
      return

    let startMarker: Node | null | undefined
    if (firstRun) {
      firstRun = false
      if (endMarker !== undefined) {
        startMarker = marker
        marker = endMarker
      }
      else if (marker && marker.nodeType === 8 && (marker as Comment).data === 'k[') {
        const close = skipRange(marker)
        if (close) {
          startMarker = marker
          marker = close
        }
      }
    }

    const fn = cond ? renderTrue : renderFalse
    if (!fn) {
      clear()
      branch = nextBranch
      if (startMarker) clearRange(startMarker, marker)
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
    if (startMarker && res.nodes === undefined) clearRange(startMarker, marker)
    owner = nextOwner
    branch = nextBranch
    marker = res.marker
    nodes = mountNodes(parent, marker, res.result, res.claimed, res.nodes, res.consumed, true, false)
  })
}
