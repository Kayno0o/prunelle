// @prunellejs/spa client bootstrap:
// - Intercepts internal <a> clicks with AbortController cancellation (no dropped rapid clicks)
// - Diffs <head> stylesheets (zero-FOUC load-before-remove), <html lang>, <title>, meta/canonical tags
// - Preserves [data-persist] islands and stateful elements alive via Element.moveBefore across View Transitions swaps
// - Preserves <script data-pru-build> across navigations and verifies same-origin before importing page module scripts
// - Restores scroll position on popstate, scrolls to #hash targets, manages focus & polite live announcements
// - Opt-in prefetch via [data-pru-prefetch] (bounded 8-entry / 15s TTL cache, respects Save-Data)

import type { EntryScroll } from 'prunelle/swap'
import type { AfterNavigate, BeforeNavigate, BeforeNavigateHook, NavigationType, SpaHooksRegistry } from './hooks'
import { announce, ANNOUNCER_ID, clearPrefetchCache, countView, entryScroll, fetchKeyOf, getCachedHtml, HTML_ACCEPT, inflightPrefetch, isSameDocRegionState, listenIntent, nextDocId, prefetch, prefetchCache, readScrolls, replaceKeeping, restoreScroll, saveScroll, setDocId, swapInTransition, syncElementAttrs, trackScroll, trustedHtml, writeScrolls } from 'prunelle/swap'
import { hasBlockedInlineStyle, importSwapScripts, prepareHeadStyles, recordInitialInlineStyles, syncHeadModuleScripts } from './head-sync'
import { currentLayoutKeys, swapLayoutOutlet } from './layout-swap'

export { prefetch }
export { afterNavigate, beforeNavigate } from './hooks'
export type { AfterNavigate, BeforeNavigate, NavigationType } from './hooks'
export { useNavigation } from './navigation'
export type { NavigationState } from './navigation'

export interface NavigateOptions {
  /** Replaces the current history entry instead of pushing a new one. */
  replace?: boolean | undefined
  /** Swaps all of `document.body` instead of keeping shared outer `_layout.tsx` shells mounted. */
  full?: boolean | undefined
}

export interface InvalidateOptions {
  /** URL to refresh (defaults to the current `location.href`). */
  url?: string | undefined
  /** Re-renders outer layouts too instead of refreshing only the deepest shared layout outlet. */
  all?: boolean | undefined
}

const INIT_KEY = Symbol.for('pru.spa.init')
const NAVIGATING_KEY = Symbol.for('pru.navigating')
const NAVIGATING_TO_KEY = Symbol.for('pru.navigatingTo')
const HOOKS_KEY = Symbol.for('pru.spa.hooks')
const emit = (name: string, detail: unknown) => window.dispatchEvent(new CustomEvent(name, { detail }))
const setNavigating = (busy: boolean, toUrl: string | null = null) => {
  const win = window as unknown as Record<symbol, boolean | string | null | undefined>
  win[NAVIGATING_KEY] = busy
  win[NAVIGATING_TO_KEY] = busy ? toUrl : null
  emit('pru:navigating', busy)
}

function getHooks(): SpaHooksRegistry | undefined {
  return (window as unknown as Record<symbol, SpaHooksRegistry | undefined>)[HOOKS_KEY]
}

async function runBeforeHooks(from: string, to: string, type: NavigationType, hooks: Set<BeforeNavigateHook>): Promise<boolean> {
  let cancelled = false
  const nav: BeforeNavigate = { from, to, type, cancel() { cancelled = true } }
  for (const fn of [...hooks]) {
    if (await fn(nav) === false || cancelled)
      return false
  }
  return true
}

function runAfterHooks(from: string, to: string, type: NavigationType): void {
  const hooks = getHooks()?.after
  if (hooks === undefined || hooks.size === 0)
    return
  const nav: AfterNavigate = { from, to, type }
  for (const fn of [...hooks])
    fn(nav)
}

let activeController: AbortController | undefined
let currentDocKey = typeof location !== 'undefined' ? `${location.pathname}${location.search}` : ''
let currentHref = typeof location !== 'undefined' ? location.href : ''
let currentState: unknown = typeof history !== 'undefined' ? history.state : null

