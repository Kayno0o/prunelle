// Reordering of a vertical list by mouse, touch, pen or keyboard.

import type { DndLabels } from '../labels/dnd'
import { dndLabels } from '../labels/dnd'
import { announce, fill } from './announce'
import { keyTarget, offsetOf, targetIndex } from './geometry'
import { nameHandle, wasNamedHere } from './handle-name'
import { armPointerDrag, autoScroll, bindOnce, on, reducedMotion, scrolledBy, scrollersOf, swallowClick } from './pointer'

export type DndId = number | string

interface Drag {
  id: DndId
  el: HTMLElement
  from: number
  to: number
  // Every item in list order, with its vertical middle where it sat when the drag began.
  items: { el: HTMLElement, mid: number }[]
  // How far a passed item moves out of the way: the dragged item's height plus the list's gap.
  shift: number
  originY: number
  pointerY: number
  pointerX: number
  scrollers: HTMLElement[]
  // How far the scrollers stood scrolled when the drag began, and at the last layout, so a scroll the pointer did not cause still moves the items.
  scrolled: number
  laidOutScrolled: number
  frame: number
}

export interface SortableOptions {
  /** A move of the item `id` from index `from` of the list to index `to`, by a drop or an arrow key. The list takes no other move until a returned promise settles; update the list's signal here and `moveItem` computes the new order. */
  onReorder: (event: { id: DndId, from: number, to: number }) => unknown
  /** Overrides the handle names and the move announcement. */
  labels?: Partial<DndLabels> | undefined
}

export interface Sortable {
  /** `ref={sortable.item(id)}` on each entry of the list. */
  item: (id: DndId) => (el: HTMLElement) => void
  /** `ref={sortable.handle(id)}` on the part a pointer grabs and a keyboard focuses (the entry itself works). */
  handle: (id: DndId) => (el: HTMLElement) => void
}

function clearSelection(): void {
  window.getSelection()?.removeAllRanges()
}

class SortableImpl implements Sortable {
  #items = new Map<DndId, HTMLElement>()
  #handles = new Map<DndId, HTMLElement>()
  #drag: Drag | null = null
  // Set while a move's `onReorder` runs, so a second move never starts from the order the first is still writing.
  #moving = false
  #onReorder: SortableOptions['onReorder']
  #labels: DndLabels

  constructor(options: SortableOptions) {
    this.#onReorder = options.onReorder
    this.#labels = { ...dndLabels(), ...options.labels }
  }

