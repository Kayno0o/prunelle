// Per-request SSR context for <Head> metadata, streaming <Suspense>, rendered island tracking,
// universal createContext/useContext, and deterministic hydration-safe useId().

import type { CatchProps, ConsentBannerProps, ConsentGateProps, ConsentTexts, CookieTableProps } from '../context'
import type { Html, PrunelleChild } from '../jsx-runtime'
import type { RequestSeeds } from '../reactivity/index'
import type { RequestConsent } from '../server/consent'
import type { FieldConstraint } from '../server/form-schema'
import { AsyncLocalStorage } from 'node:async_hooks'
import { registerServerContextBridge } from '../context'
import { getAppContext } from '../plugins/context'
import { COOKIE_INVENTORY } from '../server/cookie-inventory'
import { currentRequest } from '../server/request-scope'
import { renderConsentBanner, renderConsentPreferences } from './consent-banner'
import { renderCookieTable } from './cookie-table'
import { callerComponentName, collectHead } from './head'
import { raw, ssrChild } from './index'
import { Region } from './region'

export interface SettledChunk {
  html: string
  error?: unknown
}

export interface PendingChunk {
  id: number
  // Settles to the boundary's HTML, or to its error template and the error: it never rejects.
  settled: Promise<SettledChunk>
  renderError: (error: unknown) => string
  /** Marks this chunk as timed out / aborted so late resolution skips rendering into the RenderContext. */
  discard?: () => void
}

export interface RenderContext {
  headParts: string[]
  headKeys: Set<string> | undefined
  title: string | undefined
  pending: PendingChunk[]
  nextId: number
  islandDepth: number
  islandSeq: number
  idPrefix: string
  /** Starts every `useId` and island prefix of a region answer, so its ids differ from the page's and from the other answers' already in the document. */
  idScope: string
  idSeq: number
  contexts: Map<symbol, unknown>
  /** While an island renders, the contexts provided outside it, which the browser never sees. */
  outerContexts: Map<symbol, unknown> | undefined
  /** The island rendering, as its tag. */
  island: string | undefined
  /** What the request's islands wrote to module state, which each island's server render starts from. */
  seeds: RequestSeeds | undefined
  /** Maps island chunk URL -> eager (true if hydrate is undefined/'load'). */
  renderedIslands: Map<string, boolean>
  /** True on fast-static routes whose island preload chunks were already precomputed into the document shell. */
  skipIslandMap: boolean
  hasIslands: boolean
  /** True once an island's props hold a tagged value (a Date, Map, Set…), whose page preloads the revivers. */
  revives: boolean
  htmlAttrs: Record<string, string>
  /** The region a request asked for alone (`x-pru-region`). */
  region: string | undefined
  /** The requested region's HTML, once the page rendered it. */
  regionHtml: string | undefined
  /** The requested region's own attributes as its tag renders them (` class="a"`), sent so a swap keeps the element as the new page has it. */
  regionAttrs: string
  regionNames: Set<string>
  /** The regions around the requested one: rendered through, their own HTML dropped. */
  regionAncestors: ReadonlySet<string>
  /** True while the requested region's children render: regions inside it render in full. */
  inTarget: boolean
  /** Compiler-emitted inline `<style>` contents rendered during this request, for CSP hashing. */
  inlineStyles: string[] | undefined
  /** True once HTTP headers (and CSP) have been flushed for a streamed response. */
  headersFlushed: boolean
  /** True once `<head>` has been collected for the document shell (subsequent `<Head>` calls in `<Suspense>` are dropped). */
  headFlushed: boolean
  /** True once the post-flush inline `<style>` warning has been emitted for this request. */
  warnedStreamStyle: boolean
  /** True once the post-flush `<Head>` warning has been emitted for this request. */
  warnedStreamHead: boolean
  /** True once the stream/region finished, timed out, was aborted, or was discarded (e.g. HEAD). */
  aborted: boolean
  /** Request consent state used by `<ConsentGate>`, `<ConsentBanner>` and `<ConsentPreferences>`. */
  consent: RequestConsent | undefined
  /** Reports an error a `<Catch>` rendered its fallback for, to the app's error hook. */
  onCaught: ((error: unknown) => void) | undefined
  /** Actions referenced via `useAction(fn).action` during this request, keyed by action URL. */
  formActions: Map<string, unknown> | undefined
}

