// Prunelle reactive kernel: push-pull doubly-linked-list dependency graph.
// Glitch-free lazy computed values, O(1) link/unlink, compact internal fields for tiny bundle size.

import type { DepNode, Link, Owned, Owner, ReadonlySignal, Signal, SubNode } from './graph'
import { adopt, bumpWrites, CyclicError, disposeOwner, F, linkSub, propagate, releaseOwned, setCleanupRunner, shallowPropagate, shouldRun, throwCyclic, throwErrors, unadopt, unlinkRemaining, unobserve, writes } from './graph'
import type { HmrHost } from './hmr'
import type { RequestSeeds } from './server-seed'
import { isSharedWrite, recordSharedWrite, renderOnServer as runServerRender, shareOutsideRender } from './server-seed'

export type { DepNode, IdScope, Link, Owned, Owner, ReadonlySignal, Signal, SubNode } from './graph'
export { adopt, bumpWrites, disposeOwner, disposeRowOwner, throwErrors, writeCount, writes } from './graph'
export type { RequestSeeds } from './server-seed'
export { forgetSharedWrite, isSharedWrite, nameSeed, recordSharedWrite, shareOutsideRender, sharedPath } from './server-seed'

declare const PRUNELLE_BROWSER: boolean | undefined
declare const PRUNELLE_COMPUTED: boolean | undefined
declare const PRUNELLE_RECORD_WRITES: boolean | undefined
declare const PRUNELLE_CATCH: boolean | undefined
declare const PRUNELLE_USER_EFFECT: boolean | undefined
declare const PRUNELLE_SIGNAL_EQUALS: boolean | undefined
if (typeof PRUNELLE_BROWSER === 'undefined') (globalThis as Record<string, unknown>).PRUNELLE_BROWSER = false
if (typeof PRUNELLE_COMPUTED === 'undefined') (globalThis as Record<string, unknown>).PRUNELLE_COMPUTED = true
if (typeof PRUNELLE_RECORD_WRITES === 'undefined') (globalThis as Record<string, unknown>).PRUNELLE_RECORD_WRITES = true
if (typeof PRUNELLE_CATCH === 'undefined') (globalThis as Record<string, unknown>).PRUNELLE_CATCH = true
if (typeof PRUNELLE_USER_EFFECT === 'undefined') (globalThis as Record<string, unknown>).PRUNELLE_USER_EFFECT = true
if (typeof PRUNELLE_SIGNAL_EQUALS === 'undefined') (globalThis as Record<string, unknown>).PRUNELLE_SIGNAL_EQUALS = true

// Local counter mirroring server-seed's render depth: short-circuits SignalNode.set and effects in 0.2 ns outside SSR while still folding to 0 B when PRUNELLE_BROWSER is true.
let ssrActive = 0

export function renderOnServer<T>(fn: () => T, seeds?: RequestSeeds, holder?: { seeds: RequestSeeds | undefined }): T {
  ssrActive++
  try { return runServerRender(fn, seeds, holder) }
  finally { ssrActive-- }
}

let currentSub: SubNode | undefined
let currentOwner: Owner | undefined
let globalEpoch = 0
let batchDepth = 0
let q: SubNode[] = []
let qNext: SubNode[] = []
let flushing = false
let hasQueuedParent = false
let rec: ((target: Signal<unknown> | (() => void), prev?: unknown, next?: unknown) => void) | undefined
let propWave = 0
let checkDeps: ((sub: SubNode) => boolean) | undefined
let catchEffectError: ((node: Owned, err: unknown) => boolean) | undefined

export const onEffectError = (fn: (node: Owned, err: unknown) => boolean): void => { catchEffectError = fn }

setCleanupRunner(fn => runWithOwner(undefined, fn))

export const reportEffectError = (node: Owned, err: unknown): boolean =>
  catchEffectError !== undefined && runWithOwner(undefined, () => catchEffectError!(node, err))

