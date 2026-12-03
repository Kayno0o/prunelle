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
  headKeys: Set<string>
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

const STORAGE_KEY = Symbol.for('pru.render.storage')
const SCOPE_STORAGE_KEY = Symbol.for('pru.render.scope.storage')
const renderStorage: AsyncLocalStorage<RenderContext> = ((globalThis as Record<symbol, AsyncLocalStorage<RenderContext> | undefined>)[STORAGE_KEY] ??= new AsyncLocalStorage<RenderContext>())
const scopeStorage: AsyncLocalStorage<RenderScope> = ((globalThis as Record<symbol, AsyncLocalStorage<RenderScope> | undefined>)[SCOPE_STORAGE_KEY] ??= new AsyncLocalStorage<RenderScope>())
let fallbackFormAction: { url: string, action: unknown } | undefined
let fallbackFormFields: ReadonlyMap<string, FieldConstraint> | undefined

;(globalThis as { __pruAct?: (url: string, action: unknown) => void }).__pruAct = (url, action) => {
  if (url === '')
    return
  const ctx = renderStorage.getStore()
  if (ctx !== undefined)
    (ctx.formActions ??= new Map()).set(url, action)
  else
    fallbackFormAction = { url, action }
}

function activeScope(ctx: RenderContext): RenderScope {
  const scope = scopeStorage.getStore()
  if (scope !== undefined && scope.owner === ctx)
    return scope
  return {
    owner: ctx,
    contexts: ctx.contexts,
    outerContexts: ctx.outerContexts,
    island: ctx.island,
    inTarget: ctx.inTarget,
    formFields: undefined,
  }
}

export function lookupFormAction(url: string): unknown {
  const ctx = renderStorage.getStore()
  if (ctx !== undefined)
    return ctx.formActions?.get(url)
  return fallbackFormAction?.url === url ? fallbackFormAction.action : undefined
}

export function currentFormFields(): ReadonlyMap<string, FieldConstraint> | undefined {
  const ctx = renderStorage.getStore()
  return ctx !== undefined ? activeScope(ctx).formFields : fallbackFormFields
}

export function runWithFormFields<T>(fields: ReadonlyMap<string, FieldConstraint>, fn: () => T): T {
  const ctx = renderStorage.getStore()
  if (ctx !== undefined)
    return scopeStorage.run({ ...activeScope(ctx), formFields: fields }, fn)
  const prev = fallbackFormFields
  fallbackFormFields = fields
  try {
    const out = fn()
    if (out instanceof Promise)
      return out.finally(() => { fallbackFormFields = prev }) as T
    fallbackFormFields = prev
    return out
  }
  catch (err) {
    fallbackFormFields = prev
    throw err
  }
}

export function isInTarget(ctx: RenderContext): boolean {
  return activeScope(ctx).inTarget
}

export function runInTarget<T>(ctx: RenderContext, fn: () => T): T {
  return scopeStorage.run({ ...activeScope(ctx), inTarget: true }, fn)
}

