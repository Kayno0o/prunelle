// Internal dependency-graph links, flags, and ownership list primitives for the reactive kernel.

declare const PRUNELLE_COMPUTED: boolean | undefined
if (typeof PRUNELLE_COMPUTED === 'undefined')
  (globalThis as Record<string, unknown>).PRUNELLE_COMPUTED = true

export const enum F {
  CLEAN = 0,
  CHECK = 1,
  DIRTY = 2,
  RUNNING = 4,
  DISPOSED = 8,
  COMPUTED = 16,
  EFFECT = 32,
  QUEUED = 64,
  UNOBSERVED = 128,
  PENDING = 256,
  INIT = 512,
  KEPT = 1024,
  PARENT = 2048,
  ERROR = 4096,
}

export class CyclicError extends Error {}

export function throwCyclic(): never {
  throw new CyclicError('prunelle: cyclic computed')
}

export interface Link {
  d: DepNode
  s: SubNode
  v?: number // dep version at link time (used only when PRUNELLE_COMPUTED is enabled)
  e: number // sub run epoch
  pd: Link | undefined
  nd: Link | undefined
  ps: Link | undefined
  ns: Link | undefined
}

export interface DepNode {
  f: number // flags (0 on SignalNode, bitmask on ComputedNode) — slot 0 across all kernel nodes
  v: number // version
  s: Link | undefined // subs head
  st: Link | undefined // subs tail
  le: number // lastEpoch
  u?: (() => void) | undefined // called when the last subscriber detaches
}

// Anything an owner holds: a child owner, an effect or a computed.
export interface Owned {
  f: number // flags — slot 0
  o?: Owner | undefined // owner
  po?: Owned | undefined // prevOwned
  no?: Owned | undefined // nextOwned
}

export interface SubNode extends Owned {
  e: number // epoch
  d: Link | undefined // deps head
  dt: Link | undefined // deps tail
  c: Link | undefined // cursor
  r(): void // run
}

interface ComputedLike extends DepNode, SubNode {
  w: number
  pw: number
}

// Signal writes so far: exported live binding avoids cross-module call overhead on hot paths.
export let writes = 0
export const writeCount = (): number => writes
export const bumpWrites = (): void => { writes++ }

const propStack: Link[] = []
const srStack: Link[] = []

// Promotes direct observed subscribers of a computed that produced a new value from CHECK to DIRTY.
export function shallowPropagate(dep: DepNode): void {
  for (let l = dep.s; l; l = l.ns) {
    const sub = l.s
    const f = sub.f
    if ((f & (F.CHECK | F.DIRTY | F.DISPOSED)) === F.CHECK)
      sub.f = (f & ~F.CHECK) | F.DIRTY
  }
}

// Returns true when any newly queued effect owns children or cleanups, allowing flush() to stay single-pass otherwise.
export function propagate(dep: DepNode, q: SubNode[], propWave: number): boolean {
  let queuedParent = false
  let l = dep.s
  if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) {
    let mark = F.DIRTY
    while (l) {
      const sub = l.s
      const f = sub.f
      if (!(f & F.DISPOSED)) {
        const prev = f & (F.DIRTY | F.CHECK)
        if (mark === F.DIRTY ? prev !== F.DIRTY : prev === F.CLEAN)
          sub.f = (f & ~F.CHECK) | mark
        if (f & F.EFFECT) {
          if (!(f & F.QUEUED)) {
            sub.f |= F.QUEUED
            q.push(sub)
            if (f & F.PARENT)
              queuedParent = true
          }
        }
        else if (f & F.COMPUTED) {
          const comp = sub as unknown as ComputedLike
          if (prev === F.CLEAN || comp.pw !== propWave) {
            comp.pw = propWave
            const first = comp.s
            if (first) {
              if (mark === F.DIRTY && l.ns) {
                propStack.push(first)
              }
              else {
                if (l.ns) propStack.push(l.ns)
                mark = F.CHECK
                l = first
                continue
              }
            }
          }
        }
      }
      l = l.ns
      if (!l) {
        mark = F.CHECK
        l = propStack.pop()
      }
    }
  }
  else {
    while (l) {
      const sub = l.s
      const f = sub.f
      if (!(f & F.DISPOSED)) {
        if (!(f & F.QUEUED)) {
          sub.f = f | F.DIRTY | F.QUEUED
          q.push(sub)
          if (f & F.PARENT)
            queuedParent = true
        }
        else {
          sub.f = f | F.DIRTY
        }
      }
      l = l.ns
    }
  }
  return queuedParent
}

