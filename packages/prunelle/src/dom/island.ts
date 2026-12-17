// Native <pru-island> Custom Element: the build defines which strategies an app uses, so the loader drops the code of the others.

import type { hydrate, mount } from './index'
import type { HotIsland, HotRender } from './island-hot'
import { hotSwapIsland } from './island-hot'

declare const PRUNELLE_STRATEGIES: boolean | undefined
declare const PRUNELLE_VISIBLE: boolean | undefined
declare const PRUNELLE_IDLE: boolean | undefined
declare const PRUNELLE_INTERACTION: boolean | undefined
declare const PRUNELLE_MEDIA: boolean | undefined
declare const PRUNELLE_CLIENT_ONLY: boolean | undefined
declare const PRUNELLE_SLOTS: boolean | undefined
declare const PRUNELLE_SCRIPT_PROPS: boolean | undefined
declare const PRUNELLE_HAS_REVIVE: boolean | undefined
/** The URL `prunelle build` gave the prop revivers, `false` when no tagged props exist, or undefined in tests. */
declare const PRUNELLE_REVIVE: string | false | undefined
declare const PRUNELLE_DYNAMIC_ISLANDS: boolean | undefined
declare const PRUNELLE_KEY_SHORTCUTS: boolean | undefined
declare const PRUNELLE_USE_ID: boolean | undefined

// An island chunk also re-exports the DOM runtime it imports (`writeClientEntries`), `mount` only in an app with a client-only island.
type IslandModule = { default: (props: Record<string, unknown>) => Node | DocumentFragment | null, hydrate: typeof hydrate, mount?: typeof mount }
type IslandEl = HTMLElement & {
  _d?: (() => void) | undefined
  _c?: (() => void) | undefined
  _p?: string | undefined
  _slot?: Element | undefined
  _s?: boolean
  _t?: number
  _hr?: HotRender
  _h?: (chunk: string) => Promise<void>
}

/** Finds this island's own `<script type="application/json" data-pru-props>` direct child. */
function findOwnPropsScript(root: Element): Element | null {
  for (let child = root.lastElementChild; child !== null; child = child.previousElementSibling) {
    if (child.tagName === 'SCRIPT' && child.hasAttribute('data-pru-props'))
      return child
  }
  return null
}

/** Finds this island's own `<pru-slot>` without descending into nested `<pru-island>` boundaries. */
function findOwnSlot(root: Element): Element | null {
  for (let child = root.firstElementChild; child !== null; child = child.nextElementSibling) {
    const tag = child.tagName
    if (tag === 'PRU-SLOT')
      return child
    if (tag === 'PRU-ISLAND')
      continue
    const nested = findOwnSlot(child)
    if (nested !== null)
      return nested
  }
  return null
}

function extractOwnSlot(root: Element): Element | null {
  for (let child = root.lastElementChild; child !== null; child = child.previousElementSibling) {
    if (child.tagName === 'TEMPLATE' && child.hasAttribute('data-pru-slot')) {
      const slot = document.createElement('pru-slot')
      slot.appendChild((child as HTMLTemplateElement).content)
      child.remove()
      return slot
    }
  }
  return findOwnSlot(root)
}

/** Collects box-generating descendant elements for IntersectionObserver, stepping through `display: contents` wrappers. */
function collectVisibleTargets(root: Element, out: Element[]): void {
  for (let child = root.firstElementChild; child !== null; child = child.nextElementSibling) {
    const tag = child.tagName
    if (tag === 'SCRIPT' || tag === 'TEMPLATE')
      continue
    const isContents = tag === 'PRU-SLOT'
      || tag === 'PRU-ISLAND'
      || tag === 'PRU-S'
      || (child as HTMLElement).style?.display === 'contents'
      || child.classList?.contains('contents')
    if (isContents)
      collectVisibleTargets(child, out)
    else
      out.push(child)
  }
}