interface RenderScope {
  owner: RenderContext
  contexts: ReadonlyMap<symbol, unknown>
  outerContexts: ReadonlyMap<symbol, unknown> | undefined
  island: string | undefined
  inTarget: boolean
  inSuspense?: boolean
  formFields: ReadonlyMap<string, FieldConstraint> | undefined
}

interface RenderFastState {
  syncCtx: RenderContext | undefined
  alsDepth: number
  scopeDepth: number
  pendingSuspense: number
}
declare const PRUNELLE_STANDALONE: boolean | undefined
declare const PRUNELLE_SERVER_COOKIE_TABLE: boolean | undefined
declare const PRUNELLE_SERVER_CONSENT: boolean | undefined

const renderGlobals = globalThis as {
  __pruRenderStorage?: AsyncLocalStorage<RenderContext>
  __pruScopeStorage?: AsyncLocalStorage<RenderScope>
  __pruRenderFastState?: RenderFastState
}
const renderStorage: AsyncLocalStorage<RenderContext> = typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE
  ? new AsyncLocalStorage<RenderContext>()
  : (renderGlobals.__pruRenderStorage ??= new AsyncLocalStorage<RenderContext>())
const scopeStorage: AsyncLocalStorage<RenderScope> = typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE
  ? new AsyncLocalStorage<RenderScope>()
  : (renderGlobals.__pruScopeStorage ??= new AsyncLocalStorage<RenderScope>())
const renderFast: RenderFastState = typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE
  ? { syncCtx: undefined, alsDepth: 0, scopeDepth: 0, pendingSuspense: 0 }
  : (renderGlobals.__pruRenderFastState ??= { syncCtx: undefined, alsDepth: 0, scopeDepth: 0, pendingSuspense: 0 })
let fallbackFormAction: { url: string, action: unknown } | undefined
let fallbackFormFields: ReadonlyMap<string, FieldConstraint> | undefined

/** Records the action URL read by `useAction()` during SSR so `<form action={form.action}>` gets its hidden CSRF field. */
export function registerFormAction(url: string, action: unknown): void {
  if (url === '')
    return
  const ctx = currentRenderContext()
  if (ctx !== undefined)
    (ctx.formActions ??= new Map()).set(url, action)
  else
    fallbackFormAction = { url, action }
}

if (typeof PRUNELLE_STANDALONE === 'undefined' || !PRUNELLE_STANDALONE) {
  ;(globalThis as { __pruAct?: (url: string, action: unknown) => void }).__pruAct = registerFormAction
}

function currentScope(ctx: RenderContext): RenderScope | undefined {
  if (renderFast.scopeDepth === 0 && renderFast.pendingSuspense === 0)
    return undefined
  const scope = scopeStorage.getStore()
  return scope !== undefined && scope.owner === ctx ? scope : undefined
}

function runScope<T>(scope: RenderScope, fn: () => T): T {
  renderFast.scopeDepth++
  let out: T
  try {
    out = scopeStorage.run(scope, fn)
  }
  catch (err) {
    renderFast.scopeDepth--
    throw err
  }
  if (out instanceof Promise)
    return out.finally(() => { renderFast.scopeDepth-- }) as T
  renderFast.scopeDepth--
  return out
}

function activeScope(ctx: RenderContext): RenderScope {
  return currentScope(ctx) ?? {
    owner: ctx,
    contexts: ctx.contexts,
    outerContexts: ctx.outerContexts,
    island: ctx.island,
    inTarget: ctx.inTarget,
    formFields: undefined,
  }
}

