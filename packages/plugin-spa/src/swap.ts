// What a region swap and a whole-page swap share: the view transition they run in, and the scroll they keep per history entry and across the swap.
// An element with `data-pru-keep-scroll="<key>"` keeps its offset by key; a `<Region>` that scrolls itself is remembered per entry as `region:<name>`.

import { getDocId } from './prefetch'

export interface EntryScroll { y: number, k: Record<string, number> }

const SCROLLERS = '[data-pru-keep-scroll],[data-pru-region]'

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
  const saved = typeof state === 'object' && state !== null ? (state as { __pruScroll?: EntryScroll }).__pruScroll : undefined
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

let tracking = false

/** Keeps the current entry's scroll up to date once the page stops scrolling, as a swap by back or forward has no earlier moment to read it. */
export function trackScroll(): void {
  if (tracking)
    return
  tracking = true
  let timer: ReturnType<typeof setTimeout> | undefined
  document.addEventListener('scroll', () => {
    clearTimeout(timer)
    timer = setTimeout(saveScroll, 150)
  }, { capture: true, passive: true })
}

interface Transition { updateCallbackDone: Promise<void>, ready: Promise<void>, finished: Promise<void>, skipTransition: () => void }
type Transitions = Document & { startViewTransition?: (update: () => void) => Transition }

let running: Transition | undefined
let listening = false

// While a view transition runs, Chrome hit-tests every click to <html>: the click skips the transition and goes to what is under the pointer once it ends.
function retargetClick(event: MouseEvent): void {
  const transition = running
  if (transition === undefined || event.target !== document.documentElement || event.detail === 0 || event.button !== 0)
    return
  event.preventDefault()
  event.stopImmediatePropagation()
  const { clientX, clientY } = event
  // A skipped transition rejects `ready`, which nothing else waits on.
  transition.ready.catch(() => undefined)
  transition.skipTransition()
  const resend = (): void => {
    const under = document.elementFromPoint(clientX, clientY)
    if (under instanceof HTMLElement && under !== document.documentElement)
      under.click()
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
  if (!listening) {
    listening = true
    document.addEventListener('click', retargetClick, true)
  }
  const transition = doc.startViewTransition(update)
  running = transition
  const done = (): void => {
    if (running === transition)
      running = undefined
  }
  void transition.finished.then(done, done)
  await transition.updateCallbackDone
}