// A last path segment with an extension other than .html names a file the browser fetches itself: a second request through spa would run the endpoint twice.
const FILE_PATH_RE = /\/[^/]*\.(?!html$)[^/.]+$/i

function isSkippedPath(pathname: string): boolean {
  if (FILE_PATH_RE.test(pathname))
    return true
  for (const entry of (document.querySelector('meta[name="pru-spa-skip"]')?.getAttribute('content') ?? '').split(',')) {
    const prefix = entry.trim()
    if (prefix && (pathname === prefix || pathname.startsWith(`${prefix}/`)))
      return true
  }
  return false
}

const isEligibleUrl = (url: URL): boolean => url.origin === location.origin && (url.protocol === 'http:' || url.protocol === 'https:') && !isSkippedPath(url.pathname)

function isEligibleLink(link: HTMLAnchorElement): URL | undefined {
  if (link.target || link.hasAttribute('download') || link.closest('[data-no-spa]') !== null)
    return undefined
  const url = new URL(link.href, location.href)
  return isEligibleUrl(url) ? url : undefined
}

function resolveSuspenseTemplates(doc: Document): void {
  for (const tpl of doc.querySelectorAll<HTMLTemplateElement>('template[data-ks]')) {
    const id = tpl.dataset.ks
    if (!id)
      continue
    const slot = doc.getElementById(`k-s-${id}`)
    if (slot !== null) {
      slot.replaceWith(tpl.content)
      tpl.remove()
    }
  }
}

function scrollToHash(hash: string): HTMLElement | null {
  if (hash.length > 1) {
    const raw = hash.slice(1)
    let id: string
    try {
      id = decodeURIComponent(raw)
    }
    catch {
      id = raw
    }
    const anchor = document.getElementById(id)
    if (anchor !== null) {
      anchor.scrollIntoView()
      return anchor
    }
  }
  window.scrollTo(0, 0)
  return null
}

// Focus goes where a full page load would start it: the section a hash names, else the main landmark.
function focusPrimaryLandmark(anchor: HTMLElement | null): void {
  const target = anchor ?? document.querySelector<HTMLElement>('main') ?? document.querySelector<HTMLElement>('h1')
  if (target === null)
    return
  if (!target.hasAttribute('tabindex'))
    target.setAttribute('tabindex', '-1')
  try {
    target.focus({ preventScroll: true })
  }
  catch {
    target.focus()
  }
}

function isFocusedPersistedField(partial: boolean): boolean {
  const active = document.activeElement
  if (active === null || active === document.body || (!partial && active.closest('[data-persist]') === null))
    return false
  return active instanceof HTMLInputElement
    || active instanceof HTMLTextAreaElement
    || active instanceof HTMLSelectElement
    || (active as HTMLElement).isContentEditable === true
}

interface FetchPageOptions {
  fresh?: boolean | undefined
  layouts?: string | undefined
  postBody?: FormData | undefined
}

interface FetchedPage {
  html: string
  url: string
  csp: string | null | undefined
  view?: string | null | undefined
}

async function fetchPageHtml(fetchKey: string, signal: AbortSignal, options: FetchPageOptions = {}): Promise<FetchedPage | undefined> {
  const { fresh, layouts, postBody } = options
  if (!fresh && postBody === undefined) {
    const cached = getCachedHtml(fetchKey)
    if (cached !== undefined) {
      prefetchCache.delete(fetchKey)
      return { html: cached.html, url: cached.url, csp: cached.csp, view: cached.view }
    }
    const pending = inflightPrefetch.get(fetchKey)
    const prefetched = pending !== undefined ? await pending : undefined
    if (signal.aborted)
      return undefined
    if (prefetched !== undefined) {
      prefetchCache.delete(fetchKey)
      return { html: prefetched.html, url: prefetched.url, csp: prefetched.csp, view: prefetched.view }
    }
  }
  const headers: Record<string, string> = { 'x-pru-spa': '1', 'accept': HTML_ACCEPT }
  if (fresh)
    headers['x-pru-refresh'] = '1'
  if (layouts)
    headers['x-pru-spa-layouts'] = layouts
  const res = await fetch(fetchKey, {
    method: postBody !== undefined ? 'POST' : 'GET',
    ...(postBody !== undefined ? { body: postBody } : {}),
    headers,
    redirect: 'follow',
    signal,
  })
  if (signal.aborted)
    return undefined
  // An error page is html too: it is swapped in as it came, since a full navigation would fetch it a second time.
  if (!(res.headers.get('content-type') ?? '').includes('text/html')) {
    void res.body?.cancel()
    if (postBody !== undefined && res.redirected)
      location.assign(res.url)
    return undefined
  }
  return { html: await res.text(), url: res.url || fetchKey, csp: res.headers.get('content-security-policy') }
}

