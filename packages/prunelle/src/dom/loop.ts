// High-performance keyed list reconciler: fast prefix/suffix, DocumentFragment batch insert,
// LIS minimal DOM moves (swap = 2 moves), and O(1) parent.textContent = '' clear.

import type { Owned, Owner, Signal } from '../reactivity/index'
import { beginBatch, disposeRowOwner, domEffect, endBatch, getOwner, onCleanup, pauseTracking, resumeTracking, setOwner, SignalNode, throwErrors } from '../reactivity/index'
import { claimLoop, skipRange } from './claim'
import { hydrateCursor, isHydrating, isRangeEnd, setMismatchHook } from './index'

declare const PRUNELLE_LOOP_MULTI: boolean | undefined

// Merged Row + Owner + item SignalNode: one monomorphic allocation per row instead of three.
// Rows point `.o` at parentOwner for context/error/id walks without splicing into parentOwner.fs; loop's single cleanup disposes them all.
class Row<T> extends SignalNode<T> implements Owner {
  key: unknown
  node: Node | null = null
  declare nodes: Node[] | undefined
  index: SignalNode<number> | undefined
  declare o: Owner | undefined
  declare fs: Owned | undefined
  declare cl: (() => void)[] | undefined

  constructor(initial: T, key: unknown, index: SignalNode<number> | undefined, parentOwner: Owner | undefined) {
    super(initial)
    this.key = key
    this.index = index
    this.o = parentOwner
    if (parentOwner !== undefined && (parentOwner.f & 8))
      this.f |= 8
  }
}

const EMPTY: readonly never[] = []
const EMPTY_NUMS: number[] = []

function nextAnchor<T>(rows: Row<T>[], from: number, fallback: Node | null): Node | null {
  for (let i = from; i < rows.length; i++) {
    const n = rows[i]!.node
    if (n) return n
  }
  return fallback
}

function walkRowRange(list: Node[], fn: (n: Node, parent: Node) => void, fallback: (n: Node) => void, skipFrag: boolean): void {
  const first = list[0]!
  const last = list[list.length - 1]!
  const fp = first.parentNode
  if (fp && fp === last.parentNode && (!skipFrag || fp.nodeType !== 11)) {
    for (let cur: Node | null = first; cur;) {
      const next: Node | null = cur === last ? null : cur.nextSibling
      fn(cur, fp)
      cur = next
    }
    return
  }
  for (let i = 0; i < list.length; i++)
    fallback(list[i]!)
}

function insertRow<T>(parent: Node, row: Row<T>, anchor: Node | null): void {
  if (!(typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI) || !row.nodes) {
    if (row.node) parent.insertBefore(row.node, anchor)
  }
  else {
    walkRowRange(row.nodes, n => parent.insertBefore(n, anchor), n => parent.insertBefore(n, anchor), true)
  }
}

function removeRow<T>(row: Row<T>): void {
  if (!(typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI) || !row.nodes)
    row.node?.parentNode?.removeChild(row.node)
  else
    walkRowRange(row.nodes, (n, fp) => fp.removeChild(n), n => n.parentNode?.removeChild(n), false)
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
  for (let n = from; n && n !== stop && !isRangeEnd(n); n = n.nextSibling)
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

type CreateRowsFn<T> = (
  parent: Node,
  marker: Node | null,
  items: readonly T[],
  keyFn: (item: T, index: number) => unknown,
  makeRow: (item: T, index: number, key: unknown) => Row<T>,
  skip: number,
  startMarker: Node | null | undefined,
) => Row<T>[]

function createRowsClient<T>(
  parent: Node,
  marker: Node | null,
  items: readonly T[],
  keyFn: (item: T, index: number) => unknown,
  makeRow: (item: T, index: number, key: unknown) => Row<T>,
): Row<T>[] {
  const created = new Array<Row<T>>(items.length)
  if (items.length > 0) {
    const frag = document.createDocumentFragment()
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const row = makeRow(item, i, keyFn(item, i))
      created[i] = row
      insertRow(frag, row, null)
    }
    parent.insertBefore(frag, marker)
  }
  return created
}

