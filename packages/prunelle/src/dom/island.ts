// Native <pru-island> Custom Element: the build defines which strategies an app uses, so the loader drops the code of the others.

import type { hydrate, mount } from './index'
import type { HotIsland, HotRender } from './island-hot'
import { hotSwapIsland } from './island-hot'

declare const PRUNELLE_VISIBLE: boolean | undefined
declare const PRUNELLE_IDLE: boolean | undefined
declare const PRUNELLE_INTERACTION: boolean | undefined
declare const PRUNELLE_MEDIA: boolean | undefined
declare const PRUNELLE_CLIENT_ONLY: boolean | undefined
declare const PRUNELLE_SLOTS: boolean | undefined
declare const PRUNELLE_SCRIPT_PROPS: boolean | undefined
/** The URL `prunelle build` gave the prop revivers; left undefined, they load from source. */
declare const PRUNELLE_REVIVE: string | undefined

// Only props holding a Date, Map, Set or another tagged value load the revivers: plain JSON parses with no extra file.
const reviver = (): Promise<typeof import('./revive')> => typeof PRUNELLE_REVIVE === 'undefined' ? import('./revive') : import(PRUNELLE_REVIVE)

// An island chunk also re-exports the DOM runtime it imports (`writeClientEntries`), `mount` only in an app with a client-only island.
type IslandModule = { default: (props: Record<string, unknown>) => Node | DocumentFragment | null, hydrate: typeof hydrate, mount?: typeof mount }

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
      || (typeof getComputedStyle === 'function' && getComputedStyle(child).display === 'contents')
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
  const init: EventInit = { bubbles: ev.bubbles, cancelable: ev.cancelable, composed: ev.composed }
  let clone: Event
  if (ev.type === 'keydown') {
    const ke = ev as KeyboardEvent
    clone = new KeyboardEvent(ev.type, { ...init, key: ke.key, code: ke.code, altKey: ke.altKey, ctrlKey: ke.ctrlKey, shiftKey: ke.shiftKey, metaKey: ke.metaKey })
  }
  else if (ev.type === 'click' || ev.type === 'pointerdown') {
    const me = ev as MouseEvent
    const Ctor = ev.type === 'pointerdown' && typeof PointerEvent === 'function' ? PointerEvent : MouseEvent
    clone = new Ctor(ev.type, { ...init, button: me.button, buttons: me.buttons, clientX: me.clientX, clientY: me.clientY, altKey: me.altKey, ctrlKey: me.ctrlKey, shiftKey: me.shiftKey, metaKey: me.metaKey })
  }
  else {
    clone = typeof FocusEvent === 'function' ? new FocusEvent(ev.type, init) : new Event(ev.type, init)
  }
  target.dispatchEvent(clone)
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
  const onShortcut = (ev: Event) => {
    if (!isKeyShortcut(root, ev as KeyboardEvent))
      return
    ev.preventDefault()
    if (!root.contains(ev.target as Node))
      go(ev, document)
  }
  for (const e of evs) root.addEventListener(e, go, true)
  addEventListener('keydown', onShortcut, true)
  return () => {
    for (const e of evs) root.removeEventListener(e, go, true)
    removeEventListener('keydown', onShortcut, true)
  }
}

function isAllowedChunkUrl(chunk: string): boolean {
  if (/[\u0000-\u0020\u007F]/.test(chunk))
    return false
  // A browser reads `//host` and `/\host` as another site; any other path from `/` is this one, and the chunks prunelle writes are such paths.
  if (chunk[0] === '/' && chunk[1] !== '/' && chunk[1] !== '\\')
    return true
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
    try {
      return new URL(chunk, location.href).origin === location.origin
    }
    catch {
      return false
    }
  }
  if (chunk[0] === '/')
    return false
  return !/^(?:javascript|data|vbscript):/i.test(chunk)
}

function watchVisible(root: HTMLElement, onVisible: () => void): (() => void) | undefined {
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
  const io = new IntersectionObserver((entries) => {
    if (entries.some(e => e.isIntersecting))
      onVisible()
  }, { rootMargin: '200px' })
  for (const target of targets)
    io.observe(target)
  return () => {
    io.disconnect()
    restoreDisplay?.()
  }
}

let clientIslandIdSeq = 0