interface InternalNav {
  url: string
  push: boolean
  replaceHistory?: boolean | undefined
  restore?: EntryScroll | undefined
  targetDocId?: number | undefined
  type: NavigationType
  full?: boolean | undefined
  fresh?: boolean | undefined
  postBody?: FormData | undefined
}

function commitSwap(
  opts: InternalNav,
  nextDoc: Document,
  nextParsed: URL,
  nextFullUrl: string,
  fromHref: string,
  hash: string,
  headCommit: () => void,
): void {
  const { push, replaceHistory, restore, targetDocId, type, full, postBody } = opts
  if (push)
    saveScroll()
  // Elements that keep their scroll by key keep it into the next page.
  const kept = readScrolls(false)
  const existingAnnouncer = document.getElementById(ANNOUNCER_ID)

  headCommit()

  // Keep shared outer `_layout.tsx` shells mounted automatically on GET/invalidate swaps; full-body swaps still keep `[data-persist]` via `moveBefore`.
  const partial = !full && swapLayoutOutlet(nextDoc.body, nextParsed, existingAnnouncer)
  if (!partial) {
    const nextContent = document.createDocumentFragment()
    nextContent.append(...nextDoc.body.childNodes)
    syncElementAttrs(document.body, nextDoc.body)
    replaceKeeping(document.body, nextContent, existingAnnouncer !== null ? new Set<Node>([existingAnnouncer]) : undefined)
  }
  if (existingAnnouncer !== null && existingAnnouncer.parentNode !== document.body)
    document.body.append(existingAnnouncer)

  if (push) {
    const newDocId = nextDocId()
    setDocId(newDocId)
    const nextState = { __pruDoc: newDocId }
    if (replaceHistory || (postBody !== undefined && nextFullUrl === location.href))
      history.replaceState(nextState, '', nextFullUrl)
    else
      history.pushState(nextState, '', nextFullUrl)
    currentState = nextState
  }
  else {
    setDocId(targetDocId ?? nextDocId())
    currentState = history.state
  }
  currentDocKey = `${nextParsed.pathname}${nextParsed.search}`
  currentHref = nextFullUrl
  writeScrolls(kept)
  syncHeadModuleScripts(nextDoc)
  importSwapScripts(nextDoc)

  let anchor: HTMLElement | null = null
  if (restore !== undefined)
    restoreScroll(restore)
  else
    anchor = scrollToHash(hash)

  if (type !== 'invalidate' && (anchor !== null || !isFocusedPersistedField(partial)))
    focusPrimaryLandmark(anchor)
  if (type !== 'invalidate')
    announce(document.title)

  ;(globalThis as unknown as Record<symbol, ((root?: ParentNode) => void) | undefined>)[Symbol.for('pru.reseed')]?.(document)
  emit('pru:navigate', { url: nextFullUrl })
  runAfterHooks(fromHref, nextFullUrl, type)
}