function replayEvent(root: Element, ev: Event, target: EventTarget | null): void {
  if (target === null || typeof target.dispatchEvent !== 'function')
    return
  if (typeof (target as Node).nodeType === 'number' && target !== document && !root.contains(target as Node))
    return
  const type = ev.type
  const init: Record<string, unknown> = { bubbles: ev.bubbles, cancelable: ev.cancelable, composed: ev.composed }
  let Ctor: new (t: string, i?: EventInit) => Event = typeof FocusEvent === 'function' ? FocusEvent : Event
  let extra = ''
  if (type === 'keydown') {
    Ctor = KeyboardEvent
    extra = 'key,code'
  }
  else if (type === 'click' || type === 'pointerdown') {
    Ctor = type === 'pointerdown' && typeof PointerEvent === 'function' ? PointerEvent : MouseEvent
    extra = 'button,buttons,clientX,clientY'
  }
  if (extra !== '') {
    const src = ev as unknown as Record<string, unknown>
    for (const k of `${extra},altKey,ctrlKey,shiftKey,metaKey`.split(','))
      init[k] = src[k]
  }
  target.dispatchEvent(new Ctor(type, init))
}

const MODIFIERS = ['Alt', 'Control', 'Meta', 'Shift']

// True when the key is one an element inside names with `aria-keyshortcuts="Control+K Meta+K"`, with exactly its modifiers held.
function isKeyShortcut(root: Element, e: KeyboardEvent): boolean {
  for (const el of root.querySelectorAll('[aria-keyshortcuts]')) {
    for (const combo of el.getAttribute('aria-keyshortcuts')!.split(' ')) {
      const parts = combo.split('+')
      if (parts.pop()!.toLowerCase() === e.key?.toLowerCase() && MODIFIERS.every(m => e.getModifierState(m) === parts.includes(m)))
        return true
    }
  }
  return false
}

// A failed load keeps the listeners and drops the queued events: the next interaction loads the chunk again and is replayed once it is in.
// A shortcut the island declares is heard on the whole page, kept from the browser, and replayed on the document, where the component listens for it.
function watchInteraction(root: Element, onTrigger: (after: () => void) => Promise<boolean>): () => void {
  const evs = ['pointerdown', 'click', 'focusin', 'keydown']
  const queued: { ev: Event, target: EventTarget | null }[] = []
  let loading = false
  const go = (ev: Event, target = ev.target) => {
    // Prevent native toggle/submit/navigation before hydration so replaying the click triggers it once with handlers attached.
    if (ev.type === 'click')
      ev.preventDefault()
    queued.push({ ev, target })
    if (!loading) {
      loading = true
      void onTrigger(() => {
        for (let i = 0; i < queued.length; i++)
          replayEvent(root, queued[i]!.ev, queued[i]!.target)
      }).then((ok) => {
        if (!ok) {
          loading = false
          queued.length = 0
        }
      })
    }
  }
  let onShortcut: ((ev: Event) => void) | undefined
  if ((typeof PRUNELLE_KEY_SHORTCUTS === 'undefined' || PRUNELLE_KEY_SHORTCUTS) && root.querySelector('[aria-keyshortcuts]') !== null) {
    onShortcut = (ev: Event) => {
      if (!isKeyShortcut(root, ev as KeyboardEvent))
        return
      ev.preventDefault()
      if (!root.contains(ev.target as Node))
        go(ev, document)
    }
    addEventListener('keydown', onShortcut, true)
  }
  for (const e of evs) root.addEventListener(e, go, true)
  return () => {
    for (const e of evs) root.removeEventListener(e, go, true)
    if ((typeof PRUNELLE_KEY_SHORTCUTS === 'undefined' || PRUNELLE_KEY_SHORTCUTS) && onShortcut !== undefined)
      removeEventListener('keydown', onShortcut, true)
  }
}

function isAllowedChunkUrl(chunk: string): boolean {
  if (/[\u0000-\u0020\u007F]/.test(chunk))
    return false
  // A browser reads `//host` and `/\host` as another site; any other path from `/` is this one, and the chunks prunelle writes are such paths.
  if (chunk[0] === '/')
    return chunk[1] !== '/' && chunk[1] !== '\\'
  try {
    return typeof location !== 'undefined' && location.origin && location.origin !== 'null'
      ? new URL(chunk, location.href).origin === location.origin
      : !/^(?:javascript|data|vbscript):/i.test(chunk)
  }
  catch {
    return false
  }
}