function failEffect(node: SubNode, err: unknown, errors: unknown[] | undefined, savedSub: SubNode | undefined, savedOwner: Owner | undefined): unknown[] | undefined {
  if (node.f & F.RUNNING) {
    if (node.c) unlinkRemaining(node)
    node.f &= ~F.RUNNING
  }
  currentSub = savedSub
  currentOwner = savedOwner
  if (!((typeof PRUNELLE_CATCH === 'undefined' || PRUNELLE_CATCH) && reportEffectError(node, err)))
    (errors ??= []).push(err)
  return errors
}

function runEffect(node: SubNode, errors: unknown[] | undefined, savedSub: SubNode | undefined, savedOwner: Owner | undefined): unknown[] | undefined {
  const f = node.f
  if (!(f & F.DISPOSED)) {
    try {
      if ((f & F.DIRTY) || ((typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) && checkDeps && checkDeps(node)))
        node.r()
    }
    catch (err) { errors = failEffect(node, err, errors, savedSub, savedOwner) }
  }
  return errors
}

// A child effect can sit ahead of its parent in the queue; the parent runs first, since its run may dispose the child.
function runParentFirst(sub: SubNode, errors: unknown[] | undefined, savedSub: SubNode | undefined, savedOwner: Owner | undefined): unknown[] | undefined {
  sub.f &= ~(F.PENDING | F.QUEUED)
  for (let o = sub.o; o; o = o.o) {
    if (o.f & (F.PENDING | F.QUEUED)) {
      errors = runParentFirst(o as unknown as SubNode, errors, savedSub, savedOwner)
      break
    }
  }
  return runEffect(sub, errors, savedSub, savedOwner)
}

// One effect throwing must not strand the rest of the queue: every node still runs, then a lone error is rethrown as is and several as one AggregateError.
function flush(): void {
  if (flushing || batchDepth > 0 || !q.length) return
  flushing = true
  const savedSub = currentSub; const savedOwner = currentOwner
  let errors: unknown[] | undefined
  try {
    let rounds = 0
    while (q.length) {
      if (++rounds > 1000) { (errors ??= []).push(new Error('prunelle: reactive cycle')); break }
      const hadParent = hasQueuedParent
      hasQueuedParent = false
      if (q.length === 1) {
        const node = q.pop()!
        if (node.f & F.QUEUED) { node.f &= ~F.QUEUED; errors = runEffect(node, errors, savedSub, savedOwner) }
        continue
      }
      const round = q; q = qNext; qNext = round
      const len = round.length
      if (hadParent) {
        for (let i = 0; i < len; i++) {
          const n = round[i]!
          if (n.f & F.QUEUED) n.f = (n.f & ~F.QUEUED) | F.PENDING
        }
        for (let i = 0; i < len; i++) {
          const n = round[i]!
          if (n.f & F.PENDING) errors = runParentFirst(n, errors, savedSub, savedOwner)
        }
      }
      else {
        let i = 0
        while (i < len) {
          try {
            for (; i < len; i++) {
              const node = round[i]!
              const f = node.f
              if (!(f & F.QUEUED)) continue
              if (q.length) { errors = runParentFirst(node, errors, savedSub, savedOwner); continue }
              node.f = f & ~F.QUEUED
              if (!(f & F.DISPOSED) && ((typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) ? ((f & F.DIRTY) || (checkDeps && checkDeps(node))) : (f & F.DIRTY)))
                node.r()
            }
          }
          catch (err) { errors = failEffect(round[i++]!, err, errors, savedSub, savedOwner) }
        }
      }
      round.length = 0
    }
  }
  finally {
    flushing = false; hasQueuedParent = false
    for (let i = 0; i < q.length; i++) q[i]!.f &= ~(F.QUEUED | F.PENDING)
    q.length = 0
    for (let i = 0; i < qNext.length; i++) qNext[i]!.f &= ~(F.QUEUED | F.PENDING)
    qNext.length = 0
    if ((typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) && errors) propWave++
  }
  if (errors) throwErrors(errors)
}