async function performNavigation(opts: InternalNav): Promise<void> {
  const { url, push, type, full, fresh, postBody } = opts
  const fromHref = currentHref || location.href
  const targetUrl = new URL(url, location.href)
  const before = getHooks()?.before
  if (before !== undefined && before.size > 0 && !await runBeforeHooks(fromHref, targetUrl.href, type, before)) {
    if (type === 'popstate' && currentHref && location.href !== currentHref) {
      history.pushState(currentState, '', currentHref)
      emit('pru:navsync', { url: currentHref })
    }
    return
  }

  // Abort any in-flight navigation so rapid clicks always win immediately
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller
  setNavigating(true, targetUrl.href)
  const root = document.documentElement
  const busy = setTimeout(() => root.setAttribute('data-pru-navigating', ''), 150)

  const hash = targetUrl.hash
  const fetchKey = fetchKeyOf(targetUrl)

  try {
    if (postBody !== undefined || fresh)
      clearPrefetchCache()
    const layouts = !full && postBody === undefined ? currentLayoutKeys() : ''
    const fetched = await fetchPageHtml(fetchKey, controller.signal, { fresh, layouts, postBody })
    if (controller.signal.aborted)
      return
    if (fetched === undefined) {
      if (postBody === undefined)
        location.assign(url)
      return
    }
    const { html, url: finalUrl, csp, view } = fetched

    const nextFullUrl = hash && !finalUrl.includes('#') ? `${finalUrl}${hash}` : finalUrl
    const nextParsed = new URL(nextFullUrl, location.href)
    // A server redirect may land on a foreign origin: fall back to a full navigation before touching the DOM or history.
    if (nextParsed.origin !== location.origin) {
      location.assign(nextFullUrl)
      return
    }

    const nextDoc = new DOMParser().parseFromString(trustedHtml(html), 'text/html')
    resolveSuspenseTemplates(nextDoc)

    // A page of another build wants that build's scripts and chunks: only a full load brings them.
    const build = (doc: Document) => doc.querySelector('script[data-pru-build]')?.getAttribute('data-pru-build')
    const [nextBuild, curBuild] = [nextDoc, document].map(build)
    if ((nextBuild && curBuild && nextBuild !== curBuild) || hasBlockedInlineStyle(nextDoc, csp)) {
      if (push)
        location.assign(nextFullUrl)
      else
        location.reload()
      return
    }

    // The next page's island chunks start loading now, alongside its stylesheets, not a round trip after the swap.
    const preloaded = new Set([...document.head.querySelectorAll('link[rel=modulepreload]')].map(l => l.getAttribute('href')))
    for (const link of nextDoc.head.querySelectorAll('link[rel=modulepreload]')) {
      if (!preloaded.has(link.getAttribute('href')))
        document.head.append(document.importNode(link, true))
    }

    const headPrep = await prepareHeadStyles(nextDoc)
    if (controller.signal.aborted) {
      headPrep.abort()
      return
    }

    let committed = false
    const applySwap = () => {
      if (controller.signal.aborted) {
        headPrep.abort()
        return
      }
      committed = true
      commitSwap(opts, nextDoc, nextParsed, nextFullUrl, fromHref, hash, headPrep.commit)
    }

    countView(view, nextParsed)
    await swapInTransition(applySwap)
    if (!committed && controller.signal.aborted)
      headPrep.abort()
  }
  catch (err) {
    if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError'))
      return
    if (postBody === undefined)
      location.assign(url)
  }
  finally {
    clearTimeout(busy)
    // A newer navigation that superseded this one owns the marker.
    if (activeController === controller) {
      activeController = undefined
      root.removeAttribute('data-pru-navigating')
      setNavigating(false)
    }
  }
}

export async function navigate(url: string, pushOrOptions: boolean | NavigateOptions = true, restore?: EntryScroll, targetDocId?: number): Promise<void> {
  const isOpts = typeof pushOrOptions === 'object' && pushOrOptions !== null
  const push = isOpts ? true : pushOrOptions
  const replaceHistory = isOpts ? pushOrOptions.replace === true : false
  const full = isOpts ? pushOrOptions.full === true : false
  return performNavigation({ url, push, replaceHistory, restore, targetDocId, type: 'programmatic', full })
}

/** Re-fetches fresh server HTML for the current (or given) URL without pushing history or resetting scroll, keeping outer layouts mounted unless `{ all: true }`. */
export async function invalidate(options: InvalidateOptions = {}): Promise<void> {
  const target = options.url ?? location.href
  const samePage = fetchKeyOf(new URL(target, location.href)) === fetchKeyOf(new URL(location.href))
  const restore = samePage ? { y: window.scrollY, k: readScrolls(true) } : undefined
  return performNavigation({
    url: target,
    push: false,
    restore,
    type: 'invalidate',
    full: options.all === true,
    fresh: true,
  })
}