// The first rows: claimed from the server's while hydrating, else rendered into a fragment inserted at once.
function createRowsHydrated<T>(
  parent: Node,
  marker: Node | null,
  items: readonly T[],
  keyFn: (item: T, index: number) => unknown,
  makeRow: (item: T, index: number, key: unknown) => Row<T>,
  skip: number,
  startMarker: Node | null | undefined,
): Row<T>[] {
  if (!isHydrating())
    return createRowsClient(parent, marker, items, keyFn, makeRow)
  const created = new Array<Row<T>>(items.length)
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
  let fallbackEnd: Node | null = null
  claimLoop(parent, () => {
    const prevHook = setMismatchHook((p, stale, target) => {
      if (p !== parent) return
      if (!stale.parentNode) {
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
        const item = items[i]!
        const row = makeRow(item, i, keyFn(item, i))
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

function updateRow<T>(row: Row<T>, item: T, idx: number): void {
  if (!Object.is(row._v, item))
    row.value = item
  if (row.index && row.index._v !== idx)
    row.index.value = idx
}

function materializeRow<T>(raw: ReturnType<RenderRow<T>>, row: Row<T>): Row<T> {
  if (typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI) {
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
  }
  else {
    row.node = (raw as Node | null | undefined) ?? null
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
  if (!reused && !start && oldEnd === prevLen && !marker && !skip) {
    for (let i = 0; i < prevLen; i++)
      disposeRowOwner(rows[i]!)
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
      disposeRowOwner(row)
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
    if (row.node) anchor = row.node
  }

  return result
}

function reconcileRows<T>(
  parent: Node,
  marker: Node | null,
  rows: Row<T>[],
  next: readonly T[],
  nextLen: number,
  keyFn: (item: T, index: number) => unknown,
  makeRow: (itemVal: T, idx: number, key: unknown) => Row<T>,
  skip: number,
  startMarker: Node | null | undefined,
  createFn: CreateRowsFn<T>,
): Row<T>[] {
  const prevLen = rows.length

  // Fast path 1: Clear all rows
  if (nextLen === 0 && prevLen > 0) {
    for (let i = 0; i < prevLen; i++)
      disposeRowOwner(rows[i]!)
    if (!marker && !skip)
      (parent as Element).textContent = ''
    else
      for (let i = 0; i < prevLen; i++) removeRow(rows[i]!)
    return []
  }

  // Fast path 2: Initial creation from empty
  if (prevLen === 0)
    return createFn(parent, marker, next, keyFn, makeRow, skip, startMarker)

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
      if (a.node && b.node && (!(typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI) || (!a.nodes && !b.nodes))) {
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
    return rows

  // Fast path 4: Pure removal (e.g. remove row)
  if (start === newEnd) {
    for (let i = start; i < oldEnd; i++) {
      const row = rows[i]!
      disposeRowOwner(row)
      removeRow(row)
    }
    return keepEnds(rows, start, oldEnd, newEnd, nextLen)
  }

  const after = nextAnchor(rows, oldEnd, marker)

  // Fast path 5: Pure insertion (e.g. append 1,000 rows)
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
    return result
  }

  return reconcileMiddle(parent, marker, after, rows, next, start, oldEnd, newEnd, keyFn, makeRow, skip)
}

function runLoop<T>(
  parent: Node,
  marker: Node | null,
  each: () => Iterable<T> | null | undefined | false,
  keyFn: (item: T, index: number) => unknown,
  renderRow: RenderRow<T>,
  skip: number,
  createFn: CreateRowsFn<T>,
  resolveRange?: (m: Node | null) => [Node | null, Node | null | undefined],
): void {
  const parentOwner = getOwner()
  const needsIndex = renderRow.length >= 2
  let rows: Row<T>[] = []
  let firstRun = !!resolveRange
  if (parentOwner) {
    onCleanup(() => {
      const prev = rows
      rows = []
      let errors: unknown[] | undefined
      for (let i = 0; i < prev.length; i++) {
        try { disposeRowOwner(prev[i]!) }
        catch (err) { (errors ??= []).push(err) }
      }
      throwErrors(errors)
    })
  }

  // A row that throws is disposed and left empty under a key no item matches, so the next update renders it again; its error is rethrown once the loop's rows match the DOM.
  let failed = false
  let error: unknown
  const makeRow = (itemVal: T, idx: number, key: unknown): Row<T> => {
    const index = needsIndex ? new SignalNode(idx) : undefined
    const row = new Row(itemVal, key, index, parentOwner)
    setOwner(row)
    let raw: ReturnType<RenderRow<T>>
    try {
      raw = renderRow(row, index)
    }
    catch (err) {
      setOwner(undefined)
      disposeRowOwner(row)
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
      ;[marker, startMarker] = resolveRange!(marker)
    }

    const list = each()
    // An iterator or a Set has no `.length`: read it into an array so `set.values().map(...)` renders its rows.
    const next: readonly T[] = list === false || list == null ? EMPTY : Array.isArray(list) ? list : Array.from(list)
    // Read `.length` while still tracking so reactive store arrays subscribe to push/splice/index writes.
    const nextLen = next.length

    const prevSub = pauseTracking()
    const prevOwner = setOwner(undefined)
    beginBatch()
    let threw = true
    try {
      rows = reconcileRows(parent, marker, rows, next, nextLen, keyFn, makeRow, skip, startMarker, createFn)
      threw = false
    }
    finally {
      setOwner(prevOwner)
      resumeTracking(prevSub)
      endBatch(threw)
    }
    if (failed) {
      const err = error
      error = undefined
      failed = false
      throw err
    }
  })
}

function resolveLoopRange(marker: Node | null): [Node | null, Node | null | undefined] {
  if (marker !== null && marker.nodeType === 8 && (marker as Comment).data === 'k[') {
    const close = skipRange(marker)
    if (close !== null)
      return [close, marker]
  }
  return [marker, undefined]
}

export function loop<T>(
  parent: Node,
  marker: Node | null,
  each: () => Iterable<T> | null | undefined | false,
  keyFn: (item: T, index: number) => unknown,
  renderRow: RenderRow<T>,
  skip = 0,
): void {
  runLoop(parent, marker, each, keyFn, renderRow, skip, createRowsHydrated, resolveLoopRange)
}

export function loopClient<T>(
  parent: Node,
  each: () => Iterable<T> | null | undefined | false,
  keyFn: (item: T, index: number) => unknown,
  renderRow: RenderRow<T>,
): void {
  runLoop(parent, null, each, keyFn, renderRow, 0, createRowsClient)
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
