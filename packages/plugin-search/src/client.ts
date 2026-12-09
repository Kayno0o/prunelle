// Browser-safe client helpers for @prunellejs/search/client (zero Node/Bun/server imports).

import type {
  LandingHighlightOptions,
  SearchCommandItem,
  SearchCommandSource,
  SearchHit,
  SearchIndex,
  SearchLoadOptions,
  SearchSiteOptions,
  SearchSourceOptions,
} from './types'
import { buildExcerpt, highlightMatches, normalizeText, queryIndex, renderHighlightedHtml, tokenize } from './engine'

export { highlightMatches, normalizeText, queryIndex, renderHighlightedHtml, tokenize }
export type {
  HighlightSegment,
  LandingHighlightOptions,
  SearchCommandItem,
  SearchCommandSource,
  SearchDocument,
  SearchHit,
  SearchIndex,
  SearchIndexDocument,
  SearchLoadOptions,
  SearchQueryOptions,
  SearchSiteOptions,
  SearchSourceOptions,
} from './types'

const indexCache = new Map<string, Promise<SearchIndex>>()
const SKIP_HIGHLIGHT_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'MARK', 'SVG'])
const TEXT_FRAGMENT_RE = /(?:^|&)text=([^&]+)/i

function cleanIndexBase(indexPath: string | undefined): string {
  const raw = (indexPath ?? 'search-index').trim().replace(/^\/+|\/+$/g, '')
  return raw.length > 0 ? `/${raw}` : ''
}

function detectDocumentLocale(): string | undefined {
  if (typeof document === 'undefined')
    return undefined
  const lang = document.documentElement?.lang?.trim()
  return lang && lang.length > 0 ? lang : undefined
}

function candidateUrls(options: SearchLoadOptions | undefined): string[] {
  if (options?.indexUrl !== undefined && options.indexUrl.length > 0)
    return [options.indexUrl]

  const base = cleanIndexBase(options?.indexPath)
  const fallback = (options?.defaultLocale ?? 'en').trim() || 'en'
  const rawLocale = (options?.locale ?? detectDocumentLocale() ?? fallback).trim() || fallback
  const locales: string[] = [rawLocale]
  const lower = rawLocale.toLowerCase()
  const dash = lower.indexOf('-')
  if (dash > 0) {
    const primary = lower.slice(0, dash)
    if (!locales.includes(primary))
      locales.push(primary)
  }
  else if (!locales.includes(lower)) {
    locales.push(lower)
  }
  if (!locales.includes(fallback))
    locales.push(fallback)

  return locales.map(loc => `${base}/${encodeURIComponent(loc)}.json`)
}

async function fetchFirstValidIndex(urls: readonly string[], fetchImpl: typeof globalThis.fetch): Promise<SearchIndex> {
  let lastStatus = 0
  for (const url of urls) {
    const res = await fetchImpl(url, { headers: { accept: 'application/json' } })
    if (res.ok) {
      const data = (await res.json()) as Partial<SearchIndex>
      if (data.version === 2 && Array.isArray(data.documents) && Array.isArray(data.terms) && Array.isArray(data.postings)) {
        return {
          version: 2,
          locale: typeof data.locale === 'string' ? data.locale : 'en',
          ...(typeof data.generatedAt === 'string' ? { generatedAt: data.generatedAt } : {}),
          documents: data.documents,
          terms: data.terms,
          postings: data.postings,
        }
      }
      throw new Error(`prunelle: invalid search index JSON at "${url}": expected a version 2 index (documents, terms, postings), rebuild the site with this @prunellejs/search`)
    }
    lastStatus = res.status
    if (res.status !== 404)
      throw new Error(`prunelle: failed to load search index "${url}" (HTTP ${res.status})`)
  }
  throw new Error(`prunelle: search index not found (tried ${urls.join(', ')}; HTTP ${lastStatus})`)
}

/** Lazily fetches and caches the locale's built search index JSON. */
export function loadSearchIndex(options?: SearchLoadOptions): Promise<SearchIndex> {
  const urls = candidateUrls(options)
  const cacheKey = urls.join('|')
  const cached = indexCache.get(cacheKey)
  if (cached !== undefined)
    return cached

  const fetchImpl = options?.fetch ?? globalThis.fetch
  const pending = fetchFirstValidIndex(urls, fetchImpl).catch((err) => {
    indexCache.delete(cacheKey)
    throw err
  })
  indexCache.set(cacheKey, pending)
  return pending
}

/** Clears the in-memory index fetch cache (useful in tests or locale switches). */
export function clearSearchCache(): void {
  indexCache.clear()
}

/** Lazily loads the site's locale search index on first call and returns ranked matches for `query`. */
export async function searchSite(query: string, options?: SearchSiteOptions): Promise<SearchHit[]> {
  if (query.trim().length === 0)
    return []
  const index = await loadSearchIndex(options)
  return queryIndex(index, query, options)
}

function appendHighlightParam(href: string, paramName: string, query: string): string {
  const trimmed = query.trim()
  if (trimmed.length === 0)
    return href
  const hashIdx = href.indexOf('#')
  const beforeHash = hashIdx === -1 ? href : href.slice(0, hashIdx)
  const hash = hashIdx === -1 ? '' : href.slice(hashIdx)
  const sep = beforeHash.includes('?') ? '&' : '?'
  return `${beforeHash}${sep}${encodeURIComponent(paramName)}=${encodeURIComponent(trimmed)}${hash}`
}