if (typeof document !== 'undefined') {
  const doc = document as Document & Record<symbol, boolean | undefined>
  if (!doc[INIT_KEY]) {
    doc[INIT_KEY] = true
    recordInitialInlineStyles(document)
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        return
      const target = event.target as Element | null
      const link = target?.closest?.('a[href]') as HTMLAnchorElement | null
      if (!link)
        return
      const url = isEligibleLink(link)
      if (url === undefined)
        return
      if (url.pathname === location.pathname && url.search === location.search && (url.hash || link.getAttribute('href') === '#')) {
        saveScroll()
        return
      }

      event.preventDefault()
      void performNavigation({ url: url.href, push: true, type: 'link' })
    })

    const onIntent = (event: Event) => {
      const target = event.target as Element | null
      const link = target?.closest?.('a[href]') as HTMLAnchorElement | null
      // A region link prefetches its region alone, in core's region client.
      if (!link || link.hasAttribute('data-no-prefetch') || link.hasAttribute('data-pru-target'))
        return
      // Prefetch is strictly opt-in via [data-pru-prefetch] so side-effecting links like /logout are never prefetched
      if (link.closest('[data-pru-prefetch]') === null)
        return
      const url = isEligibleLink(link)
      if (url === undefined)
        return
      if (url.pathname === location.pathname && url.search === location.search)
        return
      void prefetch(url.href)
    }

    listenIntent(onIntent)

    // GET and POST forms navigate through SPA (keeping outer layouts and [data-persist] alive); region forms, [data-no-spa], and GET file inputs stay native.
    document.addEventListener('submit', (event) => {
      const form = event.target as HTMLFormElement
      const sub = event.submitter
      // The attributes, not form.action: a field named "action" shadows the property.
      const attr = (name: string): string | null => sub?.getAttribute(`form${name}`) ?? form.getAttribute(name)
      const method = (attr('method') ?? '').toLowerCase()
      const isGet = method === '' || method === 'get'
      const isPost = method === 'post'
      const action = new URL(attr('action') ?? '', location.href)
      if (event.defaultPrevented || form.matches('[data-pru-target]') || form.closest('[data-no-spa]') || !['', '_self'].includes(attr('target') ?? '') || (!isGet && !isPost) || !isEligibleUrl(action))
        return
      const data = new FormData(form, sub)
      if (isGet) {
        // A file would be written as "[object File]": the browser sends its name.
        if ([...data.values()].some(value => typeof value !== 'string'))
          return
        action.search = new URLSearchParams(data as never).toString()
        event.preventDefault()
        void performNavigation({ url: action.href, push: true, type: 'form' })
        return
      }
      event.preventDefault()
      void performNavigation({ url: action.href, push: true, type: 'form', full: true, postBody: data })
    })

    // A region swap moves the address too, so a later #hash entry of that address is no new page.
    window.addEventListener('pru:region', () => {
      currentDocKey = `${location.pathname}${location.search}`
      currentHref = location.href
      currentState = history.state
    })
    ;(globalThis as { __pruI?: () => void }).__pruI = () => {
      void performNavigation({ url: location.href, push: false, restore: { y: window.scrollY, k: readScrolls(true) }, type: 'invalidate', fresh: true })
    }
    window.addEventListener('popstate', (event) => {
      const nextDocKey = `${location.pathname}${location.search}`
      const st = event.state as { __pruIdx?: number, __pruDoc?: number } | null
      if (nextDocKey === currentDocKey) {
        // The newest entry wins: a slower page still in flight must not land under this address.
        activeController?.abort()
        currentHref = location.href
        currentState = st
        // Between two hashes of one page the browser's own restoring is off, so the entry's saved scroll goes back here.
        const saved = entryScroll(st)
        if (saved !== undefined)
          restoreScroll(saved)
        else
          scrollToHash(location.hash)
        return
      }
      // Only same-document region swaps belong to core's region client; cross-document entries (even with __pruIdx) belong to spa().
      if (isSameDocRegionState(st))
        return
      const targetDocId = typeof st?.__pruDoc === 'number' ? st.__pruDoc : undefined
      void performNavigation({ url: location.href, push: false, restore: entryScroll(st), targetDocId, type: 'popstate' })
    })
    // The browser's own restoring would fight the one the swap does, once the new page is in.
    history.scrollRestoration = 'manual'
    trackScroll()
  }
}
