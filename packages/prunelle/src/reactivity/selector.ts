// O(1) row selection primitive: zero WeakSet overhead per row.

import type { Signal } from './index'
import { effect, isObserving, isTracking, untrack, watchedSignal, writeCount } from './index'

export interface Selector<K> {
  is(key: K): boolean
}

export function selector<K>(source: () => K): Selector<K> {
  const subs = new Map<K, Signal<boolean>>()
  let current: K | undefined
  let active = false
  let checked = -1
  let latest: K | undefined
  let pending: Set<K> | undefined

  const readLatest = (): K => {
    const w = writeCount()
    if (checked !== w) {
      latest = untrack(source)
      checked = w
    }
    return latest as K
  }

  effect(() => {
    const next = source()
    latest = next
    checked = writeCount()
    if (pending !== undefined) {
      for (const k of pending) {
        const s = subs.get(k)
        if (s !== undefined)
          s.value = Object.is(next, k)
      }
      pending = undefined
    }
    if (active && Object.is(current, next))
      return

    if (active) {
      const prev = subs.get(current as K)
      if (prev !== undefined)
        prev.value = false
    }

    active = true
    current = next
    const nextSub = subs.get(next)
    if (nextSub !== undefined)
      nextSub.value = true
  })

  return {
    is(key: K): boolean {
      if (!active)
        return Object.is(source(), key)
      if (!isObserving())
        return Object.is(isTracking() ? source() : readLatest(), key)

      const val = readLatest()
      const matched = Object.is(val, key)
      let sub = subs.get(key)
      if (sub === undefined) {
        sub = watchedSignal(matched, () => {
          if (subs.get(key) === sub)
            subs.delete(key)
        })
        subs.set(key, sub)
        if (!Object.is(current, val))
          (pending ??= new Set()).add(key)
      }
      sub.value
      return matched
    },
  }
}