function dispatchDep(dep: DepNode): void {
  const head = dep.s
  if (!head) return
  if (head === dep.st && (head.s.f & (F.EFFECT | F.DISPOSED | F.QUEUED)) === F.EFFECT) {
    const sub = head.s
    sub.f |= F.DIRTY | F.QUEUED
    if (sub.f & F.PARENT) hasQueuedParent = true
    q.push(sub)
  }
  else if (propagate(dep, q, (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) ? propWave : 0)) {
    hasQueuedParent = true
  }
  if (batchDepth === 0)
    flush()
}

export interface SignalOptions<T> {
  equals?: ((prev: T, next: T) => boolean) | undefined
}

export class SignalNode<T> implements DepNode, Signal<T> {
  f = 0; declare v: number; s: Link | undefined; st: Link | undefined; le = -1
  _v: T
  declare _eq: ((prev: T, next: T) => boolean) | undefined

  constructor(initial: T) {
    this._v = initial
    if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED)
      this.v = 0
  }

  get value(): T {
    if (currentSub) linkSub(this, currentSub)
    return this._v
  }

  set value(next: T) {
    if ((typeof PRUNELLE_SIGNAL_EQUALS === 'undefined' || PRUNELLE_SIGNAL_EQUALS) && this._eq ? this._eq(this._v, next) : Object.is(this._v, next))
      return
    if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && ssrActive > 0 && isSharedWrite(this)) {
      const prev = this._v
      recordSharedWrite(this, [], () => this.value = next, () => this.value = prev, next)
    }
    if ((typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) && rec)
      rec(this, this._v, next)
    this._v = next
    if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED)
      this.v++
    bumpWrites()
    if (this.s) dispatchDep(this)
  }

  peek(): T { return this._v }
}

class ComputedNode<T> implements DepNode, SubNode, ReadonlySignal<T> {
  f = F.COMPUTED | F.DIRTY | F.UNOBSERVED; v = 0; s: Link | undefined; st: Link | undefined; le = -1
  _v!: T
  _err: unknown = undefined
  _eq: ((prev: T, next: T) => boolean) | undefined
  o: Owner | undefined; po: Owned | undefined; no: Owned | undefined
  e = -1; d: Link | undefined; dt: Link | undefined; c: Link | undefined
  _f: () => T
  w = -1; pw = 0

  constructor(fn: () => T, owner: Owner | undefined, equals?: (prev: T, next: T) => boolean) {
    if (typeof PRUNELLE_SIGNAL_EQUALS === 'undefined' || PRUNELLE_SIGNAL_EQUALS) this._eq = equals
    this._f = fn
    checkDeps = shouldRun
    if (owner) adopt(this, owner)
  }

  r(observe?: boolean): void {
    const f = this.f
    if (f & F.DISPOSED) return
    if (f & F.RUNNING) throwCyclic()
    const prevSub = currentSub; const prevOwner = currentOwner
    const direct = observe && !this.d
    const w = (f & F.UNOBSERVED) && !direct ? writes : -1
    this.f = (direct ? (f & ~(F.UNOBSERVED | F.DIRTY | F.CHECK)) : (f & ~(F.DIRTY | F.CHECK))) | F.RUNNING
    this.e = ++globalEpoch; this.c = this.d
    currentSub = this; currentOwner = undefined
    try {
      const next = (this._f)()
      if (!(this.f & F.INIT) || !((typeof PRUNELLE_SIGNAL_EQUALS === 'undefined' || PRUNELLE_SIGNAL_EQUALS) && this._eq ? this._eq(this._v, next) : Object.is(this._v, next))) {
        this._v = next; this._err = undefined; this.f = (this.f & ~F.ERROR) | F.INIT; this.v++
        if (this.s) shallowPropagate(this)
      }
    }
    catch (err) {
      if (err instanceof CyclicError) {
        if (this.c) unlinkRemaining(this)
        this.f = (this.f & ~F.RUNNING) | F.DIRTY
        if (direct && !this.s) unobserve(this)
        currentSub = prevSub; currentOwner = prevOwner
        throw err
      }
      this._err = err
      this.f = (this.f & ~F.INIT) | F.ERROR
      this.v++
      if (this.s) shallowPropagate(this)
    }
    if (w !== -1) this.w = w
    if (this.c) unlinkRemaining(this)
    this.f &= ~F.RUNNING; currentSub = prevSub; currentOwner = prevOwner
  }

