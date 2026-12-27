// Deep reactive proxy store (tree-shakable: 0 B if unused).

import type { HmrHost } from './hmr'
import { batch, beginBatch, bumpWrites, endBatch, forgetSharedWrite, isBatching, isObserving, isSharedWrite, isTracking, pauseTracking, recordSharedWrite, resumeTracking, shareOutsideRender, sharedPath, SignalNode, untrack, writeRecorder } from './index'

declare const PRUNELLE_BROWSER: boolean | undefined
declare const PRUNELLE_RECORD_WRITES: boolean | undefined

const RAW = /* @__PURE__ */ Symbol.for('pru.sr')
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

// Single WeakMap mapping each proxied raw target to its handler, which directly holds proxy, per-key deps, fallback ver, and last server-share parent.
const metaCache = new WeakMap<object, StoreHandler>()
let verCount = 0

interface StoreHandler extends ProxyHandler<object> {
  proxy: object
  deps: Map<PropertyKey, SignalNode<number>> | undefined
  ver: SignalNode<number> | undefined
  sp: object | undefined
  sk: PropertyKey | undefined
}

class StoreVer extends SignalNode<number> {
  _h: StoreHandler
  constructor(handler: StoreHandler) {
    super(0)
    this._h = handler
  }

  u(): void {
    this.v++
    bumpWrites()
    if (this._h.ver === this) {
      this._h.ver = undefined
      verCount--
    }
  }
}

class StoreDep extends SignalNode<number> {
  _h: StoreHandler
  _k: PropertyKey
  constructor(handler: StoreHandler, key: PropertyKey) {
    super(0)
    this._h = handler
    this._k = key
  }

