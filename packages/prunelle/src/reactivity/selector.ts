// O(1) row selection primitive: zero SignalNode or WeakSet overhead per row.

import type { DepNode, Link } from './index'
import { domEffect, getOwner, isObserving, isTracking, notifyDep, onCleanup, trackDep, untrack, writes } from './index'

declare const PRUNELLE_SELECTOR_FN: boolean | undefined
declare const PRUNELLE_COMPUTED: boolean | undefined

export interface Selector<K> {
  is(key: K): boolean
}

function setKey(dep: DepNode, target: boolean): void {
  if (((dep.v & 1) === 1) !== target)
    notifyDep(dep)
}

export function selector<T, U = T>(source: () => T, fn?: (key: U, value: T) => boolean): Selector<U> {
  const subs = new Map<U, DepNode>()
  // Lean DepNode per tracked key: bit 0 of `v` holds the current match state so parity flips and version bumps stay in one integer; `u()` closes over `subs` on the prototype so instances omit a map field.
  class SelectorKey implements DepNode {
    declare f: number
    v: number
    s: Link | undefined = undefined
    st: Link | undefined = undefined
    le = -1
    _k: U

    constructor(matched: boolean, key: U) {
      if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED)
        this.f = 0
      this.v = matched ? 1 : 0
      this._k = key
    }

    u(): void {
      this.v += 2
      subs.delete(this._k)
    }
  }

  let current: T | undefined
  let active = false
  let checked = -1
  let lastWrite = -1
  let latest: T | undefined
  let stale = false
  let pending: Map<U, boolean> | undefined
  let disposed = false
  const read = (): T => {
    const v = source()
    return ((typeof PRUNELLE_SELECTOR_FN === 'undefined' || PRUNELLE_SELECTOR_FN) && fn !== undefined) || v !== 0 ? v : 0 as T
  }

  if (getOwner()) {
    onCleanup(() => {
      disposed = true
      subs.clear()
      pending = undefined
    })
  }

  domEffect(() => {
    const next = read()
    latest = next
    stale = false
    if (pending !== undefined) {
      const seen = pending
      pending = undefined
      for (const [k, observed] of seen) {
        const s = subs.get(k)
        if (s === undefined)
          continue
        const target = (typeof PRUNELLE_SELECTOR_FN === 'undefined' || PRUNELLE_SELECTOR_FN) && fn !== undefined ? fn(k, next) : Object.is(k, next)
        if (((s.v & 1) === 1) !== target) {
          notifyDep(s)
        }
        else if (target !== observed) {
          // Version jumps by 2: preserves parity `target` while invalidating mid-batch readers that observed `!target`.
          s.v++
          notifyDep(s)
        }
      }
    }
    if (!active || !Object.is(current, next)) {
      if ((typeof PRUNELLE_SELECTOR_FN === 'undefined' || PRUNELLE_SELECTOR_FN) && fn !== undefined) {
        active = true
        current = next
        for (const [k, s] of subs)
          setKey(s, fn(k, next))
      }
      else {
        if (active) {
          const prev = subs.get(current as unknown as U)
          if (prev !== undefined)
            setKey(prev, false)
        }
        active = true
        current = next
        const nextSub = subs.get(next as unknown as U)
        if (nextSub !== undefined)
          setKey(nextSub, true)
      }
    }
    lastWrite = checked = writes
  })

  return {
    is(key: U): boolean {
      if (key === 0)
        key = 0 as U
      const obs = !disposed && active && isObserving()
      if (disposed || !active || (!obs && isTracking()))
        return (typeof PRUNELLE_SELECTOR_FN === 'undefined' || PRUNELLE_SELECTOR_FN) && fn !== undefined ? fn(key, read()) : Object.is(key, read())
      const w = writes
      if (checked !== w) {
        latest = untrack(read)
        checked = w
        stale = w !== lastWrite && !Object.is(current, latest)
      }
      const val = latest as T
      const matched = (typeof PRUNELLE_SELECTOR_FN === 'undefined' || PRUNELLE_SELECTOR_FN) && fn !== undefined ? fn(key, val) : Object.is(key, val)
      if (!obs)
        return matched
      let sub = subs.get(key)
      if (sub === undefined) {
        sub = new SelectorKey(matched, key)
        subs.set(key, sub)
        if (stale)
          (pending ??= new Map()).set(key, matched)
      }
      else if (stale && ((sub.v & 1) === 1) !== matched) {
        (pending ??= new Map()).set(key, matched)
      }
      trackDep(sub)
      return matched
    },
  }
}