const EMPTY_SET: ReadonlySet<string> = new Set()
// Kept unfrozen so Bun AOT sees one array/object shape across empty and populated contexts; callers replace the field instead of mutating these sentinels.
const EMPTY_STRINGS: string[] = []
const EMPTY_PENDING: PendingChunk[] = []
const EMPTY_CONTEXTS: Map<symbol, unknown> = new Map()
const EMPTY_ISLANDS: Map<string, boolean> = new Map()
const EMPTY_HTML_ATTRS: Record<string, string> = {}

class RenderContextImpl implements RenderContext {
  headParts: string[] = EMPTY_STRINGS
  headKeys: Set<string> | undefined = undefined
  title: string | undefined = undefined
  pending: PendingChunk[] = EMPTY_PENDING
  nextId = 0
  islandDepth = 0
  islandSeq = 0
  idPrefix: string
  idScope: string
  idSeq = 0
  contexts: Map<symbol, unknown> = EMPTY_CONTEXTS
  outerContexts: Map<symbol, unknown> | undefined = undefined
  island: string | undefined = undefined
  seeds: RequestSeeds | undefined = undefined
  renderedIslands: Map<string, boolean> = EMPTY_ISLANDS
  skipIslandMap: boolean
  hasIslands = false
  revives = false
  htmlAttrs: Record<string, string> = EMPTY_HTML_ATTRS
  region: string | undefined
  regionHtml: string | undefined = undefined
  regionAttrs = ''
  #regionNames: Set<string> | undefined = undefined
  regionAncestors: ReadonlySet<string>
  inTarget = false
  inlineStyles: string[] | undefined = undefined
  headersFlushed = false
  headFlushed = false
  warnedStreamStyle = false
  warnedStreamHead = false
  aborted = false
  consent: RequestConsent | undefined
  onCaught: ((error: unknown) => void) | undefined
  formActions: Map<string, unknown> | undefined = undefined

  constructor(
    region: string | undefined,
    ancestors: ReadonlySet<string>,
    consent: RequestConsent | undefined,
    onCaught: ((error: unknown) => void) | undefined,
    skipIslandMap: boolean,
  ) {
    // A region answer is swapped or appended into a document that already holds ids from its own render, so it gets a scope of its own.
    const idScope = region === undefined ? '' : `r${Math.random().toString(36).slice(2, 8)}-`
    this.pending = EMPTY_PENDING
    this.idPrefix = idScope
    this.idScope = idScope
    this.region = region
    this.regionAncestors = ancestors
    this.consent = consent
    this.onCaught = onCaught
    this.skipIslandMap = skipIslandMap
  }

  get regionNames(): Set<string> {
    return this.#regionNames ??= new Set()
  }

  set regionNames(value: Set<string>) {
    this.#regionNames = value
  }

  hasRenderedRegions(): boolean {
    return this.#regionNames !== undefined && this.#regionNames.size > 0
  }

  reset(onCaught: ((error: unknown) => void) | undefined, skipIslandMap: boolean): void {
    this.islandDepth = 0
    this.islandSeq = 0
    this.idPrefix = ''
    this.idScope = ''
    this.idSeq = 0
    this.hasIslands = false
    this.revives = false
    this.skipIslandMap = skipIslandMap
    this.onCaught = onCaught
    this.inlineStyles = undefined
    this.seeds = undefined
    this.formActions = undefined
    this.#regionNames = undefined
    this.headParts = EMPTY_STRINGS
    this.headKeys = undefined
    this.title = undefined
    this.pending = EMPTY_PENDING
    this.renderedIslands = EMPTY_ISLANDS
    this.htmlAttrs = EMPTY_HTML_ATTRS
    this.nextId = 0
    this.aborted = false
    this.headersFlushed = false
    this.headFlushed = false
    this.warnedStreamStyle = false
    this.warnedStreamHead = false
  }
}

