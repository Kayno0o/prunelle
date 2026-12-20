// Reactive URL search-param primitives: SSR reads the active request URL without importing `server/`, client syncs with `history` and `popstate`/`pru:navigate`/`pru:region`.

import type { Signal } from './index'
import { getOwner, onCleanup, signal } from './index'
import { inServerRender } from './server-seed'

import { getStandaloneRequest } from './request-bridge'

declare const PRUNELLE_BROWSER: boolean | undefined
declare const PRUNELLE_STANDALONE: boolean | undefined

export type SearchParamValue = string | number | boolean | null | undefined

export interface PatchSearchParamsOptions {
  /** Whether to replace the current history entry (default `'replace'`) or push a new one (`'push'`). */
  mode?: 'replace' | 'push' | undefined
  /** Default values per key: any patched key matching its default is removed from the query string. */
  defaults?: Record<string, unknown> | undefined
}

export interface SearchParamOptions<T> {
  /** Whether writes replace the current history entry (default `'replace'`) or push a new one (`'push'`). */
  mode?: 'replace' | 'push' | undefined
  parse?: ((raw: string) => T) | undefined
  serialize?: ((value: T) => string) | undefined
}

interface SsrUrlBridge {
  ctx: { url: URL }
}

function activeServerUrl(): URL | undefined {
  if (typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE)
    return getStandaloneRequest()?.ctx.url
  return (globalThis as { __pruRequestScope?: { getStore(): SsrUrlBridge | undefined } }).__pruRequestScope?.getStore()?.ctx.url
}

function activeServerScope(): SsrUrlBridge | undefined {
  if (typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE)
    return getStandaloneRequest()
  return (globalThis as { __pruRequestScope?: { getStore(): SsrUrlBridge | undefined } }).__pruRequestScope?.getStore()
}

let listeners: Set<() => void> | undefined
let listening = false

function notifySearchListeners(): void {
  if (listeners === undefined)
    return
  for (const fn of listeners)
    fn()
}

function subscribeSearch(fn: () => void): void {
  listeners ??= new Set()
  listeners.add(fn)
  if (!listening && typeof window !== 'undefined') {
    listening = true
    window.addEventListener('popstate', notifySearchListeners)
    window.addEventListener('pru:navigate', notifySearchListeners)
    window.addEventListener('pru:region', notifySearchListeners)
  }
}

function unsubscribeSearch(fn: () => void): void {
  if (listeners === undefined)
    return
  listeners.delete(fn)
  if (listeners.size === 0 && listening && typeof window !== 'undefined') {
    listening = false
    window.removeEventListener('popstate', notifySearchListeners)
    window.removeEventListener('pru:navigate', notifySearchListeners)
    window.removeEventListener('pru:region', notifySearchListeners)
  }
}

function isDefaultValue(defaults: Record<string, unknown> | undefined, key: string, value: string | number | boolean): boolean {
  if (defaults === undefined || !Object.hasOwn(defaults, key))
    return false
  const def = defaults[key]
  return Object.is(def, value) || (def !== null && def !== undefined && String(def) === String(value))
}

/** Updates URL query params in place, omitting `null`, `undefined`, `''`, and configured `defaults`, then notifies active `searchParam` signals. */
export function patchSearchParams(patch: Record<string, SearchParamValue>, options?: PatchSearchParamsOptions): void {
  if (typeof location === 'undefined' || typeof history === 'undefined')
    return
  const url = new URL(location.href)
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined || value === '' || isDefaultValue(options?.defaults, key, value))
      url.searchParams.delete(key)
    else
      url.searchParams.set(key, String(value))
  }
  const next = `${url.pathname}${url.search}${url.hash}`
  const current = `${location.pathname}${location.search}${location.hash}`
  if (next !== current) {
    if (options?.mode === 'push')
      history.pushState(history.state, '', next)
    else
      history.replaceState(history.state, '', next)
  }
  notifySearchListeners()
}

function parseParamValue<T>(raw: string | null, initial: T, parse?: (raw: string) => T): T {
  if (raw === null)
    return initial
  if (parse !== undefined) {
    try {
      return parse(raw)
    }
    catch {
      return initial
    }
  }
  if (typeof initial === 'number') {
    if (raw.trim() === '')
      return initial
    const n = Number(raw)
    return Number.isFinite(n) ? (n as T) : initial
  }
  if (typeof initial === 'boolean') {
    if (raw === 'true' || raw === '1')
      return true as T
    if (raw === 'false' || raw === '0')
      return false as T
    return initial
  }
  return raw as T
}

/** A signal backed by URL query parameter `key`: reads the request URL during SSR, syncs with `location.search`, `patchSearchParams`, and `popstate` in the browser. */
export function searchParam<T = string>(
  key: string,
  initial: T,
  options?: SearchParamOptions<T>,
): Signal<T> {
  if ((typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) && (typeof document === 'undefined' || inServerRender())) {
    const overrides = new WeakMap<object, T>()
    let fallback = initial
    const readServer = (): T => {
      const scope = activeServerScope()
      if (scope === undefined)
        return fallback
      if (overrides.has(scope))
        return overrides.get(scope)!
      return parseParamValue(activeServerUrl()?.searchParams.get(key) ?? null, initial, options?.parse)
    }
    return {
      get value(): T { return readServer() },
      set value(next: T) {
        const scope = activeServerScope()
        if (scope !== undefined) overrides.set(scope, next)
        else fallback = next
      },
      peek(): T { return readServer() },
    }
  }
  const readBrowser = (): T => parseParamValue(new URLSearchParams(location.search).get(key), initial, options?.parse)
  const own = signal<T>(readBrowser())
  const sync = (): void => { own.value = readBrowser() }
  subscribeSearch(sync)
  if (getOwner() !== undefined)
    onCleanup(() => unsubscribeSearch(sync))
  return {
    get value(): T { return own.value },
    set value(next: T) {
      if (Object.is(own.peek(), next))
        return
      own.value = next
      const serialized = Object.is(next, initial)
        ? null
        : (options?.serialize !== undefined ? options.serialize(next) : String(next))
      patchSearchParams({ [key]: serialized === '' ? null : serialized }, { mode: options?.mode })
    },
    peek(): T { return own.peek() },
  }
}
