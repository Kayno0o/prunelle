// Universal component context (createContext / useContext) and hydration-safe useId().
// Browser-pure: zero Node imports. SSR wires its per-request AsyncLocalStorage bridge via registerServerContextBridge().

import type { PrunelleChild } from './jsx-runtime'
import type { IdScope, Owner } from './reactivity/index'
import { createOwner, getOwner, runWithOwner } from './reactivity/index'

export interface RegionProps {
  name: string
  /** The element tag, `div` by default. */
  as?: string
  children?: PrunelleChild
  [attribute: string]: unknown
}

export interface ConsentGateProps {
  /** Consent category required to render `children` (e.g. `'analytics'`, `'media'`). */
  category: string
  /** Rendered when consent for `category` has not been granted. */
  fallback?: PrunelleChild
  children?: PrunelleChild
}

/** The button and legend texts of `<ConsentBanner>` and `<ConsentPreferences>`, French when `lang` is `fr` and English otherwise. */
export interface ConsentTexts {
  accept?: string | undefined
  refuse?: string | undefined
  save?: string | undefined
  /** Legend of the checkbox list (default: `'Cookies by purpose'`). */
  legend?: string | undefined
}

export interface ConsentBannerProps extends ConsentTexts {
  /** Heading of the banner (default: `'Cookies'`). */
  title?: string | undefined
  /** What the cookies are for; by default a sentence listing each category's label. */
  children?: PrunelleChild
  /** The cookie or privacy policy page, linked under the text. */
  policyHref?: string | undefined
  /** Label of the `policyHref` link (default: `'Cookie policy'`). */
  policyLabel?: string | undefined
  /** Text of the disclosure holding the checkboxes (default: `'Choose'`). */
  choose?: string | undefined
}

export interface CookieTableProps {
  /** Caption of the table (default: `'Cookies this site sets'`, or its French when `lang` is `fr`). */
  caption?: string | undefined
}

export interface CatchProps {
  /** Rendered in place of `children` when they throw; a function gets the error and a `retry` that renders the children again (a no-op on the server). */
  fallback?: PrunelleChild | ((error: unknown, retry: () => void) => PrunelleChild)
  children?: PrunelleChild
}

export interface ServerContextBridge {
  region(props: RegionProps): PrunelleChild
  consentGate(props: ConsentGateProps): PrunelleChild
  consentBanner(props: ConsentBannerProps): PrunelleChild
  consentPreferences(props: ConsentTexts): PrunelleChild
  cookieTable(props: CookieTableProps): PrunelleChild
  getContext(key: symbol): { found: true, value: unknown } | undefined
  runWithContext<T>(key: symbol, value: unknown, fn: () => T): T
  nextId(): string | undefined
  requestLocale?(): string | undefined
  head(props: { children?: PrunelleChild }): PrunelleChild
  suspense(props: { fallback?: PrunelleChild, error?: PrunelleChild | ((error: unknown) => PrunelleChild), children?: PrunelleChild | Promise<PrunelleChild> }): PrunelleChild
  catch(props: CatchProps): PrunelleChild | Promise<PrunelleChild>
}

declare const PRUNELLE_BROWSER: boolean | undefined
declare const PRUNELLE_STANDALONE: boolean | undefined

let standaloneBridge: ServerContextBridge | undefined

function getServerBridge(): ServerContextBridge | undefined {
  if (typeof PRUNELLE_BROWSER !== 'undefined' && PRUNELLE_BROWSER)
    return undefined
  if (typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE)
    return standaloneBridge
  return (globalThis as { __pruServerContextBridge?: ServerContextBridge }).__pruServerContextBridge
}

/** Internal: registered by prunelle's SSR runtime on the server so `Head`, `Suspense`, `useContext`, and `useId` stay request-scoped without pulling `node:async_hooks` into client bundles. */
export function registerServerContextBridge(bridge: ServerContextBridge): void {
  if (typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE) {
    standaloneBridge = bridge
    return
  }
  ;(globalThis as { __pruServerContextBridge?: ServerContextBridge }).__pruServerContextBridge = bridge
}

/** Collects document `<head>` tags during SSR; no-op in the browser. */
export function Head(props: { children?: PrunelleChild }): PrunelleChild {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined)
      return bridge.head(props)
  }
  return null
}

/** Streaming SSR boundary: flushes `fallback` immediately and streams resolved async children. */
export function Suspense(props: { fallback?: PrunelleChild, error?: PrunelleChild | ((error: unknown) => PrunelleChild), children?: PrunelleChild | Promise<PrunelleChild> }): PrunelleChild {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined)
      return bridge.suspense(props)
  }
  return props.children instanceof Promise ? (props.fallback ?? null) : (props.children ?? null)
}

