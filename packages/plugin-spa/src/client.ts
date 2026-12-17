// @prunellejs/spa client bootstrap:
// - Intercepts internal <a> clicks with AbortController cancellation (no dropped rapid clicks)
// - Diffs <head> stylesheets (zero-FOUC load-before-remove), <html lang>, <title>, meta/canonical tags
// - Preserves [data-persist] islands and stateful elements alive via Element.moveBefore across View Transitions swaps
// - Preserves <script data-pru-build> across navigations and verifies same-origin before importing page module scripts
// - Restores scroll position on popstate, scrolls to #hash targets, manages focus & polite live announcements
// - Opt-in prefetch via [data-pru-prefetch] (bounded 8-entry / 15s TTL cache, respects Save-Data)

import type { EntryScroll } from 'prunelle/swap'
import { announce, ANNOUNCER_ID, countView, entryScroll, fetchKeyOf, getCachedHtml, HTML_ACCEPT, inflightPrefetch, isSameDocRegionState, listenIntent, nextDocId, prefetch, prefetchCache, readScrolls, replaceKeeping, restoreScroll, saveScroll, setDocId, swapInTransition, syncElementAttrs, trackScroll, trustedHtml, writeScrolls } from 'prunelle/swap'

export { prefetch }
export { useNavigation } from './navigation'
export type { NavigationState } from './navigation'

const INIT_KEY = Symbol.for('pru.spa.init')
const NAVIGATING_KEY = Symbol.for('pru.navigating')
const emit = (name: string, detail: unknown) => window.dispatchEvent(new CustomEvent(name, { detail }))
const setNavigating = (busy: boolean) => {
  ;(window as unknown as Record<symbol, boolean | undefined>)[NAVIGATING_KEY] = busy
  emit('pru:navigating', busy)
}

let activeController: AbortController | undefined
let currentDocKey = typeof location !== 'undefined' ? `${location.pathname}${location.search}` : ''

// Framework inline styles shipped in <head> so SPA navigation never injects unhashed <style> tags.
const PRUNELLE_BUILTIN_STYLES = new Set([
  'pru-island,pru-slot{display:contents}',
  'pru-s{display:contents}',
  'pru-island,pru-slot,pru-s{display:contents}',
])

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

// Inline <style> blocks present on initial document load already have their SHA-256 hashes in this document's CSP.
const initialInlineStyles = new Set<string>(
  typeof document !== 'undefined'
    ? [...document.querySelectorAll('style')].map(s => s.textContent ?? '').filter(Boolean)
    : [],
)

function hasStrictStyleCsp(csp: string | null | undefined): boolean {
  if (!csp)
    return false
  const directives = new Map<string, string>()
  for (const part of csp.split(';')) {
    const trimmed = part.trim()
    if (!trimmed)
      continue
    const space = trimmed.search(/\s/)
    const name = (space === -1 ? trimmed : trimmed.slice(0, space)).toLowerCase()
    const value = space === -1 ? '' : trimmed.slice(space + 1)
    if (!directives.has(name))
      directives.set(name, value)
  }
  const effective = directives.get('style-src-elem') ?? directives.get('style-src') ?? directives.get('default-src')
  return effective !== undefined && !effective.includes("'unsafe-inline'")
}

