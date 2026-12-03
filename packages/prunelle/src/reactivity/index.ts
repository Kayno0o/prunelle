// Prunelle reactive kernel: push-pull doubly-linked-list dependency graph.
// Glitch-free lazy computed values, O(1) link/unlink, compact internal fields for tiny bundle size.

import type { DepNode, Link, Owned, Owner, ReadonlySignal, Signal, SubNode } from './graph'
import { adopt, disposeOwner, linkSub, releaseOwned, throwErrors, unlinkRemaining, unobserve } from './graph'
import type { HmrHost } from './hmr'
import { inServerRender, isSharedWrite, recordSharedWrite, shareOutsideRender } from './server-seed'

export type { IdScope, Owner, ReadonlySignal, Signal } from './graph'
export { disposeOwner } from './graph'
export type { RequestSeeds } from './server-seed'
export { isSharedWrite, nameSeed, recordSharedWrite, renderOnServer, shareOutsideRender, sharedPath } from './server-seed'

declare const PRUNELLE_BROWSER: boolean | undefined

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
}

let currentSub: SubNode | undefined
let currentOwner: Owner | undefined
let globalEpoch = 0
let batchDepth = 0
let q: SubNode[] = []
let qNext: SubNode[] = []
let flushing = false
// Signal writes so far: an unobserved computed that checked at the same count can skip its version walk.
let writes = 0
// Set while recordWrites() runs: each signal write hands it the signal, the value it replaced, and the new value; a store write hands the undo itself.
let rec: ((target: Signal<unknown> | (() => void), prev?: unknown, next?: unknown) => void) | undefined
// Bumped after a flush that threw so observed computeds still left DIRTY/CHECK re-propagate downstream on recovery.
let propWave = 0

// A child effect can sit ahead of its parent in the queue; the parent runs first, since its run may dispose the child.
function runParentFirst(sub: SubNode, errors: unknown[]): void {
  let chain: SubNode[] | undefined
  let cur: SubNode = sub
  while (true) {
    cur.f &= ~(F.PENDING | F.QUEUED)
    let ancestor: SubNode | undefined
    for (let o = cur.o; o; o = o.o) {
      if (o.f & (F.PENDING | F.QUEUED)) {
        ancestor = o as unknown as SubNode
        break
      }
    }
    if (!ancestor)
      break
    ;(chain ??= []).push(cur)
    cur = ancestor
  }
  while (true) {
    if (!(cur.f & F.DISPOSED)) {
      try {
        if (shouldRun(cur))
          cur.r()
      }
      catch (err) {
        if (!catchEffectError?.(cur, err))
          errors.push(err)
      }
    }
    if (!chain || !chain.length)
      break
    cur = chain.pop()!
  }
}

function enqueue(sub: SubNode): void {
  if (sub.f & (F.QUEUED | F.DISPOSED))
    return
  sub.f |= F.QUEUED
  q.push(sub)
}

function propagate(dep: DepNode, flag: number): void {
  let stack: DepNode[] | undefined
  let cur: DepNode | undefined = dep
  let fFlag = flag
  while (cur) {
    for (let l = cur.s; l; l = l.ns) {
      const sub = l.s
      const f = sub.f
      if (f & F.DISPOSED)
        continue
      const prev = f & (F.DIRTY | F.CHECK)
      if (prev < fFlag)
        sub.f = (f & ~(F.DIRTY | F.CHECK)) | fFlag
      if (f & F.EFFECT) {
        enqueue(sub)
      }
      else if (f & F.COMPUTED) {
        const comp = sub as ComputedNode<unknown>
        if (prev === F.CLEAN || comp.pw !== propWave) {
          comp.pw = propWave
          if (comp.s)
            (stack ??= []).push(comp)
        }
      }
    }
    cur = stack?.pop()
    fFlag = F.CHECK
  }
}

