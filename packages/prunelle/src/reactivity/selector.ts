// O(1) row selection primitive: zero WeakSet overhead per row.

import type { Signal } from './index'
import { effect, isObserving, isTracking, untrack, watchedSignal, writeCount } from './index'

export interface Selector<K> {
  is(key: K): boolean
}

export function selector<T, U = T>(source: () => T, fn?: (key: U, value: T) => boolean): Selector<U> {
  const subs = new Map<U, Signal<boolean>>()
  let current: T | undefined
  let active = false
  let checked = -1
  let lastWrite = -1
  let latest: T | undefined
  let pending: Map<U, boolean> | undefined
  const match = (key: U, value: T): boolean => fn ? fn(key, value) : Object.is(key, value)

  const readLatest = (): T => {
    const w = writeCount()
    if (checked !== w) {
      latest = untrack(source)
      checked = w
    }
    return latest as T
  }

  effect(() => {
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
        if (s.peek() !== target) {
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
      if (!isObserving())
        return match(key, isTracking() ? source() : readLatest())

      const val = readLatest()
      const matched = match(key, val)
      let sub = subs.get(key)
      const unflushed = writeCount() !== lastWrite
      if (sub === undefined) {
        sub = watchedSignal(matched, () => {
          if (subs.get(key) === sub)
            subs.delete(key)
        })
        subs.set(key, sub)
        if (unflushed && !Object.is(current, val))
          (pending ??= new Map()).set(key, matched)
      }
      else if (unflushed && !Object.is(sub.peek(), matched)) {
        (pending ??= new Map()).set(key, matched)
      }
      sub.value
      return matched
    },
  }
}