export function defineIslandElement(): void {
  if (typeof customElements === 'undefined' || customElements.get('pru-island'))
    return

  class PrunelleIsland extends HTMLElement {
    _d: (() => void) | undefined
    _c: (() => void) | undefined
    _p: string | undefined
    _slot: Element | undefined
    _s = false
    _t = 0
    declare _hr?: HotRender
    declare _h?: (chunk: string) => Promise<void>

    _clearStrategy(token?: number): void {
      if (token !== undefined && token !== this._t)
        return
      this._c?.()
      this._c = undefined
    }

    connectedCallback(): void {
      if (this._s)
        return
      this._s = true
      const token = ++this._t

      const h = this.getAttribute('h')
      if ((typeof PRUNELLE_VISIBLE === 'undefined' || PRUNELLE_VISIBLE) && h === 'visible') {
        this._c = watchVisible(this, () => void this._l(false, token))
        return
      }
      if ((typeof PRUNELLE_IDLE === 'undefined' || PRUNELLE_IDLE) && h === 'idle') {
        const g = globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number, cancelIdleCallback?: (id: number) => void }
        const run = () => void this._l(false, token)
        if (g.requestIdleCallback) {
          const id = g.requestIdleCallback(run, { timeout: 2000 })
          this._c = () => g.cancelIdleCallback?.(id)
        }
        else {
          const id = setTimeout(run, 1)
          this._c = () => clearTimeout(id)
        }
        return
      }
      if ((typeof PRUNELLE_INTERACTION === 'undefined' || PRUNELLE_INTERACTION) && h === 'interaction') {
        this._c = watchInteraction(this, after => this._l(false, token, true, after))
        return
      }
      if ((typeof PRUNELLE_MEDIA === 'undefined' || PRUNELLE_MEDIA) && h !== null && h.startsWith('media(')) {
        const mq = matchMedia(h.slice(6, -1))
        if (mq.matches) {
          void this._l(false, token)
        }
        else {
          const go = () => {
            if (mq.matches)
              void this._l(false, token)
          }
          mq.addEventListener('change', go)
          this._c = () => mq.removeEventListener('change', go)
        }
        return
      }

      void this._l(h === 'client', token)
    }

    disconnectedCallback(): void {
      // Defer disposal by a microtask so synchronous DOM moves (e.g. SPA persistent islands) stay alive!
      queueMicrotask(() => {
        if (!this.isConnected) {
          this._t++
          this._clearStrategy()
          this._d?.()
          this._d = undefined
          this._s = false
        }
      })
    }

    // Resolves false when the chunk failed to load or hydrate.
    async _l(clientOnly: boolean, token: number, keepStrategy = false, after?: () => void): Promise<boolean> {
      if (token !== this._t)
        return true
      if (!keepStrategy)
        this._clearStrategy(token)
      const chunk = this.getAttribute('c')
      if (!chunk || !isAllowedChunkUrl(chunk) || !this.isConnected || this._d !== undefined) {
        if (chunk && !isAllowedChunkUrl(chunk))
          console.error(`[pru-island] refused chunk URL ${chunk}: it must be on this origin.`)
        this._clearStrategy(token)
        if (!this.isConnected)
          this._s = false
        return true
      }

      let dispose: (() => void) | undefined
      let mod: IslandModule | undefined
      try {
        if (typeof PRUNELLE_SCRIPT_PROPS === 'undefined' || PRUNELLE_SCRIPT_PROPS) {
          const ps = findOwnPropsScript(this)
          if (ps !== null) {
            this._p = ps.textContent || '{}'
            ps.remove()
          }
        }
        const raw = this._p ?? this.getAttribute('p')
        const [loaded, revive] = await Promise.all([import(chunk) as Promise<IslandModule>, raw?.includes('"__k":') ? reviver() : undefined])
        mod = loaded
        if (token !== this._t)
          return true
        this._clearStrategy(token)
        if (!this.isConnected || this._d !== undefined) {
          if (!this.isConnected)
            this._s = false
          return true
        }

        const props = (raw ? revive?.parseIslandProps(raw) ?? JSON.parse(raw) : {}) as Record<string, unknown>
        if (typeof PRUNELLE_SLOTS === 'undefined' || PRUNELLE_SLOTS) {
          const slot = extractOwnSlot(this) ?? this._slot ?? null
          if (slot !== null) {
            this._slot = slot
            props.children = slot
          }
        }
        const idPrefix = this.getAttribute('i') ?? `c${clientIslandIdSeq++}-`
        const render = () => loaded.default(props)
        dispose = (typeof PRUNELLE_CLIENT_ONLY === 'undefined' || PRUNELLE_CLIENT_ONLY) && clientOnly
          ? loaded.mount!(this, render, idPrefix)
          : loaded.hydrate(this, render, idPrefix)
        if (!this.isConnected || token !== this._t) {
          dispose()
          if (token === this._t)
            this._s = false
          return true
        }
        this._d = dispose
        if (process.env.NODE_ENV !== 'production')
          this._hr = { props, idPrefix }
        // Queued behind the component's `onMount` callbacks, so a listener it binds there hears the replayed event.
        if (after)
          queueMicrotask(after)
        return true
      }
      catch (err) {
        if (!keepStrategy)
          this._clearStrategy(token)
        dispose?.()
        // The chunk URL is a hash; in dev the component's own name says which island failed.
        console.error(`[pru-island] failed to hydrate ${process.env.NODE_ENV !== 'production' && mod?.default?.name ? `<${mod.default.name}> (${chunk})` : chunk}:`, err)
        return false
      }
    }
  }

  if (process.env.NODE_ENV !== 'production')
    PrunelleIsland.prototype._h = function (this: PrunelleIsland, chunk) { return hotSwapIsland(this as unknown as HotIsland, chunk) }

  customElements.define('pru-island', PrunelleIsland)
}
