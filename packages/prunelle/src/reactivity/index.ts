// Prunelle reactive kernel: push-pull doubly-linked-list dependency graph.
// Glitch-free lazy computed values, O(1) link/unlink, compact internal fields for tiny bundle size.

import type { DepNode, Link, Owned, Owner, ReadonlySignal, Signal, SubNode } from './graph'
import { adopt, linkSub, throwErrors, unadopt, unlinkAll, unlinkRemaining, unlinkSubs, unobserve } from './graph'
import { hmrInitial, hmrNote } from './hmr'

export type { IdScope, Owner, ReadonlySignal, Signal } from './graph'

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
// Set while recordWrites() runs: each signal write hands it the signal and the value it replaced, a store write the undo itself.
let rec: ((target: Signal<unknown> | (() => void), prev?: unknown) => void) | undefined
// Bumped after a flush that threw so observed computeds still left DIRTY/CHECK re-propagate downstream on recovery.
let propWave = 0

// A child effect can sit ahead of its parent in the queue; the parent runs first, since its run may dispose the child.
function runParentFirst(sub: SubNode, errors: unknown[]): void {
  sub.f &= ~(F.PENDING | F.QUEUED)
  for (let o = sub.o; o; o = o.o) {
    if (o.f & (F.PENDING | F.QUEUED)) {
      runParentFirst(o as unknown as SubNode, errors)
      break
    }
  }
  if (!(sub.f & F.DISPOSED)) {
    try {
      if (shouldRun(sub))
        sub.r()
    }
    catch (err) {
      if (!catchEffectError?.(sub, err))
        errors.push(err)
    }
  }
}

function enqueue(sub: SubNode): void {
  if (sub.f & (F.QUEUED | F.DISPOSED))
    return
  sub.f |= F.QUEUED
  q.push(sub)
}

