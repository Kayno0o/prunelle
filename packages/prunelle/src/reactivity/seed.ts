// What the compiler wraps a module's `signal()` and `store()` in: the server gives it the id the page hands the browser, and the browser starts from what the server rendered.

import type { Signal } from './index'
import { batch, nameSeed } from './index'

declare const PRUNELLE_BROWSER: boolean | undefined
declare const PRUNELLE_STANDALONE: boolean | undefined

type Entry = [id: string, path: string[], value?: unknown, deleted?: 1]

const RESEED_KEY = Symbol.for('pru.reseed')
const registry = new Map<string, (entry: Entry) => void>()
const applied = new WeakMap<Element, Set<string>>()

let initialCache: Map<string, [Element, Entry][]> | undefined
let initialDoc: ParentNode | undefined

function markApplied(el: Element, id: string): void {
  let set = applied.get(el)
  if (set === undefined) {
    set = new Set()
    applied.set(el, set)
  }
  set.add(id)
}

function collectIslands(root: ParentNode): [Element, Entry[]][] {
  const out: [Element, Entry[]][] = []
  const els = Array.from(root.querySelectorAll('pru-island[s]'))
  if ('matches' in root && typeof (root as Element).matches === 'function' && (root as Element).matches('pru-island[s]'))
    els.unshift(root as Element)
  for (const el of els) {
    const raw = el.getAttribute('s')
    if (raw)
      out.push([el, JSON.parse(raw) as Entry[]])
  }
  return out
}

// Parse `pru-island[s]` once per initial synchronous batch on the same document.
function initialEntriesFor(id: string): [Element, Entry][] | undefined {
  const doc = typeof document !== 'undefined' ? document : undefined
  if (!doc)
    return undefined
  if (!initialCache || initialDoc !== doc) {
    const map = new Map<string, [Element, Entry][]>()
    for (const [el, entries] of collectIslands(doc)) {
      for (const entry of entries) {
        let list = map.get(entry[0])
        if (list === undefined) {
          list = []
          map.set(entry[0], list)
        }
        list.push([el, entry])
      }
    }
    initialCache = map
    initialDoc = doc
    queueMicrotask(() => {
      if (initialCache === map)
        initialCache = undefined
    })
  }
  return initialCache.get(id)
}

function register(id: string, apply: (entry: Entry) => void): void {
  if (typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE)
    return
  ;(globalThis as unknown as Record<symbol, unknown>)[RESEED_KEY] = reseed
  registry.set(id, apply)
  const items = initialEntriesFor(id)
  if (items) {
    let ranEls: Set<Element> | undefined
    for (const [el, entry] of items) {
      if (applied.get(el)?.has(id))
        continue
      apply(entry)
      ;(ranEls ??= new Set()).add(el)
    }
    if (ranEls !== undefined) {
      for (const el of ranEls)
        markApplied(el, id)
    }
  }
}

function applyStoreEntry(node: object, [, path, value, deleted]: Entry): void {
  const at = path.slice(0, -1).reduce<unknown>((o, k) => typeof o === 'object' && o !== null && Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined, node)
  const last = path.at(-1)
  if (typeof at === 'object' && at !== null && last !== undefined && last !== '__proto__') {
    if (deleted)
      delete (at as Record<string, unknown>)[last]
    else
      (at as Record<string, unknown>)[last] = value
  }
}

export function reseed(root?: ParentNode): void {
  initialCache = undefined
  const target = root ?? (typeof document !== 'undefined' ? document : undefined)
  if (!target)
    return
  const islands = collectIslands(target)
  if (islands.length === 0)
    return
  batch(() => {
    for (const [el, entries] of islands) {
      const seen = applied.get(el)
      let ran: Set<string> | undefined
      for (const entry of entries) {
        const id = entry[0]
        if (seen?.has(id))
          continue
        const apply = registry.get(id)
        if (apply !== undefined) {
          apply(entry)
          ;(ran ??= new Set()).add(id)
        }
      }
      if (ran !== undefined) {
        for (const id of ran)
          markApplied(el, id)
      }
    }
  })
}

export function seedSignal<T>(node: Signal<T>, id: string, label?: string): Signal<T> {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    nameSeed(node, id, label)
  else
    register(id, e => { node.value = e[2] as T })
  return node
}

// Each written key is set where it was, so what the browser's store holds that the server's copy had changed since (state `load()` made) stays. The walk takes own keys only and never sets `__proto__`, so no path the page carries reaches a prototype (#375).
export function seedStore<T extends object>(node: T, id: string, label?: string): T {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    nameSeed(node, id, label)
  else
    register(id, e => applyStoreEntry(node, e))
  return node
}
