// Helpers an island reaches for: a prop it may overwrite, a value the browser keeps, and a listener or timer that lives as long as the island. Each waits for the browser (except `persisted.cookie`, which reads the request cookie during SSR).

import type { Signal, SignalOptions } from './index'
import { domEffect, getOwner, onCleanup, onMount, signal, untrack } from './index'
import { inServerRender } from './server-seed'

import { getStandaloneRequest } from './request-bridge'

declare const PRUNELLE_BROWSER: boolean | undefined
declare const PRUNELLE_STANDALONE: boolean | undefined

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
function storageArea(store: Store): Storage {
  return store === 'localStorage' ? localStorage : sessionStorage
}

function read(store: Store, key: string): unknown {
  try {
    const text = storageArea(store).getItem(key)
    return text === null ? undefined : JSON.parse(text)
  }
  catch { return undefined }
}

function write(store: Store, key: string, value: unknown): boolean {
  try {
    if (value === undefined) storageArea(store).removeItem(key)
    else storageArea(store).setItem(key, JSON.stringify(value))
    return true
  }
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

export interface CookieSignalOptions<T = unknown> {
  /** Lifetime in seconds (defaults to 1 year: `31536000`). Pass `null` for a session cookie. */
  maxAge?: number | null | undefined
  path?: string | undefined
  domain?: string | undefined
  sameSite?: 'strict' | 'lax' | 'none' | undefined
  secure?: boolean | undefined
  encode?: ((value: T) => string) | undefined
  decode?: ((raw: string) => T | undefined) | undefined
}

const DEFAULT_COOKIE_MAX_AGE = 31_536_000

interface SsrRequestBridge {
  ctx: { cookies: { get(name: string): string | undefined } }
}

function activeServerRequest(): SsrRequestBridge | undefined {
  if (typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE)
    return getStandaloneRequest()
  return (globalThis as { __pruRequestScope?: { getStore(): SsrRequestBridge | undefined } }).__pruRequestScope?.getStore()
}

function decodeCookieValue<T>(raw: string | undefined, initial: T, decode?: (raw: string) => T | undefined): T {
  if (raw === undefined)
    return initial
  if (decode !== undefined) {
    try {
      const decoded = decode(raw)
      return decoded === undefined ? initial : decoded
    }
    catch {
      return initial
    }
  }
  if (typeof initial === 'string')
    return raw as T
  try {
    const parsed: unknown = JSON.parse(raw)
    return initial == null || shape(parsed) === shape(initial) ? parsed as T : initial
  }
  catch {
    return initial
  }
}

function readDocumentCookie(name: string): string | undefined {
  const raw = document.cookie
  if (!raw)
    return undefined
  const parts = raw.split(';')
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    const eq = part.indexOf('=')
    if (eq <= 0 || part.slice(0, eq).trim() !== name)
      continue
    const val = part.slice(eq + 1).trim()
    try {
      return decodeURIComponent(val)
    }
    catch {
      return val
    }
  }
  return undefined
}

function writeDocumentCookie<T>(name: string, value: T, initial: T, options?: CookieSignalOptions<T>): void {
  const path = options?.path ?? '/'
  const sameSite = options?.sameSite ?? 'lax'
  const secure = options?.secure ?? (sameSite === 'none' || (typeof location !== 'undefined' && location.protocol === 'https:'))
  let attrs = `; Path=${path}; SameSite=${sameSite[0]!.toUpperCase()}${sameSite.slice(1)}`
  if (options?.domain !== undefined)
    attrs += `; Domain=${options.domain}`
  if (secure)
    attrs += '; Secure'
  if (value === undefined) {
    document.cookie = `${name}=; Max-Age=0${attrs}`
    return
  }
  const encoded = options?.encode !== undefined
    ? options.encode(value)
    : (typeof initial === 'string' && typeof value === 'string' ? value : JSON.stringify(value))
  const maxAge = options?.maxAge === undefined ? DEFAULT_COOKIE_MAX_AGE : options.maxAge
  const ageAttr = maxAge !== null ? `; Max-Age=${maxAge > 0 ? Math.ceil(maxAge) : Math.floor(maxAge)}` : ''
  document.cookie = `${name}=${encodeURIComponent(encoded)}${ageAttr}${attrs}`
}

let cookieListeners: Map<string, Set<() => void>> | undefined

function addCookieListener(name: string, fn: () => void): void {
  cookieListeners ??= new Map()
  let set = cookieListeners.get(name)
  if (set === undefined) {
    set = new Set()
    cookieListeners.set(name, set)
  }
  set.add(fn)
}

function removeCookieListener(name: string, fn: () => void): void {
  const set = cookieListeners?.get(name)
  if (set === undefined)
    return
  set.delete(fn)
  if (set.size === 0)
    cookieListeners!.delete(name)
}

function notifyCookieListeners(name: string, skip: () => void): void {
  const set = cookieListeners?.get(name)
  if (set === undefined)
    return
  for (const fn of set) {
    if (fn !== skip)
      fn()
  }
}

function keepCookie<T>(name: string, initial: T, options?: CookieSignalOptions<T>): Signal<T> {
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && (typeof document === 'undefined' || inServerRender())) {
    const overrides = new WeakMap<object, T>()
    let fallback = initial
    const readServer = (): T => {
      const scope = activeServerRequest()
      if (scope === undefined)
        return fallback
      if (overrides.has(scope))
        return overrides.get(scope)!
      return decodeCookieValue(scope.ctx.cookies.get(name), initial, options?.decode)
    }
    return {
      get value(): T { return readServer() },
      set value(next: T) {
        const scope = activeServerRequest()
        if (scope !== undefined) overrides.set(scope, next)
        else fallback = next
      },
      peek(): T { return readServer() },
    }
  }
  const readBrowser = (): T => decodeCookieValue(readDocumentCookie(name), initial, options?.decode)
  const own = signal<T>(readBrowser())
  const sync = (): void => { own.value = readBrowser() }
  addCookieListener(name, sync)
  if (getOwner() !== undefined)
    onCleanup(() => removeCookieListener(name, sync))
  return {
    get value(): T { return own.value },
    set value(next: T) {
      if (Object.is(own.peek(), next))
        return
      own.value = next
      writeDocumentCookie(name, next, initial, options)
      notifyCookieListeners(name, sync)
    },
    peek(): T { return own.peek() },
  }
}

/** A signal kept in `localStorage` (`.local`), `sessionStorage` (`.session`), or an SSR-readable cookie (`.cookie`). */
export const persisted = {
  local: <T>(key: string, initial: T): Signal<T> => keep('localStorage', key, initial),
  session: <T>(key: string, initial: T): Signal<T> => keep('sessionStorage', key, initial),
  cookie: <T>(name: string, initial: T, options?: CookieSignalOptions<T>): Signal<T> => keepCookie(name, initial, options),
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