let visiblePool: { c: typeof IntersectionObserver, m: Map<string, [IntersectionObserver, Map<Element, Set<() => void>>]> } | undefined

function watchVisible(root: HTMLElement, onVisible: () => void, rootMargin = '200px'): (() => void) | undefined {
  if (typeof IntersectionObserver === 'undefined') {
    onVisible()
    return undefined
  }
  const targets: Element[] = []
  collectVisibleTargets(root, targets)
  let restoreDisplay: (() => void) | undefined
  if (targets.length === 0) {
    const display = typeof getComputedStyle === 'function' ? getComputedStyle(root).display : 'contents'
    if (display === 'contents' || display === '') {
      const prev = root.style.display
      root.style.display = 'inline'
      restoreDisplay = () => { root.style.display = prev }
    }
    targets.push(root)
  }
  if (visiblePool?.c !== IntersectionObserver)
    visiblePool = { c: IntersectionObserver, m: new Map() }
  const pool = visiblePool.m
  let entry = pool.get(rootMargin)
  if (entry === undefined) {
    const cbs = new Map<Element, Set<() => void>>()
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue
        const sets = e.target ? [cbs.get(e.target)] : [...cbs.values()]
        for (const set of sets) {
          if (set) for (const cb of [...set]) cb()
        }
      }
    }, { rootMargin })
    entry = [io, cbs]
    pool.set(rootMargin, entry)
  }
  const [io, cbs] = entry
  for (const target of targets) {
    let set = cbs.get(target)
    if (set === undefined) {
      cbs.set(target, set = new Set())
      io.observe(target)
    }
    set.add(onVisible)
  }
  return () => {
    for (const target of targets) {
      const set = cbs.get(target)
      if (set) {
        set.delete(onVisible)
        if (set.size === 0) {
          cbs.delete(target)
          io.unobserve?.(target)
        }
      }
    }
    if (cbs.size === 0) {
      io.disconnect()
      pool.delete(rootMargin)
    }
    restoreDisplay?.()
  }
}

let clientIslandIdSeq = 0

function watchIdleOrMedia(h: string, load: () => void): (() => void) | true | undefined {
  if ((typeof PRUNELLE_IDLE === 'undefined' || PRUNELLE_IDLE) && h === 'idle') {
    const g = globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number, cancelIdleCallback?: (id: number) => void }
    if (g.requestIdleCallback) {
      const id = g.requestIdleCallback(load, { timeout: 2000 })
      return () => g.cancelIdleCallback?.(id)
    }
    const id = setTimeout(load, 1)
    return () => clearTimeout(id)
  }
  if ((typeof PRUNELLE_MEDIA === 'undefined' || PRUNELLE_MEDIA) && h.startsWith('media(')) {
    const mq = matchMedia(h.slice(6, -1))
    if (mq.matches) {
      load()
      return true
    }
    const go = () => {
      if (mq.matches)
        load()
    }
    mq.addEventListener('change', go)
    return () => mq.removeEventListener('change', go)
  }
  return undefined
}