  // An element a list no longer renders is dropped the next time the items are read.
  item = (id: DndId) => (el: HTMLElement): void => {
    this.#items.set(id, el)

    const handle = this.#handles.get(id)

    // The handle was registered first, so it was named without its item.
    if (handle && wasNamedHere(handle))
      nameHandle(handle, this.#labels, el)
  }

  handle = (id: DndId) => (el: HTMLElement): void => {
    this.#handles.set(id, el)
    // A touch on the handle must drag, never pan the page.
    el.style.touchAction = 'none'
    // Tells assistive technology what the keyboard can do with the handle, and gives one the page left bare a role and a name.
    el.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown')
    nameHandle(el, this.#labels, this.#items.get(id))
    bindOnce(el, () => [on(el, 'pointerdown', event => this.#arm(id, event)), on(el, 'keydown', event => this.#step(id, event))])
  }

  // The registered items still on the page, in the order it shows them.
  #ordered(): HTMLElement[] {
    for (const [id, el] of this.#items) {
      if (el.isConnected)
        continue

      this.#items.delete(id)
      this.#handles.delete(id)
    }

    return [...this.#items.values()].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
  }

  #arm(id: DndId, event: PointerEvent): void {
    if (event.button !== 0 || this.#drag || this.#moving)
      return

    // The items slide under a pointer that would otherwise select their text.
    const stopSelecting = on(document, 'selectionchange', () => {
      if (this.#drag)
        clearSelection()
    })

    armPointerDrag(event, {
      start: origin => this.#start(id, origin.x, origin.y),
      dragging: () => this.#drag !== null,
      move: (pointer) => {
        if (!this.#drag)
          return

        this.#drag.pointerX = pointer.x
        this.#drag.pointerY = pointer.y
        this.#layout(this.#drag)
      },
      end: (drop) => {
        stopSelecting()
        this.#end(drop)
      },
    })
  }

  #step(id: DndId, event: KeyboardEvent): void {
    const el = this.#items.get(id)

    if (!el?.isConnected || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return

    const entries = this.#ordered()
    const from = entries.indexOf(el)
    const to = keyTarget(event.key, from, entries.length)

    if (to === null)
      return

    // An arrow key on a handle moves its item and never the page, even at either end of the list.
    event.preventDefault()

    if (to !== from && !this.#drag && !this.#moving)
      void this.#move(id, from, to, entries.length)
  }

  #start(id: DndId, originX: number, originY: number): void {
    const el = this.#items.get(id)

    // An arrow key can start a move during a touch's hold, and a drag begun after it would drop onto the order that move is still writing.
    if (!el || this.#drag || this.#moving)
      return

    const entries = this.#ordered()
    const items = entries.map((item) => {
      const rect = item.getBoundingClientRect()

      return { el: item, mid: rect.top + rect.height / 2 }
    })
    const gap = el.parentElement ? Number.parseFloat(getComputedStyle(el.parentElement).rowGap) || 0 : 0
    const from = entries.indexOf(el)
    const scrollers = scrollersOf(el)
    const scrolled = scrolledBy(scrollers)

    this.#drag = {
      id,
      el,
      from,
      to: from,
      items,
      shift: el.getBoundingClientRect().height + gap,
      originY,
      pointerY: originY,
      pointerX: originX,
      scrollers,
      scrolled,
      laidOutScrolled: scrolled,
      frame: 0,
    }

    Object.assign(el.style, { position: 'relative', zIndex: '10', opacity: '0.9', pointerEvents: 'none' })

    if (!reducedMotion()) {
      for (const item of items) {
        if (item.el !== el)
          item.el.style.transition = 'transform 150ms ease'
      }
    }

    clearSelection()
    this.#tick()
  }

  #layout(drag: Drag): void {
    const scrolled = scrolledBy(drag.scrollers)
    // Where the pointer falls among the other items, measured against where they sat before the drag.
    const y = drag.pointerY + scrolled - drag.scrolled

    drag.laidOutScrolled = scrolled
    drag.el.style.transform = `translateY(${y - drag.originY}px)`
    drag.to = targetIndex(drag.items, drag.from, y)

    for (const [index, item] of drag.items.entries()) {
      if (index === drag.from)
        continue

      const offset = offsetOf(index, drag.from, drag.to, drag.shift)

      item.el.style.transform = offset ? `translateY(${offset}px)` : ''
    }
  }

  #tick = (): void => {
    const drag = this.#drag

    if (!drag)
      return

    // The list went away mid-drag (a live update removed the item): nothing is left to drop.
    if (!drag.el.isConnected) {
      this.#end(false)

      return
    }

    autoScroll({ x: drag.pointerX, y: drag.pointerY }, drag.scrollers)

    // A wheel or keyboard scroll moves the list under a still pointer just as the edge scroll does.
    if (scrolledBy(drag.scrollers) !== drag.laidOutScrolled)
      this.#layout(drag)

    drag.frame = requestAnimationFrame(this.#tick)
  }

  #end(drop: boolean): void {
    const drag = this.#drag

    if (!drag)
      return

    this.#drag = null
    cancelAnimationFrame(drag.frame)

    for (const { el } of drag.items)
      Object.assign(el.style, { transition: '', transform: '' })

    Object.assign(drag.el.style, { position: '', zIndex: '', opacity: '', pointerEvents: '' })
    swallowClick()

    if (drop && drag.to !== drag.from)
      void this.#move(drag.id, drag.from, drag.to)
  }

  // `kept` is the list's length for a move by key, which is announced and refocused, and left out for a drop, whose result the pointer shows.
  async #move(id: DndId, from: number, to: number, kept?: number): Promise<void> {
    this.#moving = true

    try {
      await this.#onReorder({ id, from, to })
    }
    finally {
      this.#moving = false
    }

    if (kept === undefined)
      return

    announce(fill(this.#labels.moved, { position: to + 1, count: kept }), this.#handles.get(id) ?? null)

    // A keyed list can drop focus while it moves the item's node, so focus goes back to the handle now on the page, which the list's effects have already drawn.
    const handle = this.#handles.get(id)

    if (handle && (!document.activeElement || document.activeElement === document.body))
      handle.focus()
  }
}

/** Reordering for a vertical list, by mouse, touch, pen or keyboard. A drag only slides the items out of the way: the list changes once `onReorder` has updated it. ArrowUp and ArrowDown on a focused handle move its item one place and say where it landed. */
export function createSortable(options: SortableOptions): Sortable {
  return new SortableImpl(options)
}