  _pull(f: number, observe: boolean): void {
    if ((f & F.DIRTY) || (((f & F.CHECK) || ((f & F.UNOBSERVED) && this.w !== writes)) && shouldRun(this)))
      this.r(observe)
  }

  get value(): T {
    const f = this.f
    const sub = currentSub
    if ((f & (F.DIRTY | F.CHECK | F.UNOBSERVED | F.DISPOSED | F.ERROR | F.RUNNING)) === 0) {
      if (sub) {
        const cur = sub.c; const e = sub.e
        if (cur && cur.d === this && this.le < e) {
          this.le = cur.e = e; cur.v = this.v; sub.c = cur.nd
        }
        else { linkSub(this, sub) }
      }
      return this._v
    }
    if (f & F.RUNNING) throwCyclic()
    if (f & F.DISPOSED) return this._v
    this._pull(f, !!sub && !(sub.f & (F.UNOBSERVED | F.DISPOSED)))
    if (!(this.f & F.DISPOSED)) {
      if (sub) linkSub(this, sub)
      if (!this.s && !(this.f & F.UNOBSERVED)) unobserve(this)
    }
    if (this.f & F.ERROR) throw this._err
    return this._v
  }

  peek(): T {
    const f = this.f
    if (f & F.RUNNING) throwCyclic()
    if (f & F.DISPOSED) return this._v
    if (f & (F.DIRTY | F.CHECK | F.UNOBSERVED)) this._pull(f, false)
    if (this.f & F.ERROR) throw this._err
    return this._v
  }
}

function attachCleanup(node: Owner, ret: unknown): void {
  if (node.f & F.DISPOSED) { runWithOwner(undefined, ret as () => void); return }
  ;(node.cl ??= []).unshift(ret as () => void)
  node.f |= F.PARENT
}

// An effect is also the owner of what its run creates (effects, onCleanup), released before the next run.
class EffectNode implements SubNode, Owner {
  f = F.EFFECT; o: Owner | undefined; po: Owned | undefined; no: Owned | undefined
  e = -1; d: Link | undefined; dt: Link | undefined; c: Link | undefined
  declare fs: Owned | undefined; declare cl: (() => void)[] | undefined
  _f: () => void | (() => void)

  constructor(fn: () => void | (() => void), owner: Owner | undefined) {
    this._f = fn
    if (owner) adopt(this, owner)
  }

  r(): void {
    const f = this.f
    if (f & F.DISPOSED) return
    this.f = f & ~(F.DIRTY | F.CHECK)
    let errors: unknown[] | undefined
    if (f & F.PARENT) {
      try { releaseOwned(this) }
      catch (err) { errors = [err] }
      if (this.f & F.DISPOSED) { throwErrors(errors); return }
    }
    this.f |= F.RUNNING
    const prevSub = currentSub; const prevOwner = currentOwner
    this.e = ++globalEpoch; this.c = this.d; currentSub = this; currentOwner = this
    let ret: unknown
    if (errors) {
      try { ret = (this._f)() }
      catch (err) { errors.push(err) }
    }
    else {
      ret = (this._f)()
    }
    if (this.c) unlinkRemaining(this)
    this.f &= ~F.RUNNING; currentSub = prevSub; currentOwner = prevOwner
    if ((typeof PRUNELLE_USER_EFFECT === 'undefined' || PRUNELLE_USER_EFFECT) && typeof ret === 'function')
      attachCleanup(this, ret)
    if (errors) throwErrors(errors)
  }
}

export function createOwner(parent: Owner | undefined = currentOwner): Owner {
  const owner: Owner = { f: 0, o: undefined, po: undefined, no: undefined, fs: undefined, cl: undefined }
  if (parent) adopt(owner, parent)
  return owner
}

