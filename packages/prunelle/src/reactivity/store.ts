// Deep reactive proxy store (tree-shakable: 0 B if unused).

import type { HmrHost } from './hmr'
import { batch, beginBatch, bumpWrites, endBatch, isBatching, isObserving, isSharedWrite, isTracking, pauseTracking, recordSharedWrite, resumeTracking, shareOutsideRender, sharedPath, SignalNode, untrack, writeRecorder } from './index'

declare const PRUNELLE_BROWSER: boolean | undefined
declare const PRUNELLE_RECORD_WRITES: boolean | undefined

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
const depsCache = new WeakMap<object, Map<PropertyKey, SignalNode<number>>>()
const verCache = new WeakMap<object, SignalNode<number>>()
let verCount = 0

class StoreVer extends SignalNode<number> {
  _t: object
  constructor(target: object) {
    super(0)
    this._t = target
  }

  u(): void {
    this.v++
    bumpWrites()
    if (verCache.get(this._t) === this) {
      verCache.delete(this._t)
      verCount--
    }
  }
}

class StoreDep extends SignalNode<number> {
  _t: object
  _m: Map<PropertyKey, SignalNode<number>>
  _k: PropertyKey
  constructor(target: object, map: Map<PropertyKey, SignalNode<number>>, key: PropertyKey) {
    super(0)
    this._t = target
    this._m = map
    this._k = key
  }

  u(): void {
    this.v++
    bumpWrites()
    if (this._m.get(this._k) === this) {
      this._m.delete(this._k)
      if (this._m.size === 0)
        depsCache.delete(this._t)
    }
  }
}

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
  return typeof value === 'object' && value !== null ? ((value as { [RAW]?: T })[RAW] ?? value) : value
}

function bumpVer(target: object): void {
  const ver = verCache.get(target)
  if (ver !== undefined)
    ver.value = ver._v + 1
}

