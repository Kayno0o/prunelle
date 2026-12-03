// O(1) row selection primitive: zero WeakSet overhead per row.

import { bumpWrites, domEffect, isObserving, isTracking, SignalNode, untrack, writeCount } from './index'

export interface Selector<K> {
  is(key: K): boolean
}

class SelectorSub<K> extends SignalNode<boolean> {
  _m: Map<K, SelectorSub<K>>
  _k: K

  constructor(initial: boolean, map: Map<K, SelectorSub<K>>, key: K) {
    super(initial)
    this._m = map
    this._k = key
  }

  u(): void {
    this.v++
    bumpWrites()
    if (this._m.get(this._k) === this)
      this._m.delete(this._k)
  }
}

export function selector<T, U = T>(source: () => T, fn?: (key: U, value: T) => boolean): Selector<U> {
  const subs = new Map<U, SelectorSub<U>>()
  let current: T | undefined
  let active = false
  let checked = -1
  let lastWrite = -1
  let latest: T | undefined
  let pending: Map<U, boolean> | undefined
  const match = (key: U, value: T): boolean => fn ? fn(key, value) : Object.is(key, value)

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
        const target = match(k, next)
        if (s._v !== target) {
          s.value = target
        }
        else if (target !== observed) {
          s.value = !target
          s.value = target
        }
      }
    }
    if (!active || !Object.is(current, next)) {
      if (fn) {
        active = true
        current = next
        for (const [k, s] of subs)
          s.value = fn(k, next)
      }
      else {
        if (active) {
          const prev = subs.get(current as unknown as U)
          if (prev !== undefined)
            prev.value = false
        }
        active = true
        current = next
        const nextSub = subs.get(next as unknown as U)
        if (nextSub !== undefined)
          nextSub.value = true
      }
    }
    lastWrite = checked = writeCount()
  })

  return {
    is(key: U): boolean {
      if (!active)
        return match(key, source())
      const w = writeCount()
      if (!isObserving()) {
        if (isTracking())
          return match(key, source())
        if (checked !== w) {
          latest = untrack(source)
          checked = w
        }
        return match(key, latest as T)
      }

      if (checked !== w) {
        latest = untrack(source)
        checked = w
      }
      const val = latest as T
      const matched = match(key, val)
      let sub = subs.get(key)
      const unflushed = w !== lastWrite
      if (sub === undefined) {
        sub = new SelectorSub(matched, subs, key)
        subs.set(key, sub)
        if (unflushed && !Object.is(current, val))
          (pending ??= new Map()).set(key, matched)
      }
      else if (unflushed && sub._v !== matched) {
        (pending ??= new Map()).set(key, matched)
      }
      sub.value
      return matched
    },
  }
}