export function setOwner(owner: Owner | undefined): Owner | undefined {
  const prev = currentOwner; currentOwner = owner; return prev
}

export function runWithOwner<T>(owner: Owner | undefined, fn: () => T): T {
  const prevOwner = currentOwner; const prevSub = currentSub
  currentOwner = owner; currentSub = undefined
  try { return fn() }
  finally { currentOwner = prevOwner; currentSub = prevSub }
}

export function runInOwner<A, B, R>(owner: Owner | undefined, fn: (a: A, b: B) => R, a: A, b: B): R {
  const prevOwner = currentOwner; const prevSub = currentSub
  currentOwner = owner; currentSub = undefined
  try { return fn(a, b) }
  finally { currentOwner = prevOwner; currentSub = prevSub }
}

// Like runWithOwner, but the running computation still tracks what fn reads.
export function runOwned<T>(owner: Owner, fn: () => T): T {
  const prev = currentOwner; currentOwner = owner
  try { return fn() }
  finally { currentOwner = prev }
}

export function getOwner(): Owner | undefined {
  const owner = currentOwner
  if (owner) owner.f |= F.KEPT
  return owner
}
export const isTracking = (): boolean => !!currentSub
export const isObserving = (): boolean => !!currentSub && !((typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) ? (currentSub.f & (F.UNOBSERVED | F.DISPOSED)) : (currentSub.f & F.DISPOSED))
export const isBatching = (): boolean => batchDepth > 0
export const beginBatch = (): void => { batchDepth++ }
export const endBatch = (threw: boolean): void => flushAfterBatch(threw)
export const pauseTracking = (): SubNode | undefined => { const prev = currentSub; currentSub = undefined; return prev }
export const resumeTracking = (prev: SubNode | undefined): void => { currentSub = prev }
export const trackDep = (dep: DepNode): void => { if (currentSub) linkSub(dep, currentSub) }
export const notifyDep = (dep: DepNode): void => { dep.v++; bumpWrites(); if (dep.s) dispatchDep(dep) }
export const writeRecorder = (): ((undo: () => void) => void) | undefined =>
  rec && (typeof PRUNELLE_RECORD_WRITES === 'undefined' || PRUNELLE_RECORD_WRITES) ? rec : undefined

/** Internal: runs `fn` in a batch and pushes onto `undos` what restores each signal and store write it made, in order. */
export function recordWrites<T>(fn: () => T, undos: (() => void)[]): T {
  const outer = rec
  rec = (target, prev, next) => undos.push(typeof target === 'function' ? target : () => { if (Object.is(target.peek(), next)) target.value = prev })
  try { return batch(fn) }
  finally { rec = outer }
}

export function root<T>(fn: (dispose: () => void) => T): T {
  const owner = createOwner(undefined)
  return runWithOwner(owner, () => fn(() => disposeOwner(owner)))
}

export function signal<T>(initial: T, options?: SignalOptions<T>): Signal<T> {
  const s = new SignalNode(initial)
  if ((typeof PRUNELLE_SIGNAL_EQUALS === 'undefined' || PRUNELLE_SIGNAL_EQUALS) && options?.equals !== undefined)
    s._eq = options.equals
  if (process.env.NODE_ENV !== 'production') (globalThis as HmrHost).__pruHmr?.note(s as Signal<unknown>)
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && ssrActive === 0) shareOutsideRender(s)
  return s
}

export const computed = <T>(fn: () => T, options?: SignalOptions<T>): ReadonlySignal<T> => new ComputedNode(fn, currentOwner, options?.equals)

function noop(): void {}

function flushAfterBatch(threw: boolean): void {
  if (--batchDepth !== 0 || !q.length) return
  if (!threw) { flush(); return }
  try { flush() }
  catch (flushErr) { console.error(flushErr) }
}