function propagate(dep: DepNode, flag: number): void {
  for (let l = dep.s; l; l = l.ns) {
    const sub = l.s
    const f = sub.f
    if (f & F.DISPOSED)
      continue
    const prev = f & (F.DIRTY | F.CHECK)
    if (prev < flag)
      sub.f = (f & ~(F.DIRTY | F.CHECK)) | flag
    if (f & F.EFFECT) {
      enqueue(sub)
    }
    else if (f & F.COMPUTED) {
      const comp = sub as ComputedNode<unknown>
      if (prev === F.CLEAN || comp.pw !== propWave) {
        comp.pw = propWave
        propagate(comp, F.CHECK)
      }
    }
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
  const f = sub.f
  if (f & F.DISPOSED)
    return false
  if (f & F.DIRTY)
    return true
  if (!(f & F.CHECK) && (!(f & F.UNOBSERVED) || (sub as ComputedNode<unknown>).w === writes))
    return false
  const w = writes
  for (let l = sub.d; l; l = l.nd) {
    const dep = l.d
    if (dep.f & F.COMPUTED) {
      const comp = dep as unknown as ComputedNode<unknown>
      if (shouldRun(comp))
        comp.r()
    }
    if (dep.v !== l.v) {
      sub.f |= F.DIRTY
      return true
    }
  }
  sub.f &= ~F.CHECK
  if (f & F.UNOBSERVED)
    (sub as ComputedNode<unknown>).w = w
  return false
}

class SignalNode<T> implements DepNode, Signal<T> {
  v = 0
  s: Link | undefined
  st: Link | undefined
  le = -1
  f = 0
  declare u?: (() => void) | undefined
  _v: T

  constructor(initial: T) {
    this._v = initial
  }

  get value(): T {
    if (currentSub)
      linkSub(this, currentSub)
    return this._v
  }

  set value(next: T) {
    if (Object.is(this._v, next))
      return
    const prev = this._v
    if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && isSharedWrite(this))
      recordSharedWrite(this, () => this.value = next, () => this.value = prev, () => next)
    rec?.(this, this._v)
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
  _v!: T
  _i = false
  w = -1
  pw = 0

  constructor(fn: () => T, owner: Owner | undefined) {
    this._f = fn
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
      if (!this._i || !Object.is(this._v, next)) {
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

// Disposes an owner, an effect or a computed: leaves its owner, drops its sources, releases what it owns, runs its cleanup.
export function disposeOwner(node: Owner): void {
  const f = node.f
  if (f & F.DISPOSED)
    return
  node.f |= F.DISPOSED
  unadopt(node)
  if (f & (F.COMPUTED | F.EFFECT))
    unlinkAll(node as unknown as SubNode)
  if (f & F.COMPUTED)
    unlinkSubs(node as unknown as DepNode)
  else
    releaseOwned(node)
}

// Pops the head each time, so a cleanup that disposes a sibling cannot cut the walk short; every child and cleanup runs even if one throws.
function releaseOwned(owner: Owner): void {
  let errors: unknown[] | undefined
  let node: Owned | undefined
  while ((node = owner.fs)) {
    unadopt(node)
    try {
      disposeOwner(node as Owner)
    }
    catch (err) {
      ;(errors ??= []).push(err)
    }
  }

  const fns = owner.cl
  if (fns) {
    owner.cl = undefined
    for (let i = fns.length - 1; i >= 0; i--) {
      try {
        fns[i]!()
      }
      catch (err) {
        ;(errors ??= []).push(err)
      }
    }
  }

  throwErrors(errors)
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
  rec = (target, prev) => undos.push(typeof target === 'function' ? target : () => target.value = prev)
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

export function signal<T>(initial: T): Signal<T> {
  const s = new SignalNode(process.env.NODE_ENV !== 'production' ? hmrInitial(initial) : initial)
  if (process.env.NODE_ENV !== 'production')
    hmrNote(s as Signal<unknown>)
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    shareOutsideRender(s)
  return s
}

export function computed<T>(fn: () => T): ReadonlySignal<T> {
  return new ComputedNode(fn, currentOwner)
}

declare const PRUNELLE_BROWSER: boolean | undefined

let serverRenders = 0
let replaying = false

/** Internal, server only: what the islands of one request wrote to state every request shares, in order, so each island renders with its predecessors' writes. */
export interface RequestSeeds {
  ops: SharedWrite[]
  /** What the island that rendered last wrote, by id, for the browser. */
  out: Record<string, unknown> | undefined
}

interface SharedWrite {
  id: string
  redo: () => void
  undo: () => void
  read: () => unknown
}

function replay(ops: readonly SharedWrite[], from: number, to: number, step: 'redo' | 'undo'): void {
  replaying = true
  try {
    if (step === 'redo') {
      for (let i = from; i < to; i++)
        ops[i]![step]()
    }
    else {
      for (let i = to - 1; i >= from; i--)
        ops[i]![step]()
    }
  }
  finally {
    replaying = false
  }
}

/**
 * Internal: runs an island's server render, during which `effect` and `onMount` do nothing.
 * The writes the request's earlier islands made to module state are applied first and the ones this render makes are undone after it, so the next request sees the module's own value.
 */
export function renderOnServer<T>(fn: () => T, seeds?: RequestSeeds): T {
  if (serverRenders++ > 0) {
    try {
      return fn()
    }
    finally {
      serverRenders--
    }
  }
  const mine = seeds ?? { ops: [], out: undefined }
  const start = mine.ops.length
  mine.out = undefined
  replay(mine.ops, 0, start, 'redo')
  seedsInUse = mine
  let ok = false
  try {
    const result = fn()
    ok = true
    return result
  }
  finally {
    serverRenders--
    seedsInUse = undefined
    const end = mine.ops.length
    if (ok && end > start) {
      const out: Record<string, unknown> = {}
      for (let i = start; i < end; i++)
        out[mine.ops[i]!.id] = mine.ops[i]!.read()
      mine.out = out
    }
    replay(mine.ops, 0, end, 'undo')
    if (!ok)
      mine.ops.length = start
  }
}

let seedsInUse: RequestSeeds | undefined
// The ids of the module signals and store roots the compiler named, which the browser seeds by.
const seedIds = new WeakMap<object, string>()

/** Internal, server only: gives a module-level signal or store the id the browser seeds it by. */
export function nameSeed(node: object, id: string): void {
  seedIds.set(node, id)
}

// On the server, the signals and store objects made outside an island's render: at a module's top level, where every request of the process reads the same one.
const shared = new WeakSet<object>()
// A store object inside a shared store, to the root it hangs from.
const roots = new WeakMap<object, object>()

/** Internal, server only: marks `node` as shared by every request when it is made outside an island's render, or sits in a store object that is. */
export function shareOutsideRender(node: object, parent?: object): void {
  if (serverRenders === 0)
    shared.add(node)
  else if (parent !== undefined && shared.has(parent)) {
    shared.add(node)
    roots.set(node, roots.get(parent) ?? parent)
  }
}

/** Internal, server only: the root store object `node` hangs from. */
export function sharedRoot(node: object): object {
  return roots.get(node) ?? node
}

/** Internal, server only: true when an island renders on the server and `node` is state every request shares. */
export function isSharedWrite(node: object): boolean {
  return serverRenders > 0 && !replaying && shared.has(node)
}

/**
 * Internal, server only: an island's write to state every request shares stays in this request, as the writes undone after the render, and reaches the browser by the id of `owner`.
 * `owner` is the signal or the store's root proxy.
 */
export function recordSharedWrite(owner: object, redo: () => void, undo: () => void, read: () => unknown): void {
  const id = seedIds.get(owner)
  if (id === undefined || seedsInUse === undefined)
    throw new Error('prunelle: an island wrote a signal or store made outside its own render, and prunelle cannot hand its value to the browser, while it rendered on the server, where the next visitor could see the value. Make it with `const cart = signal(0)` or `store({ … })` at a module\'s top level (not in load() or another function that runs per request), write it in onMount() or an event handler, or make the signal inside the component.')
  seedsInUse.ops.push({ id, redo, undo, read })
}

function noop(): void {}

// An effect skips the server render, as onMount does: a timer or request it starts would outlive the response. The client build defines PRUNELLE_BROWSER, which drops the check.
export function effect(fn: () => void | (() => void)): () => void {
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && serverRenders > 0)
    return noop
  if (process.env.NODE_ENV !== 'production' && !currentOwner && currentSub && (currentSub.f & F.COMPUTED))
    console.warn('prunelle: effect() created while a computed runs has no owner and is never disposed. Create it in a component or an effect.')
  const node = new EffectNode(fn, currentOwner)
  node.r()
  return () => disposeOwner(node)
}

// An error thrown by fn wins over one thrown by the effects it triggered, which is logged instead.
export function batch<T>(fn: () => T): T {
  batchDepth++
  let result: T
  try {
    result = fn()
  }
  catch (err) {
    if (--batchDepth === 0) {
      try {
        flush()
      }
      catch (flushErr) {
        console.error(flushErr)
      }
    }
    throw err
  }
  if (--batchDepth === 0)
    flush()
  return result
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
  if (((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && serverRenders > 0) || typeof document === 'undefined')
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
