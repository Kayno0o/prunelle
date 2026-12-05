// O(1) row selection primitive: zero SignalNode or WeakSet overhead per row.

import type { DepNode, Link } from './index'
import { domEffect, isObserving, isTracking, notifyDep, trackDep, untrack, writes } from './index'

export interface Selector<K> {
  is(key: K): boolean
}

// Lean DepNode per tracked key: bit 0 of `v` holds the current match state so parity flips and version bumps stay in one integer.
class SelectorKey<K> implements DepNode {
  f = 0
  v: number
  s: Link | undefined = undefined
  st: Link | undefined = undefined
  le = -1
  _m: Map<K, SelectorKey<K>>
  _k: K

  constructor(matched: boolean, map: Map<K, SelectorKey<K>>, key: K) {
    this.v = matched ? 1 : 0
    this._m = map
    this._k = key
  }

  u(): void {
    this.v += 2
    this._m.delete(this._k)
  }
}

function setKey(dep: SelectorKey<unknown>, target: boolean): void {
  if (((dep.v & 1) === 1) !== target)
    notifyDep(dep)
}

export function selector<T, U = T>(source: () => T, fn?: (key: U, value: T) => boolean): Selector<U> {
  const subs = new Map<U, SelectorKey<U>>()
  const eq: (key: U, value: T) => boolean = fn ?? (Object.is as (key: U, value: T) => boolean)
  let current: T | undefined
  let active = false
  let checked = -1
  let lastWrite = -1
  let latest: T | undefined
  let pending: Map<U, boolean> | undefined

  domEffect(() => {
    const next = source()
    latest = next
    if (pending !== undefined) {
      const seen = pending
      pending = undefined
      for (const [k, observed] of seen) {
        const s = subs.get(k)
        if (s === undefined)
          continue
        const target = eq(k, next)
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
      if (fn !== undefined) {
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
      const obs = active && isObserving()
      if (!active || (!obs && isTracking()))
        return eq(key, source())
      const w = writes
      if (checked !== w) {
        latest = untrack(source)
        checked = w
      }
      const val = latest as T
      const matched = eq(key, val)
      if (!obs)
        return matched
      let sub = subs.get(key)
      if (sub === undefined) {
        sub = new SelectorKey(matched, subs, key)
        subs.set(key, sub)
        if (w !== lastWrite && !Object.is(current, val))
          (pending ??= new Map()).set(key, matched)
      }
      else if (w !== lastWrite && ((sub.v & 1) === 1) !== matched) {
        (pending ??= new Map()).set(key, matched)
      }
      trackDep(sub)
      return matched
    },
  }
}