function runEffectNode(node: EffectNode): void {
  const prevSub = currentSub; const prevOwner = currentOwner
  const nested = batchDepth > 0
  if (!nested) batchDepth++
  let threw = true
  try { node.r(); threw = false }
  catch (err) {
    if (node.f & F.RUNNING) {
      if (node.c) unlinkRemaining(node)
      node.f &= ~F.RUNNING
    }
    currentSub = prevSub; currentOwner = prevOwner
    disposeOwner(node)
    throw err
  }
  finally {
    if (!nested) {
      try { flushAfterBatch(threw) }
      catch (err) { disposeOwner(node); throw err }
    }
  }
}

// Internal void effect for compiled DOM bindings and helpers: runs fresh node directly when user `effect()` is absent, else shares `runEffectNode` to avoid duplicating the runner in apps that ship both.
export function domEffect(fn: () => void): void {
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && ssrActive > 0) return
  const parent = currentOwner
  if (parent && (parent.f & F.DISPOSED)) return
  const node = new EffectNode(fn, parent)
  if (typeof PRUNELLE_USER_EFFECT === 'undefined' || PRUNELLE_USER_EFFECT) {
    runEffectNode(node)
  }
  else {
    const prevSub = currentSub
    const nested = batchDepth > 0
    if (!nested) batchDepth++
    node.f = F.EFFECT | F.RUNNING
    node.e = ++globalEpoch
    currentSub = node
    currentOwner = node
    try {
      fn()
    }
    catch (err) {
      node.f &= ~F.RUNNING
      currentSub = prevSub
      currentOwner = parent
      disposeOwner(node)
      if (!nested) flushAfterBatch(true)
      throw err
    }
    node.f &= ~F.RUNNING
    currentSub = prevSub
    currentOwner = parent
    if (!nested) flushAfterBatch(false)
  }
  if (!node.d && !(node.f & (F.PARENT | F.KEPT))) unadopt(node)
}

// An effect skips the server render, as onMount does: a timer or request it starts would outlive the response. The client build defines PRUNELLE_BROWSER, which drops the check.
export function effect(fn: () => void | (() => void)): () => void {
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && ssrActive > 0) return noop
  if (process.env.NODE_ENV !== 'production' && !currentOwner && currentSub && (currentSub.f & F.COMPUTED))
    console.warn('prunelle: effect() created while a computed runs has no owner and is never disposed. Create it in a component or an effect.')
  const node = new EffectNode(fn, currentOwner)
  runEffectNode(node)
  return () => disposeOwner(node)
}

export function batch<T>(fn: () => T): T {
  batchDepth++
  let threw = true
  try { const result = fn(); threw = false; return result }
  finally { flushAfterBatch(threw) }
}

export function untrack<T>(fn: () => T): T {
  const prev = currentSub; currentSub = undefined
  try { return fn() }
  finally { currentSub = prev }
}

export function onCleanup(fn: () => void): void {
  if (!currentOwner) {
    if (process.env.NODE_ENV !== 'production')
      console.warn('prunelle: onCleanup() called outside a component or effect never runs.')
    return
  }
  if (currentOwner.f & F.DISPOSED) { runWithOwner(undefined, fn); return }
  ;(currentOwner.cl ??= []).push(fn)
  currentOwner.f |= F.PARENT
}

// A render creates its nodes and inserts them in the same task, so a microtask later they are in the document.
export function onMount(fn: () => void | (() => void)): void {
  if (((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && ssrActive > 0) || typeof document === 'undefined')
    return
  const owner = getOwner()
  queueMicrotask(() => {
    if (owner !== undefined && (owner.f & F.DISPOSED)) return
    const run = (): void => {
      const cleanup = fn()
      if (typeof cleanup === 'function') onCleanup(cleanup)
    }
    if ((typeof PRUNELLE_CATCH === 'undefined' || PRUNELLE_CATCH) && owner !== undefined) {
      try {
        runWithOwner(owner, run)
      }
      catch (err) {
        if (!reportEffectError({ f: 0, o: owner, po: undefined, no: undefined }, err))
          throw err
      }
    }
    else {
      runWithOwner(owner, run)
    }
  })
}