/** True when `<Region>` actually rendered during this request, without materializing an empty `Set`. */
export function hasRenderedRegions(ctx: RenderContext): boolean {
  const probe = ctx as RenderContext & { hasRenderedRegions?: () => boolean }
  return typeof probe.hasRenderedRegions === 'function' ? probe.hasRenderedRegions() : ctx.regionNames.size > 0
}

/** Returns a mutable per-request island map, replacing the shared empty sentinel on first write. */
export function ensureRenderedIslands(ctx: RenderContext): Map<string, boolean> {
  if (ctx.renderedIslands.size === 0)
    ctx.renderedIslands = new Map()
  return ctx.renderedIslands
}

export function lookupFormAction(url: string): unknown {
  const ctx = currentRenderContext()
  if (ctx !== undefined)
    return ctx.formActions?.get(url)
  return fallbackFormAction?.url === url ? fallbackFormAction.action : undefined
}

let activeFormFieldCount = 0

export function currentFormFields(): ReadonlyMap<string, FieldConstraint> | undefined {
  if (activeFormFieldCount === 0)
    return undefined
  const ctx = currentRenderContext()
  if (ctx === undefined)
    return fallbackFormFields
  return currentScope(ctx)?.formFields
}

export function runWithFormFields<T>(fields: ReadonlyMap<string, FieldConstraint>, fn: () => T): T {
  activeFormFieldCount++
  const finish = <R>(out: R): R => {
    if (out instanceof Promise)
      return out.finally(() => { activeFormFieldCount-- }) as R
    activeFormFieldCount--
    return out
  }
  const ctx = currentRenderContext()
  if (ctx !== undefined) {
    try {
      return finish(runScope({ ...activeScope(ctx), formFields: fields }, fn))
    }
    catch (err) {
      activeFormFieldCount--
      throw err
    }
  }
  const prev = fallbackFormFields
  fallbackFormFields = fields
  try {
    const out = fn()
    if (out instanceof Promise)
      return out.finally(() => { fallbackFormFields = prev; activeFormFieldCount-- }) as T
    fallbackFormFields = prev
    activeFormFieldCount--
    return out
  }
  catch (err) {
    fallbackFormFields = prev
    activeFormFieldCount--
    throw err
  }
}

export function isInTarget(ctx: RenderContext): boolean {
  return currentScope(ctx)?.inTarget ?? ctx.inTarget
}

export function runInTarget<T>(ctx: RenderContext, fn: () => T): T {
  return runScope({ ...activeScope(ctx), inTarget: true }, fn)
}

registerServerContextBridge({
  getContext(key: symbol) {
    const ctx = currentRenderContext()
    if (ctx === undefined)
      return undefined
    const scope = currentScope(ctx)
    const contexts = scope !== undefined ? scope.contexts : ctx.contexts
    if (contexts.has(key))
      return { found: true, value: contexts.get(key) }
    const outer = scope !== undefined ? scope.outerContexts : ctx.outerContexts
    if (outer?.has(key) === true)
      throw new Error(`prunelle: <${scope !== undefined ? scope.island : ctx.island}> reads a context provided outside the island, which the browser never sees; pass its value as a prop.`)
    return undefined
  },
  runWithContext<T>(key: symbol, value: unknown, fn: () => T): T {
    const ctx = currentRenderContext()
    if (ctx === undefined)
      return fn()
    const cur = activeScope(ctx)
    const next = new Map(cur.contexts)
    next.set(key, value)
    return runScope({ ...cur, contexts: next }, fn)
  },
  nextId() {
    const ctx = currentRenderContext()
    if (ctx === undefined)
      return undefined
    return `${ctx.idPrefix}${ctx.idSeq++}`
  },
  requestLocale() {
    return requestLocale()
  },
  region(props) {
    return Region(props)
  },
  consentGate(props) {
    return ConsentGate(props)
  },
  consentBanner(props) {
    return ConsentBanner(props)
  },
  consentPreferences(props) {
    return ConsentPreferences(props)
  },
  cookieTable(props) {
    return CookieTable(props)
  },
  head(props) {
    return Head(props)
  },
  suspense(props) {
    return Suspense(props)
  },
  catch(props) {
    return Catch(props)
  },
})

