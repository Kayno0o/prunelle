// Hydration claiming and mismatch recovery for SSR-rendered `loop()` lists, split from `dom/loop.ts` so `loopClient()` stays lean.

import { claimLoop, skipRange } from './claim'
import { hydrateCursor, isHydrating, isRangeEnd, setMismatchHook } from './index'

declare const PRUNELLE_LOOP_MULTI: boolean | undefined

export interface HydratableRow {
  node: Node | null
  nodes?: Node[] | undefined
}

/** Compact hydration state carried only when `loop()` is used: `m` = end marker, `k` = skip count, `s` = start marker, `r` = range unresolved. */
export interface LoopHydrateState {
  m: Node | null
  k: number
  s?: Node | null | undefined
  r?: boolean
}

function pushRange(out: Set<Node>, from: Node | null, stop: Node | null): void {
  for (let n = from; n && n !== stop && !isRangeEnd(n); n = n.nextSibling)
    out.add(n)
}

// While hydrating, a row that rendered no node of its own takes the server nodes the cursor moved over since `before`.
function adoptRowNodes<R extends HydratableRow>(
  parent: Node,
  marker: Node | null,
  row: R,
  before: Node | null,
  prevSib: Node | null,
  leftover: Set<Node>,
  fallbackEnd: Node | null,
  insertRow: (parent: Node, row: R, anchor: Node | null) => void,
): boolean {
  if (typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI) {
    const afterCursor = hydrateCursor()
    if (!row.node && before && before !== afterCursor) {
      const start = before.parentNode === parent ? before : prevSib ? prevSib.nextSibling : parent.firstChild
      const claimed: Node[] = []
      for (let n: Node | null = start; n && n !== afterCursor && n !== marker && n !== fallbackEnd && !isRangeEnd(n); n = n.nextSibling) {
        if (!leftover.has(n))
          claimed.push(n)
      }
      if (claimed.length === 1) {
        row.node = claimed[0]!
      }
      else if (claimed.length > 1) {
        row.node = claimed[0]!
        row.nodes = claimed
      }
      return false
    }
  }
  if (row.node && row.node.parentNode !== parent) {
    insertRow(parent, row, marker)
    return true
  }
  return false
}

// Server nodes no client row claimed (stepped over mid-list, or past the last row): removed, and the island hears `pru:hydration-mismatch`.
function dropServerRows(parent: Node, leftover: Set<Node>, from: Node | null, marker: Node | null, added: number, replaced = 0): void {
  pushRange(leftover, from, marker)
  const removed = leftover.size + replaced
  if (removed === 0 && added === 0)
    return
  if (process.env.NODE_ENV !== 'production')
    console.warn(`prunelle: hydration mismatch in a list: removed ${removed} server node(s) and added ${added} client row(s): the island's data changed after the server rendered it.`)
  for (const n of leftover)
    (n as ChildNode).remove()
  const Mismatch = parent.ownerDocument?.defaultView?.CustomEvent ?? globalThis.CustomEvent
  if (Mismatch && typeof parent.dispatchEvent === 'function')
    parent.dispatchEvent(new Mismatch('pru:hydration-mismatch', { bubbles: true, detail: { removed, added } }))
}

export function resolveLoopRange(hyd: LoopHydrateState): void {
  hyd.r = false
  const marker = hyd.m
  if (marker !== null && marker.nodeType === 8 && (marker as Comment).data === 'k[') {
    const close = skipRange(marker)
    if (close !== null) {
      hyd.m = close
      hyd.s = marker
    }
  }
}

// The first rows: claimed from the server's while hydrating, else rendered into a fragment inserted at once.
export function createRowsHydrated<T, R extends HydratableRow>(
  parent: Node,
  items: readonly T[],
  keyFn: (item: T, index: number) => unknown,
  makeRow: (item: T, index: number, key: unknown) => R,
  createClient: (parent: Node, items: readonly T[], keyFn: (item: T, index: number) => unknown, makeRow: (item: T, index: number, key: unknown) => R, hyd?: LoopHydrateState) => R[],
  insertRow: (parent: Node, row: R, anchor: Node | null) => void,
  hyd: LoopHydrateState,
): R[] {
  if (!isHydrating())
    return createClient(parent, items, keyFn, makeRow, hyd)
  const { m: marker, k: skip, s: startMarker } = hyd
  const created = new Array<R>(items.length)
  if (!items.length) {
    if (startMarker) {
      if (startMarker.nextSibling === marker) return created
    }
    else if (!skip && !marker && !parent.firstChild) {
      return created
    }
  }
  let end: Node | null = null
  const leftover = new Set<Node>()
  let added = 0
  let replaced = 0
  let fallbackEnd: Node | null = null
  claimLoop(parent, () => {
    const prevHook = setMismatchHook((p, stale, target) => {
      if (p !== parent) return
      if (!stale.parentNode) {
        replaced++
        added++
        pushRange(leftover, fallbackEnd = target.nextSibling, marker)
      }
      else {
        pushRange(leftover, stale, target)
      }
    })
    try {
      for (let i = 0; i < items.length; i++) {
        const before = hydrateCursor()
        const prevSib = before?.previousSibling ?? null
        const item = items[i]!
        const row = makeRow(item, i, keyFn(item, i))
        if (adoptRowNodes(parent, marker, row, before, prevSib, leftover, fallbackEnd, insertRow))
          added++
        created[i] = row
      }
      end = hydrateCursor()
    }
    finally {
      setMismatchHook(prevHook)
    }
  }, skip, startMarker)
  dropServerRows(parent, leftover, end, marker, added, replaced)
  return created
}