  u(): void {
    this.v++
    bumpWrites()
    const map = this._h.deps
    if (map !== undefined && map.get(this._k) === this) {
      map.delete(this._k)
      if (map.size === 0)
        this._h.deps = undefined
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

function bumpVer(handler: StoreHandler | undefined): void {
  const ver = handler?.ver
  if (ver !== undefined)
    ver.value = ver._v + 1
}

function getDep(handler: StoreHandler, key: PropertyKey): SignalNode<number> {
  if (!isObserving()) {
    const existing = handler.deps?.get(key)
    if (existing !== undefined)
      return existing
    let ver = handler.ver
    if (ver === undefined) {
      ver = new StoreVer(handler)
      handler.ver = ver
      verCount++
    }
    return ver
  }
  let map = handler.deps
  if (map === undefined) {
    map = new Map()
    handler.deps = map
  }
  let dep = map.get(key)
  if (dep === undefined) {
    dep = new StoreDep(handler, key)
    map.set(key, dep)
  }
  return dep
}

function notifyKey(handler: StoreHandler | undefined, key: PropertyKey): void {
  if (handler === undefined)
    return
  const dep = handler.deps?.get(key)
  if (dep !== undefined)
    dep.value = dep._v + 1
  if (verCount > 0 && handler.ver !== undefined)
    handler.ver.value = handler.ver._v + 1
}

function deleteDep(handler: StoreHandler | undefined, key: PropertyKey): void {
  if (handler === undefined)
    return
  const map = handler.deps
  const dep = map?.get(key)
  if (dep !== undefined) {
    dep.value = dep._v + 1
    map!.delete(key)
    if (map!.size === 0)
      handler.deps = undefined
  }
  if (verCount > 0)
    bumpVer(handler)
}

function evictTruncated(handler: StoreHandler | undefined, nextLen: number, prevLen: number): void {
  if (handler === undefined)
    return
  const map = handler.deps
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
      handler.deps = undefined
  }
  if (verCount > 0)
    bumpVer(handler)
}

// A write to a store every request shares, kept in the request: `redo` applies it again for the islands after, `undo` takes it back.
function recordWrite(obj: object, key: PropertyKey, redo: () => void, undo: () => void, value: unknown, deleted = false): number {
  const { root, path } = sharedPath(obj)
  return recordSharedWrite(metaCache.get(root)!.proxy, [...path, key], redo, undo, value, deleted)
}

function notifySet(obj: object, handler: StoreHandler | undefined, key: PropertyKey, had: boolean, isArr: boolean, changed: boolean, lenChanged: boolean, prevLength: number): void {
  if (changed) {
    notifyKey(handler, key)
    if (!had || isArr)
      notifyKey(handler, OWN_KEYS)
  }
  // Growth needs no `length` notice: a length reader also reads the key list, which every new index notifies. Truncating drops the trailing entries' dependencies.
  if (lenChanged && key === 'length') {
    const nextLen = (obj as unknown[]).length
    if (nextLen < prevLength)
      evictTruncated(handler, nextLen, prevLength)
  }
}

const isAppendIndex = (key: PropertyKey, prevLength: number): boolean =>
  typeof key === 'string' && key !== '' && String(Number(key) >>> 0) === key && Number(key) === prevLength

function setRaw(obj: object, key: PropertyKey, value: unknown, receiver: object, isArr: boolean, handler: StoreHandler | undefined): boolean {
  const rawValue = unwrap(value)
  const had = Object.hasOwn(obj, key)
  const prev = Reflect.get(obj, key, obj)
  const prevLength = isArr ? (obj as unknown[]).length : 0
  const recorder = (typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) ? writeRecorder() : undefined
  const isShared = (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(obj)
  let dropped: [number, unknown][] | undefined
  let recordedAt = -1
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
      if (had) self[key] = prev
      else delete self[key]
      if (dropped) {
        for (const [i, v] of dropped) self[i] = v
      }
      else if (fixLen) {
        self.length = prevLength
      }
    }
    // Recorded before the write, which a key or value the browser cannot be handed refuses; a write the object itself refuses (frozen, no setter) is forgotten again below.
    if (isShared && (!had || !Object.is(prev, rawValue))) {
      const self = proxy as Record<PropertyKey, unknown>
      recordedAt = recordWrite(obj, key, () => self[key] = rawValue, () => restore!(isArr), rawValue)
    }
  }
  const ok = Reflect.set(obj, key, rawValue, receiver)
  if (!ok) {
    if (recordedAt >= 0)
      forgetSharedWrite(recordedAt)
    return false
  }
  const changed = !had || !Object.is(prev, rawValue)
  const lenChanged = isArr && (obj as unknown[]).length !== prevLength
  // Undone through the proxy so readers hear it, and only while it still holds what this write put there, so a write confirmed since stays (#508). An element appended is spliced out, so the ones written after it move down; truncating `length` restores dropped elements.
  if (changed && recorder) {
    const written = Reflect.get(obj, key, obj)
    recorder(() => {
      if (!Object.is(Reflect.get(obj, key, obj), written))
        return
      if (isArr && !had && isAppendIndex(key, prevLength))
        (wrap(obj) as unknown[]).splice(prevLength, 1)
      else
        restore!(lenChanged)
    })
  }
  if (changed || lenChanged) {
    if (!isArr && had && verCount === 0) {
      notifyKey(handler, key)
    }
    else if (isBatching()) {
      notifySet(obj, handler, key, had, isArr, changed, lenChanged, prevLength)
    }
    else {
      beginBatch()
      let threw = true
      try {
        notifySet(obj, handler, key, had, isArr, changed, lenChanged, prevLength)
        threw = false
      }
      finally {
        endBatch(threw)
      }
    }
  }
  return true
}

function deleteRaw(obj: object, key: PropertyKey, handler: StoreHandler | undefined): boolean {
  const had = Object.hasOwn(obj, key)
  const prev = Reflect.get(obj, key, obj)
  const shared = had && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(obj)
  let recordedAt = -1
  if (shared) {
    const self = wrap(obj) as Record<PropertyKey, unknown>
    recordedAt = recordWrite(obj, key, () => delete self[key], () => self[key] = prev, undefined, true)
  }
  const ok = Reflect.deleteProperty(obj, key)
  if (recordedAt >= 0 && !ok)
    forgetSharedWrite(recordedAt)
  if (had && ok) {
    const recorder = (typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) ? writeRecorder() : undefined
    if (recorder) {
      const self = wrap(obj) as Record<PropertyKey, unknown>
      recorder(() => {
        if (!Object.hasOwn(obj, key))
          self[key] = prev
      })
    }
    if (isBatching()) {
      deleteDep(handler, key)
      notifyKey(handler, OWN_KEYS)
    }
    else {
      batch(() => {
        deleteDep(handler, key)
        notifyKey(handler, OWN_KEYS)
      })
    }
  }
  return ok
}

function getProp(obj: object, key: PropertyKey, receiver: object, handler: StoreHandler): unknown {
  if (isTracking())
    getDep(handler, key).value
  const value = Reflect.get(obj, key, receiver)
  if (typeof value !== 'object' || value === null)
    return value
  let cached = metaCache.get(value)
  if (cached === undefined && !isPlain(value))
    return value
  const desc = Object.getOwnPropertyDescriptor(obj, key)
  if (desc !== undefined && !desc.configurable && !desc.writable && !desc.get)
    return value
  if (cached === undefined)
    cached = createMeta(value)
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && (cached.sp !== obj || cached.sk !== key)) {
    shareOutsideRender(value, obj, key)
    cached.sp = obj
    cached.sk = key
  }
  return cached.proxy
}