registerServerContextBridge({
  getContext(key: symbol) {
    const ctx = renderStorage.getStore()
    if (ctx === undefined)
      return undefined
    const scope = activeScope(ctx)
    if (scope.contexts.has(key))
      return { found: true, value: scope.contexts.get(key) }
    if (scope.outerContexts?.has(key) === true)
      throw new Error(`prunelle: <${scope.island}> reads a context provided outside the island, which the browser never sees; pass its value as a prop.`)
    return undefined
  },
  runWithContext<T>(key: symbol, value: unknown, fn: () => T): T {
    const ctx = renderStorage.getStore()
    if (ctx === undefined)
      return fn()
    const cur = activeScope(ctx)
    const next = new Map(cur.contexts)
    next.set(key, value)
    return scopeStorage.run({ ...cur, contexts: next }, fn)
  },
  nextId() {
    const ctx = renderStorage.getStore()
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
  ancestors: ReadonlySet<string> = new Set(),
  consent?: RequestConsent,
  onCaught?: (error: unknown) => void,
): RenderContext {
  // A region answer is swapped or appended into a document that already holds ids from its own render, so it gets a scope of its own.
  const idScope = region === undefined ? '' : `r${Math.random().toString(36).slice(2, 8)}-`
  return {
    headParts: [],
    headKeys: new Set(),
    title: undefined,
    pending: [],
    nextId: 0,
    islandDepth: 0,
    islandSeq: 0,
    idPrefix: idScope,
    idScope,
    idSeq: 0,
    contexts: new Map(),
    outerContexts: undefined,
    island: undefined,
    seeds: undefined,
    renderedIslands: new Map(),
    hasIslands: false,
    revives: false,
    htmlAttrs: {},
    region,
    regionHtml: undefined,
    regionAttrs: '',
    regionNames: new Set(),
    regionAncestors: ancestors,
    inTarget: false,
    inlineStyles: undefined,
    headersFlushed: false,
    headFlushed: false,
    warnedStreamStyle: false,
    warnedStreamHead: false,
    aborted: false,
    consent,
    onCaught,
    formActions: undefined,
  }
}

/** Records a compiler-emitted inline `<style>` block's CSS in the active RenderContext for CSP hashing. */
export function recordInlineStyle(css: string): void {
  const ctx = renderStorage.getStore()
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

// An island sees only the contexts provided inside it, as in the browser.
export function renderIsland(ctx: RenderContext, name: string, render: () => string): string {
  const cur = activeScope(ctx)
  return scopeStorage.run({ ...cur, contexts: new Map(), outerContexts: cur.contexts, island: name }, render)
}


export function runWithRenderContext<T>(ctx: RenderContext, fn: () => T): T {
  return renderStorage.run(ctx, fn)
}

export function currentRenderContext(): RenderContext | undefined {
  return renderStorage.getStore()
}

const TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/gi
const HEAD_DEDUPE_TAG_RE = /<(meta|link)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const HEAD_ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

function headTagDedupeKey(tag: string, attrs: string): string | undefined {
  let name = ''
  let property = ''
  let rel = ''
  HEAD_ATTR_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HEAD_ATTR_RE.exec(attrs)) !== null) {
    const attrName = m[1]!.toLowerCase()
    const attrVal = (m[2] ?? m[3] ?? m[4] ?? '').trim().toLowerCase()
    if (attrName === 'name')
      name = attrVal
    else if (attrName === 'property')
      property = attrVal
    else if (attrName === 'rel')
      rel = attrVal
  }
  if (tag === 'meta') {
    if (name === 'description' || name.startsWith('og:') || name.startsWith('twitter:'))
      return `meta:${name}`
    if (property.startsWith('og:') || property.startsWith('twitter:'))
      return `meta:${property}`
    return undefined
  }
  if (tag === 'link' && rel.split(/\s+/).includes('canonical'))
    return 'link:canonical'
  return undefined
}

function dedupeHeadTags(html: string, seen: Set<string>): string {
  const added: string[] = []
  HEAD_DEDUPE_TAG_RE.lastIndex = 0
  const out = html.replace(HEAD_DEDUPE_TAG_RE, (full, rawTag: string, attrs: string) => {
    const key = headTagDedupeKey(rawTag.toLowerCase(), attrs)
    if (key === undefined)
      return full
    if (seen.has(key))
      return ''
    added.push(key)
    return full
  })
  for (const key of added)
    seen.add(key)
  return out
}

/** Renders `children`, or `fallback` when they throw or reject; the compiler hands it `children` as a getter, so they render inside the try. */
export function Catch(props: CatchProps): Html | Promise<Html> {
  const ctx = renderStorage.getStore()
  const fail = (error: unknown): Html => {
    if (ctx?.onCaught !== undefined)
      ctx.onCaught(error)
    else
      console.error(error)
    const fallback = props.fallback
    return raw(ssrChild(typeof fallback === 'function' ? fallback(error, () => {}) : fallback))
  }
  try {
    const children = props.children as PrunelleChild | Promise<PrunelleChild>
    if (children instanceof Promise)
      return children.then(resolved => raw(ssrChild(resolved))).catch(fail)
    return raw(ssrChild(children))
  }
  catch (error) {
    return fail(error)
  }
}

/** Renders `children` only when consent for `category` is granted; otherwise renders `fallback`. */
export function ConsentGate(props: ConsentGateProps): Html {
  const ctx = renderStorage.getStore()
  const granted = props.category === 'essential' || ctx?.consent?.has(props.category) === true
  return raw(ssrChild(granted ? props.children : props.fallback))
}

function requestLocale(): string | undefined {
  const locale = (currentRequest()?.ctx.locals as { locale?: unknown } | undefined)?.locale
  return typeof locale === 'string' && locale !== '' ? locale : undefined
}

export function ConsentBanner(props: ConsentBannerProps): Html {
  return raw(renderConsentBanner(renderStorage.getStore()?.consent, props, requestLocale()))
}

export function ConsentPreferences(props: ConsentTexts): Html {
  return raw(renderConsentPreferences(renderStorage.getStore()?.consent, props, requestLocale()))
}

export function CookieTable(props: CookieTableProps): Html {
  return raw(renderCookieTable(getAppContext()?.inject(COOKIE_INVENTORY), props, requestLocale()))
}

const STACK_FRAME_RE = /^\s*at\s+(?:async\s+)?([A-Za-z_$][\w$]*)\s+\(/
const INTERNAL_HEAD_FRAME_RE = /^(?:callerComponentName|Head\d*|head|ssrChild|settle|runWithRenderContext|run)$/

function callerComponentName(): string | undefined {
  const stack = new Error().stack
  if (stack === undefined)
    return undefined
  for (const line of stack.split('\n').slice(1)) {
    const match = STACK_FRAME_RE.exec(line)
    if (match !== null && !INTERNAL_HEAD_FRAME_RE.test(match[1]!))
      return match[1]!
  }
  return undefined
}

/** Collects document <head> tags during SSR; innermost <title>, description, og:*, twitter:* and canonical win. */
export function Head(props: { children?: PrunelleChild }): Html {
  const ctx = renderStorage.getStore()
  if (ctx === undefined)
    return raw('')

  if (ctx.headersFlushed || ctx.headFlushed || activeScope(ctx).inSuspense === true) {
    if (!ctx.warnedStreamHead) {
      ctx.warnedStreamHead = true
      const component = callerComponentName()
      const where = component !== undefined ? ` in ${component}` : ''
      console.warn(`prunelle: <Head>${where} was rendered inside a streamed <Suspense> boundary after <head> was already sent, so its tags were dropped; move <Head> outside <Suspense> (into the page or layout).`)
    }
    return raw('')
  }

  let html = ssrChild(props.children)
  TITLE_RE.lastIndex = 0
  const titleMatch = TITLE_RE.exec(html)
  if (titleMatch !== null) {
    // Inner page renders before outer layouts, so the first (innermost) <title> wins.
    ctx.title ??= titleMatch[0]
    TITLE_RE.lastIndex = 0
    html = html.replace(TITLE_RE, '')
  }
  if (html !== '')
    html = dedupeHeadTags(html, ctx.headKeys)
  if (html !== '')
    ctx.headParts.push(html)

  return raw('')
}

/**
 * Streaming SSR boundary: flushes `fallback` immediately and streams resolved async children
 * with a zero-dependency inline swap script. Islands inside streamed chunks hydrate automatically!
 */
export function Suspense(props: { fallback?: PrunelleChild, error?: PrunelleChild | ((error: unknown) => PrunelleChild), children?: PrunelleChild | Promise<PrunelleChild> }): Html {
  const ctx = renderStorage.getStore()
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
      return runWithRenderContext(ctx, () => scopeStorage.run(scope, () => ssrChild(typeof props.error === 'function' ? props.error(error) : props.error)))
    }
    catch {
      return ''
    }
  }
  let discarded = false
  const isAborted = (): boolean => ctx.aborted || discarded
  ctx.pending.push({
    id,
    settled: settle(ctx, scope, child, renderError, isAborted),
    renderError,
    discard: () => { discarded = true },
  })

  const fallbackHtml = ssrChild(props.fallback)
  return raw(`<pru-s id="k-s-${id}">${fallbackHtml}</pru-s>`)
}

