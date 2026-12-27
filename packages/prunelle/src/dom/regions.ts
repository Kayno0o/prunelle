// Core `<Region>` client runtime: a link or form with `data-pru-target` swaps one `<Region>` of the page, fetched alone.
// - a[data-pru-target] replaces the region; with data-pru-append the response is added to it and the clicked link goes (Load more)
// - form[data-pru-target] swaps on submit; with data-pru-live also while typing: one history entry per typing burst
// - [data-pru-sync="a b"] copies those query params of the current URL into links and fields outside the region
// - form[method=post][data-pru-target] posts through fetch, follows redirects, and swaps 4xx validation HTML in place
// - history push and back/forward re-fetch the region the entry changed; aria-busy while a fetch is slow
// - [data-persist="<key>"] inside the region survives the swap in the place of the new element of that key via `moveBefore`
// - loads the island runtime lazily if a swap delivers `<pru-island>` onto an initially island-less page

import type { PrefetchEntry } from './prefetch'
import type { EntryScroll } from './swap'
import { clearPrefetchCache, countView, fetchKeyOf, getCachedHtml, getDocId, HTML_ACCEPT, inflightPrefetch, isSameDocRegionState, listenIntent, prefetch, prefetchCache, readEntry } from './prefetch'
import { announce, entryScroll, persistedIn, readScrolls, replaceKeeping, restoreScroll, saveScroll, swapInTransition, syncElementAttrs, trackScroll, trustedHtml, writeScrolls } from './swap'

const BUSY_DELAY = 150
const LIVE_DEBOUNCE = 200
const BURST_PAUSE = 1000
const BUILD = 'script[data-pru-build]'
const RUNTIME = 'script[data-pru-runtime]'
const RESEED = Symbol.for('pru.reseed')

function reseedRegion(target: ParentNode): void {
  ;(globalThis as unknown as Record<symbol, ((root?: ParentNode) => void) | undefined>)[RESEED]?.(target)
}

interface RegionState { __pruIdx: number, __pruDoc?: number | undefined, __pruRegion?: string | undefined }

function safeGetAttribute(el: Element, name: string): string | null {
  return Element.prototype.getAttribute.call(el, name)
}

interface Swap {
  url: URL
  region: string
  append?: boolean
  /** `burst`: pushed by the first change of a typing burst, replaced by the rest. */
  history: 'push' | 'replace' | 'burst' | 'none'
  /** Moves focus into the region (a link did it), not for a form the user is typing in. */
  focus?: boolean
  trigger?: Element
  /** Skips the prefetch cache: the region is redrawn because the server's state changed. */
  fresh?: boolean
  /** A form posted to `url`: the swap shows the page its redirect lands on, or swaps 4xx validation HTML in place. */
  post?: { form: HTMLFormElement, body: FormData }
  /** Where the post's redirect ended, or `''` once a non-redirected response arrived (so 4xx/5xx never triggers a second native submit). */
  landed?: string
  /** The scroll a back or forward entry had, put back after the swap. */
  restore?: EntryScroll
  /** Set when the answer came from another build than the page's: its markup expects stylesheets and scripts the tab does not have. */
  stale?: boolean
  /** The page and query shown before a back or forward moved the address, which a view counts against. */
  from?: string
}

const stateOf = (state: unknown): RegionState | undefined =>
  typeof (state as RegionState | null)?.__pruIdx === 'number' ? state as RegionState : undefined

const locPath = (u: { pathname: string, search: string } = location): string => u.pathname + u.search
const controllers = new Map<string, AbortController & { p?: boolean }>()
let idx = 0
let lastRegion: string | undefined
// The page and query the document shows: an entry that differs from it only in its hash needs no fetch.
let shown = ''
// The pages Load more added to the document since its last swap, beside the one it shows: their #hash links scroll too.
const appended = new Set<string>()
let burstOpen = false
let burstTimer: ReturnType<typeof setTimeout> | undefined
let liveTimer: ReturnType<typeof setTimeout> | undefined
const loadedRuntimes = new Set<string>()