class ObjectHandler implements StoreHandler {
  proxy!: object
  deps: Map<PropertyKey, SignalNode<number>> | undefined = undefined
  ver: SignalNode<number> | undefined = undefined
  sp: object | undefined = undefined
  sk: PropertyKey | undefined = undefined

  get(obj: object, key: PropertyKey, receiver: object): unknown {
    return key === RAW ? obj : getProp(obj, key, receiver, this)
  }

  set(obj: object, key: PropertyKey, value: unknown, receiver: object): boolean {
    return setRaw(obj, key, value, receiver, false, this)
  }

  deleteProperty(obj: object, key: PropertyKey): boolean {
    return deleteRaw(obj, key, this)
  }

  has(obj: object, key: PropertyKey): boolean {
    if (isTracking()) getDep(this, key).value
    return Reflect.has(obj, key)
  }

  ownKeys(obj: object): (string | symbol)[] {
    if (isTracking()) getDep(this, OWN_KEYS).value
    return Reflect.ownKeys(obj)
  }
}

class ArrayHandler extends ObjectHandler {
  override get(obj: object, key: PropertyKey, receiver: object): unknown {
    if (key === RAW)
      return obj
    if (typeof key === 'string' && key.charCodeAt(0) >= 97) {
      const method = arrayMethods.get(key)
      if (method !== undefined)
        return method
      // A reader of an array's length is walking it (a list loop reads entries untracked), so any entry write reaches it.
      if (key === 'length') {
        if (isTracking()) {
          getDep(this, key).value
          getDep(this, OWN_KEYS).value
        }
        return (obj as unknown[]).length
      }
    }
    return getProp(obj, key, receiver, this)
  }

  override set(obj: object, key: PropertyKey, value: unknown, receiver: object): boolean {
    return setRaw(obj, key, value, receiver, true, this)
  }
}

function createMeta(target: object): StoreHandler {
  const handler = Array.isArray(target) ? new ArrayHandler() : new ObjectHandler()
  handler.proxy = new Proxy(target, handler)
  metaCache.set(target, handler)
  return handler
}

function wrap<T extends object>(target: T): T {
  return (metaCache.get(target) ?? createMeta(target)).proxy as T
}

let warnedStoreTypes: Set<string> | undefined

function warnNonPlain(value: unknown): void {
  const kind = value instanceof Map ? 'Map' : value instanceof Set ? 'Set' : value instanceof Date ? 'Date' : undefined
  if (kind !== undefined && !warnedStoreTypes?.has(kind)) {
    ;(warnedStoreTypes ??= new Set()).add(kind)
    console.warn(`prunelle: store() only tracks plain objects and arrays, not ${kind} instances (returned unwrapped). Hold a ${kind} in signal() and replace its value on change.`)
  }
}

export function store<T extends object>(initial: T): T {
  if (!isPlain(initial)) {
    if (process.env.NODE_ENV !== 'production')
      warnNonPlain(initial)
    return initial
  }
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    shareOutsideRender(initial)
  const proxy = wrap(initial)
  if (process.env.NODE_ENV !== 'production')
    (globalThis as HmrHost).__pruHmr?.noteStore?.(proxy, snapshot, reconcile)
  return proxy
}

const reconcileStack: object[] = []

// 0 = cannot reconcile, 1 = plain object, 2 = array.
function reconcileKind(tv: unknown, nv: unknown): 0 | 1 | 2 {
  if (typeof tv !== 'object' || tv === null || typeof nv !== 'object' || nv === null)
    return 0
  if (tv.constructor === Object && nv.constructor === Object)
    return (Object.isExtensible(tv) || !Object.isFrozen(tv)) ? 1 : 0
  const tvArr = Array.isArray(tv)
  if (tvArr !== Array.isArray(nv))
    return 0
  if (!tvArr) {
    const tp = Object.getPrototypeOf(tv)
    if (tp !== Object.prototype && tp !== null)
      return 0
    const np = Object.getPrototypeOf(nv)
    if (np !== Object.prototype && np !== null)
      return 0
  }
  return (Object.isExtensible(tv) || !Object.isFrozen(tv)) ? (tvArr ? 2 : 1) : 0
}

function hasCycle(nextRaw: object, base: number): boolean {
  for (let i = base; i < reconcileStack.length; i++) {
    if (reconcileStack[i] === nextRaw)
      return true
  }
  return false
}

