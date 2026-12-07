// Moving items between containers, each its own ordered list, and within them: a kanban, a tier list.

import type { DndLabels } from '../labels/dnd'
import type { DndId } from './sortable'
import type { Bar, Box, Point } from './geometry'
import { signal } from 'prunelle'
import { dndLabels } from '../labels/dnd'
import { announce, fill } from './announce'
import { boardKeyTarget, insertionBar, nearestBox, readingIndex } from './geometry'
import { armPointerDrag, autoScroll, bindOnce, ghostOf, on, scrollersOf, swallowClick } from './pointer'

const SPACES = /\s+/

/** A move of `item` from container `from` into container `to`, at `index` among the items already there, the moved one left out. */
export interface BoardMove {
  item: DndId
  from: DndId
  to: DndId
  index: number
}

export interface BoardOptions {
  /** Applies a move, by a drop or an arrow key. The board takes no other move until a returned promise settles; `applyMove` computes the new columns. */
  onMove: (move: BoardMove) => unknown
  /** Overrides the move announcements. */
  labels?: Partial<DndLabels> | undefined
}

/** Where a dragged item would land, and the insertion bar marking it, in viewport coordinates for a `position: fixed` element. */
export interface BoardDrop {
  container: DndId
  index: number
  bar: Bar
}

export interface Board {
  /** The item a pointer is dragging, for the page to dim or describe: `board.dragging.value`. */
  readonly dragging: { readonly value: DndId | null }
  /** Where the dragged item would land: `board.drop.value`. */
  readonly drop: { readonly value: BoardDrop | null }
  /** `ref={board.container(id)}` on each drop area; give it `aria-label` or `aria-labelledby` and a key move is announced with its name. */
  container: (id: DndId) => (el: HTMLElement) => void
  /** `ref={board.item(id, containerId)}` on each entry, the whole of which a pointer grabs. */
  item: (id: DndId, container: DndId) => (el: HTMLElement) => void
  /** Measures the containers again on the next pointer move: call it after the page changed the layout during a drag. A scroll, a resize and a change to a container's children already do. */
  remeasure: () => void
}

interface Placed {
  id: DndId
  el: HTMLElement
  items: { id: DndId, el: HTMLElement }[]
}

interface Measured {
  containers: Placed[]
  boxes: Box[]
  // The boxes of each container's items, the dragged one left out, measured once the pointer first nears it.
  others: Map<DndId, Box[]>
}

interface Drag {
  id: DndId
  from: DndId
  el: HTMLElement
  ghost: HTMLElement
  origin: Point
  pointer: Point
  frame: number
  // The layout and its boxes as the drag found them, measured again once anything scrolls or changes.
  measured: Measured | null
  stopWatching: () => void
}

function byDocumentOrder(a: HTMLElement, b: HTMLElement): number {
  return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
}

class BoardImpl implements Board {
  readonly #dragging = signal<DndId | null>(null)
  readonly #drop = signal<BoardDrop | null>(null)
  #containers = new Map<DndId, HTMLElement>()
  #items = new Map<DndId, { el: HTMLElement, container: DndId }>()
  #drag: Drag | null = null
  #moving = false
  #onMove: BoardOptions['onMove']
  #labels: DndLabels

  constructor(options: BoardOptions) {
    this.#onMove = options.onMove
    this.#labels = { ...dndLabels(), ...options.labels }
  }

  get dragging() {
    return this.#dragging
  }

  get drop() {
    return this.#drop
  }

  // An element the page no longer renders is forgotten the next time the layout is read.
  container = (id: DndId) => (el: HTMLElement): void => {
    this.#containers.set(id, el)
  }