function syncDocState(): void {
  const s = stateOf(typeof history === 'undefined' ? undefined : history.state)
  idx = s?.__pruIdx ?? 0
  lastRegion = s?.__pruRegion
  shown = typeof location === 'undefined' ? '' : locPath()
  appended.clear()
  burstOpen = false
}

syncDocState()

const regionSelector = (name: string): string => `[data-pru-region="${CSS.escape(name)}"]`

function findRegion(name: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(regionSelector(name))
}

// A region's path from the outermost one around it: `results/sets` for `sets` inside `results`. The server renders through the outer ones.
function pathOf(region: HTMLElement): string {
  const names: string[] = []
  for (let el: Element | null = region; el !== null; el = el.parentElement?.closest('[data-pru-region]') ?? null)
    names.unshift(el.getAttribute('data-pru-region')!)
  return names.join('/')
}

/** Loads the island runtime lazily when a region swap introduces `<pru-island>` onto an initially island-less page. */
function ensureIslandRuntime(root: ParentNode): void {
  if (root.querySelector('pru-island') === null)
    return
  if (typeof customElements !== 'undefined' && customElements.get('pru-island') !== undefined)
    return
  const src = document.querySelector<HTMLScriptElement>(RUNTIME)?.getAttribute('data-pru-runtime')
  if (!src)
    return
  const url = new URL(src, location.href)
  if (url.origin !== location.origin || loadedRuntimes.has(url.href))
    return
  loadedRuntimes.add(url.href)
  void import(url.href).catch((err) => {
    loadedRuntimes.delete(url.href)
    console.error('[prunelle] failed to load island runtime:', url.href, err)
  })
}

async function load(swap: Swap, region: string, signal: AbortSignal): Promise<PrefetchEntry | undefined> {
  const { url, post } = swap
  const key = fetchKeyOf(url, region)
  const ready = swap.fresh === true || post !== undefined ? undefined : getCachedHtml(key) ?? await inflightPrefetch.get(key)
  if (ready !== undefined) {
    prefetchCache.delete(key)
    return ready
  }
  const res = await fetch(fetchKeyOf(url), { headers: { 'x-pru-region': region, 'accept': HTML_ACCEPT, ...(swap.fresh ? { 'x-pru-refresh': '1' } : {}) }, signal, ...(post && { method: 'POST', body: post.body }) })
  if (post !== undefined) {
    swap.landed = res.redirected ? res.url : ''
    clearPrefetchCache()
  }
  const isHtml = (res.headers.get('content-type') ?? '').includes('text/html')
  const isValidationHtml = post !== undefined && !res.ok && res.status >= 400 && res.status < 500 && isHtml
  if ((!res.ok && !isValidationHtml) || !isHtml) {
    void res.body?.cancel()
    return undefined
  }
  if (isValidationHtml && !res.redirected)
    swap.history = 'none'
  return readEntry(res, fetchKeyOf(url))
}

// A page and an answer that both name their build and name different ones: the tab was opened before a deploy.
function fromOtherBuild(answer: string | null | undefined): boolean {
  const page = document.querySelector(BUILD)?.getAttribute('data-pru-build')
  return typeof answer === 'string' && typeof page === 'string' && answer !== page
}

// The region's inner HTML, the page title and icon, and the region's own attributes: the answer itself when the server sent the region alone, else the region cut out of a full page (a prerendered page, a proxy that dropped the header).
interface Found { content: DocumentFragment, title: string | undefined, icon: string | undefined, attrs: Element | undefined, build: string | null | undefined }

