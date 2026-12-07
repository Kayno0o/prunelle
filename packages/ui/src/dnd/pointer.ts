// The browser side of drag and drop: pointer tracking, edge scrolling, the ghost under the pointer and the click a drop swallows.

import type { Point } from './geometry'
import { edgeScroll } from './geometry'

// Adds a listener and hands back what removes it.
export function on<K extends keyof DocumentEventMap>(target: Document, type: K, listener: (event: DocumentEventMap[K]) => void, options?: AddEventListenerOptions): () => void
export function on<K extends keyof WindowEventMap>(target: Window, type: K, listener: (event: WindowEventMap[K]) => void, options?: AddEventListenerOptions): () => void
export function on<K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, listener: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions): () => void
export function on(target: EventTarget, type: string, listener: (event: never) => void, options?: AddEventListenerOptions): () => void {
  target.addEventListener(type, listener as EventListener, options)

  return () => target.removeEventListener(type, listener as EventListener, options)
}

const bound = /* @__PURE__ */ new WeakMap<HTMLElement, () => void>()

// Listens on `el` once: registering the same element again (a list re-running its ref) replaces the listeners instead of stacking a second set.
export function bindOnce(el: HTMLElement, bind: () => (() => void)[]): void {
  bound.get(el)?.()

  const stops = bind()

  bound.set(el, () => {
    for (const stop of stops)
      stop()
  })
}

// A touch starts a drag by holding this long without moving, so a swipe still scrolls the page.
export const ACTIVATION_DELAY_MS = 250
// Move a mouse or pen this far first and the drag starts at once.
export const ACTIVATION_DISTANCE_PX = 10

const SCROLLING = /* @__PURE__ */ new Set(['auto', 'scroll', 'overlay'])

function scrolls(el: HTMLElement): boolean {
  const { overflowX, overflowY } = getComputedStyle(el)

  return (SCROLLING.has(overflowY) && el.scrollHeight > el.clientHeight + 1) || (SCROLLING.has(overflowX) && el.scrollWidth > el.clientWidth + 1)
}

// The elements that scroll, from the innermost ancestor of `from` out to the page, for edge scrolling during a drag.
export function scrollersOf(from: Element | null): HTMLElement[] {
  const found: HTMLElement[] = []

  for (let node = from instanceof HTMLElement ? from : from?.parentElement ?? null; node; node = node.parentElement) {
    if (node !== document.documentElement && node !== document.body && scrolls(node))
      found.push(node)
  }

  const page = document.scrollingElement

  if (page instanceof HTMLElement && (page.scrollHeight > page.clientHeight + 1 || page.scrollWidth > page.clientWidth + 1))
    found.push(page)

  return found
}

// How far each scroller of the list is scrolled down, summed: what an item sitting in them has moved on screen since it was measured.
export function scrolledBy(scrollers: readonly HTMLElement[]): number {
  return scrollers.reduce((sum, scroller) => sum + scroller.scrollTop, 0)
}

function reach(scroller: HTMLElement): { left: number, top: number, right: number, bottom: number } {
  return scroller === document.scrollingElement ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight } : scroller.getBoundingClientRect()
}

// The distance `scroller` can still move by `step` along one axis, held to what it has left to scroll.
function room(step: number, at: number, max: number): number {
  return step < 0 ? Math.max(step, -at) : Math.min(step, max - at)
}

// Scrolls the first of `scrollers` that has the pointer near one of its edges and room to go that way: an inner column first, then what holds it, then the page. Returns whether anything moved.
export function autoScroll(pointer: Point, scrollers: readonly HTMLElement[]): boolean {
  for (const scroller of scrollers) {
    const bounds = reach(scroller)
    const dx = room(edgeScroll(pointer.x, bounds.left, bounds.right), scroller.scrollLeft, scroller.scrollWidth - scroller.clientWidth)
    const dy = room(edgeScroll(pointer.y, bounds.top, bounds.bottom), scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight)

    if (dx === 0 && dy === 0)
      continue

    scroller.scrollLeft += dx
    scroller.scrollTop += dy

    return true
  }

  return false
}

// Whether the visitor asked for less motion, which keeps an item from sliding.
export function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

// A copy of `el` fixed over it, appended to the body, for a drag to move under the pointer.
export function ghostOf(el: HTMLElement): HTMLElement {
  const rect = el.getBoundingClientRect()
  const ghost = el.cloneNode(true) as HTMLElement

  ghost.removeAttribute('id')

  for (const inner of ghost.querySelectorAll('[id]'))
    inner.removeAttribute('id')

  ghost.setAttribute('aria-hidden', 'true')
  ghost.setAttribute('inert', '')
  Object.assign(ghost.style, {
    position: 'fixed',
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: '0',
    zIndex: '1000',
    pointerEvents: 'none',
    opacity: '0.9',
  })
  document.body.append(ghost)
  window.getSelection()?.removeAllRanges()

  return ghost
}

// Swallows the click the browser sends after the pointerup that ended a drag, which must not open the item the drag started from.
export function swallowClick(): void {
  const stop = on(window, 'click', (click) => {
    click.preventDefault()
    click.stopPropagation()
  }, { capture: true })

  setTimeout(stop)
}

export interface PointerDragHandlers {
  // Starts the drag from where the pointer went down; a no-op when it cannot start.
  start: (origin: Point) => void
  // Whether a drag is under way.
  dragging: () => boolean
  // The pointer moved during the drag.
  move: (pointer: Point) => void
  // The drag ended, dropping or cancelled.
  end: (drop: boolean) => void
}

// Follows a pointer that went down on a draggable item until it comes up: a mouse or pen starts the drag after a short move, a touch after a short hold, and Escape or a cancelled pointer ends it without a drop.
// Only a touch starts on a hold, since a mouse held still is a slow click that must still reach the item, and a touch moving before its hold is over is a scroll the browser takes.
export function armPointerDrag(event: PointerEvent, handlers: PointerDragHandlers): void {
  const origin = { x: event.clientX, y: event.clientY }
  const touch = event.pointerType === 'touch'
  const timer = touch ? setTimeout(() => handlers.start(origin), ACTIVATION_DELAY_MS) : undefined

  const stops = [
    on(document, 'pointermove', (move) => {
      const moved = Math.hypot(move.clientX - origin.x, move.clientY - origin.y) > ACTIVATION_DISTANCE_PX

      if (!handlers.dragging() && moved) {
        if (touch) {
          disarm()

          return
        }

        handlers.start(origin)
      }

      if (handlers.dragging())
        handlers.move({ x: move.clientX, y: move.clientY })
    }),
    // Registered as not passive, so a touch drag keeps the page from panning under it once it has started.
    on(document, 'touchmove', (move) => {
      if (handlers.dragging())
        move.preventDefault()
    }, { passive: false }),
    on(document, 'contextmenu', menu => menu.preventDefault()),
    // A link or an image is natively draggable, and the browser taking the drag over cancels the pointer this one follows.
    on(document, 'dragstart', native => native.preventDefault()),
    on(document, 'keydown', (key) => {
      if (key.key === 'Escape' && handlers.dragging()) {
        key.preventDefault()
        disarm()
        handlers.end(false)
      }
    }),
    on(document, 'pointerup', () => {
      disarm()
      handlers.end(true)
    }),
    on(document, 'pointercancel', () => {
      disarm()
      handlers.end(false)
    }),
  ]

  function disarm(): void {
    clearTimeout(timer)

    for (const stop of stops)
      stop()
  }
}