// A static export has no header: its policy is a <meta>, and every policy applies at once, so one strict policy is enough.
function hasBlockedInlineStyle(nextDoc: Document, csp: string | null | undefined): boolean {
  if (!hasStrictStyleCsp(csp) && !hasStrictStyleCsp(nextDoc.querySelector('meta[http-equiv="content-security-policy" i]')?.getAttribute('content')))
    return false
  for (const style of nextDoc.querySelectorAll('style')) {
    const txt = style.textContent ?? ''
    if (txt && !PRUNELLE_BUILTIN_STYLES.has(txt) && !initialInlineStyles.has(txt))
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

const SYNC_HEAD_SELECTOR = 'meta[name="description"],meta[name="robots"],meta[property^="og:"],meta[name^="twitter:"],link[rel="canonical"],link[rel="alternate"][hreflang],link[rel="icon"],link[rel="apple-touch-icon"],link[rel="mask-icon"],script[type="application/ld+json"]'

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

function isFocusedPersistedField(): boolean {
  const active = document.activeElement
  if (active === null || active === document.body || active.closest('[data-persist]') === null)
    return false
  return active instanceof HTMLInputElement
    || active instanceof HTMLTextAreaElement
    || active instanceof HTMLSelectElement
    || (active as HTMLElement).isContentEditable === true
}

// Whether the browser has a feature named `Interface.member` or `css:<declaration>`.
function hasFeature(token: string): boolean {
  if (token.startsWith('css:'))
    return CSS.supports(token.slice(4))
  const [iface, member] = token.split('.')
  const proto = (globalThis as unknown as Record<string, { prototype?: object } | undefined>)[iface!]?.prototype
  return proto !== undefined && member! in proto
}

// A page's own inline script does not run after a swap, so a plugin that needs a module there marks its script `data-pru-swap-import="<url>"`, with the features that make it unnecessary in `data-pru-swap-unless`.
function importSwapScripts(nextDoc: Document): void {
  for (const script of nextDoc.querySelectorAll<HTMLScriptElement>('script[data-pru-swap-import]')) {
    const url = new URL(script.dataset.pruSwapImport!, location.href)
    if (url.origin === location.origin && !script.dataset.pruSwapUnless?.split(' ').every(hasFeature))
      void import(url.href)
  }
}

/** Imports new same-origin head module scripts (e.g. core's region client) and preserves `data-pru-build` / `data-pru-runtime` across navigations. */
function syncHeadModuleScripts(nextDoc: Document): void {
  const existingSrcs = new Set<string>()
  let hostScript: HTMLScriptElement | null = null
  for (const cur of document.head.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    hostScript ??= cur
    const raw = cur.getAttribute('src')
    if (raw)
      existingSrcs.add(new URL(raw, location.href).href)
  }
  for (const script of nextDoc.head.querySelectorAll<HTMLScriptElement>('script[type="module"][src]')) {
    const rawSrc = script.getAttribute('src')
    if (!rawSrc)
      continue
    const scriptUrl = new URL(rawSrc, location.href)
    if (scriptUrl.origin !== location.origin)
      continue
    const buildId = script.getAttribute('data-pru-build')
    const runtimeSrc = script.getAttribute('data-pru-runtime')
    if (buildId !== null && document.head.querySelector('script[data-pru-build]') === null) {
      // Stamp on an existing module script (or a non-executable JSON script tag) so strict CSP + Trusted Types never block setting `script.src`.
      const target = hostScript ?? document.head.appendChild(Object.assign(document.createElement('script'), { type: 'application/json' }))
      target.setAttribute('data-pru-build', buildId)
      if (runtimeSrc !== null && !target.hasAttribute('data-pru-runtime'))
        target.setAttribute('data-pru-runtime', runtimeSrc)
    }
    if (!existingSrcs.has(scriptUrl.href)) {
      existingSrcs.add(scriptUrl.href)
      void import(scriptUrl.href).catch((err) => {
        console.error('[prunelle] failed to load module script:', scriptUrl.href, err)
      })
    }
  }
}

async function prepareHeadStyles(nextDoc: Document): Promise<{ commit: () => void, abort: () => void }> {
  const currentLinks = [...document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')]
  const currentByHref = new Map<string, HTMLLinkElement>()
  for (const el of currentLinks)
    currentByHref.set(el.getAttribute('href') ?? '', el)

  const nextHrefs = new Set<string>()
  // Every link this call puts in the head: the added ones and the copies of kept ones that had to move.
  const added: HTMLLinkElement[] = []
  const moved: HTMLLinkElement[] = []
  const waitLoads: Promise<void>[] = []
  const track = (link: HTMLLinkElement): void => {
    waitLoads.push(new Promise<void>((resolve) => {
      link.addEventListener('load', () => resolve(), { once: true })
      link.addEventListener('error', () => resolve(), { once: true })
    }))
    added.push(link)
  }

  // The next page's stylesheets in the order it serves them, each as the link that stands for it here: the kept one, or a copy of the served one with every attribute it came with.
  const order: HTMLLinkElement[] = []
  for (const nextEl of nextDoc.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const href = nextEl.getAttribute('href') ?? ''
    if (!href)
      continue
    nextHrefs.add(href)
    order.push(currentByHref.get(href) ?? document.importNode(nextEl, true))
  }

  // Layer order and cascade follow the order the next page serves, kept links included. A kept link taken out and put back would leave the page unstyled until it loaded again: a copy takes the place, and the original goes once the copy loaded.
  let last: HTMLLinkElement | undefined
  for (const [at, link] of order.entries()) {
    let el = link
    const fresh = !el.isConnected
    if (last === undefined) {
      const firstKept = order.find(other => other.isConnected)
      if (fresh && firstKept !== undefined)
        firstKept.before(el)
      else if (fresh)
        document.head.append(el)
    }
    else if (fresh || !(last.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      if (!fresh) {
        moved.push(el)
        el = el.cloneNode() as HTMLLinkElement
        order[at] = el
      }
      last.after(el)
    }
    if (!currentLinks.includes(el))
      track(el)
    last = el
  }

  if (waitLoads.length > 0)
    await Promise.race([Promise.all(waitLoads), new Promise<void>(r => setTimeout(r, 1500))])

  return {
    abort() {
      for (const el of added)
        el.remove()
    },
    commit() {
      for (const [href, el] of currentByHref) {
        if (!nextHrefs.has(href))
          el.remove()
      }
      for (const el of moved)
        el.remove()
      // Sync non-builtin <head> <style> tags (skipping pru-island/pru-s styles already covered in <head>).
      const nextHeadStyles = new Set<string>()
      for (const nextStyle of nextDoc.head.querySelectorAll('style')) {
        const txt = nextStyle.textContent ?? ''
        if (txt && !PRUNELLE_BUILTIN_STYLES.has(txt))
          nextHeadStyles.add(txt)
      }
      const existingStyles = new Set<string>()
      for (const curStyle of document.head.querySelectorAll('style')) {
        const txt = curStyle.textContent ?? ''
        if (!PRUNELLE_BUILTIN_STYLES.has(txt) && !nextHeadStyles.has(txt))
          curStyle.remove()
        else if (txt)
          existingStyles.add(txt)
      }
      for (const nextStyle of nextDoc.head.querySelectorAll('style')) {
        const txt = nextStyle.textContent ?? ''
        if (txt && !PRUNELLE_BUILTIN_STYLES.has(txt) && !existingStyles.has(txt)) {
          document.head.appendChild(document.importNode(nextStyle, true))
          existingStyles.add(txt)
        }
      }
      // Sync <html lang>, <html dir>, <title>, and head metadata tags
      const nextLang = nextDoc.documentElement.getAttribute('lang')
      if (nextLang)
        document.documentElement.setAttribute('lang', nextLang)
      const nextDir = nextDoc.documentElement.getAttribute('dir')
      if (nextDir)
        document.documentElement.setAttribute('dir', nextDir)
      else
        document.documentElement.removeAttribute('dir')
      document.title = nextDoc.title

      for (const oldMeta of document.head.querySelectorAll(SYNC_HEAD_SELECTOR))
        oldMeta.remove()
      for (const nextMeta of nextDoc.head.querySelectorAll(SYNC_HEAD_SELECTOR))
        document.head.appendChild(document.importNode(nextMeta, true))
    },
  }
}

async function fetchPageHtml(fetchKey: string, signal: AbortSignal): Promise<{ html: string, url: string, csp: string | null | undefined, view?: string | null | undefined } | undefined> {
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
  const res = await fetch(fetchKey, {
    headers: { 'x-pru-spa': '1', accept: HTML_ACCEPT },
    signal,
  })
  if (signal.aborted)
    return undefined
  // An error page is html too: it is swapped in as it came, since a full navigation would fetch it a second time.
  if (!(res.headers.get('content-type') ?? '').includes('text/html')) {
    void res.body?.cancel()
    return undefined
  }
  return { html: await res.text(), url: res.url || fetchKey, csp: res.headers.get('content-security-policy') }
}

export async function navigate(url: string, push = true, restore?: EntryScroll, targetDocId?: number): Promise<void> {
  const wasBusy = activeController !== undefined
  // Abort any in-flight navigation so rapid clicks always win immediately
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller
  if (!wasBusy)
    setNavigating(true)
  const root = document.documentElement
  const busy = setTimeout(() => root.setAttribute('data-pru-navigating', ''), 150)

  const targetUrl = new URL(url, location.href)
  const hash = targetUrl.hash
  const fetchKey = fetchKeyOf(targetUrl)

  try {
    const fetched = await fetchPageHtml(fetchKey, controller.signal)
    if (controller.signal.aborted)
      return
    if (fetched === undefined) {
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
      if (push)
        saveScroll()
      // Elements that keep their scroll by key keep it into the next page.
      const kept = readScrolls(false)

      const existingAnnouncer = document.getElementById(ANNOUNCER_ID)

      headPrep.commit()

      // Swap body children in place via shared moveBefore helper so persisted islands, iframes, and focused inputs stay alive.
      const nextContent = document.createDocumentFragment()
      nextContent.append(...nextDoc.body.childNodes)
      syncElementAttrs(document.body, nextDoc.body)
      replaceKeeping(document.body, nextContent, existingAnnouncer !== null ? new Set([existingAnnouncer]) : undefined)
      if (existingAnnouncer !== null)
        document.body.append(existingAnnouncer)

      if (push) {
        const newDocId = nextDocId()
        setDocId(newDocId)
        history.pushState({ __pruDoc: newDocId }, '', nextFullUrl)
      }
      else {
        setDocId(targetDocId ?? nextDocId())
      }
      currentDocKey = `${nextParsed.pathname}${nextParsed.search}`
      writeScrolls(kept)
      syncHeadModuleScripts(nextDoc)
      importSwapScripts(nextDoc)

      let anchor: HTMLElement | null = null
      if (restore !== undefined)
        restoreScroll(restore)
      else
        anchor = scrollToHash(hash)

      if (anchor !== null || !isFocusedPersistedField())
        focusPrimaryLandmark(anchor)
      announce(document.title)

      ;(globalThis as unknown as Record<symbol, ((root?: ParentNode) => void) | undefined>)[Symbol.for('pru.reseed')]?.(document)
      emit('pru:navigate', { url: nextFullUrl })
    }

    countView(view, nextParsed)
    await swapInTransition(applySwap)
    if (!committed && controller.signal.aborted)
      headPrep.abort()
  }
  catch (err) {
    if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError'))
      return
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

if (typeof document !== 'undefined') {
  const doc = document as Document & Record<symbol, boolean | undefined>
  if (!doc[INIT_KEY]) {
    doc[INIT_KEY] = true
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
      void navigate(url.href, true)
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

    // A plain GET form is a navigation too, so a search box or a filter keeps [data-persist] islands alive; a POST form, a form of a region, one with a file input and one that opts out are left to the browser.
    document.addEventListener('submit', (event) => {
      const form = event.target as HTMLFormElement
      const sub = event.submitter
      // The attributes, not form.action: a field named "action" shadows the property.
      const attr = (name: string): string | null => sub?.getAttribute(`form${name}`) ?? form.getAttribute(name)
      const action = new URL(attr('action') ?? '', location.href)
      if (event.defaultPrevented || form.matches('[data-pru-target]') || form.closest('[data-no-spa]') || !['', '_self'].includes(attr('target') ?? '') || !/^(?:get)?$/i.test(attr('method') ?? '') || !isEligibleUrl(action))
        return
      const data = new FormData(form, sub)
      // A file would be written as "[object File]": the browser sends its name.
      if ([...data.values()].some(value => typeof value !== 'string'))
        return
      action.search = new URLSearchParams(data as never).toString()
      event.preventDefault()
      void navigate(action.href, true)
    })

    // A region swap moves the address too, so a later #hash entry of that address is no new page.
    window.addEventListener('pru:region', () => { currentDocKey = `${location.pathname}${location.search}` })
    window.addEventListener('popstate', (event) => {
      const nextDocKey = `${location.pathname}${location.search}`
      const st = event.state as { __pruIdx?: number, __pruDoc?: number } | null
      if (nextDocKey === currentDocKey) {
        // The newest entry wins: a slower page still in flight must not land under this address.
        activeController?.abort()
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
      void navigate(location.href, false, entryScroll(st), targetDocId)
    })
    // The browser's own restoring would fight the one the swap does, once the new page is in.
    history.scrollRestoration = 'manual'
    trackScroll()
  }
}