function contentOf(entry: PrefetchEntry, path: string): Found | undefined {
  const template = document.createElement('template')
  const leaf = path.split('/').at(-1)!
  if (entry.region === path || entry.region === leaf) {
    template.innerHTML = trustedHtml(entry.html)
    // The title is HTML text, percent-encoded in the header: a textarea unescapes it.
    const unescape = document.createElement('textarea')
    unescape.innerHTML = trustedHtml(entry.title === null ? '' : decodeURIComponent(entry.title))
    // The region's own attributes, as its tag renders them: parsed as a tag of their own. An answer without the header (a proxy, an older server) leaves them as they are.
    const tag = document.createElement('template')
    if (entry.attrs != null)
      tag.innerHTML = trustedHtml(`<i${decodeURIComponent(entry.attrs)}>`)
    return { content: template.content, title: entry.title === null ? undefined : unescape.value, icon: entry.icon ?? undefined, attrs: tag.content.firstElementChild ?? undefined, build: entry.build }
  }
  const page = new DOMParser().parseFromString(trustedHtml(entry.html), 'text/html')
  const found = page.querySelector(regionSelector(leaf))
  if (found === null)
    return undefined
  template.innerHTML = trustedHtml(found.innerHTML)
  return { content: template.content, title: page.title === '' ? undefined : page.title, icon: page.querySelector('link[rel=icon]')?.getAttribute('href') ?? undefined, attrs: found, build: page.querySelector(BUILD)?.getAttribute('data-pru-build') }
}

function record(url: URL, name: string, mode: 'push' | 'replace' | 'burst'): void {
  clearTimeout(burstTimer)
  // A replace inside the region the entry was made for keeps that region, so back and forward restore the whole of it.
  const before = stateOf(history.state)?.__pruRegion
  const around = mode === 'replace' && before !== undefined && before !== name && findRegion(before)?.contains(findRegion(name)) === true ? before : name
  let push = mode === 'push' || (mode === 'burst' && !burstOpen)
  if (mode === 'burst') {
    burstOpen = true
    burstTimer = setTimeout(() => { burstOpen = false }, BURST_PAUSE)
  }
  else {
    burstOpen = false
  }
  const next = `${locPath(url)}${url.hash}`
  if (next === `${locPath()}${location.hash}`)
    push = false
  const base = { ...(typeof history.state === 'object' && history.state !== null ? history.state : {}), __pruDoc: getDocId(), __pruIdx: idx }
  if (push) {
    // The entry left behind is stamped first, so back and forward can tell it from a page of another document.
    history.replaceState(base, '')
    history.pushState({ __pruDoc: base.__pruDoc, __pruIdx: ++idx, __pruRegion: around }, '', next)
  }
  else {
    history.replaceState({ ...base, __pruRegion: around }, '', next)
  }
  lastRegion = around
  shown = locPath(url)
}

function focusNode(el: Element | null | undefined): void {
  if (el === null || el === undefined)
    return
  if (!el.hasAttribute('tabindex'))
    el.setAttribute('tabindex', '-1')
  ;(el as HTMLElement).focus({ preventScroll: true })
}

// Links and fields the app marked data-pru-sync follow the URL the swap just set.
function syncParams(): void {
  const params = new URL(location.href).searchParams
  for (const el of document.querySelectorAll<HTMLElement>('[data-pru-sync]')) {
    if (el instanceof HTMLAnchorElement) {
      const raw = el.getAttribute('href')
      if (!raw || raw[0] === '#')
        continue
      const url = new URL(el.href, location.href)
      if (url.origin !== location.origin)
        continue
      for (const name of (el.getAttribute('data-pru-sync') ?? '').split(/\s+/).filter(Boolean)) {
        url.searchParams.delete(name)
        for (const value of params.getAll(name))
          url.searchParams.append(name, value)
      }
      el.setAttribute('href', `${url.pathname}${url.search}${url.hash}`)
    }
    else if ((el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) && el !== document.activeElement) {
      if (el.type === 'checkbox' || el.type === 'radio')
        (el as HTMLInputElement).checked = params.getAll(el.name).includes(el.value)
      else
        el.value = params.get(el.name) ?? ''
    }
  }
}

// The links that point at the page the swap landed on say so; the ones that did and no longer do stop.
function syncCurrent(): void {
  const cur = locPath()
  for (const link of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    if (link.origin === location.origin && link.hash === '' && locPath(link) === cur)
      link.setAttribute('aria-current', 'page')
    else if (link.getAttribute('aria-current') === 'page')
      link.removeAttribute('aria-current')
  }
}

