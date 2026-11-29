// Shared browser-safe types for @prunellejs/search and @prunellejs/search/client.

import type { RateLimit, RequestContext } from 'prunelle/server'

export interface SearchDocument {
  /** Normalized site-relative URL path (e.g. '/docs/routing' or '/fr/docs/routing'). */
  url: string
  /** Page or entry title. */
  title: string
  /** Extracted h1–h3 headings. */
  headings: string[]
  /** Plain searchable body text. */
  body: string
  /** Document locale (e.g. 'en', 'fr'). */
  locale: string
  /** Optional short description used as fallback excerpt. */
  description?: string | undefined
  /** Optional keywords/tags associated with the document. */
  tags?: string[] | undefined
}

/** What the index keeps of a page: everything but its body, whose words live in `terms`/`postings`, and the lead of the body as `excerpt`. */
export interface SearchIndexDocument {
  url: string
  title: string
  headings: string[]
  /** The lead of the page body (its description or headings when it has no body), shown under a hit. */
  excerpt: string
  locale: string
  description?: string | undefined
  tags?: string[] | undefined
}

/** The body words of an index: `terms` sorted, `postings[i]` the documents holding `terms[i]` as `gap * 6 + min(count, 6) - 1`. */
export interface SearchIndexTerms {
  terms: string[]
  postings: number[][]
}

export interface SearchIndex extends SearchIndexTerms {
  version: 2
  locale: string
  /** Only when the build passed one: an index without it is the same file for the same pages, so its ETag survives a deploy. */
  generatedAt?: string | undefined
  documents: SearchIndexDocument[]
}

/** An index built before version 2: whole page bodies, indexed on first query. */
export interface LegacySearchIndex {
  version: 1
  locale: string
  generatedAt?: string | undefined
  documents: SearchDocument[]
}

export interface SearchHit {
  url: string
  title: string
  excerpt: string
  score: number
  headings: string[]
  locale: string
  matchedTerms: string[]
}

export interface HighlightSegment {
  text: string
  match: boolean
}

export interface SearchQueryOptions {
  /** Maximum number of ranked hits to return (default: 20). */
  limit?: number | undefined
  /** Maximum excerpt length in characters (default: 180). */
  excerptLength?: number | undefined
  /** Restrict results to a specific locale. */
  locale?: string | undefined
}

export interface BuildSearchIndexOptions {
  /** Locale label stored on the built index (default: 'en'). */
  locale?: string | undefined
  /** Maximum number of body characters indexed per document (default: 20000). */
  maxBodyLength?: number | undefined
  /** The excerpt length a search shows (default: 180); each document stores twice that of its body. */
  excerptLength?: number | undefined
  /** A timestamp written into the index (default: none, so the same pages give the same file). */
  generatedAt?: string | undefined
}

export interface SearchPageLabels {
  title?: string | undefined
  heading?: string | undefined
  inputLabel?: string | undefined
  placeholder?: string | undefined
  submit?: string | undefined
  emptyPrompt?: string | undefined
  noResults?: string | undefined
  oneResult?: string | undefined
  manyResults?: string | undefined
}

export interface SearchBuildData {
  indexPath: string
  defaultLocale: string
  locales: string[]
  /** Map of locale -> emitted public relative path (e.g. 'search-index/en.json'). */
  files: Record<string, string>
  /** Prebuilt per-locale indexes embedded in build data so `--compile` binaries work without `dist/public` on disk. */
  indexes?: Record<string, SearchIndex> | undefined
  /** Route patterns of the app, so an index built at runtime keeps only the entries the app routes. */
  routes?: string[] | undefined
}

export interface SearchPluginOptions {
  /** Public directory under which `<locale>.json` indexes are emitted (default: 'search-index'). */
  indexPath?: string | undefined
  /** Zero-JS GET search page route, or `false` to disable (default: '/search'). */
  route?: string | false | undefined
  /** Default locale used when i18n and `<html lang>` are absent (default: 'en'). */
  defaultLocale?: string | undefined
  /** Pathnames or prefixes (e.g. '/admin' or '/drafts/*') excluded from indexing. */
  exclude?: readonly string[] | undefined
  /** Include pages marked `<meta name="robots" content="noindex">` (default: false). */
  includeNoindex?: boolean | undefined
  /** Maximum body characters stored per indexed document (default: 20000). */
  maxBodyLength?: number | undefined
  /** Default result limit for the built-in `/search` page (default: 20). */
  limit?: number | undefined
  /** Default excerpt length for the built-in `/search` page (default: 180). */
  excerptLength?: number | undefined
  /** Searches one client may run on the built-in `/search` page (default: 60 per minute per address; `false` disables). */
  rateLimit?: RateLimit<RequestContext> | false | undefined
  /** Extra documents merged into the index alongside prerendered pages and content collections. */
  documents?: readonly SearchDocument[] | (() => readonly SearchDocument[] | Promise<readonly SearchDocument[]>) | undefined
  /** Transform or filter out (`undefined`) any document before indexing. */
  transformDocument?: ((doc: SearchDocument) => SearchDocument | undefined) | undefined
  /** Optional copy overrides for the built-in zero-JS `/search` page. */
  labels?: SearchPageLabels | Record<string, SearchPageLabels> | undefined
}

/** Structural match for `@prunellejs/ui`'s `CommandItem` (zero cross-plugin import). */
export interface SearchCommandItem {
  id: string
  label: string
  description?: string | undefined
  group?: string | undefined
  shortcut?: string | undefined
  href?: string | undefined
  disabled?: boolean | undefined
  onSelect?: (() => void) | undefined
}

/** Structural match for `@prunellejs/ui`'s `CommandSource` (zero cross-plugin import). */
export interface SearchCommandSource {
  search: (query: string) => Promise<SearchCommandItem[]>
}

export interface SearchLoadOptions {
  /** Public index directory matching `search({ indexPath })` (default: 'search-index'). */
  indexPath?: string | undefined
  /** Explicit URL to a JSON search index (overrides `indexPath` and `locale`). */
  indexUrl?: string | undefined
  /** Locale to load (defaults to `<html lang>` or `defaultLocale`). */
  locale?: string | undefined
  /** Fallback locale if `<html lang>` is unset or unavailable (default: 'en'). */
  defaultLocale?: string | undefined
  /** Optional custom `fetch` implementation (defaults to `globalThis.fetch`). */
  fetch?: typeof globalThis.fetch | undefined
}

export interface SearchSiteOptions extends SearchLoadOptions, SearchQueryOptions {}

export interface SearchSourceOptions extends SearchSiteOptions {
  /** Optional CommandPalette group label for returned search results. */
  group?: string | undefined
  /** Append `?highlight=<query>` (or custom query param name) to hit URLs for landing-page highlighting. */
  highlightParam?: boolean | string | undefined
  /** When true, return top documents even when the palette query is empty (default: false). */
  showEmptyResults?: boolean | undefined
  /** Custom mapper turning each `SearchHit` into a `SearchCommandItem`. */
  mapHit?: ((hit: SearchHit, query: string) => SearchCommandItem) | undefined
}

export interface LandingHighlightOptions {
  /** Query parameter carrying terms to highlight (default: 'highlight'). */
  param?: string | undefined
  /** Root element to scan (defaults to `document.querySelector('main') ?? document.body`). */
  root?: Element | null | undefined
  /** Explicit query string (overrides URL `?highlight=` / `#~:text=`). */
  query?: string | undefined
  /** Scroll the first highlighted `<mark>` into view (default: true). */
  scroll?: boolean | undefined
}