export function createRenderContext(
  region?: string,
  ancestors: ReadonlySet<string> = EMPTY_SET,
  consent?: RequestConsent,
  onCaught?: (error: unknown) => void,
  skipIslandMap = false,
): RenderContext {
  return new RenderContextImpl(region, ancestors, consent, onCaught, skipIslandMap)
}

/** Records a compiler-emitted inline `<style>` block's CSS in the active RenderContext for CSP hashing. */
export function recordInlineStyle(css: string): void {
  const ctx = currentRenderContext()
  if (ctx === undefined || css === '')
    return
  const isNew = ctx.inlineStyles === undefined || !ctx.inlineStyles.includes(css)
  if (ctx.headersFlushed && isNew && !ctx.warnedStreamStyle) {
    ctx.warnedStreamStyle = true
    console.warn('prunelle: an inline <style> was rendered inside a streamed <Suspense> boundary after CSP headers were sent; move the style into a CSS file or outside <Suspense> so strict CSP does not block it.')
  }
  if (ctx.inlineStyles === undefined)
    ctx.inlineStyles = [css]
  else if (isNew)
    ctx.inlineStyles.push(css)
}

/** Emits compiler-authored `<style>` text unchanged while registering it for CSP hashing. */
export function ssrStyleBlock(css: string): string {
  recordInlineStyle(css)
  return css
}

/** True when an island needs a fresh `scopeStorage` entry to isolate outer `Context.Provider` values. */
export function needsIslandScope(ctx: RenderContext): boolean {
  const cur = currentScope(ctx)
  const contexts = cur !== undefined ? cur.contexts : ctx.contexts
  return contexts.size > 0 || (cur !== undefined ? cur.outerContexts : ctx.outerContexts) !== undefined
}

// An island sees only the contexts provided inside it, as in the browser.
export function renderIsland(ctx: RenderContext, name: string, render: () => string): string {
  const cur = currentScope(ctx)
  const contexts = cur !== undefined ? cur.contexts : ctx.contexts
  if (contexts.size === 0 && (cur !== undefined ? cur.outerContexts : ctx.outerContexts) === undefined)
    return render()
  const base = cur ?? { owner: ctx, contexts, outerContexts: ctx.outerContexts, island: ctx.island, inTarget: ctx.inTarget, formFields: undefined }
  return runScope({ ...base, contexts: EMPTY_CONTEXTS, outerContexts: contexts, island: name }, render)
}

export function runWithRenderContext<T>(ctx: RenderContext, fn: () => T): T {
  renderFast.alsDepth++
  const prevSync = renderFast.syncCtx
  renderFast.syncCtx = undefined
  let out: T
  try {
    out = renderStorage.run(ctx, fn)
  }
  catch (err) {
    renderFast.syncCtx = prevSync
    renderFast.alsDepth--
    throw err
  }
  renderFast.syncCtx = prevSync
  if (out instanceof Promise)
    return out.finally(() => { renderFast.alsDepth-- }) as T
  renderFast.alsDepth--
  return out
}

let syncPool: RenderContextImpl | undefined
let syncPoolBusy = false

/** Zero-ALS, zero-allocation synchronous render scope for fast static routes without `<Head>`/`<Suspense>`. */
export function runWithSyncRenderContext<T>(skipIslandMap: boolean, onCaught: ((error: unknown) => void) | undefined, fn: (ctx: RenderContext) => T): T {
  const pooled = !syncPoolBusy
  let ctx: RenderContextImpl
  if (pooled) {
    syncPoolBusy = true
    if (syncPool === undefined)
      syncPool = new RenderContextImpl(undefined, EMPTY_SET, undefined, onCaught, skipIslandMap)
    else
      syncPool.reset(onCaught, skipIslandMap)
    ctx = syncPool
  }
  else {
    ctx = new RenderContextImpl(undefined, EMPTY_SET, undefined, onCaught, skipIslandMap)
  }
  const prev = renderFast.syncCtx
  renderFast.syncCtx = ctx
  let out: T
  try {
    out = fn(ctx)
  }
  catch (err) {
    renderFast.syncCtx = prev
    if (pooled) {
      ctx.onCaught = undefined
      syncPoolBusy = false
    }
    throw err
  }
  renderFast.syncCtx = prev
  if (pooled) {
    if (out instanceof Promise)
      syncPool = undefined
    else
      ctx.onCaught = undefined
    syncPoolBusy = false
  }
  return out
}

