// Prunelle reactive kernel: push-pull doubly-linked-list dependency graph.
// Glitch-free lazy computed values, O(1) link/unlink, compact internal fields for tiny bundle size.

import type { DepNode, Link, Owned, Owner, ReadonlySignal, Signal, SubNode } from './graph'
import { adopt, bumpWrites, disposeOwner, linkSub, propagate, releaseOwned, shouldRun, throwErrors, unadopt, unlinkRemaining, unobserve, writeCount } from './graph'
import type { HmrHost } from './hmr'
import type { RequestSeeds } from './server-seed'
import { inServerRender, isSharedWrite, recordSharedWrite, renderOnServer as runServerRender, shareOutsideRender } from './server-seed'

export type { IdScope, Owned, Owner, ReadonlySignal, Signal, SubNode } from './graph'
export { adopt, bumpWrites, disposeOwner, throwErrors, writeCount } from './graph'
export type { RequestSeeds } from './server-seed'
export { isSharedWrite, nameSeed, recordSharedWrite, shareOutsideRender, sharedPath } from './server-seed'

declare const PRUNELLE_BROWSER: boolean | undefined
declare const PRUNELLE_COMPUTED: boolean | undefined
declare const PRUNELLE_RECORD_WRITES: boolean | undefined
declare const PRUNELLE_CATCH: boolean | undefined
if (typeof PRUNELLE_BROWSER === 'undefined')
  (globalThis as Record<string, unknown>).PRUNELLE_BROWSER = false
if (typeof PRUNELLE_COMPUTED === 'undefined')
  (globalThis as Record<string, unknown>).PRUNELLE_COMPUTED = true
if (typeof PRUNELLE_RECORD_WRITES === 'undefined')
  (globalThis as Record<string, unknown>).PRUNELLE_RECORD_WRITES = true
if (typeof PRUNELLE_CATCH === 'undefined')
  (globalThis as Record<string, unknown>).PRUNELLE_CATCH = true

// Local counter mirroring server-seed's render depth: short-circuits SignalNode.set and effects in 0.2 ns outside SSR while still folding to 0 B when PRUNELLE_BROWSER is true.
let ssrActive = 0

export function renderOnServer<T>(fn: () => T, seeds?: RequestSeeds, holder?: { seeds: RequestSeeds | undefined }): T {
  ssrActive++
  try {
    return runServerRender(fn, seeds, holder)
  }
  finally {
    ssrActive--
  }
}

const enum F {
  CLEAN = 0,
  CHECK = 1,
  DIRTY = 2,
  RUNNING = 4,
  DISPOSED = 8,
  COMPUTED = 16,
  EFFECT = 32,
  QUEUED = 64,
  // A computed nothing subscribes to: it keeps its deps list but stays out of its sources' subscriber lists, checking versions on read.
  UNOBSERVED = 128,
  // Queued for the current flush round (distinct from QUEUED, which marks the next round).
  PENDING = 256,
  // Computed has produced at least one value.
  INIT = 512,
  // Handed out by getOwner(): code may attach cleanups or children to it later.
  KEPT = 1024,
}

let currentSub: SubNode | undefined
let currentOwner: Owner | undefined
let globalEpoch = 0
let batchDepth = 0
let q: SubNode[] = []
let qNext: SubNode[] = []
let flushing = false
// Set while recordWrites() runs: each signal write hands it the signal, the value it replaced, and the new value; a store write hands the undo itself.
let rec: ((target: Signal<unknown> | (() => void), prev?: unknown, next?: unknown) => void) | undefined
// Bumped after a flush that threw so observed computeds still left DIRTY/CHECK re-propagate downstream on recovery.
let propWave = 0

// Installed by the first computed: without one no node is ever CHECK, so a page that creates none ships no dependency walk.
let checkDeps: ((sub: SubNode) => boolean) | undefined

