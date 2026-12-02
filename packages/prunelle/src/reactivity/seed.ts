// What the compiler wraps a module's `signal()` and `store()` in: the server gives it the id the page hands the browser, and the browser starts from what the server rendered.

import type { Signal } from './index'
import { nameSeed } from './index'

declare const PRUNELLE_BROWSER: boolean | undefined

type Entry = [id: string, path: string[], value?: unknown, deleted?: 1]

// What the islands of the page say the server wrote to `id`, in page order: read when the module first runs, so a page a navigation brought in has its own.
function entriesOf(id: string): Entry[] {
  return Array.from(document.querySelectorAll('pru-island[s]')).flatMap(el => (JSON.parse(el.getAttribute('s')!) as Entry[]).filter(e => e[0] === id))
}

export function seedSignal<T>(node: Signal<T>, id: string, label?: string): Signal<T> {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    nameSeed(node, id, label)
  else
    entriesOf(id).forEach(e => node.value = e[2] as T)
  return node
}

// Each written key is set where it was, so what the browser's store holds that the server's copy had changed since (state `load()` made) stays. The walk takes own keys only and never sets `__proto__`, so no path the page carries reaches a prototype (#375).
export function seedStore<T extends object>(node: T, id: string, label?: string): T {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    nameSeed(node, id, label)
  else {
    for (const [, path, value, deleted] of entriesOf(id)) {
      const at = path.slice(0, -1).reduce<unknown>((o, k) => typeof o === 'object' && o !== null && Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined, node)
      if (typeof at === 'object' && at !== null && path.at(-1) !== '__proto__') {
        if (deleted)
          delete (at as Record<string, unknown>)[path.at(-1)!]
        else
          (at as Record<string, unknown>)[path.at(-1)!] = value
      }
    }
  }
  return node
}
