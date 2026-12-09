// Helpers an island reaches for: a prop it may overwrite, a value the browser keeps, and a listener or timer that lives as long as the island. Each waits for the browser, so the server render never touches `window`.

import type { Signal, SignalOptions } from './index'
import { domEffect, onMount, signal, untrack } from './index'

/** A signal that starts as `source()`, may be written by the island, and takes `source()` again whenever what it reads changes. */
export function linked<T>(source: () => T, options?: SignalOptions<T>): Signal<T> {
  const own = signal(untrack(source), options)
  domEffect(() => { own.value = source() })
  return own
}

type Store = 'localStorage' | 'sessionStorage'

// An array and null are told apart from an object: a stored value of another shape than the initial one is not ours.
const shape = (value: unknown): string => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value

// Storage that refuses (private mode, quota) or text that no longer parses leaves the initial value, as if nothing was stored.
function read(store: Store, key: string): unknown {
  try {
    const text = globalThis[store].getItem(key)
    return text === null ? undefined : JSON.parse(text)
  }
  catch { return undefined }
}

function write(store: Store, key: string, value: unknown): boolean {
  try { globalThis[store].setItem(key, JSON.stringify(value)); return true }
  catch { return false }
}

function keep<T>(store: Store, key: string, initial: T): Signal<T> {
  const kept = signal(initial)
  onMount(() => {
    const stored = read(store, key)
    if (stored !== undefined && (initial == null || shape(stored) === shape(initial))) kept.value = stored as T
    let first = true
    domEffect(() => {
      const value = kept.value
      const untouched = first && Object.is(value, initial)
      first = false
      if (!untouched) write(store, key, value)
    })
  })
  return kept
}

/** A signal kept in `localStorage` (`.local`) or `sessionStorage` (`.session`) as JSON: the server render and the hydration use `initial`, the stored value applies once the island mounts. */
export const persisted = {
  local: <T>(key: string, initial: T): Signal<T> => keep('localStorage', key, initial),
  session: <T>(key: string, initial: T): Signal<T> => keep('sessionStorage', key, initial),
}

/** Adds an event listener once the island mounts and removes it when the island goes. A target that only exists in the browser is passed as a function: `listen(() => window, 'resize', fn)`. */
export function listen<K extends keyof WindowEventMap>(target: () => Window, type: K, handler: (event: WindowEventMap[K]) => void, options?: AddEventListenerOptions): void
export function listen<K extends keyof DocumentEventMap>(target: () => Document, type: K, handler: (event: DocumentEventMap[K]) => void, options?: AddEventListenerOptions): void
export function listen(target: EventTarget | (() => EventTarget), type: string, handler: (event: Event) => void, options?: AddEventListenerOptions): void
export function listen(target: EventTarget | (() => EventTarget), type: string, handler: (event: never) => void, options?: AddEventListenerOptions): void {
  onMount(() => {
    const el = typeof target === 'function' ? target() : target
    el.addEventListener(type, handler as EventListener, options)
    return () => el.removeEventListener(type, handler as EventListener, options)
  })
}

/** Runs `fn` every `ms` milliseconds once the island mounts, until the island goes. */
export function every(ms: number, fn: () => void): void {
  onMount(() => {
    const id = setInterval(fn, ms)
    return () => clearInterval(id)
  })
}