  item = (id: DndId, container: DndId) => (el: HTMLElement): void => {
    this.#items.set(id, { el, container })
    el.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight ArrowUp ArrowDown')
    bindOnce(el, () => [on(el, 'pointerdown', event => this.#arm(id, event)), on(el, 'keydown', event => this.#step(id, event))])
  }

  remeasure = (): void => {
    if (this.#drag)
      this.#drag.measured = null
  }

  // The containers still on the page in page order, each with its items in page order.
  #layout(): Placed[] {
    for (const [id, el] of this.#containers) {
      if (!el.isConnected)
        this.#containers.delete(id)
    }

    for (const [id, item] of this.#items) {
      if (!item.el.isConnected)
        this.#items.delete(id)
    }

    const containers = [...this.#containers.entries()].sort(([, a], [, b]) => byDocumentOrder(a, b))

    return containers.map(([id, el]) => ({
      id,
      el,
      items: [...this.#items.entries()]
        .filter(([, item]) => item.container === id)
        .map(([itemId, item]) => ({ id: itemId, el: item.el }))
        .sort((a, b) => byDocumentOrder(a.el, b.el)),
    }))
  }

  #measure(): Measured {
    const containers = this.#layout()

    return { containers, boxes: containers.map(({ el }) => el.getBoundingClientRect()), others: new Map() }
  }

  #arm(id: DndId, event: PointerEvent): void {
    if (event.button !== 0 || this.#drag || this.#moving)
      return

    armPointerDrag(event, {
      start: origin => this.#start(id, origin),
      dragging: () => this.#drag !== null,
      move: (pointer) => {
        if (!this.#drag)
          return

        this.#drag.pointer = pointer
        this.#follow(this.#drag)
      },
      end: drop => this.#end(drop),
    })
  }

  #start(id: DndId, origin: Point): void {
    const item = this.#items.get(id)

    if (!item || this.#drag || this.#moving)
      return

    const ghost = ghostOf(item.el)

    item.el.style.opacity = '0.3'

    // Anything scrolling, resizing or changing a container's children leaves the boxes measured at the start stale.
    const stale = (): void => this.remeasure()
    const watcher = new MutationObserver(stale)

    for (const container of this.#containers.values())
      watcher.observe(container, { childList: true, subtree: true })

    const stops = [on(document, 'scroll', stale, { capture: true, passive: true }), on(window, 'resize', stale)]

    this.#drag = {
      id,
      from: item.container,
      el: item.el,
      ghost,
      origin,
      pointer: origin,
      frame: 0,
      measured: null,
      stopWatching: () => {
        watcher.disconnect()

        for (const stop of stops)
          stop()
      },
    }
    this.#dragging.value = id
    this.#follow(this.#drag)
    this.#tick()
  }

  // Moves the ghost under the pointer and finds the slot beneath it, from where the items stood when the drag started or last changed.
  #follow(drag: Drag): void {
    drag.ghost.style.transform = `translate(${drag.pointer.x - drag.origin.x}px, ${drag.pointer.y - drag.origin.y}px)`

    const measured = drag.measured ??= this.#measure()
    const index = nearestBox(drag.pointer, measured.boxes)
    const container = measured.containers[index]
    const box = measured.boxes[index]

    if (!container || !box) {
      this.#drop.value = null

      return
    }

    let others = measured.others.get(container.id)

    if (!others) {
      others = container.items.filter(item => item.id !== drag.id).map(({ el }) => el.getBoundingClientRect())
      measured.others.set(container.id, others)
    }

    const slot = readingIndex(others, drag.pointer)

    this.#drop.value = { container: container.id, index: slot, bar: insertionBar(box, others, slot) }
  }

  #tick = (): void => {
    const drag = this.#drag

    if (!drag)
      return

    // The card went away mid-drag (a live update removed it): nothing is left to drop.
    if (!drag.el.isConnected) {
      this.#end(false)

      return
    }

    // The column under the pointer scrolls first, then what holds it, then the page.
    const under = document.elementFromPoint(drag.pointer.x, drag.pointer.y)

    if (autoScroll(drag.pointer, scrollersOf(under))) {
      drag.measured = null
      this.#follow(drag)
    }

    drag.frame = requestAnimationFrame(this.#tick)
  }

  #end(drop: boolean): void {
    const drag = this.#drag
    const target = this.#drop.peek()

    if (!drag)
      return

    this.#drag = null
    this.#dragging.value = null
    this.#drop.value = null
    cancelAnimationFrame(drag.frame)
    drag.stopWatching()
    drag.ghost.remove()
    drag.el.style.opacity = ''

    swallowClick()

    if (!drop || !target)
      return

    const from = this.#layout().find(container => container.id === drag.from)
    const fromIndex = from?.items.findIndex(item => item.id === drag.id) ?? -1

    if (target.container !== drag.from || target.index !== fromIndex)
      void this.#move({ item: drag.id, from: drag.from, to: target.container, index: target.index })
  }

  #step(id: DndId, event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.target !== this.#items.get(id)?.el)
      return

    const containers = this.#layout()
    const from = containers.findIndex(container => container.items.some(item => item.id === id))
    const index = containers[from]?.items.findIndex(item => item.id === id) ?? -1
    const target = boardKeyTarget(event.key, from, index, containers.map(container => container.items.length))

    if (from === -1 || !target)
      return

    event.preventDefault()

    const to = containers[target.container]

    if (to && (target.container !== from || target.index !== index) && !this.#drag && !this.#moving)
      void this.#move({ item: id, from: containers[from]!.id, to: to.id, index: target.index }, to.items.length + (target.container === from ? 0 : 1))
  }

  // What a container is called, read from its `aria-label` or the element its `aria-labelledby` points at, or nothing.
  #nameOf(id: DndId): string {
    const el = this.#containers.get(id)
    const labelled = el?.getAttribute('aria-labelledby')
    const own = el?.getAttribute('aria-label')?.trim() ?? ''

    if (own !== '' || labelled === null || labelled === undefined)
      return own

    return labelled.split(SPACES).map(part => document.getElementById(part)?.textContent?.trim() ?? '').filter(text => text !== '').join(' ')
  }

  // `kept` is the number of items in the container the item lands in, for a move by key, which is announced and refocused, and left out for a drop.
  async #move(move: BoardMove, kept?: number): Promise<void> {
    this.#moving = true

    try {
      await this.#onMove(move)
    }
    finally {
      this.#moving = false
    }

    if (kept === undefined)
      return

    const column = move.to === move.from ? '' : this.#nameOf(move.to)
    const values = { column, position: move.index + 1, count: kept }
    const item = this.#items.get(move.item)

    announce(fill(column === '' ? this.#labels.moved : this.#labels.movedTo, values), item?.el ?? null)

    // A keyed list moving the item into another container remounts it, so focus goes to its new node, drawn by the time this continuation runs.
    if (item && (!document.activeElement || document.activeElement === document.body))
      item.el.focus()
  }
}

/** Moves items between containers and within them, for layouts that wrap such as a tier list or a kanban. A mouse or pen drags after a short move and a touch after a short hold, so a swipe still scrolls; a ghost follows the pointer while `drop` names the landing slot, and the containers change once `onMove` has updated them. On a focused item, ArrowLeft and ArrowRight move it within its container and ArrowUp and ArrowDown into the one before or after. */
export function createBoard(options: BoardOptions): Board {
  return new BoardImpl(options)
}