export function shouldRun(sub: SubNode): boolean {
  const f0 = sub.f
  if (f0 & F.DISPOSED)
    return false
  if (f0 & F.DIRTY)
    return true
  if (!(f0 & F.CHECK) && (!(f0 & F.UNOBSERVED) || (sub as unknown as ComputedLike).w === writes))
    return false

  const base = srStack.length
  const w = writes
  let cur: SubNode = sub
  let l: Link | undefined = sub.d
  let active: ComputedLike | undefined

  try {
    while (true) {
      let dirty = false
      while (l) {
        const dep = l.d
        if (dep.f & F.COMPUTED) {
          const comp = dep as unknown as ComputedLike
          const cf = comp.f
          if (!(cf & F.DISPOSED)) {
            if (cf & F.DIRTY) {
              if (cf & F.RUNNING)
                throwCyclic()
              active = comp
              comp.r()
              active = undefined
              if (cur.f & F.DISPOSED)
                break
            }
            else if ((cf & F.CHECK) || ((cf & F.UNOBSERVED) && comp.w !== writes)) {
              srStack.push(l)
              cur = comp
              l = comp.d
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
            (cur as unknown as ComputedLike).w = w
        }
        if (srStack.length === base)
          return dirty

        const child = cur as unknown as ComputedLike
        if (dirty) {
          if (child.f & F.RUNNING)
            throwCyclic()
          active = child
          child.r()
          active = undefined
        }

        l = srStack.pop()!
        cur = l.s
        if (cur.f & F.DISPOSED) {
          dirty = false
          continue
        }
        if (child.v !== l.v) {
          dirty = true
          continue
        }
        l = l.nd
        break
      }
    }
  }
  catch (err) {
    if (active) {
      if (active.c)
        unlinkRemaining(active)
      active.f = (active.f & ~F.RUNNING) | F.DIRTY
    }
    srStack.length = base
    throw err
  }
}

export interface IdScope {
  p: string
  n: number
}

export interface Owner extends Owned {
  fs?: Owned | undefined // first owned
  cl?: (() => void)[] | undefined // cleanups
  cx?: Map<symbol, unknown> | undefined // context values provided at this owner
  id?: IdScope | undefined // deterministic useId() scope
  eh?: ((error: unknown) => void) | undefined // error handler of a <Catch>
}

export interface Signal<T> {
  value: T
  peek(): T
}

export interface ReadonlySignal<T> {
  readonly value: T
  peek(): T
}

export function linkSub(dep: DepNode, sub: SubNode): void {
  if (sub.f & F.DISPOSED)
    return

  const e = sub.e
  if (dep.le === e)
    return

  // A nested computed or effect may have bumped dep.le past sub.e; scan links already added in this run to avoid duplicates.
  if (dep.le > e) {
    for (let l = sub.d; l && l !== sub.c; l = l.nd) {
      if (l.d === dep) {
        dep.le = e
        return
      }
    }
  }

  dep.le = e

  const cur = sub.c
  if (cur) {
    if (cur.d === dep) {
      cur.e = e
      if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED)
        cur.v = dep.v
      sub.c = cur.nd
      return
    }
    // Reuse an existing link reordered later in this subscriber's dep list without allocating or touching the source's sub list.
    if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) {
      for (let n = sub.dt, i = 0; n && n !== cur && i < 16; n = n.pd, i++) {
        if (n.d === dep) {
          const sp = n.pd!
          const sn = n.nd
          sp.nd = sn
          if (sn) sn.pd = sp
          else sub.dt = sp
          const prev = cur.pd
          n.pd = prev
          n.nd = cur
          cur.pd = n
          if (prev) prev.nd = n
          else sub.d = n
          n.e = e
          n.v = dep.v
          return
        }
      }
    }
  }

  const link: Link = (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED)
    ? { d: dep, s: sub, v: dep.v, e, pd: undefined, nd: undefined, ps: undefined, ns: undefined }
    : { d: dep, s: sub, e, pd: undefined, nd: undefined, ps: undefined, ns: undefined }
  if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) {
    if (!(sub.f & F.UNOBSERVED))
      addSub(link)
  }
  else {
    const depTail = dep.st
    link.ps = depTail
    if (depTail) {
      depTail.ns = link
      dep.st = link
    }
    else {
      dep.s = dep.st = link
    }
  }

  if (cur) {
    const prev = cur.pd
    link.pd = prev
    link.nd = cur
    cur.pd = link
    if (prev) prev.nd = link
    else sub.d = link
  }
  else {
    const tail = sub.dt
    link.pd = tail
    if (tail) tail.nd = link
    else sub.d = link
    sub.dt = link
  }
}

