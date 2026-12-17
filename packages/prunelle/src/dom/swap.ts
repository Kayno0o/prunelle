// What a region swap and a whole-page `@prunellejs/spa` swap share: view transitions, scroll restoration, live announcements, and `Element.moveBefore`-based `[data-persist]` preservation.
// An element with `data-pru-keep-scroll="<key>"` keeps its offset by key; a `<Region>` that scrolls itself is remembered per entry as `region:<name>`.

import { getDocId } from './prefetch'

// Kept apart from `dom/trusted.ts` so island pages without `<Region>` never download a shared Trusted Types chunk, while sharing the created policy on `globalThis`.
interface HtmlPolicy { createHTML: (html: string) => string }
interface TrustedGlobal { __pruTT?: HtmlPolicy, trustedTypes?: { createPolicy: (name: string, rules: HtmlPolicy) => HtmlPolicy } }

export function trustedHtml(html: string): string {
  const g = globalThis as TrustedGlobal
  if (!g.__pruTT) {
    const pass: HtmlPolicy = { createHTML: s => s }
    try {
      g.__pruTT = g.trustedTypes?.createPolicy('prunelle', pass) ?? pass
    }
    catch {
      g.__pruTT = pass
    }
  }
  return g.__pruTT.createHTML(html)
}

export interface EntryScroll { y: number, k: Record<string, number> }

const SCROLLERS = '[data-pru-keep-scroll],[data-pru-region]'
const PERSIST = '[data-persist]'

const keyOf = (el: Element): string => el.getAttribute('data-pru-keep-scroll') ?? `region:${el.getAttribute('data-pru-region')}`

/** The offsets of the elements that keep theirs; `regions` adds the scrolled `<Region>`s, which a swap resets and a history entry restores. */
export function readScrolls(regions: boolean): Record<string, number> {
  const out: Record<string, number> = {}
  for (const el of document.querySelectorAll(SCROLLERS)) {
    if (el.hasAttribute('data-pru-keep-scroll') || (regions && el.scrollTop > 0))
      out[keyOf(el)] = el.scrollTop
  }
  return out
}

export function writeScrolls(offsets: Record<string, number>): void {
  for (const el of document.querySelectorAll(SCROLLERS)) {
    const top = offsets[keyOf(el)]
    if (top !== undefined)
      el.scrollTop = top
  }
}

export function entryScroll(state: unknown): EntryScroll | undefined {
  const saved = (state as { __pruScroll?: EntryScroll } | null)?.__pruScroll
  return typeof saved?.y === 'number' ? saved : undefined
}

export function restoreScroll(saved: EntryScroll): void {
  writeScrolls(saved.k)
  window.scrollTo(0, saved.y)
}

/** Writes the page's scroll into the current history entry, so back and forward can return to it. */
export function saveScroll(): void {
  try {
    const prev = typeof history.state === 'object' && history.state !== null ? history.state as Record<string, unknown> : {}
    history.replaceState({ ...prev, __pruDoc: getDocId(), __pruScroll: { y: window.scrollY, k: readScrolls(true) } satisfies EntryScroll }, '')
  }
  catch {
    // Restricted history API environments (e.g. sandboxed iframes) refuse state updates: the entry keeps no scroll.
    return
  }
}

const trackedDocs = new WeakSet<Document>()

/** Keeps the current entry's scroll up to date once the page stops scrolling, as a swap by back or forward has no earlier moment to read it. */
export function trackScroll(): void {
  if (typeof document === 'undefined' || trackedDocs.has(document))
    return
  trackedDocs.add(document)
  let timer: ReturnType<typeof setTimeout> | undefined
  document.addEventListener('scroll', () => {
    clearTimeout(timer)
    timer = setTimeout(saveScroll, 150)
  }, { capture: true, passive: true })
}

export const ANNOUNCER_ID = '__pru-spa-announcer'

