// High-performance keyed list reconciler: fast prefix/suffix, DocumentFragment batch insert,
// LIS minimal DOM moves (swap = 2 moves), and O(1) parent.textContent = '' clear.

import type { Owned, Owner, Signal } from '../reactivity/index'
import type { LoopHydrateState } from './loop-hydrate'
import { beginBatch, disposeRowOwner, domEffect, endBatch, getOwner, onCleanup, pauseTracking, resumeTracking, setOwner, SignalNode, throwErrors } from '../reactivity/index'
import { withoutHydrating } from './claim'
import { createRowsHydrated, resolveLoopRange } from './loop-hydrate'

declare const PRUNELLE_LOOP_MULTI: boolean | undefined
declare const PRUNELLE_LOOP_INDEX: boolean | undefined
declare const PRUNELLE_LOOP_HYDRATE: boolean | undefined

// Merged Row + Owner + item SignalNode: one monomorphic allocation per row instead of three.
// All Owner fields are initialized upfront so adopt() never triggers a hidden-class transition across thousands of rows.
class Row<T> extends SignalNode<T> implements Owner {
  key: unknown
  node: Node | null = null
  declare nodes: Node[] | undefined
  declare index: SignalNode<number> | undefined
  o: Owner | undefined
  fs: Owned | undefined = undefined
  declare cl: (() => void)[] | undefined

  constructor(initial: T, key: unknown, parentOwner: Owner | undefined) {
    super(initial)
    this.key = key
    this.o = parentOwner
    if (parentOwner !== undefined && (parentOwner.f & 8))
      this.f |= 8
  }
}

const EMPTY: readonly never[] = []
const EMPTY_NUMS: number[] = []
const SELECT_SYNC = /* @__PURE__ */ Symbol.for('pru.sv')