function hydrateIsland(
  el: HTMLElement & { _slot?: Element | undefined, _hr?: HotRender },
  mod: IslandModule,
  raw: string | null,
  revive: typeof import('./revive') | undefined,
): () => void {
  const props = (raw
    ? ((typeof PRUNELLE_HAS_REVIVE === 'undefined' || PRUNELLE_HAS_REVIVE) && revive !== undefined ? revive.parseIslandProps(raw) : JSON.parse(raw))
    : {}) as Record<string, unknown>
  if (typeof PRUNELLE_SLOTS === 'undefined' || PRUNELLE_SLOTS) {
    const slot = extractOwnSlot(el) ?? el._slot ?? null
    if (slot !== null) {
      el._slot = slot
      props.children = slot
    }
  }
  if (typeof PRUNELLE_CLIENT_ONLY === 'undefined' || PRUNELLE_CLIENT_ONLY) {
    const idPrefix = (typeof PRUNELLE_USE_ID === 'undefined' || PRUNELLE_USE_ID) ? (el.getAttribute('i') ?? `c${clientIslandIdSeq++}-`) : undefined
    const clientOnly = el.getAttribute('h') === 'client'
    const render = () => mod.default(props)
    const dispose = clientOnly ? mod.mount!(el, render, idPrefix) : mod.hydrate(el, render, idPrefix)
    if (process.env.NODE_ENV !== 'production')
      el._hr = { props, idPrefix: idPrefix ?? '' }
    return dispose
  }
  if (typeof PRUNELLE_USE_ID === 'undefined' || PRUNELLE_USE_ID) {
    const idPrefix = el.getAttribute('i') ?? `c${clientIslandIdSeq++}-`
    const dispose = mod.hydrate(el, () => mod.default(props), idPrefix)
    if (process.env.NODE_ENV !== 'production')
      el._hr = { props, idPrefix }
    return dispose
  }
  const dispose = mod.hydrate(el, () => mod.default(props))
  if (process.env.NODE_ENV !== 'production')
    el._hr = { props, idPrefix: '' }
  return dispose
}

function clearStrategy(el: IslandEl, token?: number, keepStrategy?: boolean): void {
  if ((typeof PRUNELLE_INTERACTION === 'undefined' || PRUNELLE_INTERACTION) && keepStrategy)
    return
  if ((typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) && token !== undefined && token !== el._t)
    return
  el._c?.()
  el._c = undefined
}

function initIsland(el: IslandEl): void {
  if (el._s) return
  el._s = true
  const token = (typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) ? (el._t = (el._t ?? 0) + 1) : 0
  if (typeof PRUNELLE_STRATEGIES === 'undefined' || PRUNELLE_STRATEGIES) {
    const h = el.getAttribute('h')
    if ((typeof PRUNELLE_VISIBLE === 'undefined' || PRUNELLE_VISIBLE) && h === 'visible') {
      el._c = watchVisible(el, () => void loadIsland(el, token))
      return
    }
    if ((typeof PRUNELLE_INTERACTION === 'undefined' || PRUNELLE_INTERACTION) && h === 'interaction') {
      el._c = watchInteraction(el, after => loadIsland(el, token, true, after))
      return
    }
    if ((typeof PRUNELLE_IDLE === 'undefined' || PRUNELLE_IDLE || typeof PRUNELLE_MEDIA === 'undefined' || PRUNELLE_MEDIA) && h !== null) {
      const res = watchIdleOrMedia(h, () => void loadIsland(el, token))
      if (res !== undefined) {
        if (typeof res === 'function') el._c = res
        return
      }
    }
  }
  void loadIsland(el, token)
}

function readIslandProps(el: IslandEl): string | null {
  if (typeof PRUNELLE_SCRIPT_PROPS === 'undefined' || PRUNELLE_SCRIPT_PROPS) {
    const ps = findOwnPropsScript(el)
    if (ps !== null) {
      el._p = ps.textContent || '{}'
      ps.remove()
    }
    return el._p ?? el.getAttribute('p')
  }
  else {
    return el.getAttribute('p')
  }
}

function fetchRevive(raw: string | null): Promise<typeof import('./revive')> | undefined {
  return raw?.includes('"__k":') ? (typeof PRUNELLE_REVIVE === 'string' ? import(PRUNELLE_REVIVE) : import('./revive')) : undefined
}

function isStaleIsland(el: IslandEl, token: number): boolean {
  if ((typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) && token !== el._t)
    return true
  if (typeof PRUNELLE_STRATEGIES === 'undefined' || PRUNELLE_STRATEGIES)
    clearStrategy(el, token)
  if ((typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) && !el.isConnected) {
    el._s = false
    return true
  }
  return el._d !== undefined
}

