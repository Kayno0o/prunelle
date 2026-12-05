// High-performance keyed list reconciler: fast prefix/suffix, DocumentFragment batch insert,
// LIS minimal DOM moves (swap = 2 moves), and O(1) parent.textContent = '' clear.

import type { Owned, Owner, Signal } from '../reactivity/index'
import { adopt, batch, disposeOwner, domEffect, getOwner, onCleanup, runInOwner, signal, SignalNode, untrack } from '../reactivity/index'
import { claimLoop, skipRange } from './claim'
import { hydrateCursor, isHydrating, isRangeEnd, setMismatchHook } from './index'

// Merged Row + Owner + item SignalNode: one monomorphic allocation per row instead of three.
class Row<T> extends SignalNode<T> implements Owner {
  key: unknown
  node: Node | null = null
  declare nodes: Node[] | undefined
  index: Signal<number> | undefined
  declare o: Owner | undefined
  declare po: Owned | undefined
  declare no: Owned | undefined
  declare fs: Owned | undefined
  declare cl: (() => void)[] | undefined

  constructor(initial: T, key: unknown, index: Signal<number> | undefined, parentOwner: Owner | undefined) {
    super(initial)
    this.key = key
    this.index = index
    if (parentOwner !== undefined)
      adopt(this, parentOwner)
  }
}

const EMPTY: readonly never[] = []
const EMPTY_NUMS: number[] = []

function nextAnchor<T>(rows: Row<T>[], from: number, fallback: Node | null): Node | null {
  for (let i = from; i < rows.length; i++) {
    const n = rows[i]!.node
    if (n !== null)
      return n
  }
  return fallback
}

function insertRow<T>(parent: Node, row: Row<T>, anchor: Node | null): void {
  const list = row.nodes
  if (list === undefined) {
    if (row.node !== null)
      parent.insertBefore(row.node, anchor)
    return
  }
  const first = list[0]!
  const last = list[list.length - 1]!
  const fp = first.parentNode
  if (fp !== null && fp === last.parentNode && fp.nodeType !== 11) {
    for (let cur: Node | null = first; cur !== null;) {
      const next: Node | null = cur === last ? null : cur.nextSibling
      parent.insertBefore(cur, anchor)
      cur = next
    }
    return
  }
  for (let i = 0; i < list.length; i++)
    parent.insertBefore(list[i]!, anchor)
}

function removeRow<T>(row: Row<T>): void {
  const list = row.nodes
  if (list === undefined) {
    row.node?.parentNode?.removeChild(row.node)
    return
  }
  const first = list[0]!
  const last = list[list.length - 1]!
  const fp = first.parentNode
  if (fp !== null && fp === last.parentNode) {
    for (let cur: Node | null = first; cur !== null;) {
      const next: Node | null = cur === last ? null : cur.nextSibling
      fp.removeChild(cur)
      cur = next
    }
    return
  }
  for (let i = 0; i < list.length; i++)
    list[i]!.parentNode?.removeChild(list[i]!)
}

// A new rows array holding the kept prefix and suffix of the old one, with room for the middle.
function keepEnds<T>(rows: Row<T>[], start: number, oldEnd: number, newEnd: number, nextLen: number): Row<T>[] {
  const result = new Array<Row<T>>(nextLen)
  for (let i = 0; i < start; i++)
    result[i] = rows[i]!
  for (let i = newEnd; i < nextLen; i++)
    result[i] = rows[oldEnd + (i - newEnd)]!
  return result
}

type RenderRow<T> = (item: Signal<T>, index?: Signal<number>) => Node | DocumentFragment | null | undefined | boolean | string | number


function warnDuplicateKey(key: unknown): void {
  const label = typeof key === 'string' ? JSON.stringify(key) : String(key)
  console.warn(`prunelle: duplicate key ${label} in list: each item's key must be unique.`)
}

function buildOldMap<T>(rows: Row<T>[], start: number, oldEnd: number): Map<unknown, number> {
  const map = new Map<unknown, number>()
  for (let i = start; i < oldEnd; i++) {
    const k = rows[i]!.key
    if (process.env.NODE_ENV !== 'production' && map.has(k))
      warnDuplicateKey(k)
    map.set(k, i)
  }
  return map
}

