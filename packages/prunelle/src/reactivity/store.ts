// Deep reactive proxy store (tree-shakable: 0 B if unused).

import type { HmrHost } from './hmr'
import type { Signal } from './index'
import { batch, isObserving, isSharedWrite, isTracking, recordSharedWrite, shareOutsideRender, sharedPath, untrack, watchedSignal, writeRecorder } from './index'

declare const PRUNELLE_BROWSER: boolean | undefined
// The client build defines PRUNELLE_BROWSER, which drops what only the server checks.
const onServer = (): boolean => typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER

const RAW = Symbol('prunelle.store.raw')
const OWN_KEYS = Symbol('prunelle.store.keys')

// An array method that moves several entries writes each one in turn; batched, its readers see only the finished array, and untracked, an effect calling it does not subscribe to what it writes.
// Search methods read proxied entries, so fall back to the raw array when given an unwrapped object.
const arrayMethods = new Map<PropertyKey, (this: unknown[], ...args: unknown[]) => unknown>([
  ...(['copyWithin', 'fill', 'pop', 'push', 'reverse', 'shift', 'sort', 'splice', 'unshift'] as const).map((name) => {
    const method = Array.prototype[name] as (...args: unknown[]) => unknown
    return [name, function (this: unknown[], ...args: unknown[]) {
      return batch(() => untrack(() => method.apply(this, args)))
    }] as const
  }),
  ...(['includes', 'indexOf', 'lastIndexOf'] as const).map((name) => {
    const method = Array.prototype[name] as (...args: unknown[]) => unknown
    return [name, function (this: unknown[], ...args: unknown[]) {
      const res = method.apply(this, args)
      if ((res === -1 || res === false) && typeof args[0] === 'object' && args[0] !== null) {
        args[0] = unwrap(args[0])
        return method.apply(unwrap(this), args)
      }
      return res
    }] as const
  }),
])

const proxyCache = new WeakMap<object, object>()
const depsCache = new WeakMap<object, Map<PropertyKey, Signal<number>>>()
const verCache = new WeakMap<object, Signal<number>>()