function defaultHitToCommandItem(hit: SearchHit, query: string, options: SearchSourceOptions | undefined): SearchCommandItem {
  const param = options?.highlightParam === true
    ? 'highlight'
    : typeof options?.highlightParam === 'string' && options.highlightParam.length > 0
      ? options.highlightParam
      : undefined
  const href = param !== undefined ? appendHighlightParam(hit.url, param, query) : hit.url
  return {
    id: hit.url,
    label: hit.title,
    ...(hit.excerpt.length > 0 ? { description: hit.excerpt } : {}),
    ...(options?.group !== undefined ? { group: options.group } : {}),
    href,
  }
}

/**
 * Returns a lazy `CommandSource` compatible with `<CommandPalette source={createSearchSource()} />` from `@prunellejs/ui`.
 * The locale JSON index is never fetched on page load — only once the palette opens and queries the source.
 */
export function createSearchSource(options?: SearchSourceOptions): SearchCommandSource {
  const mapHit = options?.mapHit ?? ((hit: SearchHit, query: string) => defaultHitToCommandItem(hit, query, options))
  return {
    async search(query: string): Promise<SearchCommandItem[]> {
      const index = await loadSearchIndex(options)
      const trimmed = query.trim()
      if (trimmed.length === 0) {
        if (options?.showEmptyResults !== true)
          return []
        const cap = options.limit ?? 8
        const excerptLen = options.excerptLength ?? 140
        return index.documents.slice(0, cap).map(doc => mapHit({
          url: doc.url,
          title: doc.title,
          excerpt: buildExcerpt(doc.description ?? doc.excerpt, [], excerptLen),
          score: 0,
          headings: doc.headings,
          locale: doc.locale,
          matchedTerms: [],
        }, ''))
      }
      const hits = queryIndex(index, trimmed, options)
      return hits.map(hit => mapHit(hit, trimmed))
    },
  }
}

function extractLandingQuery(options: LandingHighlightOptions | undefined): string {
  if (options?.query !== undefined)
    return options.query.trim()
  if (typeof window === 'undefined')
    return ''
  const param = options?.param ?? 'highlight'
  const searchParams = new URLSearchParams(window.location.search)
  const fromParam = searchParams.get(param)?.trim()
  if (fromParam)
    return fromParam
  const hash = window.location.hash
  const marker = ':~:'
  const markerIdx = hash.indexOf(marker)
  if (markerIdx !== -1) {
    const directive = hash.slice(markerIdx + marker.length)
    const match = TEXT_FRAGMENT_RE.exec(directive)
    if (match?.[1]) {
      try {
        return decodeURIComponent(match[1]).replace(/,/g, ' ').trim()
      }
      catch {
        return match[1].replace(/,/g, ' ').trim()
      }
    }
  }
  return ''
}

function shouldSkipElement(el: Element | null): boolean {
  let cur: Element | null = el
  while (cur !== null) {
    if (SKIP_HIGHLIGHT_TAGS.has(cur.tagName.toUpperCase()) || cur.hasAttribute('data-search-ignore'))
      return true
    cur = cur.parentElement
  }
  return false
}

function collectTextNodes(root: Element): Text[] {
  const nodes: Text[] = []
  const stack: Node[] = [root]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.nodeType === 3) {
      if ((node.nodeValue ?? '').trim().length > 0 && !shouldSkipElement(node.parentElement))
        nodes.push(node as Text)
      continue
    }
    if (node.nodeType === 1) {
      const el = node as Element
      if (SKIP_HIGHLIGHT_TAGS.has(el.tagName.toUpperCase()) || el.hasAttribute('data-search-ignore'))
        continue
      const children = el.childNodes
      for (let i = children.length - 1; i >= 0; i--)
        stack.push(children[i]!)
    }
  }
  return nodes
}

/**
 * Highlights matches from `?highlight=...` or `#~:text=...` inside the landing page's main content.
 * Returns the number of `<mark data-search-highlight="true">` nodes inserted.
 */
export function highlightLandingMatches(options?: LandingHighlightOptions): number {
  if (typeof document === 'undefined')
    return 0
  const query = extractLandingQuery(options)
  if (query.length === 0)
    return 0
  const root = options?.root ?? document.querySelector('main') ?? document.body
  if (root === null)
    return 0

  const locale = detectDocumentLocale()
  const textNodes = collectTextNodes(root)
  let totalMarks = 0
  let firstMark: HTMLElement | undefined

  for (const textNode of textNodes) {
    const raw = textNode.nodeValue ?? ''
    const segments = highlightMatches(raw, query, locale)
    if (!segments.some(seg => seg.match))
      continue
    const frag = document.createDocumentFragment()
    for (const seg of segments) {
      if (!seg.match) {
        frag.appendChild(document.createTextNode(seg.text))
      }
      else {
        const mark = document.createElement('mark')
        mark.setAttribute('data-search-highlight', 'true')
        mark.textContent = seg.text
        frag.appendChild(mark)
        firstMark ??= mark
        totalMarks++
      }
    }
    textNode.parentNode?.replaceChild(frag, textNode)
  }

  if (options?.scroll !== false && firstMark !== undefined && typeof firstMark.scrollIntoView === 'function')
    firstMark.scrollIntoView({ behavior: 'smooth', block: 'center' })

  return totalMarks
}