// Resolves false when the chunk failed to load or hydrate.
async function loadIsland(el: IslandEl, token: number, keepStrategy?: boolean, after?: () => void): Promise<boolean> {
  if ((typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) && token !== el._t)
    return true
  if (typeof PRUNELLE_STRATEGIES === 'undefined' || PRUNELLE_STRATEGIES)
    clearStrategy(el, token, keepStrategy)
  const chunk = el.getAttribute('c')
  const allowed = chunk ? isAllowedChunkUrl(chunk) : false
  if (!allowed || ((typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) && !el.isConnected) || el._d !== undefined) {
    if (chunk && !allowed)
      console.error(process.env.NODE_ENV !== 'production' ? `[pru-island] refused chunk URL ${chunk}: it must be on this origin.` : `[pru-island] bad chunk ${chunk}`)
    if (typeof PRUNELLE_STRATEGIES === 'undefined' || PRUNELLE_STRATEGIES)
      clearStrategy(el, token)
    if ((typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) && !el.isConnected)
      el._s = false
    return true
  }

  let dispose: (() => void) | undefined
  let mod: IslandModule | undefined
  try {
    const raw = (typeof PRUNELLE_SCRIPT_PROPS === 'undefined' || PRUNELLE_SCRIPT_PROPS) ? readIslandProps(el) : el.getAttribute('p')
    if (typeof PRUNELLE_HAS_REVIVE === 'undefined' || PRUNELLE_HAS_REVIVE) {
      let revive: typeof import('./revive') | undefined
      ;[mod, revive] = await Promise.all([import(chunk!) as Promise<IslandModule>, fetchRevive(raw)])
      if (isStaleIsland(el, token))
        return true
      dispose = hydrateIsland(el, mod, raw, revive)
    }
    else {
      mod = await (import(chunk!) as Promise<IslandModule>)
      if (isStaleIsland(el, token))
        return true
      dispose = hydrateIsland(el, mod, raw, undefined)
    }
    if ((typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) && (!el.isConnected || token !== el._t)) {
      dispose()
      if (token === el._t)
        el._s = false
      return true
    }
    el._d = dispose
    el.setAttribute('data-hydrated', '')
    // Queued behind the component's `onMount` callbacks, so a listener it binds there hears the replayed event.
    if ((typeof PRUNELLE_INTERACTION === 'undefined' || PRUNELLE_INTERACTION) && after)
      queueMicrotask(after)
    return true
  }
  catch (err) {
    if (typeof PRUNELLE_STRATEGIES === 'undefined' || PRUNELLE_STRATEGIES)
      clearStrategy(el, token, keepStrategy)
    dispose?.()
    // The chunk URL is a hash; in dev the component's own name says which island failed.
    console.error(`[pru-island] failed to hydrate ${process.env.NODE_ENV !== 'production' && mod?.default?.name ? `<${mod.default.name}> (${chunk})` : chunk}:`, err)
    return false
  }
}

export function defineIslandElement(): void {
  if (typeof PRUNELLE_DYNAMIC_ISLANDS === 'undefined' || PRUNELLE_DYNAMIC_ISLANDS) {
    if (typeof customElements === 'undefined' || customElements.get('pru-island'))
      return

    class PrunelleIsland extends HTMLElement {
      connectedCallback(): void {
        initIsland(this as IslandEl)
      }

      disconnectedCallback(): void {
        // Defer disposal by a microtask so synchronous DOM moves (e.g. SPA persistent islands) stay alive!
        queueMicrotask(() => {
          if (!this.isConnected) {
            const el = this as IslandEl
            el._t = (el._t ?? 0) + 1
            if (typeof PRUNELLE_STRATEGIES === 'undefined' || PRUNELLE_STRATEGIES)
              clearStrategy(el)
            el._d?.()
            el._d = undefined
            el.removeAttribute('data-hydrated')
            el._s = false
          }
        })
      }
    }

    if (process.env.NODE_ENV !== 'production')
      (PrunelleIsland.prototype as IslandEl)._h = function (this: IslandEl, chunk) { return hotSwapIsland(this as unknown as HotIsland, chunk) }

    customElements.define('pru-island', PrunelleIsland)
  }
  else {
    if (typeof document === 'undefined')
      return
    const boot = (): void => {
      for (const el of document.querySelectorAll('pru-island'))
        initIsland(el as IslandEl)
    }
    if (document.readyState === 'loading')
      document.addEventListener('DOMContentLoaded', boot, { once: true })
    else
      boot()
  }
}