// Puts a link at the end of its source's subscriber list; a computed gaining its first subscriber follows its own sources again.
export function addSub(link: Link): void {
  if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) {
    let cur: Link | undefined = link
    let stack: Link[] | undefined
    while (cur) {
      const dep = cur.d
      const tail = dep.st
      cur.ps = tail
      cur.ns = undefined
      if (tail) {
        tail.ns = cur
        dep.st = cur
      }
      else {
        dep.s = dep.st = cur
        if (dep.f & F.UNOBSERVED) {
          const comp = dep as unknown as SubNode
          comp.f &= ~F.UNOBSERVED
          for (let l = comp.d; l; l = l.nd)
            (stack ??= []).push(l)
        }
      }
      cur = stack?.pop()
    }
  }
  else {
    const dep = link.d
    const tail = dep.st
    link.ps = tail
    link.ns = undefined
    if (tail) {
      tail.ns = link
      dep.st = link
    }
    else {
      dep.s = dep.st = link
    }
  }
}

export function unobserve(comp: SubNode): void {
  comp.f |= F.UNOBSERVED
  for (let l = comp.d; l; l = l.nd)
    removeSub(l)
}

// Takes a link out of its source's subscriber list; a computed losing its last subscriber lets go of its own sources.
export function removeSub(link: Link): void {
  if (typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) {
    let cur: Link | undefined = link
    let stack: Link[] | undefined
    while (cur) {
      const { d, ps, ns } = cur
      if (ps) ps.ns = ns
      else d.s = ns
      if (ns) ns.ps = ps
      else d.st = ps
      cur.ps = cur.ns = undefined
      if (!d.s) {
        if ((d.f & (F.COMPUTED | F.UNOBSERVED)) === F.COMPUTED) {
          const comp = d as unknown as SubNode
          comp.f |= F.UNOBSERVED
          for (let l = comp.d; l; l = l.nd)
            (stack ??= []).push(l)
        }
        else if (d.u) {
          d.u()
        }
      }
      cur = stack?.pop()
    }
  }
  else {
    const { d, ps, ns } = link
    if (ps) ps.ns = ns
    else d.s = ns
    if (ns) ns.ps = ps
    else d.st = ps
    link.ps = link.ns = undefined
    if (!d.s && d.u)
      d.u()
  }
}

function unlink(l: Link): void {
  const { s, pd, nd } = l
  if (s.c === l) s.c = nd
  if (pd) pd.nd = nd
  else s.d = nd
  if (nd) nd.pd = pd
  else s.dt = pd
  l.pd = l.nd = undefined
  if (!(typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) || !(s.f & F.UNOBSERVED))
    removeSub(l)
}

export function unlinkSubs(dep: DepNode): void {
  for (let l = dep.s, next: Link | undefined; l; l = next) {
    next = l.ns
    unlink(l)
  }
}