function runEffect(node: SubNode, errors: unknown[] | undefined): unknown[] | undefined {
  const f = node.f
  if (!(f & F.DISPOSED)) {
    try {
      if ((f & F.DIRTY) || ((typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) && checkDeps !== undefined && checkDeps(node)))
        node.r()
    }
    catch (err) {
      if (!((typeof PRUNELLE_CATCH === 'undefined' || PRUNELLE_CATCH) && catchEffectError !== undefined && catchEffectError(node, err)))
        (errors ??= []).push(err)
    }
  }
  return errors
}

// A child effect can sit ahead of its parent in the queue; the parent runs first, since its run may dispose the child.
function runParentFirst(sub: SubNode, errors: unknown[] | undefined): unknown[] | undefined {
  sub.f &= ~(F.PENDING | F.QUEUED)
  for (let o = sub.o; o; o = o.o) {
    if (o.f & (F.PENDING | F.QUEUED)) {
      errors = runParentFirst(o as unknown as SubNode, errors)
      break
    }
  }
  return runEffect(sub, errors)
}

// One effect throwing must not strand the rest of the queue: every node still runs, then a lone error is rethrown as is and several as one AggregateError.
function flush(): void {
  if (flushing || batchDepth > 0 || q.length === 0)
    return
  flushing = true
  let errors: unknown[] | undefined
  try {
    let rounds = 0
    while (q.length > 0) {
      if (++rounds > 1000) {
        (errors ??= []).push(new Error('prunelle: reactive cycle'))
        break
      }
      if (q.length === 1) {
        const node = q.pop()!
        node.f &= ~F.QUEUED
        errors = runEffect(node, errors)
        continue
      }
      const round = q
      q = qNext
      qNext = round
      const len = round.length
      let hasParent = false
      for (let i = 0; i < len; i++) {
        const node = round[i]!
        node.f = (node.f & ~F.QUEUED) | F.PENDING
        if ((node as Owner).fs !== undefined || (node as Owner).cl !== undefined)
          hasParent = true
      }
      for (let i = 0; i < len; i++) {
        const node = round[i]!
        const f = node.f
        if (!(f & F.PENDING))
          continue
        if (hasParent || q.length > 0) {
          errors = runParentFirst(node, errors)
        }
        else {
          node.f = f & ~F.PENDING
          errors = runEffect(node, errors)
        }
      }
      round.length = 0
    }
  }
  finally {
    flushing = false
    for (let i = 0; i < q.length; i++)
      q[i]!.f &= ~F.QUEUED
    q.length = 0
    for (let i = 0; i < qNext.length; i++)
      qNext[i]!.f &= ~F.PENDING
    qNext.length = 0
    if ((typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) && errors !== undefined)
      propWave++
  }
  if (errors !== undefined)
    throwErrors(errors)
}

// Installed by the first <Catch>, so an island without one carries no owner walk.
let catchEffectError: ((node: Owned, err: unknown) => boolean) | undefined

export const onEffectError = (fn: (node: Owned, err: unknown) => boolean): void => {
  catchEffectError = fn
}

export interface SignalOptions<T> {
  equals?: ((prev: T, next: T) => boolean) | undefined
}

export class SignalNode<T> implements DepNode, Signal<T> {
  v = 0
  declare s: Link | undefined
  declare st: Link | undefined
  le = -1
  f = 0
  declare _v: T
  declare _eq: ((prev: T, next: T) => boolean) | undefined

  constructor(initial: T, equals?: (prev: T, next: T) => boolean) {
    this._v = initial
    this._eq = equals
  }

  get value(): T {
    if (currentSub)
      linkSub(this, currentSub)
    return this._v
  }

  set value(next: T) {
    if (this._eq ? this._eq(this._v, next) : Object.is(this._v, next))
      return
    if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && ssrActive > 0 && isSharedWrite(this)) {
      const prev = this._v
      recordSharedWrite(this, [], () => this.value = next, () => this.value = prev, next)
    }
    if ((typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) && rec !== undefined)
      rec(this, this._v, next)
    this._v = next
    this.v++
    bumpWrites()
    const head = this.s
    if (head !== undefined) {
      if (head === this.st && (head.s.f & (F.EFFECT | F.DISPOSED | F.QUEUED)) === F.EFFECT) {
        head.s.f |= F.DIRTY | F.QUEUED
        q.push(head.s)
      }
      else {
        propagate(this, F.DIRTY, q, (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) ? propWave : 0)
      }
      flush()
    }
  }

  peek(): T {
    return this._v
  }
}