async function settle(
  ctx: RenderContext,
  scope: RenderScope,
  child: Promise<PrunelleChild>,
  renderError: (error: unknown) => string,
  isAborted: () => boolean,
): Promise<SettledChunk> {
  try {
    const resolved = await child
    if (isAborted())
      return { html: '' }
    return { html: runWithRenderContext(ctx, () => scopeStorage.run(scope, () => ssrChild(resolved))) }
  }
  catch (error) {
    if (isAborted())
      return { html: '' }
    return { html: renderError(error), error }
  }
}

/** Fixed streaming swap bootstrap (constant content -> deterministic SHA-256 CSP hash, zero per-chunk inline scripts). */
export const PRUNELLE_STREAM_SCRIPT = `(()=>{const q=new Map(),w=n=>{if(n.isConnected&&n.nodeType===1&&n.tagName==='TEMPLATE'&&n.dataset.ks){const id=n.dataset.ks,s=document.getElementById('k-s-'+id);if(s){q.delete(id);s.replaceWith(n.content);n.remove();for(const t of q.values())w(t)}else q.set(id,n)}};const o=new MutationObserver(ms=>{for(const m of ms)for(const n of m.addedNodes)w(n)});o.observe(document.documentElement,{childList:true,subtree:true});document.addEventListener('DOMContentLoaded',()=>{document.querySelectorAll('template[data-ks]').forEach(w);o.disconnect();q.clear()},{once:true})})()`

export function streamChunkScript(id: number, resolvedHtml: string): string {
  return `<template data-ks="${id}">${resolvedHtml}</template>`
}