function elementOfHash(hash: string): HTMLElement | null {
  let id = hash.slice(1)
  try {
    id = decodeURIComponent(id)
  }
  catch {
    return id ? document.getElementById(id) : null
  }
  return id ? document.getElementById(id) : null
}

async function apply(region: HTMLElement, found: Found, swap: Swap, finalUrl: URL, signal: AbortSignal): Promise<void> {
  const { content, title, icon, attrs } = found
  // A typing burst and an append stay put: a transition freezes the page, and the field being typed in with it.
  const animate = !swap.append && swap.history !== 'burst' && swap.fresh !== true
  await swapInTransition(() => {
    if (signal.aborted || !region.isConnected)
      return
    if (swap.append)
      appended.add(shown)
    else
      appended.clear()
    if (swap.history !== 'none') {
      saveScroll()
      record(finalUrl, swap.region, swap.history)
    }
    const kept = readScrolls(false)
    const first = content.firstElementChild
    if (swap.append) {
      if (swap.trigger !== undefined && region.contains(swap.trigger))
        swap.trigger.remove()
      region.append(content)
    }
    else {
      // A fetch for a region about to be replaced must not land in the new one.
      for (const inner of region.querySelectorAll('[data-pru-region]'))
        controllers.get(inner.getAttribute('data-pru-region')!)?.abort()
      replaceKeeping(region, content)
      // The region's own attributes follow the new page, its name apart.
      if (attrs !== undefined)
        syncElementAttrs(region, attrs, 'data-pru-region')
      writeScrolls(kept)
      if (swap.history !== 'none' && !region.hasAttribute('data-pru-keep-scroll'))
        region.scrollTop = 0
    }
    reseedRegion(region)
    ensureIslandRuntime(region)
    if (title !== undefined)
      document.title = title
    if (icon !== undefined)
      document.querySelector('link[rel=icon]')?.setAttribute('href', icon)
    syncParams()
    syncCurrent()
    if (swap.restore !== undefined)
      restoreScroll(swap.restore)
    else if (!swap.append && swap.history !== 'none')
      elementOfHash(finalUrl.hash)?.scrollIntoView()
    if (swap.focus && !document.activeElement?.closest?.('[data-persist]'))
      focusNode(swap.append ? first : region)
    const label = region.getAttribute('aria-label')
    if (label !== null)
      announce(label)
    window.dispatchEvent(new CustomEvent('pru:region', { detail: { name: swap.region, url: location.href } }))
  }, animate)
}

// Resolves false when the region could not be swapped: no such region, a failed fetch, or an answer without it.
async function swapRegion(swap: Swap): Promise<boolean> {
  const name = swap.region
  if (findRegion(name) === null)
    return false
  if (swap.post && controllers.get(name)?.p)
    return true
  controllers.get(name)?.abort()
  const controller: AbortController & { p?: boolean } = new AbortController()
  if (swap.post)
    controller.p = true
  controllers.set(name, controller)
  const path = pathOf(findRegion(name)!)
  const busy = setTimeout(() => findRegion(name)?.setAttribute('aria-busy', 'true'), BUSY_DELAY)
  try {
    const entry = await load(swap, path, controller.signal)
    if (controller.signal.aborted)
      return true
    const content = entry === undefined ? undefined : contentOf(entry, path)
    const region = findRegion(name)
    if (entry === undefined || content === undefined || region === null)
      return false
    if (fromOtherBuild(content.build)) {
      swap.stale = true
      return false
    }
    const finalUrl = entry.url ? new URL(entry.url, location.href) : swap.url
    if (finalUrl.origin !== location.origin)
      return false
    if (swap.url.hash && !finalUrl.hash)
      finalUrl.hash = swap.url.hash
    else if (swap.post && !finalUrl.hash && locPath(finalUrl) === locPath())
      finalUrl.hash = location.hash
    const twice = swap.append === true ? undefined : persistedIn(content.content).twice
    if (twice !== undefined) {
      console.error(`prunelle: data-persist="${twice}" is on two elements of the region "${name}" that ${finalUrl.pathname}${finalUrl.search} answers: give each its own key. The page loads whole instead.`)
      return false
    }
    // A swap that keeps the path (a filter, a tab, a form result) is not a page view.
    if (finalUrl.pathname !== (swap.from ?? shown).split('?')[0])
      countView(entry.view, finalUrl)
    await apply(region, content, swap, finalUrl, controller.signal)
    return true
  }
  catch (err) {
    return controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')
  }
  finally {
    clearTimeout(busy)
    if (controllers.get(name) === controller) {
      controllers.delete(name)
      findRegion(name)?.removeAttribute('aria-busy')
    }
  }
}