class ComputedNode<T> implements DepNode, SubNode, ReadonlySignal<T> {
  v = 0
  declare s: Link | undefined
  declare st: Link | undefined
  le = -1
  f = F.COMPUTED | F.DIRTY | F.UNOBSERVED
  e = -1
  declare d: Link | undefined
  declare dt: Link | undefined
  declare c: Link | undefined
  declare po: Owned | undefined
  declare no: Owned | undefined
  declare o: Owner | undefined
  declare _f: () => T
  declare _eq: ((prev: T, next: T) => boolean) | undefined
  declare _v: T
  w = -1
  pw = 0

  constructor(fn: () => T, owner: Owner | undefined, equals?: (prev: T, next: T) => boolean) {
    this._f = fn
    this._eq = equals
    checkDeps = shouldRun
    if (owner)
      adopt(this, owner)
  }

  r(observe?: boolean): void {
    if (this.f & F.DISPOSED)
      return
    if (this.f & F.RUNNING)
      throw new Error('prunelle: cyclic computed')
    const prevSub = currentSub
    const prevOwner = currentOwner
    const w = writeCount()
    // A first run for an observed reader links straight into its sources; roll back if the compute throws.
    const direct = observe && !this.d
    if (direct)
      this.f &= ~F.UNOBSERVED
    this.f = (this.f | F.RUNNING) & ~(F.DIRTY | F.CHECK)
    this.e = ++globalEpoch
    this.c = this.d
    currentSub = this
    currentOwner = undefined
    let ok = false
    try {
      const next = (this._f)()
      if (!(this.f & F.INIT) || !(this._eq ? this._eq(this._v, next) : Object.is(this._v, next))) {
        this._v = next
        this.f |= F.INIT
        this.v++
      }
      this.w = w
      ok = true
    }
    finally {
      if (this.c !== undefined)
        unlinkRemaining(this)
      this.f &= ~F.RUNNING
      if (!ok) {
        this.f |= F.DIRTY
        if (direct && !this.s)
          unobserve(this)
      }
      currentSub = prevSub
      currentOwner = prevOwner
    }
  }

  get value(): T {
    const f = this.f
    if (!(f & F.DISPOSED)) {
      const sub = currentSub
      if ((f & (F.DIRTY | F.CHECK)) || ((f & F.UNOBSERVED) && this.w !== writeCount())) {
        if (shouldRun(this))
          this.r(!!sub && !(sub.f & (F.UNOBSERVED | F.DISPOSED)))
        if (this.f & F.DISPOSED)
          return this._v
      }
      if (sub)
        linkSub(this, sub)
      if (!this.s && !(this.f & F.UNOBSERVED))
        unobserve(this)
    }
    return this._v
  }

  peek(): T {
    const f = this.f
    if (!(f & F.DISPOSED) && ((f & (F.DIRTY | F.CHECK)) || ((f & F.UNOBSERVED) && this.w !== writeCount())) && shouldRun(this))
      this.r()
    return this._v
  }
}

// An effect is also the owner of what its run creates (effects, onCleanup), released before the next run.
class EffectNode implements SubNode, Owner {
  f = F.EFFECT
  e = -1
  declare d: Link | undefined
  declare dt: Link | undefined
  declare c: Link | undefined
  declare po: Owned | undefined
  declare no: Owned | undefined
  declare o: Owner | undefined
  declare fs: Owned | undefined
  declare cl: (() => void)[] | undefined
  declare _f: () => void | (() => void)

  constructor(fn: () => void | (() => void), owner: Owner | undefined) {
    this._f = fn
    if (owner)
      adopt(this, owner)
  }