// A screen reader speaks a live region's change only once the region is in the page, and only when its text differs:
// the region is emptied now and filled on the next frame, so a new region, a moved one and a repeated title are all heard.
export function announce(text: string): void {
  let region = document.getElementById(ANNOUNCER_ID)
  if (!region) {
    region = document.createElement('div')
    region.id = ANNOUNCER_ID
    region.setAttribute('role', 'status')
    region.setAttribute('aria-live', 'polite')
    region.setAttribute('aria-atomic', 'true')
    const s = region.style
    s.position = 'absolute'
    s.width = s.height = '1px'
    s.padding = s.border = '0'
    s.margin = '-1px'
    s.overflow = 'hidden'
    s.clip = 'rect(0,0,0,0)'
    s.whiteSpace = 'nowrap'
    document.body.appendChild(region)
  }
  region.textContent = ''
  requestAnimationFrame(() => {
    region.textContent = text
  })
}

/** The outermost `[data-persist]` elements under `root` by key (a nested one moves with its own), and a key found on two of them. */
export function persistedIn(root: ParentNode & Node): { byKey: Map<string, Element>, twice: string | undefined } {
  const byKey = new Map<string, Element>()
  let twice: string | undefined
  for (const el of root.querySelectorAll(PERSIST)) {
    const outer = el.parentElement?.closest(PERSIST)
    const key = el.getAttribute('data-persist')
    if (!key || (outer && root.contains(outer)))
      continue
    if (byKey.has(key))
      twice ??= key
    byKey.set(key, el)
  }
  return { byKey, twice }
}

type Movable = ParentNode & { moveBefore?: (node: Node, child: Node | null) => void }
let onVtEnd: (() => void) | undefined

function persistedInNodes(nodes: readonly Node[]): Map<string, Element> {
  const byKey = new Map<string, Element>()
  for (const node of nodes) {
    if (node.nodeType !== 1)
      continue
    const el = node as Element
    const ownKey = el.getAttribute('data-persist')
    if (ownKey) {
      byKey.set(ownKey, el)
      continue
    }
    for (const [k, v] of persistedIn(el).byKey)
      byKey.set(k, v)
  }
  return byKey
}

function swapNodes(container: HTMLElement, old: readonly Node[], live: ReadonlyMap<string, Element>, content: DocumentFragment, before: Node | null, keep?: ReadonlySet<Node>): void {
  const incoming = persistedIn(content).byKey
  // A marker takes each incoming placeholder's place before the content connects, so a placeholder island never runs; `moveBefore` needs the marker's parent connected, so the kept node goes in right after.
  const marks = new Map<Element, Comment>()
  const scrolls: [Element | Window, number, number][] = []
  for (const [key, el] of live) {
    const slot = incoming.get(key)
    if (!slot?.parentNode)
      continue
    if (el.scrollLeft || el.scrollTop)
      scrolls.push([el, el.scrollLeft, el.scrollTop])
    for (const f of el.matches('iframe') ? [el] : el.querySelectorAll('iframe')) {
      try {
        const w = (f as HTMLIFrameElement).contentWindow
        if (w && (w.scrollX || w.scrollY))
          scrolls.push([w, w.scrollX, w.scrollY])
      }
      catch {
        continue
      }
    }
    const mark = document.createComment('')
    slot.replaceWith(mark)
    marks.set(el, mark)
  }
  container.insertBefore(content, before)
  const focused = document.activeElement
  const field = focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement ? focused : undefined
  const selection = field?.selectionStart == null ? undefined : [field.selectionStart, field.selectionEnd ?? field.selectionStart, field.selectionDirection ?? 'none'] as const
  const preserved = new Set<Node>(keep)
  let refocus = false
  for (const [el, mark] of marks) {
    const parent = mark.parentNode as Movable
    preserved.add(el)
    if (parent.moveBefore) {
      parent.moveBefore(el, mark)
    }
    else {
      refocus ||= !!focused && el.contains(focused)
      parent.insertBefore(el, mark)
    }
    mark.remove()
  }
  for (const node of old) {
    if (!preserved.has(node))
      node.parentNode?.removeChild(node)
  }
  if (refocus && focused instanceof HTMLElement && document.activeElement !== focused) {
    focused.focus({ preventScroll: true })
    if (selection)
      field!.setSelectionRange(...selection)
  }
  if (scrolls[0]) {
    const restore = (zero: boolean): void => {
      for (const [t, x, y] of scrolls) {
        try {
          if (t instanceof Element) {
            if (!zero || (!t.scrollLeft && !t.scrollTop)) {
              t.scrollLeft = x
              t.scrollTop = y
            }
          }
          else if (!zero || (!t.scrollX && !t.scrollY)) {
            t.scrollTo(x, y)
          }
        }
        catch {
          continue
        }
      }
    }
    restore(false)
    const again = () => restore(true)
    if (running)
      onVtEnd = again
    else
      requestAnimationFrame(again)
  }
}