// A swap a link, a form or history asked for: what cannot be swapped loads the whole page. A form already posted and redirected loads the page its redirect reached, never posts twice; one whose post never got a response posts the plain way.
async function navigate(swap: Swap): Promise<void> {
  if (await swapRegion(swap))
    return
  if (swap.post === undefined)
    location.assign(swap.url.href)
  else if (swap.landed)
    location.assign(swap.landed)
  else if (swap.landed === undefined)
    swap.post.form.submit()
}

/** Redraws region `name` from the server at the current address, with no history entry and focus left where it is; reloads the page when the server runs another build; rejects when the page has no such region, the fetch fails or the answer lacks it. */
export async function refreshRegion(name: string): Promise<void> {
  const swap: Swap = { url: new URL(location.href), region: name, history: 'none', fresh: true }
  if (await swapRegion(swap))
    return
  if (swap.stale === true)
    location.reload()
  else
    throw new Error(`prunelle: region "${name}" could not be redrawn from ${location.href}: render a <Region name="${name}"> on this page, and check the server answers it.`)
}

// Read raw attributes via Element.prototype.getAttribute so <input name="action"> cannot DOM-clobber form.action.
const formAttr = (form: HTMLFormElement, name: string, submitter?: HTMLElement | null): string | null =>
  (submitter ? safeGetAttribute(submitter, `form${name}`) : null) ?? safeGetAttribute(form, name)

const formMethod = (form: HTMLFormElement, submitter?: HTMLElement | null): string =>
  (formAttr(form, 'method', submitter) ?? 'get').toLowerCase()

const formAction = (form: HTMLFormElement, submitter?: HTMLElement | null): URL =>
  new URL(formAttr(form, 'action', submitter) ?? '', location.href)

/** The live form on the page that an element is, or belongs to by `form="<id>"` or as a descendant. */
function liveForm(el: Element | null): HTMLFormElement | null {
  const form = el?.isConnected ? (el as HTMLInputElement).form ?? el.closest?.('form') : null
  return form?.matches('[data-pru-live][data-pru-target]') ? form : null
}

function formUrl(form: HTMLFormElement, submitter?: HTMLElement | null): URL {
  const url = formAction(form, submitter)
  // A field left empty stays out of the address, so it names only the filters in use; a button with an empty value clears its name, as a server reading the last value sees natively.
  const cleared = (submitter as HTMLButtonElement | null | undefined)?.value === '' ? submitter!.getAttribute('name') : null
  const params = new URLSearchParams()
  for (const [key, value] of new FormData(form, submitter ?? undefined)) {
    if (typeof value === 'string' && value !== '' && key !== cleared)
      params.append(key, value)
  }
  url.search = params.toString()
  return url
}

function missingRegion(name: string, element: string): boolean {
  if (findRegion(name) !== null)
    return false
  console.error(`prunelle: ${element} targets the region "${name}", and this page has no <Region name="${name}">: add it, or fix the name. The link loads the whole page instead.`)
  return true
}

function linkOf(event: Event): HTMLAnchorElement | null {
  const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href][data-pru-target]') ?? null
  return link === null || link.target !== '' || link.hasAttribute('download') ? null : link
}

const initializedDocs = new WeakSet<Document>()