  r(): void {
    const f = this.f
    if (f & F.DISPOSED)
      return
    this.f = f & ~(F.DIRTY | F.CHECK)
    let errors: unknown[] | undefined
    if (this.fs !== undefined || this.cl !== undefined) {
      try {
        releaseOwned(this)
      }
      catch (err) {
        errors = [err]
      }
      if (this.f & F.DISPOSED) {
        throwErrors(errors)
        return
      }
    }
    this.f |= F.RUNNING
    const prevSub = currentSub
    const prevOwner = currentOwner
    this.e = ++globalEpoch
    this.c = this.d
    currentSub = this
    currentOwner = this
    try {
      const ret = (this._f)()
      if (typeof ret === 'function') {
        if (this.f & F.DISPOSED) {
          ret()
        }
        else {
          (this.cl ??= []).unshift(ret)
        }
      }
    }
    catch (err) {
      (errors ??= []).push(err)
    }
    finally {
      if (this.c !== undefined)
        unlinkRemaining(this)
      this.f &= ~F.RUNNING
      currentSub = prevSub
      currentOwner = prevOwner
    }
    if (errors !== undefined)
      throwErrors(errors)
  }
}

export function createOwner(parent: Owner | undefined = currentOwner): Owner {
  const owner: Owner = { f: 0 }
  if (parent)
    adopt(owner, parent)
  return owner
}

export function runWithOwner<T>(owner: Owner | undefined, fn: () => T): T {
  const prevOwner = currentOwner
  const prevSub = currentSub
  currentOwner = owner
  currentSub = undefined
  try {
    return fn()
  }
  finally {
    currentOwner = prevOwner
    currentSub = prevSub
  }
}

export function runInOwner<A, B, R>(owner: Owner | undefined, fn: (a: A, b: B) => R, a: A, b: B): R {
  const prevOwner = currentOwner
  const prevSub = currentSub
  currentOwner = owner
  currentSub = undefined
  try {
    return fn(a, b)
  }
  finally {
    currentOwner = prevOwner
    currentSub = prevSub
  }
}

// Like runWithOwner, but the running computation still tracks what fn reads.
export function runOwned<T>(owner: Owner, fn: () => T): T {
  const prev = currentOwner
  currentOwner = owner
  try {
    return fn()
  }
  finally {
    currentOwner = prev
  }
}

export function getOwner(): Owner | undefined {
  const owner = currentOwner
  if (owner)
    owner.f |= F.KEPT
  return owner
}
export const isTracking = (): boolean => currentSub !== undefined
/** Internal: true when the active subscriber will attach to any source it reads (observed and not disposed). */
export const isObserving = (): boolean => !!currentSub && !(currentSub.f & (F.UNOBSERVED | F.DISPOSED))
/** Internal: true while inside a batch or effect initialization. */
export const isBatching = (): boolean => batchDepth > 0
/** Internal: enters a batch without allocating a callback closure. */
export const beginBatch = (): void => { batchDepth++ }
/** Internal: exits a batch started by beginBatch(). */
export const endBatch = (threw: boolean): void => flushAfterBatch(threw)
/** Internal: suspends tracking without allocating a closure; restore with resumeTracking(). */
export const pauseTracking = (): SubNode | undefined => {
  const prev = currentSub
  currentSub = undefined
  return prev
}
/** Internal: restores the subscriber returned by pauseTracking(). */
export const resumeTracking = (prev: SubNode | undefined): void => {
  currentSub = prev
}
/** Internal: the undo sink of the running recordWrites(), for the store's own writes. */
export const writeRecorder = (): ((undo: () => void) => void) | undefined =>
  rec !== undefined && (typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) ? rec : undefined

/** Internal: runs `fn` in a batch and pushes onto `undos` what restores each signal and store write it made, in order. */
export function recordWrites<T>(fn: () => T, undos: (() => void)[]): T {
  const outer = rec
  rec = (target, prev, next) => undos.push(typeof target === 'function' ? target : () => { if (Object.is(target.peek(), next)) target.value = prev })
  try {
    return batch(fn)
  }
  finally {
    rec = outer
  }
}