export function currentRenderContext(): RenderContext | undefined {
  return renderFast.syncCtx ?? (renderFast.alsDepth > 0 || renderFast.pendingSuspense > 0 ? renderStorage.getStore() : undefined)
}

/** Compiler-emitted `<Catch>` helper taking a plain thunk so SSR avoids object-literal `get children()` getters under Bun AOT. */
export function ssrCatch(props: Omit<CatchProps, 'children'>, renderChildren?: () => PrunelleChild | Promise<PrunelleChild>): Html | Promise<Html> {
  const ctx = currentRenderContext()
  const fail = (error: unknown): Html => {
    if (ctx?.onCaught !== undefined)
      ctx.onCaught(error)
    else
      console.error(error)
    const fallback = props.fallback
    return raw(ssrChild(typeof fallback === 'function' ? fallback(error, () => {}) : fallback))
  }
  try {
    const children = renderChildren !== undefined ? renderChildren() : null
    if (children instanceof Promise)
      return children.then(resolved => raw(ssrChild(resolved))).catch(fail)
    return raw(ssrChild(children))
  }
  catch (error) {
    return fail(error)
  }
}

/** Renders `children`, or `fallback` when they throw or reject; the compiler hands it `children` as a getter, so they render inside the try. */
export function Catch(props: CatchProps): Html | Promise<Html> {
  return ssrCatch(props, () => props.children as PrunelleChild | Promise<PrunelleChild>)
}

/** Renders `children` only when consent for `category` is granted; otherwise renders `fallback`. */
export function ConsentGate(props: ConsentGateProps): Html {
  const ctx = currentRenderContext()
  const granted = props.category === 'essential' || ctx?.consent?.has(props.category) === true
  return raw(ssrChild(granted ? props.children : props.fallback))
}

function requestLocale(): string | undefined {
  const locale = (currentRequest()?.ctx.locals as { locale?: unknown } | undefined)?.locale
  return typeof locale === 'string' && locale !== '' ? locale : undefined
}

export function ConsentBanner(props: ConsentBannerProps): Html {
  if (typeof PRUNELLE_SERVER_CONSENT !== 'undefined' && !PRUNELLE_SERVER_CONSENT)
    return raw('')
  return raw(renderConsentBanner(currentRenderContext()?.consent, props, requestLocale()))
}

export function ConsentPreferences(props: ConsentTexts): Html {
  if (typeof PRUNELLE_SERVER_CONSENT !== 'undefined' && !PRUNELLE_SERVER_CONSENT)
    return raw('')
  return raw(renderConsentPreferences(currentRenderContext()?.consent, props, requestLocale()))
}

export function CookieTable(props: CookieTableProps): Html {
  if (typeof PRUNELLE_SERVER_COOKIE_TABLE !== 'undefined' && !PRUNELLE_SERVER_COOKIE_TABLE)
    return raw('')
  return raw(renderCookieTable(getAppContext()?.inject(COOKIE_INVENTORY), props, requestLocale()))
}

/** Collects document <head> tags during SSR; innermost <title>, description, og:*, twitter:* and canonical win. */
export function Head(props: { children?: PrunelleChild }): Html {
  const ctx = currentRenderContext()
  if (ctx === undefined)
    return raw('')

  const scope = currentScope(ctx)
  if (ctx.headersFlushed || ctx.headFlushed || scope?.inSuspense === true) {
    if (!ctx.warnedStreamHead) {
      ctx.warnedStreamHead = true
      const component = callerComponentName()
      const where = component !== undefined ? ` in ${component}` : ''
      console.warn(`prunelle: <Head>${where} was rendered inside a streamed <Suspense> boundary after <head> was already sent, so its tags were dropped; move <Head> outside <Suspense> (into the page or layout).`)
    }
    return raw('')
  }

  collectHead(ctx, ssrChild(props.children))
  return raw('')
}