/** Renders `fallback` in place of `children` when they throw, on the server and in an island; the app's `onError` hook still gets the error. */
export function Catch(props: CatchProps): PrunelleChild | Promise<PrunelleChild> {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getOwner() === undefined ? getServerBridge() : undefined
    if (bridge !== undefined)
      return bridge.catch(props)
  }
  throw new Error('prunelle: Catch was called as a function in the browser: write it as <Catch fallback={...}>...</Catch>, which the compiler turns into the browser boundary.')
}

/** A part of the page that a link or form with `data-pru-target` swaps alone: a request for it renders only its children. Server-only, like `Head`. */
export function Region(props: RegionProps): PrunelleChild {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined)
      return bridge.region(props)
  }
  return null
}

/** Renders `children` on the server only when consent for `category` has been granted; otherwise renders `fallback`. Server-only, 0 KB browser JS. */
export function ConsentGate(props: ConsentGateProps): PrunelleChild {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined)
      return bridge.consentGate(props)
  }
  return props.fallback ?? null
}

/** Asks for consent until the visitor accepts, refuses or picks categories: a zero-JS form posting to the consent endpoint, with Accept and Refuse given the same weight. Server-only. */
export function ConsentBanner(props: ConsentBannerProps): PrunelleChild {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined)
      return bridge.consentBanner(props)
  }
  return null
}

/** The visitor's current choice per category, to change or withdraw it as easily as it was given: put it on the cookie policy page or behind a footer link. Server-only. */
export function ConsentPreferences(props: ConsentTexts): PrunelleChild {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined)
      return bridge.consentPreferences(props)
  }
  return null
}

/** Every cookie the site sets, with its purpose, its consent category and how long it lives: prunelle's, each plugin's, and the app's, read from its `cookies.set` calls at build time. Server-only, 0 KB browser JS. */
export function CookieTable(props: CookieTableProps): PrunelleChild {
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined)
      return bridge.cookieTable(props)
  }
  return null
}

export interface Context<T> {
  readonly id: symbol
  readonly defaultValue: T
  Provider: (props: { value: T, children?: PrunelleChild | (() => PrunelleChild) }) => PrunelleChild
}

function findOwnerContext(owner: Owner | undefined, key: symbol): { found: true, value: unknown } | undefined {
  for (let o = owner; o !== undefined; o = o.o) {
    if (o.cx !== undefined && o.cx.has(key))
      return { found: true, value: o.cx.get(key) }
  }
  return undefined
}

function findOwnerIdScope(owner: Owner | undefined): IdScope | undefined {
  for (let o = owner; o !== undefined; o = o.o) {
    if (o.id !== undefined)
      return o.id
  }
  return undefined
}

/** Run `fn` with `ctx` bound to `value` on both server (SSR) and browser (reactive owner tree). */
export function provideContext<T, R>(ctx: Context<T>, value: T, fn: () => R): R {
  const owner = getOwner()
  if (owner !== undefined) {
    const scope = createOwner(owner)
    ;(scope.cx ??= new Map()).set(ctx.id, value)
    return runWithOwner(scope, fn)
  }
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined)
      return bridge.runWithContext(ctx.id, value, fn)
  }
  return fn()
}

export function createContext<T>(defaultValue: T): Context<T> {
  const id = Symbol('prunelle.context')
  const ctx: Context<T> = {
    id,
    defaultValue,
    Provider(props) {
      return provideContext(ctx, props.value, () => {
        const c = props.children
        return typeof c === 'function' ? (c as () => PrunelleChild)() : c
      })
    },
  }
  return ctx
}

export function useContext<T>(ctx: Context<T>): T {
  const owner = getOwner()
  if (owner !== undefined) {
    const hit = findOwnerContext(owner, ctx.id)
    if (hit !== undefined)
      return hit.value as T
  }
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const bridge = getServerBridge()
    if (bridge !== undefined) {
      const hit = bridge.getContext(ctx.id)
      if (hit !== undefined)
        return hit.value as T
    }
  }
  return ctx.defaultValue
}

let fallbackIdSeq = 0

/** Generates a deterministic, hydration-safe unique ID scoped to the current island or SSR request. */
export function useId(prefix = 'k'): string {
  const scope = findOwnerIdScope(getOwner())
  if (scope !== undefined)
    return `${prefix}-${scope.p}${scope.n++}`
  if (typeof PRUNELLE_BROWSER === 'undefined' || !PRUNELLE_BROWSER) {
    const serverId = getServerBridge()?.nextId()
    if (serverId !== undefined)
      return `${prefix}-${serverId}`
  }
  return `${prefix}-g${fallbackIdSeq++}`
}