function reconcileArray(targetRaw: unknown[], nextRaw: unknown[], base: number, checkServer: boolean, hasRecorder: boolean): void {
  if (targetRaw === nextRaw || hasCycle(nextRaw, base))
    return
  reconcileStack.push(nextRaw)
  const nextLen = nextRaw.length
  const targetLen = targetRaw.length
  const serverShared = checkServer && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(targetRaw)
  let handler: StoreHandler | undefined
  let handlerLoaded = false
  for (let i = 0; i < nextLen; i++) {
    const raw = nextRaw[i]
    const nv = typeof raw === 'object' && raw !== null ? unwrap(raw) : raw
    if (i < targetLen) {
      const tv = targetRaw[i]
      if (Object.is(tv, nv))
        continue
      const kind = reconcileKind(tv, nv)
      if (kind !== 0) {
        if (serverShared && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER))
          shareOutsideRender(tv as object, targetRaw, String(i))
        if (kind === 2)
          reconcileArray(tv as unknown[], nv as unknown[], base, checkServer, hasRecorder)
        else
          reconcileObject(tv as Record<PropertyKey, unknown>, nv as Record<PropertyKey, unknown>, base, checkServer, hasRecorder)
        continue
      }
    }
    if (!handlerLoaded) { handler = metaCache.get(targetRaw); handlerLoaded = true }
    setRaw(targetRaw, String(i), nv, targetRaw, true, handler)
  }
  if (targetRaw.length !== nextLen) {
    if (!handlerLoaded) handler = metaCache.get(targetRaw)
    setRaw(targetRaw, 'length', nextLen, targetRaw, true, handler)
  }
  reconcileStack.pop()
}

function reconcileObject(targetRaw: Record<PropertyKey, unknown>, nextRaw: Record<PropertyKey, unknown>, base: number, checkServer: boolean, hasRecorder: boolean): void {
  if (targetRaw === nextRaw || hasCycle(nextRaw, base))
    return
  const serverShared = checkServer && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(targetRaw)
  const directWrite = !serverShared && !hasRecorder
  let handler: StoreHandler | undefined
  let handlerLoaded = false
  let pushed = false

  for (const key in targetRaw) {
    if (!Object.hasOwn(nextRaw, key)) {
      if (!handlerLoaded) { handler = metaCache.get(targetRaw); handlerLoaded = true }
      deleteRaw(targetRaw, key, handler)
    }
  }

  for (const key in nextRaw) {
    if (key === '__proto__')
      continue
    const raw = nextRaw[key]
    const nv = typeof raw === 'object' && raw !== null ? unwrap(raw) : raw
    if (key in targetRaw && Object.hasOwn(targetRaw, key)) {
      const tv = targetRaw[key]
      if (Object.is(tv, nv))
        continue
      const kind = reconcileKind(tv, nv)
      if (kind !== 0) {
        if (!pushed) { reconcileStack.push(nextRaw); pushed = true }
        if (serverShared && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER))
          shareOutsideRender(tv as object, targetRaw, key)
        if (kind === 2)
          reconcileArray(tv as unknown[], nv as unknown[], base, checkServer, hasRecorder)
        else
          reconcileObject(tv as Record<PropertyKey, unknown>, nv as Record<PropertyKey, unknown>, base, checkServer, hasRecorder)
        continue
      }
      if (directWrite) {
        if (!Reflect.set(targetRaw, key, nv, targetRaw)) continue
        if (!handlerLoaded) { handler = metaCache.get(targetRaw); handlerLoaded = true }
        if (handler !== undefined) {
          const dep = handler.deps?.get(key)
          if (dep !== undefined) dep.value = dep._v + 1
          if (verCount > 0 && handler.ver !== undefined) handler.ver.value = handler.ver._v + 1
        }
        continue
      }
    }
    if (!handlerLoaded) { handler = metaCache.get(targetRaw); handlerLoaded = true }
    setRaw(targetRaw, key, nv, targetRaw, false, handler)
  }
  if (pushed)
    reconcileStack.pop()
}

export function reconcile<T extends object>(target: T, next: T): T {
  const targetRaw = unwrap(target)
  const nextRaw = unwrap(next)
  if (!isPlain(targetRaw) || !isPlain(nextRaw))
    return target
  const isArr = Array.isArray(targetRaw)
  if (isArr !== Array.isArray(nextRaw))
    return target
  const base = reconcileStack.length
  const checkServer = (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(targetRaw)
  const hasRecorder = (typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) && writeRecorder() !== undefined
  const prevSub = pauseTracking()
  beginBatch()
  let threw = true
  try {
    if (isArr)
      reconcileArray(targetRaw, nextRaw as unknown[], base, checkServer, hasRecorder)
    else
      reconcileObject(targetRaw as Record<PropertyKey, unknown>, nextRaw as Record<PropertyKey, unknown>, base, checkServer, hasRecorder)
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
  return metaCache.get(unwrap(target))?.deps?.size ?? 0
}

/** @internal Test helper: whether `target` currently has a cached fallback version signal. */
export function _storeVerCached(target: object): boolean {
  return metaCache.get(unwrap(target))?.ver !== undefined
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
      if (i in raw) copy[i] = cloneRaw(raw[i], seen)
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
