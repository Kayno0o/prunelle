// Dev only: what `prunelle dev` needs to swap an island's code in an open page and keep its state. The island chunks `prunelle dev` builds import this module, which puts its hooks on the page; no other module imports it, so a production build holds none of it.

import type { Signal } from './graph'

/** A signal or store an island made while it rendered, and what its declaration was. */
export interface HmrSignal { k: string, s?: Signal<unknown>, st?: () => unknown }

/** What the reactivity and DOM runtimes call, once an island chunk has put it on the page. */
export interface HmrHooks {
  /** Lists a signal made now, and gives it the value the previous render's signal in the same place ended with, when both were declared alike. */
  note: (s: Signal<unknown>) => void
  /** Lists a store made now, and reconciles it with the previous render's store snapshot when both were declared alike. */
  noteStore?: <T extends object>(s: T, snap: (v: T) => T, apply: (target: T, next: T) => T) => void
  /** `render`, listing the signals made while it runs (the ones made later, from an effect or a handler, are not listed). */
  wrap: <T>(render: () => T) => () => T
  /** Ties the signals the render that just ran made to the function that disposes it, so the next render can start from them. */
  keep: (dispose: () => void) => () => void
  /** Runs `mount`, a render of the island whose disposer was `previous`, with that island's signals handed on. */
  restore: <T>(previous: () => void, mount: () => T) => T
}

export interface HmrHost { __pruHmr?: HmrHooks }

interface Recording { prev: readonly HmrSignal[] | undefined, made: HmrSignal[] }

let recording: Recording | undefined
// What the next render starts from: set by `restore`, taken by the render that follows.
let restoreFrom: readonly HmrSignal[] | undefined
let lastMade: HmrSignal[] = []

let unique = 0
const kept = new WeakMap<() => void, HmrSignal[]>()

// A declaration reads the same when its initial value serializes the same; a value that cannot be serialized never reads the same.
function declarationOf(initial: unknown): string {
  try {
    return `${typeof initial}:${JSON.stringify(initial)}`
  }
  catch {
    return `?${unique++}`
  }
}

const host = globalThis as HmrHost

// A swapped island's chunk carries its own copy of this module and replaces the hooks with its own, so what a render kept stays in a map shared through the page.
export const hooks: HmrHooks = {
  note(s) {
    if (recording === undefined)
      return
    const k = declarationOf(s.peek())
    const before = recording.prev?.[recording.made.length]
    if (before !== undefined && before.k === k && before.s !== undefined)
      (s as unknown as { _v: unknown })._v = before.s.peek()
    recording.made.push({ k, s })
  },
  noteStore(s, snap, apply) {
    if (recording === undefined)
      return
    const k = `store:${declarationOf(snap(s))}`
    const before = recording.prev?.[recording.made.length]
    if (before !== undefined && before.k === k && before.st !== undefined)
      apply(s, before.st() as typeof s)
    recording.made.push({ k, st: () => snap(s) })
  },
  wrap(render) {
    return () => {
      const outer = recording
      const made: HmrSignal[] = []
      recording = { prev: restoreFrom, made }
      restoreFrom = undefined
      try {
        return render()
      }
      finally {
        recording = outer
        lastMade = made
      }
    }
  },
  keep(dispose) {
    keptOnPage().set(dispose, lastMade)
    return dispose
  },
  restore(previous, mount) {
    restoreFrom = keptOnPage().get(previous)
    try {
      return mount()
    }
    finally {
      restoreFrom = undefined
    }
  },
}

function keptOnPage(): WeakMap<() => void, HmrSignal[]> {
  const page = globalThis as { __pruHmrKept?: WeakMap<() => void, HmrSignal[]> }
  return page.__pruHmrKept ??= kept
}

host.__pruHmr = hooks