function matchMiddle<T>(
  next: readonly T[],
  start: number,
  midLen: number,
  keyFn: (item: T, index: number) => unknown,
  oldMap: Map<unknown, number>,
  used: Uint8Array,
  newKeys: unknown[],
  matchedOldIdx: Int32Array,
): number {
  const seen = process.env.NODE_ENV !== 'production' ? new Set<unknown>() : undefined
  let reused = 0
  for (let i = 0; i < midLen; i++) {
    const idx = start + i
    const k = keyFn(next[idx]!, idx)
    newKeys[i] = k
    if (seen !== undefined) {
      if (seen.has(k))
        warnDuplicateKey(k)
      else
        seen.add(k)
    }
    const oldIdx = oldMap.get(k)
    if (oldIdx !== undefined && used[oldIdx - start] === 0) {
      used[oldIdx - start] = 1
      matchedOldIdx[i] = oldIdx
      reused++
    }
    else {
      matchedOldIdx[i] = -1
    }
  }
  return reused
}

function pushRange(out: Set<Node>, from: Node | null, stop: Node | null): void {
  for (let n = from; n !== null && n !== stop && !isRangeEnd(n); n = n.nextSibling)
    out.add(n)
}

// While hydrating, a row that rendered no node of its own takes the server nodes the cursor moved over since `before`.
function adoptRowNodes<T>(
  parent: Node,
  marker: Node | null,
  row: Row<T>,
  before: Node | null,
  prevSib: Node | null,
  leftover: Set<Node>,
  fallbackEnd: Node | null,
): boolean {
  const afterCursor = hydrateCursor()
  if (row.node === null && before !== null && before !== afterCursor) {
    const start = before.parentNode === parent ? before : prevSib !== null ? prevSib.nextSibling : parent.firstChild
    const claimed: Node[] = []
    for (let n: Node | null = start; n !== null && n !== afterCursor && n !== marker && n !== fallbackEnd && !isRangeEnd(n); n = n.nextSibling) {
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
  }
  else if (row.node !== null && row.node.parentNode !== parent) {
    insertRow(parent, row, marker)
    return true
  }
  return false
}

// Server nodes no client row claimed (stepped over mid-list, or past the last row): the data changed between the render and hydration, so they would stay in the DOM outside `rows`. They are removed, and the island hears `pru:hydration-mismatch`.
function dropServerRows(parent: Node, leftover: Set<Node>, from: Node | null, marker: Node | null, added: number): void {
  pushRange(leftover, from, marker)
  if (leftover.size === 0 && added === 0)
    return
  if (process.env.NODE_ENV !== 'production')
    console.warn(`prunelle: hydration mismatch in a list: removed ${leftover.size} server node(s) and added ${added} client row(s): the island's data changed after the server rendered it.`)
  for (const n of leftover)
    (n as ChildNode).remove()
  const { CustomEvent: Mismatch } = parent.ownerDocument!.defaultView!
  parent.dispatchEvent(new Mismatch('pru:hydration-mismatch', { bubbles: true, detail: { removed: leftover.size, added } }))
}

// The first rows: claimed from the server's while hydrating, else rendered into a fragment inserted at once.
function createRows<T>(parent: Node, marker: Node | null, items: readonly T[], newRow: (item: T, index: number) => Row<T>, skip: number, startMarker: Node | null | undefined): Row<T>[] {
  const created = new Array<Row<T>>(items.length)
  if (isHydrating()) {
    if (items.length === 0) {
      if (startMarker !== undefined && startMarker !== null) {
        if (startMarker.nextSibling === marker)
          return created
      }
      else if (skip === 0 && marker === null && parent.firstChild === null) {
        return created
      }
    }
    let end: Node | null = null
    const leftover = new Set<Node>()
    let added = 0
    let fallbackEnd: Node | null = null
    claimLoop(parent, () => {
      const prevHook = setMismatchHook((p, stale, target) => {
        if (p !== parent)
          return
        if (stale.parentNode === null) {
          leftover.add(stale)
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
          const row = newRow(items[i]!, i)
          if (adoptRowNodes(parent, marker, row, before, prevSib, leftover, fallbackEnd))
            added++
          created[i] = row
        }
        end = hydrateCursor()
      }
      finally {
        setMismatchHook(prevHook)
      }
    }, skip, startMarker)
    dropServerRows(parent, leftover, end, marker, added)
    return created
  }
  if (items.length > 0) {
    const frag = document.createDocumentFragment()
    for (let i = 0; i < items.length; i++) {
      const row = newRow(items[i]!, i)
      created[i] = row
      insertRow(frag, row, null)
    }
    parent.insertBefore(frag, marker)
  }
  return created
}

function updateRow<T>(row: Row<T>, item: T, idx: number): void {
  row.value = item
  if (row.index !== undefined)
    row.index.value = idx
}

function materializeRow<T>(raw: ReturnType<RenderRow<T>>, row: Row<T>): Row<T> {
  if (raw instanceof Node) {
    if (raw.nodeType === 11) {
      const len = raw.childNodes.length
      if (len === 1) {
        row.node = raw.firstChild
      }
      else if (len > 1) {
        row.nodes = Array.from(raw.childNodes)
        row.node = row.nodes[0]!
      }
    }
    else {
      row.node = raw
    }
  }
  else if (typeof raw === 'string' || typeof raw === 'number') {
    const str = String(raw)
    if (str !== '')
      row.node = document.createTextNode(str)
  }
  return row
}

function reconcileMiddle<T>(
  parent: Node,
  marker: Node | null,
  after: Node | null,
  rows: Row<T>[],
  next: readonly T[],
  start: number,
  oldEnd: number,
  newEnd: number,
  keyFn: (item: T, index: number) => unknown,
  makeRow: (itemVal: T, idx: number, key: unknown) => Row<T>,
  skip: number,
): Row<T>[] {
  const prevLen = rows.length
  const nextLen = next.length
  const oldMap = buildOldMap(rows, start, oldEnd)

  const midLen = newEnd - start
  const result = keepEnds(rows, start, oldEnd, newEnd, nextLen)

  const used = new Uint8Array(oldEnd - start)
  const newKeys = new Array<unknown>(midLen)
  const matchedOldIdx = new Int32Array(midLen)
  const reused = matchMiddle(next, start, midLen, keyFn, oldMap, used, newKeys, matchedOldIdx)

  // Full replacement fast path (replace 1,000 rows)
  if (reused === 0 && start === 0 && oldEnd === prevLen && marker === null && skip === 0) {
    for (let i = 0; i < prevLen; i++)
      disposeOwner(rows[i]!)
    ;(parent as Element).textContent = ''
    const frag = document.createDocumentFragment()
    for (let i = 0; i < nextLen; i++) {
      const row = makeRow(next[i]!, i, newKeys[i])
      result[i] = row
      insertRow(frag, row, null)
    }
    parent.appendChild(frag)
    return result
  }

  // Remove unused old rows
  for (let i = start; i < oldEnd; i++) {
    if (used[i - start] === 0) {
      const row = rows[i]!
      disposeOwner(row)
      removeRow(row)
    }
  }

  // Longest Increasing Subsequence for minimal DOM moves (swap = 2 moves)
  const lis = reused > 0 ? longestIncreasingSubsequence(matchedOldIdx) : EMPTY_NUMS
  let lisPos = lis.length - 1

  let anchor: Node | null = after
  for (let i = midLen - 1; i >= 0; i--) {
    const idx = start + i
    const oldIdx = matchedOldIdx[i]!
    let row: Row<T>
    if (oldIdx !== -1) {
      row = rows[oldIdx]!
      updateRow(row, next[idx]!, idx)
      if (lisPos >= 0 && lis[lisPos] === i)
        lisPos--
      else
        insertRow(parent, row, anchor)
    }
    else {
      row = makeRow(next[idx]!, idx, newKeys[i])
      insertRow(parent, row, anchor)
    }
    result[idx] = row
    if (row.node !== null)
      anchor = row.node
  }

  return result
}

export function loop<T>(
  parent: Node,
  marker: Node | null,
  each: () => Iterable<T> | null | undefined | false,
  keyFn: (item: T, index: number) => unknown,
  renderRow: RenderRow<T>,
  skip = 0,
): void {
  const parentOwner = getOwner()
  const needsIndex = renderRow.length >= 2
  let rows: Row<T>[] = []
  let firstRun = true
  if (parentOwner !== undefined) {
    onCleanup(() => {
      rows = []
    })
  }

  // A row that throws is disposed and left empty under a key no item matches, so the next update renders it again; its error is rethrown once the loop's rows match the DOM.
  let failed = false
  let error: unknown
  const makeRow = (itemVal: T, idx: number, key: unknown): Row<T> => {
    const index = needsIndex ? signal(idx) : undefined
    const row = new Row(itemVal, key, index, parentOwner)
    let raw: ReturnType<RenderRow<T>>
    try {
      raw = runInOwner(row, renderRow, row, index)
    }
    catch (err) {
      disposeOwner(row)
      if (!failed) {
        failed = true
        error = err
      }
      row.key = Symbol()
      return row
    }
    return materializeRow(raw, row)
  }

  domEffect(() => {
    let startMarker: Node | null | undefined
    if (firstRun) {
      firstRun = false
      if (marker !== null && marker.nodeType === 8 && (marker as Comment).data === 'k[') {
        const close = skipRange(marker)
        if (close !== null) {
          startMarker = marker
          marker = close
        }
      }
    }

    const list = each()
    // An iterator or a Set has no `.length`: read it into an array so `set.values().map(...)` renders its rows.
    const next: readonly T[] = list === false || list == null ? EMPTY : Array.isArray(list) ? list : Array.from(list)
    const nextLen = next.length
    const prevLen = rows.length

    batch(() => untrack(() => {
      // Fast path 1: Clear all rows
      if (nextLen === 0 && prevLen > 0) {
        for (let i = 0; i < prevLen; i++)
          disposeOwner(rows[i]!)
        if (marker === null && skip === 0)
          (parent as Element).textContent = ''
        else
          for (let i = 0; i < prevLen; i++) removeRow(rows[i]!)
        rows = []
        return
      }

      // Fast path 2: Initial creation from empty
      if (prevLen === 0) {
        rows = createRows(parent, marker, next, (item, i) => makeRow(item, i, keyFn(item, i)), skip, startMarker)
        return
      }

      // Common prefix, common suffix, and cross-end swap fast paths
      let start = 0
      let oldEnd = prevLen
      let newEnd = nextLen
      let hasStartKey = false
      let startKey: unknown
      while (start < oldEnd && start < newEnd) {
        const startItem = next[start]!
        if (!hasStartKey) {
          startKey = keyFn(startItem, start)
          hasStartKey = true
        }
        if (rows[start]!.key === startKey) {
          updateRow(rows[start]!, startItem, start++)
          hasStartKey = false
          continue
        }
        const endItem = next[newEnd - 1]!
        const endKey = keyFn(endItem, newEnd - 1)
        if (rows[oldEnd - 1]!.key === endKey) {
          updateRow(rows[--oldEnd]!, endItem, --newEnd)
          continue
        }
        if (oldEnd === newEnd && start < oldEnd - 1 && rows[start]!.key === endKey && rows[oldEnd - 1]!.key === startKey) {
          const a = rows[start]!
          const b = rows[oldEnd - 1]!
          if (a.node !== null && b.node !== null && a.nodes === undefined && b.nodes === undefined) {
            const bNext = b.node.nextSibling
            const adj = a.node.nextSibling === b.node
            parent.insertBefore(b.node, a.node)
            if (!adj)
              parent.insertBefore(a.node, bNext)
            rows[start] = b
            rows[--oldEnd] = a
            updateRow(b, startItem, start++)
            updateRow(a, endItem, --newEnd)
            hasStartKey = false
            continue
          }
        }
        break
      }

      // Fast path 3: In-place update / cross-end swaps only
      if (start === oldEnd && start === newEnd)
        return

      const after = nextAnchor(rows, oldEnd, marker)

      // Fast path 4: Pure insertion (e.g. append 1,000 rows)
      if (start === oldEnd) {
        const result = keepEnds(rows, start, oldEnd, newEnd, nextLen)
        const frag = document.createDocumentFragment()
        for (let idx = start; idx < newEnd; idx++) {
          const item = next[idx]!
          const row = makeRow(item, idx, keyFn(item, idx))
          result[idx] = row
          insertRow(frag, row, null)
        }
        parent.insertBefore(frag, after)
        rows = result
        return
      }


      rows = reconcileMiddle(parent, marker, after, rows, next, start, oldEnd, newEnd, keyFn, makeRow, skip)
    }))
    if (failed) {
      const err = error
      error = undefined
      failed = false
      throw err
    }
  })
}

function longestIncreasingSubsequence(arr: Int32Array): number[] {
  const n = arr.length
  const p = new Int32Array(n)
  const result: number[] = []

  for (let i = 0; i < n; i++) {
    const val = arr[i]!
    if (val === -1)
      continue

    const lastIdx = result.length - 1
    if (lastIdx < 0 || arr[result[lastIdx]!]! < val) {
      p[i] = lastIdx >= 0 ? result[lastIdx]! : -1
      result.push(i)
      continue
    }

    let lo = 0
    let hi = lastIdx
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (arr[result[mid]!]! < val)
        lo = mid + 1
      else
        hi = mid
    }

    // Old indexes are distinct, so `arr[result[lo]]` is strictly greater than `val` here.
    if (lo > 0)
      p[i] = result[lo - 1]!
    result[lo] = i
  }

  let len = result.length
  let cur = len > 0 ? result[len - 1]! : -1
  while (len-- > 0) {
    result[len] = cur
    cur = p[cur]!
  }

  return result
}