/**
 * Streaming SSR boundary: flushes `fallback` immediately and streams resolved async children
 * with a zero-dependency inline swap script. Islands inside streamed chunks hydrate automatically!
 */
export function Suspense(props: { fallback?: PrunelleChild, error?: PrunelleChild | ((error: unknown) => PrunelleChild), children?: PrunelleChild | Promise<PrunelleChild> }): Html {
  const ctx = currentRenderContext()
  const child = props.children

  if (!(child instanceof Promise))
    return raw(ssrChild(child))

  if (ctx === undefined)
    return raw(ssrChild(props.fallback))

  const id = ctx.nextId++
  const scope: RenderScope = { ...activeScope(ctx), inSuspense: true }
  // Capture RenderContext and RenderScope so timeout / error fallback renders still see outer Context.Provider and <Region> state.
  const renderError = (error: unknown): string => {
    try {
      return runWithRenderContext(ctx, () => runScope(scope, () => ssrChild(typeof props.error === 'function' ? props.error(error) : props.error)))
    }
    catch {
      return ''
    }
  }
  let discarded = false
  let released = false
  const releasePending = (): void => {
    if (!released) {
      released = true
      if (renderFast.pendingSuspense > 0)
        renderFast.pendingSuspense--
    }
  }
  renderFast.pendingSuspense++
  const isAborted = (): boolean => ctx.aborted || discarded
  const entry: PendingChunk = {
    id,
    settled: settle(ctx, scope, child, renderError, isAborted, releasePending),
    renderError,
    discard: () => {
      discarded = true
      releasePending()
    },
  }
  if (ctx.pending.length === 0)
    ctx.pending = [entry]
  else
    ctx.pending.push(entry)

  const fallbackHtml = ssrChild(props.fallback)
  return raw(`<pru-s id="k-s-${id}">${fallbackHtml}</pru-s>`)
}

async function settle(
  ctx: RenderContext,
  scope: RenderScope,
  child: Promise<PrunelleChild>,
  renderError: (error: unknown) => string,
  isAborted: () => boolean,
  releasePending: () => void,
): Promise<SettledChunk> {
  try {
    const resolved = await child
    if (isAborted())
      return { html: '' }
    return { html: runWithRenderContext(ctx, () => runScope(scope, () => ssrChild(resolved))) }
  }
  catch (error) {
    if (isAborted())
      return { html: '' }
    return { html: renderError(error), error }
  }
  finally {
    releasePending()
  }
}

/** Fixed streaming swap bootstrap (constant content -> deterministic SHA-256 CSP hash, zero per-chunk inline scripts). */
export const PRUNELLE_STREAM_SCRIPT = `(()=>{const q=new Map(),r=Symbol.for('pru.reseed'),w=n=>{if(n.isConnected&&n.nodeType===1&&n.tagName==='TEMPLATE'&&n.dataset.ks){const id=n.dataset.ks,s=document.getElementById('k-s-'+id);if(s){q.delete(id);globalThis[r]?.(n.content);s.replaceWith(n.content);n.remove();for(const t of q.values())w(t)}else q.set(id,n)}};const o=new MutationObserver(ms=>{for(const m of ms)for(const n of m.addedNodes)w(n)});o.observe(document.documentElement,{childList:true,subtree:true});document.addEventListener('DOMContentLoaded',()=>{document.querySelectorAll('template[data-ks]').forEach(w);o.disconnect();q.clear()},{once:true})})()`

export function streamChunkScript(id: number, resolvedHtml: string): string {
  return `<template data-ks="${id}">${resolvedHtml}</template>`
}