function getDep(target: object, key: PropertyKey): SignalNode<number> {
  if (!isObserving()) {
    const existing = depsCache.get(target)?.get(key)
    if (existing !== undefined)
      return existing
    let ver = verCache.get(target)
    if (ver === undefined) {
      ver = new StoreVer(target)
      verCache.set(target, ver)
      verCount++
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
    dep = new StoreDep(target, map, key)
    map.set(key, dep)
  }
  return dep
}

function notifyKey(target: object, key: PropertyKey): void {
  const dep = depsCache.get(target)?.get(key)
  if (dep !== undefined)
    dep.value = dep._v + 1
  if (verCount > 0)
    bumpVer(target)
}

function deleteDep(target: object, key: PropertyKey): void {
  const map = depsCache.get(target)
  const dep = map?.get(key)
  if (dep !== undefined) {
    dep.value = dep._v + 1
    map!.delete(key)
    if (map!.size === 0)
      depsCache.delete(target)
  }
  if (verCount > 0)
    bumpVer(target)
}

function evictTruncated(target: object, nextLen: number, prevLen: number): void {
  const map = depsCache.get(target)
  if (map !== undefined) {
    for (const [k, dep] of map) {
      if (typeof k === 'string') {
        const idx = Number(k)
        if ((idx >>> 0) === idx && idx >= nextLen && idx < prevLen && String(idx) === k) {
          dep.value = dep._v + 1
          map.delete(k)
        }
      }
    }
    if (map.size === 0)
      depsCache.delete(target)
  }
  if (verCount > 0)
    bumpVer(target)
}

// A write to a store every request shares, kept in the request: `redo` applies it again for the islands after, `undo` takes it back.
function recordWrite(obj: object, key: PropertyKey, redo: () => void, undo: () => void, value: unknown, deleted = false): void {
  const { root, path } = sharedPath(obj)
  recordSharedWrite(proxyCache.get(root)!, [...path, key], redo, undo, value, deleted)
}

function notifySet(obj: object, key: PropertyKey, had: boolean, isArr: boolean, changed: boolean, lenChanged: boolean, prevLength: number): void {
  if (changed) {
    notifyKey(obj, key)
    if (!had || isArr)
      notifyKey(obj, OWN_KEYS)
  }
  // Growth needs no `length` notice: a length reader also reads the key list, which every new index notifies. Truncating drops the trailing entries' dependencies.
  if (lenChanged && key === 'length') {
    const nextLen = (obj as unknown[]).length
    if (nextLen < prevLength)
      evictTruncated(obj, nextLen, prevLength)
  }
}

function setRaw(obj: object, key: PropertyKey, value: unknown, receiver: object, isArr: boolean): boolean {
  const rawValue = unwrap(value)
  const had = Object.hasOwn(obj, key)
  const prev = Reflect.get(obj, key, obj)
  const prevLength = isArr ? (obj as unknown[]).length : 0
  const recorder = (typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) ? writeRecorder() : undefined
  const isShared = (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(obj)
  let dropped: [number, unknown][] | undefined
  let restore: ((fixLen: boolean) => void) | undefined
  if (recorder || isShared) {
    if (isArr && key === 'length') {
      const nextLen = typeof rawValue === 'number' || typeof rawValue === 'string' ? +rawValue : -1
      if (Number.isInteger(nextLen) && nextLen >= 0 && nextLen < prevLength) {
        dropped = []
        const arr = obj as unknown[]
        for (let i = nextLen; i < prevLength; i++) {
          if (Object.hasOwn(arr, i))
            dropped.push([i, arr[i]])
        }
      }
    }
    const proxy = wrap(obj)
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
  const lenChanged = isArr && (obj as unknown[]).length !== prevLength
  // Undone through the proxy so readers hear it; an index written past the end also grew `length`, and truncating `length` restores dropped elements.
  if (changed && recorder)
    recorder(() => restore!(lenChanged))
  if (changed || lenChanged) {
    if (!isArr && had && verCount === 0) {
      notifyKey(obj, key)
    }
    else if (isBatching()) {
      notifySet(obj, key, had, isArr, changed, lenChanged, prevLength)
    }
    else {
      beginBatch()
      let threw = true
      try {
        notifySet(obj, key, had, isArr, changed, lenChanged, prevLength)
        threw = false
      }
      finally {
        endBatch(threw)
      }
    }
  }
  return true
}

function deleteRaw(obj: object, key: PropertyKey): boolean {
  const had = Object.hasOwn(obj, key)
  const prev = Reflect.get(obj, key, obj)
  if (had && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(obj)) {
    const self = wrap(obj) as Record<PropertyKey, unknown>
    recordWrite(obj, key, () => delete self[key], () => self[key] = prev, undefined, true)
  }
  const ok = Reflect.deleteProperty(obj, key)
  if (had && ok) {
    const recorder = (typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) ? writeRecorder() : undefined
    if (recorder) {
      const self = wrap(obj) as Record<PropertyKey, unknown>
      recorder(() => self[key] = prev)
    }
    if (isBatching()) {
      deleteDep(obj, key)
      notifyKey(obj, OWN_KEYS)
    }
    else {
      batch(() => {
        deleteDep(obj, key)
        notifyKey(obj, OWN_KEYS)
      })
    }
  }
  return ok
}

function getProp(obj: object, key: PropertyKey, receiver: object): unknown {
  if (isTracking())
    getDep(obj, key).value
  const value = Reflect.get(obj, key, receiver)
  if (typeof value !== 'object' || value === null)
    return value
  const cached = proxyCache.get(value)
  if (cached === undefined && !isPlain(value))
    return value
  const desc = Object.getOwnPropertyDescriptor(obj, key)
  if (desc !== undefined && !desc.configurable && !desc.writable && !desc.get)
    return value
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    shareOutsideRender(value, obj, key)
  return cached !== undefined ? cached : wrap(value)
}

function hasProp(obj: object, key: PropertyKey): boolean {
  if (isTracking())
    getDep(obj, key).value
  return Reflect.has(obj, key)
}

function ownKeysProp(obj: object): (string | symbol)[] {
  if (isTracking())
    getDep(obj, OWN_KEYS).value
  return Reflect.ownKeys(obj)
}

const baseHandler: ProxyHandler<object> = {
  deleteProperty: deleteRaw,
  has: hasProp,
  ownKeys: ownKeysProp,
}

const objectHandler: ProxyHandler<object> = {
  ...baseHandler,
  get(obj, key, receiver) {
    return key === RAW ? obj : getProp(obj, key, receiver)
  },
  set(obj, key, value, receiver) {
    return setRaw(obj, key, value, receiver, false)
  },
}

const arrayHandler: ProxyHandler<object> = {
  ...baseHandler,
  get(obj, key, receiver) {
    if (key === RAW)
      return obj
    if (typeof key === 'string' && key.charCodeAt(0) >= 97) {
      const method = arrayMethods.get(key)
      if (method !== undefined)
        return method
      // A reader of an array's length is walking it (a list loop reads entries untracked), so any entry write reaches it.
      if (key === 'length') {
        if (isTracking()) {
          getDep(obj, key).value
          getDep(obj, OWN_KEYS).value
        }
        return (obj as unknown[]).length
      }
    }
    return getProp(obj, key, receiver)
  },
  set(obj, key, value, receiver) {
    return setRaw(obj, key, value, receiver, true)
  },
}

function wrap<T extends object>(target: T): T {
  const existing = proxyCache.get(target)
  if (existing !== undefined)
    return existing as T
  const proxy = new Proxy(target, Array.isArray(target) ? arrayHandler : objectHandler)
  proxyCache.set(target, proxy)
  return proxy as T
}

export function store<T extends object>(initial: T): T {
  if (!isPlain(initial))
    return initial
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    shareOutsideRender(initial)
  const proxy = wrap(initial)
  if (process.env.NODE_ENV !== 'production')
    (globalThis as HmrHost).__pruHmr?.noteStore?.(proxy, snapshot, reconcile)
  return proxy
}

const reconcileStack: object[] = []

function canReconcile(tv: unknown, nv: unknown): tv is Record<PropertyKey, unknown> {
  if (typeof tv !== 'object' || tv === null || typeof nv !== 'object' || nv === null)
    return false
  const tvArr = Array.isArray(tv)
  if (tvArr !== Array.isArray(nv))
    return false
  if (!tvArr) {
    const tp = Object.getPrototypeOf(tv)
    if (tp !== Object.prototype && tp !== null)
      return false
    const np = Object.getPrototypeOf(nv)
    if (np !== Object.prototype && np !== null)
      return false
  }
  return !Object.isFrozen(tv)
}

function reconcileArray(targetRaw: unknown[], nextRaw: unknown[], base: number, checkServer: boolean, hasRecorder: boolean): void {
  const nextLen = nextRaw.length
  const targetLen = targetRaw.length
  const serverShared = checkServer && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(targetRaw)
  for (let i = 0; i < nextLen; i++) {
    const raw = nextRaw[i]
    const nv = typeof raw === 'object' && raw !== null ? unwrap(raw) : raw
    if (i < targetLen) {
      const tv = targetRaw[i]
      if (Object.is(tv, nv))
        continue
      if (canReconcile(tv, nv)) {
        if (serverShared && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER))
          shareOutsideRender(tv, targetRaw, String(i))
        reconcileNode(tv, nv as Record<PropertyKey, unknown>, base, checkServer, hasRecorder)
        continue
      }
    }
    setRaw(targetRaw, String(i), nv, targetRaw, true)
  }
  if (targetRaw.length !== nextLen)
    setRaw(targetRaw, 'length', nextLen, targetRaw, true)
}

function reconcileNode(targetRaw: Record<PropertyKey, unknown>, nextRaw: Record<PropertyKey, unknown>, base: number, checkServer: boolean, hasRecorder: boolean): void {
  if (targetRaw === nextRaw)
    return
  for (let i = base; i < reconcileStack.length; i++) {
    if (reconcileStack[i] === nextRaw)
      return
  }
  reconcileStack.push(nextRaw)
  if (Array.isArray(targetRaw)) {
    if (Array.isArray(nextRaw))
      reconcileArray(targetRaw, nextRaw, base, checkServer, hasRecorder)
    reconcileStack.pop()
    return
  }
  if (Array.isArray(nextRaw)) {
    reconcileStack.pop()
    return
  }
  const serverShared = checkServer && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(targetRaw)
  const tKeys = Object.keys(targetRaw)
  const nKeys = Object.keys(nextRaw)
  let sameOrder = tKeys.length === nKeys.length
  if (sameOrder) {
    for (let i = 0; i < nKeys.length; i++) {
      if (tKeys[i] !== nKeys[i]) {
        sameOrder = false
        break
      }
    }
  }
  if (!sameOrder) {
    for (let i = 0; i < tKeys.length; i++) {
      const key = tKeys[i]!
      if (!Object.hasOwn(nextRaw, key))
        deleteRaw(targetRaw, key)
    }
  }
  let depMap: Map<PropertyKey, SignalNode<number>> | undefined
  let depMapLoaded = false
  for (let i = 0; i < nKeys.length; i++) {
    const key = nKeys[i]!
    if (key === '__proto__')
      continue
    const raw = nextRaw[key]
    const nv = typeof raw === 'object' && raw !== null ? unwrap(raw) : raw
    const had = sameOrder || Object.hasOwn(targetRaw, key)
    if (had) {
      const tv = targetRaw[key]
      if (Object.is(tv, nv))
        continue
      if (canReconcile(tv, nv)) {
        if (serverShared && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER))
          shareOutsideRender(tv, targetRaw, key)
        reconcileNode(tv, nv as Record<PropertyKey, unknown>, base, checkServer, hasRecorder)
        continue
      }
      if (!serverShared && !hasRecorder) {
        if (Reflect.set(targetRaw, key, nv, targetRaw)) {
          if (!depMapLoaded) {
            depMap = depsCache.get(targetRaw)
            depMapLoaded = true
          }
          const dep = depMap?.get(key)
          if (dep !== undefined)
            dep.value = dep._v + 1
          if (verCount > 0)
            bumpVer(targetRaw)
        }
        continue
      }
    }
    setRaw(targetRaw, key, nv, targetRaw, false)
  }
  reconcileStack.pop()
}

export function reconcile<T extends object>(target: T, next: T): T {
  const targetRaw = unwrap(target)
  const nextRaw = unwrap(next)
  if (!isPlain(targetRaw) || !isPlain(nextRaw))
    return target
  const base = reconcileStack.length
  const checkServer = (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(targetRaw)
  const hasRecorder = (typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) && writeRecorder() !== undefined
  const prevSub = pauseTracking()
  beginBatch()
  let threw = true
  try {
    reconcileNode(targetRaw as Record<PropertyKey, unknown>, nextRaw as Record<PropertyKey, unknown>, base, checkServer, hasRecorder)
    threw = false
  }
  finally {
    reconcileStack.length = base
    resumeTracking(prevSub)
    endBatch(threw)
  }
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