/**
 * Replaces `container`'s children with `content`, preserving each live `[data-persist]` element in the place of
 * the incoming element with the same key. Uses `Element.moveBefore` when available so focused fields keep focus/caret
 * and iframes/media keep state; falls back to `insertBefore` with focus, selection, and scroll restoration.
 */
export function replaceKeeping(container: HTMLElement, content: DocumentFragment, keep?: ReadonlySet<Node>): void {
  swapNodes(container, [...container.childNodes], persistedIn(container).byKey, content, null, keep)
}

/** Replaces only the sibling nodes strictly between `startMark` and `endMark`, preserving live `[data-persist]` elements inside that range. */
export function replaceRangeKeeping(startMark: Comment, endMark: Comment, content: DocumentFragment, keep?: ReadonlySet<Node>): boolean {
  const container = startMark.parentNode as HTMLElement | null
  if (container === null || endMark.parentNode !== container)
    return false
  const old: Node[] = []
  for (let cur = startMark.nextSibling; cur !== null && cur !== endMark; cur = cur.nextSibling)
    old.push(cur)
  swapNodes(container, old, persistedInNodes(old), content, endMark, keep)
  return true
}

/** Copies attributes from `source` to `target`, removing attributes absent on `source`; the `keep` attribute is left as it is. */
export function syncElementAttrs(target: Element, source: Element, keep = ''): void {
  for (const attr of [...target.attributes]) {
    if (!source.hasAttribute(attr.name) && attr.name !== keep)
      target.removeAttribute(attr.name)
  }
  for (const attr of source.attributes) {
    if (attr.name !== keep && target.getAttribute(attr.name) !== attr.value)
      target.setAttribute(attr.name, attr.value)
  }
}

interface Transition { updateCallbackDone: Promise<void>, ready: Promise<void>, finished: Promise<void>, skipTransition: () => void }
type Transitions = Document & { startViewTransition?: (update: () => void) => Transition }

let running: Transition | undefined
const transitionDocs = new WeakSet<Document>()

// While a view transition runs, Chrome hit-tests every click to <html>: the click skips the transition and goes to what is under the pointer once it ends.
function retargetClick(event: MouseEvent): void {
  const transition = running
  if (!transition || event.target !== document.documentElement || !event.detail || event.button)
    return
  event.preventDefault()
  event.stopImmediatePropagation()
  const { clientX, clientY } = event
  // A skipped transition rejects `ready` with AbortError.
  void transition.ready.catch((err) => {
    if (!(err instanceof DOMException && err.name === 'AbortError'))
      console.error('[prunelle] view transition failed:', err)
  })
  transition.skipTransition()
  const resend = (): void => {
    const under = document.elementFromPoint(clientX, clientY)
    const target = under instanceof HTMLElement ? under : under?.closest<HTMLElement>('a,button,[tabindex]')
    if (target instanceof HTMLElement && target !== document.documentElement)
      target.click()
  }
  void transition.finished.then(resend, resend)
}

// `navigation: { viewTransitions: false }` leaves the `@view-transition` rule out of every page: swaps follow what the page says.
function pageAnimates(): boolean {
  for (const style of document.head.querySelectorAll('style')) {
    if (style.textContent?.includes('@view-transition'))
      return true
  }
  return false
}

/** Runs the DOM `update` inside a view transition where the browser has them, the app keeps them and the user allows motion; resolves once it ran. */
export async function swapInTransition(update: () => void, animate = true): Promise<void> {
  const doc = document as Transitions
  if (!animate || typeof doc.startViewTransition !== 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches || !pageAnimates()) {
    update()
    return
  }
  if (!transitionDocs.has(document)) {
    transitionDocs.add(document)
    document.addEventListener('click', retargetClick, true)
  }
  onVtEnd = undefined
  const transition = doc.startViewTransition(update)
  running = transition
  const done = (): void => {
    if (running === transition)
      running = undefined
    onVtEnd?.()
    onVtEnd = undefined
  }
  void transition.finished.then(done, done)
  await transition.updateCallbackDone
}
