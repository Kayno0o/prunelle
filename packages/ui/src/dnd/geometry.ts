// Pure geometry and order arithmetic for drag and drop: no DOM, so each rule is tested on literal numbers.

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

export interface Point {
  x: number
  y: number
}

// A vertical insertion bar, in the coordinates of the boxes it was measured from.
export interface Bar {
  left: number
  top: number
  height: number
}

// How near a scroll container's edge the pointer has to be before the drag scrolls it.
const EDGE_PX = 64
// The fastest the container scrolls per frame, reached at the edge itself.
const MAX_SPEED_PX = 22
// How far outside a box's edge its insertion bar sits, to land in the gap between two items.
const BAR_OFFSET_PX = 3
const KEY_STEPS: Partial<Record<string, number>> = { ArrowUp: -1, ArrowDown: 1 }

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function edgeStep(distance: number): number {
  return distance < EDGE_PX ? Math.ceil((1 - Math.max(0, distance) / EDGE_PX) * MAX_SPEED_PX) : 0
}

// Pixels to scroll this frame for a pointer at `at` between the `start` and `end` edges of a scroller on one axis: positive towards `end`, negative towards `start`.
export function edgeScroll(at: number, start: number, end: number): number {
  return edgeStep(end - at) - edgeStep(at - start)
}

// The index the dragged item lands on: how many of the other items have their middle above the pointer.
export function targetIndex(items: readonly { mid: number }[], from: number, y: number): number {
  return items.filter((item, index) => index !== from && item.mid < y).length
}

// How far the item at `index` slides while the item from `from` hovers over `to`: out of the way by `shift`, or not at all.
export function offsetOf(index: number, from: number, to: number, shift: number): number {
  if (index > from && index <= to)
    return -shift

  return index < from && index >= to ? shift : 0
}

// Where `key` sends the item at `from` in a list of `count`, held inside the list, or `null` for a key that moves nothing.
export function keyTarget(key: string, from: number, count: number): number | null {
  const step = KEY_STEPS[key]

  return step === undefined ? null : clamp(from + step, 0, count - 1)
}

function centerOf(box: Box): Point {
  return { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 }
}

// How far the point is from the box, zero inside it.
function gapTo(point: Point, box: Box): number {
  return Math.hypot(Math.max(box.left - point.x, 0, point.x - box.right), Math.max(box.top - point.y, 0, point.y - box.bottom))
}

// 0 when the point is inside the box, 1 when only above or below it (under a short column, between stacked rows), 2 when only beside it, 3 when both: a column the pointer is under wins over a neighbour it is beside.
function axesOutside(point: Point, box: Box): number {
  return Number(point.x < box.left || point.x > box.right) * 2 + Number(point.y < box.top || point.y > box.bottom)
}

// The index of the box the point is in, else the one it is level with on one axis, else the nearest; ties go to the nearer box, then the one whose center is nearer. -1 without any box.
export function nearestBox(point: Point, boxes: readonly Box[]): number {
  let best = -1
  let bestRank: number[] = [Infinity]

  for (const [index, box] of boxes.entries()) {
    const center = centerOf(box)
    const rank = [axesOutside(point, box), gapTo(point, box), Math.hypot(point.x - center.x, point.y - center.y)]

    if (best === -1 || rank[0]! < bestRank[0]! || (rank[0] === bestRank[0] && (rank[1]! < bestRank[1]! || (rank[1] === bestRank[1] && rank[2]! < bestRank[2]!)))) {
      best = index
      bestRank = rank
    }
  }

  return best
}

// How many of a wrapping layout's boxes come before the point in reading order: every box on a row above it, and those on its row whose middle it has passed.
export function readingIndex(boxes: readonly Box[], point: Point): number {
  return boxes.filter(box => point.y > box.bottom || (point.y >= box.top && point.x >= centerOf(box).x)).length
}

// The bar marking slot `index` among `boxes`, laid out inside `container`: before the box taking that slot, after the last one, or at the start of an empty container.
export function insertionBar(container: Box, boxes: readonly Box[], index: number): Bar {
  const at = boxes[index]
  const last = boxes.at(-1)

  if (at)
    return { left: at.left - BAR_OFFSET_PX, top: at.top, height: at.bottom - at.top }

  if (last)
    return { left: last.right + BAR_OFFSET_PX, top: last.top, height: last.bottom - last.top }

  return { left: container.left + BAR_OFFSET_PX, top: container.top + BAR_OFFSET_PX, height: Math.max(0, container.bottom - container.top - 2 * BAR_OFFSET_PX) }
}

// Where an arrow key sends the item at `index` of container `container`, given each container's item count: Left and Right within it, Up and Down to the same slot of the container before or after, or `null` for any other key.
export function boardKeyTarget(key: string, container: number, index: number, sizes: readonly number[]): { container: number, index: number } | null {
  switch (key) {
    case 'ArrowLeft':
      return { container, index: Math.max(0, index - 1) }
    case 'ArrowRight':
      return { container, index: Math.min((sizes[container] ?? 1) - 1, index + 1) }
    case 'ArrowUp':
    case 'ArrowDown': {
      const next = clamp(container + (key === 'ArrowUp' ? -1 : 1), 0, sizes.length - 1)

      // In another container the item is not counted yet, so its last slot is the one after every item there.
      return next === container ? { container, index } : { container: next, index: Math.min(index, sizes[next] ?? 0) }
    }
    default:
      return null
  }
}

// `items` with the one at `from` moved to `to`: a new array, for the list a `createSortable` callback updates.
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items]

  // A negative index would take the last item.
  if (from >= 0)
    next.splice(to, 0, ...next.splice(from, 1))

  return next
}

// `columns` (container id to its items) after a `createBoard` move: new arrays for the containers touched, the rest shared. `idOf` names an item.
export function applyMove<T, Id extends number | string>(columns: Readonly<Record<Id, readonly T[]>>, move: { item: Id, from: Id, to: Id, index: number }, idOf: (item: T) => Id): Record<Id, T[]> {
  const moved = columns[move.from].find(item => idOf(item) === move.item)
  const source = columns[move.from].filter(item => idOf(item) !== move.item)
  const target = move.to === move.from ? source : [...columns[move.to]]

  if (moved !== undefined)
    target.splice(move.index, 0, moved)

  return { ...columns, [move.from]: source, [move.to]: target }
}
