// The fetch cache core `<Region>` swaps and `@prunellejs/spa` share: a link inside `[data-pru-prefetch]` is fetched on hover or focus, and the swap that follows takes the answer from here.

export interface PrefetchEntry {
  html: string
  url: string
  ts: number
  /** The `x-pru-region` the server answered with: the region's HTML alone, not a whole page. */
  region: string | null
  /** The percent-encoded `x-pru-title` of a region answer: the title the page has at this URL. */
  title: string | null
  /** The `x-pru-icon` (a URL) and the percent-encoded `x-pru-attrs` of a region answer: the page's tab icon, and the region element's own attributes. */
  icon?: string | null | undefined
  attrs?: string | null | undefined
  /** The `x-pru-build` of a region answer: the build whose scripts and stylesheets its markup expects. */
  build?: string | null | undefined
  /** Response Content-Security-Policy header, used by `spa()` to detect blocked destination `<style>` tags. */
  csp?: string | null | undefined
  /** The `x-pru-view` the server answered a prefetch with: where to post the page when the visitor opens it, since a cache hit makes no request for the server to count. */
  view?: string | null | undefined
}

export const HTML_ACCEPT = 'text/html'
const PREFETCH_TTL = 15_000
const PREFETCH_MAX = 8
// A prefetch past this many in flight is dropped: the click fetches the page as usual.
const PREFETCH_PARALLEL = 3
const HOVER_INTENT = 80
export const prefetchCache = new Map<string, PrefetchEntry>()
export const inflightPrefetch = new Map<string, Promise<PrefetchEntry | undefined>>()
let gen = 0

export function clearPrefetchCache(): void {
  gen++
  prefetchCache.clear()
  inflightPrefetch.clear()
}

;(globalThis as { __pruCP?: () => void }).__pruCP = clearPrefetchCache

// Document generation counter shared by core `<Region>` swaps and `spa()` so popstate separates same-doc region swaps from cross-doc page navigations.
function initialDocId(): number {
  const st = typeof history === 'undefined' ? undefined : history.state as { __pruDoc?: unknown } | null
  return typeof st?.__pruDoc === 'number' ? st.__pruDoc : 0
}

let currentDocId = initialDocId()
let maxDocId = currentDocId

export function getDocId(): number {
  return currentDocId
}

export function setDocId(id: number): void {
  currentDocId = id
  if (id > maxDocId)
    maxDocId = id
}

export function nextDocId(): number {
  return ++maxDocId
}

export function isSameDocRegionState(state: unknown): boolean {
  const s = state as { __pruIdx?: unknown, __pruDoc?: unknown } | null
  return typeof s?.__pruIdx === 'number' && (s.__pruDoc === undefined || s.__pruDoc === currentDocId)
}

/** The cache key of a page, or of one region of it, given by its path from the outermost region (`results/sets`). */
export function fetchKeyOf(url: URL, region?: string): string {
  const key = `${url.origin}${url.pathname}${url.search}`
  return region === undefined ? key : `${region} ${key}`
}

export function getCachedHtml(href: string): PrefetchEntry | undefined {
  const hit = prefetchCache.get(href)
  if (hit === undefined)
    return undefined
  if (Date.now() - hit.ts > PREFETCH_TTL) {
    prefetchCache.delete(href)
    return undefined
  }
  return hit
}

function putCachedHtml(href: string, entry: PrefetchEntry): void {
  prefetchCache.delete(href)
  prefetchCache.set(href, entry)
  if (prefetchCache.size > PREFETCH_MAX)
    prefetchCache.delete(prefetchCache.keys().next().value!)
}

/** Tells the server a page was opened from the cache, when it asked to be told. */
export function countView(view: string | null | undefined, url: URL): void {
  if (view)
    navigator.sendBeacon(view, `${url.pathname}${url.search}`)
}

/** Reads a `PrefetchEntry` from an HTML `Response`. */
export async function readEntry(res: Response, fallbackUrl: string): Promise<PrefetchEntry> {
  const g = (k: string) => res.headers.get(k)
  return { html: await res.text(), url: res.url || fallbackUrl, ts: Date.now(), region: g('x-pru-region'), title: g('x-pru-title'), icon: g('x-pru-icon'), attrs: g('x-pru-attrs'), build: g('x-pru-build'), csp: g('content-security-policy'), view: g('x-pru-view') }
}

export async function prefetch(url: string, region?: string): Promise<void> {
  const clean = new URL(url, location.href)
  clean.hash = ''
  const key = fetchKeyOf(clean, region)
  if (getCachedHtml(key) || inflightPrefetch.has(key) || inflightPrefetch.size >= PREFETCH_PARALLEL)
    return
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData)
    return

  const g = gen
  const task = (async (): Promise<PrefetchEntry | undefined> => {
    try {
      const res = await fetch(clean.href, { headers: { ...(region === undefined ? { 'x-pru-spa': '1' } : { 'x-pru-region': region }), 'accept': HTML_ACCEPT, 'purpose': 'prefetch' } })
      if (!res.ok || !(res.headers.get('content-type') ?? '').includes('text/html')) {
        void res.body?.cancel()
        return undefined
      }
      const entry = await readEntry(res, clean.href)
      if (g === gen)
        putCachedHtml(key, entry)
      return entry
    }
    catch {
      return undefined
    }
    finally {
      if (g === gen)
        inflightPrefetch.delete(key)
    }
  })()
  inflightPrefetch.set(key, task)
  await task
}

/** Runs `run` on keyboard focus at once, and on a pointer that rests 80 ms over a target, not on one sweeping across. */
export function listenIntent(run: (event: Event) => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  document.addEventListener('pointerover', (event) => {
    clearTimeout(timer)
    timer = setTimeout(run, HOVER_INTENT, event)
  }, { passive: true })
  document.addEventListener('pointerout', () => clearTimeout(timer), { passive: true })
  document.addEventListener('focusin', run, { passive: true })
}