function nextAnchor<T>(rows: Row<T>[], from: number, fallback?: Node | null): Node | null {
  for (let i = from; i < rows.length; i++) {
    const n = rows[i]!.node
    if (n) return n
  }
  return (typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE) ? (fallback ?? null) : null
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
    // Through removeChild, not remove(): animate() patches removeChild to hold a leaving row until its animation ends.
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

// What the cleanups of dropped rows and a failed render threw during an update, rethrown once the loop's rows match the DOM: a throwing row must not stop an update half way.
let dropErrors: unknown[] | undefined

function dropRow<T>(row: Row<T>): void {
  try {
    disposeRowOwner(row)
  }
  catch (err) {
    (dropErrors ??= []).push(err)
  }
}

function warnDuplicateKey(key: unknown): void {
  const label = typeof key === 'string' ? JSON.stringify(key) : String(key)
  console.warn(`prunelle: duplicate key ${label} in list: each item's key must be unique.`)
}

// The mount and append fast paths never build a key map, so they check the list they return.
function checkDuplicateKeys<T>(rows: Row<T>[]): void {
  const seen = new Set<unknown>()
  for (const row of rows) {
    if (seen.has(row.key))
      warnDuplicateKey(row.key)
    seen.add(row.key)
  }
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
  let reused = 0
  for (let i = 0; i < midLen; i++) {
    const idx = start + i
    const k = keyFn(next[idx]!, idx)
    newKeys[i] = k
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

function createRowsClient<T>(
  parent: Node,
  items: readonly T[],
  keyFn: (item: T, index: number) => unknown,
  makeRow: (item: T, index: number, key: unknown) => Row<T>,
  hyd?: LoopHydrateState,
): Row<T>[] {
  const created = new Array<Row<T>>(items.length)
  if (items.length > 0) {
    const frag = document.createDocumentFragment()
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const row = makeRow(item, i, keyFn(item, i))
      created[i] = row
      if (typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI)
        insertRow(frag, row, null)
      else if (row.node)
        frag.appendChild(row.node)
    }
    if (typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE)
      parent.insertBefore(frag, hyd ? hyd.m : null)
    else
      parent.appendChild(frag)
  }
  return created
}

function updateRow<T>(row: Row<T>, item: T, idx?: number): void {
  if (!Object.is(row._v, item))
    row.value = item
  if ((typeof PRUNELLE_LOOP_INDEX === 'undefined' || PRUNELLE_LOOP_INDEX) && row.index && row.index._v !== idx)
    row.index.value = idx!
}

function swapSingleRows<T>(parent: Node, a: Row<T>, b: Row<T>): boolean {
  if (!a.node || !b.node || ((typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI) && (a.nodes || b.nodes)))
    return false
  const bNext = b.node.nextSibling
  const adj = a.node.nextSibling === b.node
  parent.insertBefore(b.node, a.node)
  if (!adj)
    parent.insertBefore(a.node, bNext)
  return true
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
  after: Node | null,
  rows: Row<T>[],
  next: readonly T[],
  start: number,
  oldEnd: number,
  newEnd: number,
  keyFn: (item: T, index: number) => unknown,
  makeRow: (itemVal: T, idx: number, key: unknown) => Row<T>,
  hyd?: LoopHydrateState,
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
  if (!reused && !start && oldEnd === prevLen && (!(typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE) || !hyd || (!hyd.m && !hyd.k))) {
    for (let i = 0; i < prevLen; i++)
      dropRow(rows[i]!)
    ;(parent as Element).textContent = ''
    const frag = document.createDocumentFragment()
    for (let i = 0; i < nextLen; i++) {
      const row = makeRow(next[i]!, i, newKeys[i])
      result[i] = row
      if (typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI)
        insertRow(frag, row, null)
      else if (row.node)
        frag.appendChild(row.node)
    }
    parent.appendChild(frag)
    if (process.env.NODE_ENV !== 'production')
      checkDuplicateKeys(result)
    return result
  }

  // Remove unused old rows
  for (let i = start; i < oldEnd; i++) {
    if (used[i - start] === 0) {
      const row = rows[i]!
      dropRow(row)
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
      if (typeof PRUNELLE_LOOP_INDEX === 'undefined' || PRUNELLE_LOOP_INDEX)
        updateRow(row, next[idx]!, idx)
      else
        updateRow(row, next[idx]!)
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

  if (process.env.NODE_ENV !== 'production')
    checkDuplicateKeys(result)
  return result
}

function reconcileRows<T>(
  parent: Node,
  rows: Row<T>[],
  next: readonly T[],
  nextLen: number,
  keyFn: (item: T, index: number) => unknown,
  makeRow: (itemVal: T, idx: number, key: unknown) => Row<T>,
  hyd?: LoopHydrateState,
): Row<T>[] {
  const prevLen = rows.length

  // Fast path 1: Clear all rows
  if (nextLen === 0 && prevLen > 0) {
    for (let i = 0; i < prevLen; i++)
      dropRow(rows[i]!)
    if (!(typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE) || !hyd || (!hyd.m && !hyd.k))
      (parent as Element).textContent = ''
    else
      for (let i = 0; i < prevLen; i++) removeRow(rows[i]!)
    return []
  }

  // Fast path 2: Initial creation from empty
  if (prevLen === 0) {
    const created = (typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE) && hyd
      ? createRowsHydrated(parent, next, keyFn, makeRow, createRowsClient, insertRow, hyd)
      : createRowsClient(parent, next, keyFn, makeRow)
    if (process.env.NODE_ENV !== 'production')
      checkDuplicateKeys(created)
    return created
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
      if (swapSingleRows(parent, a, b)) {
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
      dropRow(row)
      removeRow(row)
    }
    return keepEnds(rows, start, oldEnd, newEnd, nextLen)
  }

  const after = (typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE)
    ? nextAnchor(rows, oldEnd, hyd ? hyd.m : null)
    : nextAnchor(rows, oldEnd)

  // Fast path 5: Pure insertion (e.g. append 1,000 rows)
  if (start === oldEnd) {
    const result = keepEnds(rows, start, oldEnd, newEnd, nextLen)
    const frag = document.createDocumentFragment()
    for (let idx = start; idx < newEnd; idx++) {
      const item = next[idx]!
      const row = makeRow(item, idx, keyFn(item, idx))
      result[idx] = row
      if (typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI)
        insertRow(frag, row, null)
      else if (row.node)
        frag.appendChild(row.node)
    }
    parent.insertBefore(frag, after)
    if (process.env.NODE_ENV !== 'production')
      checkDuplicateKeys(result)
    return result
  }

  return (typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE)
    ? reconcileMiddle(parent, after, rows, next, start, oldEnd, newEnd, keyFn, makeRow, hyd)
    : reconcileMiddle(parent, after, rows, next, start, oldEnd, newEnd, keyFn, makeRow)
}

function runLoop<T>(
  parent: Node,
  each: () => Iterable<T> | null | undefined | false,
  keyFn: (item: T, index: number) => unknown,
  renderRow: RenderRow<T>,
  hyd?: LoopHydrateState,
): void {
  const parentOwner = getOwner()
  let rows: Row<T>[] = []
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

  // A row whose render throws is disposed and left empty under a key no item matches, so the next update renders it again; only the first such error of an update is rethrown.
  let failed = false
  const makeRow = (itemVal: T, idx: number, key: unknown): Row<T> => {
    const row = new Row(itemVal, key, parentOwner)
    if ((typeof PRUNELLE_LOOP_INDEX === 'undefined' || PRUNELLE_LOOP_INDEX) && renderRow.length >= 2)
      row.index = new SignalNode(idx)
    setOwner(row)
    let raw: ReturnType<RenderRow<T>>
    let ok = false
    try {
      raw = (typeof PRUNELLE_LOOP_INDEX === 'undefined' || PRUNELLE_LOOP_INDEX) ? renderRow(row, row.index) : renderRow(row)
      ok = true
    }
    catch (err) {
      if (!failed) {
        failed = true
        ;(dropErrors ??= []).push(err)
      }
    }
    finally {
      setOwner(undefined)
    }
    if (!ok) {
      dropRow(row)
      row.key = Symbol()
      return row
    }
    if (typeof PRUNELLE_LOOP_MULTI === 'undefined' || PRUNELLE_LOOP_MULTI)
      return materializeRow(raw, row)
    row.node = (raw as Node | null | undefined) ?? null
    return row
  }

  domEffect(() => {
    if ((typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE) && hyd?.r)
      resolveLoopRange(hyd)

    const list = (typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE) && hyd
      ? withoutHydrating(each)
      : each()
    // An iterator or a Set has no `.length`: read it into an array so `set.values().map(...)` renders its rows.
    const next: readonly T[] = list === false || list == null ? EMPTY : Array.isArray(list) ? list : Array.from(list)
    // Read `.length` while still tracking so reactive store arrays subscribe to push/splice/index writes.
    const nextLen = next.length

    const prevSub = pauseTracking()
    const prevOwner = setOwner(undefined)
    let dropped: unknown[] | undefined
    const outerDropErrors = dropErrors
    dropErrors = undefined
    failed = false
    beginBatch()
    let threw = true
    try {
      rows = (typeof PRUNELLE_LOOP_HYDRATE === 'undefined' || PRUNELLE_LOOP_HYDRATE)
        ? reconcileRows(parent, rows, next, nextLen, keyFn, makeRow, hyd)
        : reconcileRows(parent, rows, next, nextLen, keyFn, makeRow)
      ;(parent as unknown as Record<symbol, (() => void) | undefined>)[SELECT_SYNC]?.()
      threw = false
    }
    finally {
      dropped = dropErrors
      dropErrors = outerDropErrors
      setOwner(prevOwner)
      resumeTracking(prevSub)
      endBatch(threw)
    }
    throwErrors(dropped)
  })
}

export function loop<T>(
  parent: Node,
  marker: Node | null,
  each: () => Iterable<T> | null | undefined | false,
  keyFn: (item: T, index: number) => unknown,
  renderRow: RenderRow<T>,
  skip = 0,
  endMarker?: Node | null,
): void {
  runLoop(parent, each, keyFn, renderRow, endMarker !== undefined ? { m: endMarker, k: skip, s: marker, r: false } : { m: marker, k: skip, r: true })
}

export function loopClient<T>(
  parent: Node,
  each: () => Iterable<T> | null | undefined | false,
  keyFn: (item: T, index: number) => unknown,
  renderRow: RenderRow<T>,
): void {
  runLoop(parent, each, keyFn, renderRow)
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