// One effect throwing must not strand the rest of the queue: every node still runs, then a lone error is rethrown as is and several as one AggregateError.
function flush(): void {
  if (flushing || batchDepth > 0)
    return
  flushing = true
  const errors: unknown[] = []
  try {
    let rounds = 0
    while (q.length > 0) {
      if (++rounds > 1000) {
        errors.push(new Error('prunelle: reactive cycle'))
        break
      }
      const round = q
      q = qNext
      qNext = round
      for (const node of round)
        node.f = (node.f & ~F.QUEUED) | F.PENDING
      for (const node of round) {
        if (node.f & F.PENDING)
          runParentFirst(node, errors)
      }
      round.length = 0
    }
  }
  finally {
    flushing = false
    for (const node of q)
      node.f &= ~F.QUEUED
    q.length = 0
    if (errors.length > 0)
      propWave++
  }
  throwErrors(errors)
}

// Installed by the first <Catch>, so an island without one carries no owner walk.
let catchEffectError: ((node: Owned, err: unknown) => boolean) | undefined

export function onEffectError(fn: (node: Owned, err: unknown) => boolean): void {
  catchEffectError = fn
}

function shouldRun(sub: SubNode): boolean {
  const f0 = sub.f
  if (f0 & F.DISPOSED)
    return false
  if (f0 & F.DIRTY)
    return true
  if (!(f0 & F.CHECK) && (!(f0 & F.UNOBSERVED) || (sub as ComputedNode<unknown>).w === writes))
    return false

  let stack: (SubNode | Link | number)[] | undefined
  let cur: SubNode = sub
  let l: Link | undefined = sub.d
  let w = writes

  while (true) {
    let dirty = false
    while (l) {
      const dep = l.d
      if (dep.f & F.COMPUTED) {
        const comp = dep as unknown as ComputedNode<unknown>
        const cf = comp.f
        if (!(cf & F.DISPOSED)) {
          if (cf & F.DIRTY) {
            comp.r()
          }
          else if ((cf & F.CHECK) || ((cf & F.UNOBSERVED) && comp.w !== writes)) {
            ;(stack ??= []).push(cur, l, w)
            cur = comp
            l = comp.d
            w = writes
            continue
          }
        }
      }
      if (dep.v !== l.v) {
        dirty = true
        break
      }
      l = l.nd
    }

    while (true) {
      if (cur.f & F.DISPOSED) {
        dirty = false
      }
      else if (dirty) {
        cur.f |= F.DIRTY
      }
      else {
        cur.f &= ~F.CHECK
        if (cur.f & F.UNOBSERVED)
          (cur as ComputedNode<unknown>).w = w
      }
      if (!stack || !stack.length)
        return dirty

      const child = cur as ComputedNode<unknown>
      if (dirty)
        child.r()

      w = stack.pop() as number
      l = stack.pop() as Link
      cur = stack.pop() as SubNode

      if (child.v !== l.v) {
        dirty = true
        continue
      }
      l = l.nd
      break
    }
  }
}

export interface SignalOptions<T> {
  equals?: ((prev: T, next: T) => boolean) | undefined
}

class SignalNode<T> implements DepNode, Signal<T> {
  v = 0
  s: Link | undefined
  st: Link | undefined
  le = -1
  f = 0
  declare u?: (() => void) | undefined
  _v: T
  _eq: ((prev: T, next: T) => boolean) | undefined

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
    if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(this)) {
      const prev = this._v
      recordSharedWrite(this, [], () => this.value = next, () => this.value = prev, next)
    }
    rec?.(this, this._v, next)
    this._v = next
    this.v++
    writes++
    if (this.s) {
      propagate(this, F.DIRTY)
      flush()
    }
  }

  peek(): T {
    return this._v
  }
}

class ComputedNode<T> implements DepNode, SubNode, ReadonlySignal<T> {
  v = 0
  s: Link | undefined
  st: Link | undefined
  le = -1
  f = F.COMPUTED | F.DIRTY | F.UNOBSERVED
  e = -1
  d: Link | undefined
  dt: Link | undefined
  c: Link | undefined
  po: Owned | undefined
  no: Owned | undefined
  o: Owner | undefined
  _f: () => T
  _eq: ((prev: T, next: T) => boolean) | undefined
  _v!: T
  _i = false
  w = -1
  pw = 0