/** Attaches the core `<Region>` link, form, prefetch, and history listeners to the current document (idempotent per document). */
export function initRegions(): void {
  if (typeof document === 'undefined' || initializedDocs.has(document))
    return
  initializedDocs.add(document)
  syncDocState()

  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return
    const link = linkOf(event)
    if (link === null)
      return
    const url = new URL(link.href, location.href)
    const name = link.getAttribute('data-pru-target')!
    const append = link.hasAttribute('data-pru-append')
    if (url.origin !== location.origin || missingRegion(name, `<a href="${link.getAttribute('href')}">`))
      return
    event.preventDefault()
    // A hash already on the page is a scroll when the document holds the page the link names, with the address keeping its page.
    const page = locPath(url)
    if (!append && (page === shown || appended.has(page)) && elementOfHash(url.hash) !== null) {
      location.hash = url.hash
      return
    }
    void navigate({ url, region: name, append, history: append ? 'replace' : 'push', focus: true, trigger: link })
  }, true)

  document.addEventListener('submit', (event) => {
    const form = event.target as HTMLFormElement
    if (!(form instanceof HTMLFormElement))
      return
    const submitter = (event as SubmitEvent).submitter
    const name = safeGetAttribute(form, 'data-pru-target')
    const method = formMethod(form, submitter)
    if (event.defaultPrevented || name === null || (method !== 'get' && method !== 'post') || missingRegion(name, '<form>'))
      return
    event.preventDefault()
    clearTimeout(liveTimer)
    if (method === 'get')
      void navigate({ url: formUrl(form, submitter), region: name, history: 'push' })
    else
      void navigate({ url: formAction(form, submitter), region: name, history: 'push', post: { form, body: new FormData(form, submitter ?? undefined) } })
  }, true)

  document.addEventListener('input', (event) => {
    const field = event.target as Element | null
    const typed = liveForm(field)
    if (typed === null || formMethod(typed) !== 'get')
      return
    clearTimeout(liveTimer)
    liveTimer = setTimeout(() => {
      // A swap that landed since the key may have replaced the form: send the one on the page now, or nothing.
      const form = liveForm(typed) ?? liveForm(field) ?? liveForm(typed.id === '' ? null : document.getElementById(typed.id))
      const name = form && safeGetAttribute(form, 'data-pru-target')!
      if (name && !missingRegion(name, '<form>'))
        void navigate({ url: formUrl(form!), region: name, history: 'burst' })
    }, LIVE_DEBOUNCE)
  })

  const onIntent = (event: Event) => {
    const link = linkOf(event)
    if (link === null || link.hasAttribute('data-no-prefetch') || link.closest('[data-pru-prefetch]') === null)
      return
    const url = new URL(link.href, location.href)
    if (url.origin === location.origin && locPath(url) !== locPath()) {
      const region = findRegion(link.getAttribute('data-pru-target')!)
      if (region !== null)
        void prefetch(url.href, pathOf(region))
    }
  }
  listenIntent(onIntent)

  // Keep region state aligned when spa() swaps to another document (including popstate back to a document with prior region entries).
  window.addEventListener('pru:navigate', syncDocState)
  ;(globalThis as { __pruR?: (name: string) => void }).__pruR = (name: string) => {
    void swapRegion({ url: new URL(location.href), region: name, history: 'none', fresh: true })
  }
  window.addEventListener('popstate', (event) => {
    if (!isSameDocRegionState(event.state))
      return
    const state = stateOf(event.state)
    const before = shown
    const cur = locPath()
    const sameDocument = cur === before
    shown = cur
    if (state === undefined)
      return
    const name = state.__pruIdx < idx ? lastRegion : state.__pruRegion
    idx = state.__pruIdx
    lastRegion = state.__pruRegion
    burstOpen = false
    const restore = entryScroll(event.state)
    if (name === undefined || sameDocument) {
      // With spa() the browser leaves the scroll to the page, a swap or not.
      if (restore !== undefined && history.scrollRestoration === 'manual')
        restoreScroll(restore)
      return
    }
    void navigate({ url: new URL(location.href), region: name, history: 'none', from: before, ...(restore === undefined ? {} : { restore }) })
  })
  trackScroll()
}
