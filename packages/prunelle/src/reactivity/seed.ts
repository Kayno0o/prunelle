// What the compiler wraps a module's `signal()` and `store()` in: the server gives it the id the page hands the browser, and the browser starts from the value the server rendered.

import type { Signal } from './index'
import { nameSeed } from './index'

declare const PRUNELLE_BROWSER: boolean | undefined

let seeds: Record<string, unknown> | undefined

// The browser's copy: what the islands of the page say the server's request wrote, the last island of the page winning.
function seedOf(id: string): unknown {
  seeds ??= Object.assign({}, ...Array.from(document.querySelectorAll('pru-island[s]'), el => JSON.parse(el.getAttribute('s')!)))
  return seeds![id]
}

export function seedSignal<T>(node: Signal<T>, id: string): Signal<T> {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    nameSeed(node, id)
  else if (seedOf(id) !== undefined)
    node.value = seedOf(id) as T
  return node
}

export function seedStore<T extends object>(node: T, id: string): T {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER)
    nameSeed(node, id)
  else if (seedOf(id) !== undefined) {
    const value = seedOf(id) as Record<string, unknown>
    for (const key in node)
      delete node[key]
    Object.assign(node, value)
    if (Array.isArray(node))
      node.length = (value as unknown as unknown[]).length
  }
  return node
}