export function root<T>(fn: (dispose: () => void) => T): T {
  const owner = createOwner(undefined)
  return runWithOwner(owner, () => fn(() => disposeOwner(owner)))
}

export function signal<T>(initial: T, options?: SignalOptions<T>): Signal<T> {
  const s = new SignalNode(initial, options?.equals)
  if (process.env.NODE_ENV !== 'production')
    (globalThis as HmrHost).__pruHmr?.note(s as Signal<unknown>)
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    shareOutsideRender(s)
  return s
}

export const computed = <T>(fn: () => T, options?: SignalOptions<T>): ReadonlySignal<T> => new ComputedNode(fn, currentOwner, options?.equals)

function noop(): void {}

function flushAfterBatch(threw: boolean): void {
  if (--batchDepth !== 0)
    return
  if (!threw) {
    flush()
    return
  }
  try {
    flush()
  }
  catch (flushErr) {
    console.error(flushErr)
  }
}

function runEffectNode(node: EffectNode): void {
  if (batchDepth > 0) {
    node.r()
    return
  }
  batchDepth++
  let threw = true
  try {
    node.r()
    threw = false
  }
  finally {
    flushAfterBatch(threw)
  }
}

// Internal void effect for compiled DOM bindings and helpers: skips allocating a dispose closure.
export function domEffect(fn: () => void): void {
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && ssrActive > 0 && inServerRender())
    return
  const parent = currentOwner
  if (parent && (parent.f & F.DISPOSED))
    return
  const node = new EffectNode(fn, parent)
  try {
    runEffectNode(node)
  }
  catch (err) {
    disposeOwner(node)
    throw err
  }
  // Nothing can rerun it or attach to it: out of its owner's list, it goes with its DOM.
  if (node.d === undefined && node.fs === undefined && node.cl === undefined && !(node.f & F.KEPT))
    unadopt(node)
}

// An effect skips the server render, as onMount does: a timer or request it starts would outlive the response. The client build defines PRUNELLE_BROWSER, which drops the check.
export function effect(fn: () => void | (() => void)): () => void {
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && ssrActive > 0 && inServerRender())
    return noop
  if (process.env.NODE_ENV !== 'production' && !currentOwner && currentSub && (currentSub.f & F.COMPUTED))
    console.warn('prunelle: effect() created while a computed runs has no owner and is never disposed. Create it in a component or an effect.')
  const node = new EffectNode(fn, currentOwner)
  runEffectNode(node)
  return () => disposeOwner(node)
}

// An error thrown by fn wins over one thrown by the effects it triggered, which is logged instead.
export function batch<T>(fn: () => T): T {
  batchDepth++
  let threw = true
  try {
    const result = fn()
    threw = false
    return result
  }
  finally {
    flushAfterBatch(threw)
  }
}

export function untrack<T>(fn: () => T): T {
  const prev = currentSub
  currentSub = undefined
  try {
    return fn()
  }
  finally {
    currentSub = prev
  }
}

export function onCleanup(fn: () => void): void {
  if (!currentOwner) {
    if (process.env.NODE_ENV !== 'production')
      console.warn('prunelle: onCleanup() called outside a component or effect never runs.')
    return
  }
  if (currentOwner.f & F.DISPOSED) {
    fn()
    return
  }
  ;(currentOwner.cl ??= []).push(fn)
}

// A render creates its nodes and inserts them in the same task, so a microtask later they are in the document.
export function onMount(fn: () => void | (() => void)): void {
  if ((ssrActive > 0 && (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && inServerRender()) || typeof document === 'undefined')
    return
  const owner = getOwner()
  queueMicrotask(() => {
    if (owner && owner.f & F.DISPOSED)
      return
    runWithOwner(owner, () => {
      const cleanup = fn()
      if (typeof cleanup === 'function')
        onCleanup(cleanup)
    })
  })
}