function isPlain(value: unknown): value is Record<PropertyKey, unknown> {
  if (typeof value !== 'object' || value === null)
    return false
  if (Array.isArray(value))
    return true
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

// The target behind a store proxy, or the value itself.
function unwrap<T>(value: T): T {
  return typeof value === 'object' && value !== null && RAW in value ? (value as Record<symbol, T>)[RAW]! : value
}

function bumpVer(target: object): void {
  const ver = verCache.get(target)
  if (ver !== undefined)
    ver.value = ver.peek() + 1
}

function getDep(target: object, key: PropertyKey): Signal<number> {
  if (!isObserving()) {
    const existing = depsCache.get(target)?.get(key)
    if (existing !== undefined)
      return existing
    let ver = verCache.get(target)
    if (ver === undefined) {
      ver = watchedSignal(0, () => {
        if (verCache.get(target) === ver)
          verCache.delete(target)
      })
      verCache.set(target, ver)
    }
    return ver
  }
  let map = depsCache.get(target)
  if (map === undefined) {
    map = new Map()
    depsCache.set(target, map)
  }
  let dep = map.get(key)
  if (dep === undefined) {
    dep = watchedSignal(0, () => {
      if (map!.get(key) === dep) {
        map!.delete(key)
        if (map!.size === 0)
          depsCache.delete(target)
      }
    })
    map.set(key, dep)
  }
  return dep
}

function notifyKey(target: object, key: PropertyKey): void {
  const dep = depsCache.get(target)?.get(key)
  if (dep !== undefined)
    dep.value = dep.peek() + 1
  bumpVer(target)
}

function deleteDep(target: object, key: PropertyKey): void {
  const map = depsCache.get(target)
  const dep = map?.get(key)
  if (dep !== undefined) {
    dep.value = dep.peek() + 1
    map!.delete(key)
    if (map!.size === 0)
      depsCache.delete(target)
  }
  bumpVer(target)
}

function evictTruncated(target: object, nextLen: number, prevLen: number): void {
  const map = depsCache.get(target)
  if (map !== undefined) {
    for (const [k, dep] of map) {
      if (typeof k === 'string') {
        const idx = Number(k)
        if ((idx >>> 0) === idx && idx >= nextLen && idx < prevLen && String(idx) === k) {
          dep.value = dep.peek() + 1
          map.delete(k)
        }
      }
    }
    if (map.size === 0)
      depsCache.delete(target)
  }
  bumpVer(target)
}

// A write to a store every request shares, kept in the request: `redo` applies it again for the islands after, `undo` takes it back.
function recordWrite(obj: object, key: PropertyKey, redo: () => void, undo: () => void, value: unknown, deleted = false): void {
  const { root, path } = sharedPath(obj)
  recordSharedWrite(proxyCache.get(root)!, [...path, key], redo, undo, value, deleted)
}

function wrap<T extends object>(target: T): T {
  const existing = proxyCache.get(target)
  if (existing !== undefined)
    return existing as T

  const proxy = new Proxy(target, {
    get(obj, key, receiver) {
      if (key === RAW)
        return obj
      const method = Array.isArray(obj) ? arrayMethods.get(key) : undefined
      if (method !== undefined)
        return method
      if (isTracking()) {
        getDep(obj, key).value
        // A reader of an array's length is walking it (a list loop reads entries untracked), so any entry write reaches it.
        if (key === 'length' && Array.isArray(obj))
          getDep(obj, OWN_KEYS).value
      }
      const value = Reflect.get(obj, key, receiver)
      if (!isPlain(value))
        return value
      const desc = Object.getOwnPropertyDescriptor(obj, key)
      if (desc !== undefined && !desc.configurable && !desc.writable && !desc.get)
        return value
      if (onServer())
        shareOutsideRender(value, obj, key)
      return wrap(value)
    },
    set(obj, key, value, receiver) {
      const rawValue = unwrap(value)
      const had = Object.prototype.hasOwnProperty.call(obj, key)
      const prev = Reflect.get(obj, key, obj)
      const isArr = Array.isArray(obj)
      const prevLength = isArr ? obj.length : 0
      const recorder = writeRecorder()
      const isShared = onServer() && isSharedWrite(obj)
      let dropped: [number, unknown][] | undefined
      let restore: ((fixLen: boolean) => void) | undefined
      if (recorder || isShared) {
        if (isArr && key === 'length') {
          const nextLen = typeof rawValue === 'number' || typeof rawValue === 'string' ? +rawValue : -1
          if (Number.isInteger(nextLen) && nextLen >= 0 && nextLen < prevLength) {
            dropped = []
            for (let i = nextLen; i < prevLength; i++) {
              if (Object.hasOwn(obj, i))
                dropped.push([i, obj[i]])
            }
          }
        }
        restore = (fixLen: boolean) => {
          const self = proxy as Record<PropertyKey, unknown>
          if (had)
            self[key] = prev
          else
            delete self[key]
          if (dropped) {
            for (const [i, v] of dropped)
              self[i] = v
          }
          else if (fixLen) {
            self.length = prevLength
          }
        }
        if (isShared && (!had || !Object.is(prev, rawValue))) {
          const self = proxy as Record<PropertyKey, unknown>
          recordWrite(obj, key, () => self[key] = rawValue, () => restore!(isArr), rawValue)
        }
      }
      const ok = Reflect.set(obj, key, rawValue, receiver)
      if (!ok)
        return false
      const changed = !had || !Object.is(prev, rawValue)
      const lenChanged = isArr && obj.length !== prevLength
      // Undone through the proxy so readers hear it; an index written past the end also grew `length`, and truncating `length` restores dropped elements.
      if (changed && recorder)
        recorder(() => restore!(lenChanged))
      if (changed || lenChanged) {
        batch(() => {
          if (changed) {
            notifyKey(obj, key)
            if (!had || isArr)
              notifyKey(obj, OWN_KEYS)
          }
          // Writing past the end grows the array without a later `length` write that differs; truncating drops trailing elements.
          if (lenChanged) {
            if (key !== 'length')
              notifyKey(obj, 'length')
            else if (obj.length < prevLength)
              evictTruncated(obj, obj.length, prevLength)
          }
        })
      }
      return true
    },
    deleteProperty(obj, key) {
      const had = Object.prototype.hasOwnProperty.call(obj, key)
      const prev = Reflect.get(obj, key, obj)
      if (had && onServer() && isSharedWrite(obj)) {
        const self = proxy as Record<PropertyKey, unknown>
        recordWrite(obj, key, () => delete self[key], () => self[key] = prev, undefined, true)
      }
      const ok = Reflect.deleteProperty(obj, key)
      if (had && ok) {
        writeRecorder()?.(() => (proxy as Record<PropertyKey, unknown>)[key] = prev)
        batch(() => {
          deleteDep(obj, key)
          notifyKey(obj, OWN_KEYS)
        })
      }
      return ok
    },
    has(obj, key) {
      if (key === RAW)
        return true
      if (isTracking())
        getDep(obj, key).value
      return Reflect.has(obj, key)
    },
    ownKeys(obj) {
      if (isTracking())
        getDep(obj, OWN_KEYS).value
      return Reflect.ownKeys(obj)
    },
  })

  proxyCache.set(target, proxy)
  return proxy
}

export function store<T extends object>(initial: T): T {
  if (!isPlain(initial))
    return initial
  if (onServer())
    shareOutsideRender(initial)
  const proxy = wrap(initial)
  if (process.env.NODE_ENV !== 'production')
    (globalThis as HmrHost).__pruHmr?.noteStore?.(proxy, snapshot, reconcile)
  return proxy
}

function reconcileNode(target: Record<PropertyKey, unknown>, next: Record<PropertyKey, unknown>, seen: WeakSet<object>): void {
  const targetRaw = unwrap(target)
  const nextRaw = unwrap(next)
  if (targetRaw === nextRaw || seen.has(nextRaw))
    return
  seen.add(nextRaw)
  try {
    if (Array.isArray(targetRaw)) {
      if (!Array.isArray(nextRaw))
        return
      const targetArr = target as unknown as unknown[]
      for (let i = 0; i < nextRaw.length; i++) {
        const nv = unwrap(nextRaw[i])
        if (i < targetRaw.length) {
          const tv = targetRaw[i]
          if (Object.is(tv, nv))
            continue
          if (isPlain(tv) && isPlain(nv) && Array.isArray(tv) === Array.isArray(nv) && !Object.isFrozen(tv)) {
            reconcileNode(targetArr[i] as Record<PropertyKey, unknown>, nv, seen)
            continue
          }
        }
        targetArr[i] = nv
      }
      if (targetRaw.length !== nextRaw.length)
        targetArr.length = nextRaw.length
      return
    }
    if (Array.isArray(nextRaw))
      return
    for (const key of Object.keys(targetRaw)) {
      if (!Object.hasOwn(nextRaw, key))
        delete target[key]
    }
    for (const key of Object.keys(nextRaw)) {
      if (key === '__proto__')
        continue
      const nv = unwrap(nextRaw[key])
      if (Object.hasOwn(targetRaw, key)) {
        const tv = targetRaw[key]
        if (Object.is(tv, nv))
          continue
        if (isPlain(tv) && isPlain(nv) && Array.isArray(tv) === Array.isArray(nv) && !Object.isFrozen(tv)) {
          reconcileNode(target[key] as Record<PropertyKey, unknown>, nv, seen)
          continue
        }
      }
      target[key] = nv
    }
  }
  finally {
    seen.delete(nextRaw)
  }
}

export function reconcile<T extends object>(target: T, next: T): T {
  if (!isPlain(unwrap(target)) || !isPlain(unwrap(next)))
    return target
  batch(() => untrack(() => reconcileNode(target as Record<PropertyKey, unknown>, next as Record<PropertyKey, unknown>, new WeakSet())))
  return target
}

export function snapshot<T>(value: T): T {
  return untrack(() => cloneRaw(value, new Map()))
}

/** @internal Test helper: number of tracked dependency keys currently cached for `target`. */
export function _storeDepsSize(target: object): number {
  return depsCache.get(unwrap(target))?.size ?? 0
}

/** @internal Test helper: whether `target` currently has a cached fallback version signal. */
export function _storeVerCached(target: object): boolean {
  return verCache.has(unwrap(target))
}

function cloneRaw<T>(value: T, seen: Map<object, unknown>): T {
  const raw = unwrap(value)
  if (typeof raw !== 'object' || raw === null)
    return raw
  const cached = seen.get(raw)
  if (cached !== undefined)
    return cached as T
  if (Array.isArray(raw)) {
    const copy: unknown[] = []
    copy.length = raw.length
    seen.set(raw, copy)
    for (let i = 0; i < raw.length; i++) {
      if (i in raw)
        copy[i] = cloneRaw(raw[i], seen)
    }
    return copy as unknown as T
  }
  if (isPlain(raw)) {
    const copy: Record<string, unknown> = {}
    seen.set(raw, copy)
    for (const [k, v] of Object.entries(raw)) {
      // Assigning `__proto__` would set the copy's prototype; JSON.parse makes it an own key, so it stays one.
      if (k === '__proto__')
        Object.defineProperty(copy, k, { value: cloneRaw(v, seen), writable: true, enumerable: true, configurable: true })
      else
        copy[k] = cloneRaw(v, seen)
    }
    return copy as T
  }
  return raw as T
}