export function unlinkRemaining(sub: SubNode): void {
  let l = sub.c
  const e = sub.e
  sub.c = undefined
  while (l) {
    const next = l.nd
    if (l.e !== e)
      unlink(l)
    l = next
  }
}

export function unlinkAll(sub: SubNode): void {
  let l = sub.d
  sub.d = sub.dt = sub.c = undefined
  if ((typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) && (sub.f & F.UNOBSERVED))
    return
  while (l) {
    const next = l.nd
    removeSub(l)
    l = next
  }
}

// A node adopted by a disposed owner is born disposed; otherwise it joins the head of the owner's list.
export function adopt(node: Owned, owner: Owner): void {
  if (owner.f & F.DISPOSED) {
    node.f |= F.DISPOSED
    return
  }
  node.o = owner
  const first = owner.fs
  node.no = first
  if (first !== undefined)
    first.po = node
  owner.fs = node
  owner.f |= F.PARENT
}

export function unadopt(node: Owned): void {
  const owner = node.o
  if (owner === undefined)
    return
  const { po, no } = node
  if (po) po.no = no
  else if (owner.fs === node) owner.fs = no
  if (no) no.po = po
  node.o = node.po = node.no = undefined
}

export function throwErrors(errors: unknown[] | undefined): void {
  if (!errors || !errors.length)
    return
  if (errors.length === 1)
    throw errors[0]
  throw new AggregateError(errors, `prunelle: ${errors.length} errors`)
}

function detach(node: Owned, f: number): void {
  node.f = f | F.DISPOSED
  if (f & (F.COMPUTED | F.EFFECT))
    unlinkAll(node as unknown as SubNode)
  if ((typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) && (f & F.COMPUTED))
    unlinkSubs(node as unknown as DepNode)
}

// Disposes an owner, an effect or a computed: leaves its owner, drops its sources, releases what it owns, runs its cleanup.
export function disposeOwner(node: Owner): void {
  const f = node.f
  if (f & F.DISPOSED)
    return
  unadopt(node)
  detach(node, f)
  if ((!(typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) || !(f & F.COMPUTED)) && (f & F.PARENT))
    releaseOwned(node)
}

// Fast disposal for a loop Row owner: never adopted into parent.fs and never a computed/effect itself.
export function disposeRowOwner(owner: Owner): void {
  const f = owner.f
  if (f & F.DISPOSED)
    return
  owner.f = f | F.DISPOSED
  owner.o = undefined
  if (f & F.PARENT)
    releaseOwned(owner)
}

let runCleanup: (fn: () => void) => void = fn => fn()
export const setCleanupRunner = (fn: (cb: () => void) => void): void => { runCleanup = fn }

// Pops the head each time, so a cleanup that disposes a sibling cannot cut the walk short; every child and cleanup runs even if one throws.
export function releaseOwned(owner: Owner): void {
  if (!owner.fs && !owner.cl) {
    owner.f &= ~F.PARENT
    return
  }
  let errors: unknown[] | undefined
  let stack: Owner[] | undefined
  let cur: Owner = owner
  while (true) {
    const child = cur.fs
    if (child) {
      unadopt(child)
      const f = child.f
      if (f & F.DISPOSED)
        continue
      detach(child, f)
      if ((!(typeof PRUNELLE_COMPUTED === 'undefined' || PRUNELLE_COMPUTED) || !(f & F.COMPUTED)) && (f & F.PARENT)) {
        const co = child as Owner
        if (co.fs || co.cl) {
          ;(stack ??= []).push(cur)
          cur = co
        }
      }
      continue
    }
    const fns = cur.cl
    if (fns) {
      cur.cl = undefined
      for (let i = fns.length - 1; i >= 0; i--) {
        try {
          runCleanup(fns[i]!)
        }
        catch (err) {
          ;(errors ??= []).push(err)
        }
      }
    }
    cur.f &= ~F.PARENT
    if (!stack || !stack.length)
      break
    cur = stack.pop()!
  }

  throwErrors(errors)
}