  constructor(fn: () => T, owner: Owner | undefined, equals?: (prev: T, next: T) => boolean) {
    this._f = fn
    this._eq = equals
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
    const w = writes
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
      if (!this._i || !(this._eq ? this._eq(this._v, next) : Object.is(this._v, next))) {
        this._v = next
        this._i = true
        this.v++
      }
      this.w = w
      ok = true
    }
    finally {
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
    if (!(this.f & F.DISPOSED)) {
      const sub = currentSub
      if (shouldRun(this))
        this.r(!!sub && !(sub.f & (F.UNOBSERVED | F.DISPOSED)))
      if (!(this.f & F.DISPOSED)) {
        if (sub)
          linkSub(this, sub)
        if (!this.s && !(this.f & F.UNOBSERVED))
          unobserve(this)
      }
    }
    return this._v
  }

  peek(): T {
    if (!(this.f & F.DISPOSED) && shouldRun(this))
      this.r()
    return this._v
  }
}

// An effect is also the owner of what its run creates (effects, onCleanup), released before the next run.
class EffectNode implements SubNode, Owner {
  f = F.EFFECT | F.DIRTY
  e = -1
  d: Link | undefined
  dt: Link | undefined
  c: Link | undefined
  po: Owned | undefined
  no: Owned | undefined
  o: Owner | undefined
  fs: Owned | undefined
  cl: (() => void)[] | undefined
  _f: () => void | (() => void)

  constructor(fn: () => void | (() => void), owner: Owner | undefined) {
    this._f = fn
    if (owner)
      adopt(this, owner)
  }

  r(): void {
    if (this.f & F.DISPOSED)
      return
    this.f &= ~(F.DIRTY | F.CHECK)
    let errors: unknown[] | undefined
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
    const prevSub = currentSub
    const prevOwner = currentOwner
    this.f |= F.RUNNING
    this.e = ++globalEpoch
    this.c = this.d
    currentSub = this
    currentOwner = this
    try {
      const ret = (this._f)()
      if (typeof ret === 'function') {
        if (this.f & F.DISPOSED)
          ret()
        else
          ;(this.cl ??= []).unshift(ret)
      }
    }
    catch (err) {
      ;(errors ??= []).push(err)
    }
    finally {
      unlinkRemaining(this)
      this.f &= ~F.RUNNING
      currentSub = prevSub
      currentOwner = prevOwner
    }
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
  return currentOwner
}

export function isTracking(): boolean {
  return currentSub !== undefined
}

/** Internal: true when the active subscriber will attach to any source it reads (observed and not disposed). */
export function isObserving(): boolean {
  return !!currentSub && !(currentSub.f & (F.UNOBSERVED | F.DISPOSED))
}

/** Internal: total signal writes so far, used by selector() to detect un-flushed changes without importing computed. */
export function writeCount(): number {
  return writes
}

/** Internal: the undo sink of the running recordWrites(), for the store's own writes. */
export function writeRecorder(): ((undo: () => void) => void) | undefined {
  return rec
}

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

/** Internal: signal that runs `onUnsub` and bumps its version when its last subscriber detaches. */
export function watchedSignal<T>(initial: T, onUnsub: () => void): Signal<T> {
  const s = new SignalNode(initial)
  s.u = () => {
    s.v++
    writes++
    onUnsub()
  }
  return s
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

export function computed<T>(fn: () => T, options?: SignalOptions<T>): ReadonlySignal<T> {
  return new ComputedNode(fn, currentOwner, options?.equals)
}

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

// An effect skips the server render, as onMount does: a timer or request it starts would outlive the response. The client build defines PRUNELLE_BROWSER, which drops the check.
export function effect(fn: () => void | (() => void)): () => void {
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && inServerRender())
    return noop
  if (process.env.NODE_ENV !== 'production' && !currentOwner && currentSub && (currentSub.f & F.COMPUTED))
    console.warn('prunelle: effect() created while a computed runs has no owner and is never disposed. Create it in a component or an effect.')
  const node = new EffectNode(fn, currentOwner)
  batchDepth++
  let threw = true
  try {
    node.r()
    threw = false
  }
  finally {
    flushAfterBatch(threw)
  }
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
  if (((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && inServerRender()) || typeof document === 'undefined')
    return
  const owner = currentOwner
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
