// @prunellejs/search — Zero-dependency build-time per-locale full-text site search,
// lazy CommandPalette source (`@prunellejs/search/client`), and zero-JS `GET /search` route.
// Never sets `clientEntry`, guaranteeing 0 B of search JS on pages that do not import `@prunellejs/search/client`.

import type {
  ActiveI18nConfig,
  ContentCollectionDescriptor,
  ContentCollectionsService,
  FinalizeBuildContext,
  PrunellePlugin,
  ServerPluginAPI,
} from 'prunelle/config'
import type { SearchBuildData, SearchDocument, SearchIndex, SearchPluginOptions } from './types'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONTENT_COLLECTIONS_SERVICE, definePlugin, I18N_CONFIG_SERVICE, serviceKey } from 'prunelle/config'
import { currentRequest, getAppContext } from 'prunelle/server'
import { buildLocaleIndexes, extractHtmlDocument, extractMarkdownDocument, normalizeUrlPath } from './extract'
import { queryIndex } from './engine'
import { matchesRoute } from './routes'
import { renderSearchPage } from './page'

export { highlightMatches, normalizeText, queryIndex, renderHighlightedHtml, tokenize } from './engine'
export { buildLocaleIndexes, buildSearchIndex, decodeHtmlEntities, extractHtmlDocument, extractMarkdownDocument } from './extract'
export { renderSearchPage } from './page'
export type {
  BuildSearchIndexOptions,
  HighlightSegment,
  SearchBuildData,
  SearchCommandItem,
  SearchCommandSource,
  SearchDocument,
  SearchHit,
  SearchIndex,
  SearchIndexDocument,
  SearchPageLabels,
  SearchPluginOptions,
  SearchQueryOptions,
} from './types'

function cleanIndexPath(raw: string | undefined): string {
  const cleaned = (raw ?? 'search-index').trim().replace(/^\/+|\/+$/g, '')
  return cleaned.length > 0 ? cleaned : 'search-index'
}

function stripLocalePrefix(pathname: string, i18n: ActiveI18nConfig | undefined): { locale: string | undefined, basePath: string } {
  const norm = normalizeUrlPath(pathname)
  if (i18n === undefined)
    return { locale: undefined, basePath: norm }
  const first = norm.split('/')[1]
  if (first !== undefined && i18n.locales.includes(first)) {
    const rest = normalizeUrlPath(`/${norm.split('/').slice(2).join('/')}`)
    return { locale: first, basePath: rest }
  }
  return { locale: undefined, basePath: norm }
}

function localizePath(basePath: string, locale: string, i18n: ActiveI18nConfig | undefined): string {
  const clean = normalizeUrlPath(basePath)
  if (i18n === undefined)
    return clean
  if (locale === i18n.defaultLocale && !i18n.prefixDefault)
    return clean
  return clean === '/' ? `/${locale}` : `/${locale}${clean}`
}

function isExcludedPath(
  pathname: string,
  exclude: readonly string[] | undefined,
  searchRoute: string | undefined,
  i18n: ActiveI18nConfig | undefined,
): boolean {
  const norm = normalizeUrlPath(pathname)
  const { basePath } = stripLocalePrefix(norm, i18n)
  if (basePath === '/404' || basePath === '/500' || basePath === '/__pru_404__' || basePath === '/api' || basePath.startsWith('/api/'))
    return true
  if (searchRoute !== undefined && (norm === searchRoute || basePath === searchRoute))
    return true
  if (exclude === undefined || exclude.length === 0)
    return false

  for (const rule of exclude) {
    const trimmed = rule.trim()
    if (trimmed.length === 0)
      continue
    if (trimmed.endsWith('/*')) {
      const prefix = normalizeUrlPath(trimmed.slice(0, -2))
      if (norm === prefix || norm.startsWith(`${prefix}/`) || basePath === prefix || basePath.startsWith(`${prefix}/`))
        return true
    }
    else {
      const target = normalizeUrlPath(trimmed)
      if (norm === target || basePath === target)
        return true
    }
  }
  return false
}

async function collectCollectionDocuments(
  contentSvc: ContentCollectionsService | undefined,
  root: string,
  i18n: ActiveI18nConfig | undefined,
  defaultLocale: string,
  options: SearchPluginOptions,
  searchRoute: string | undefined,
  routes: readonly string[] | undefined,
): Promise<SearchDocument[]> {
  if (contentSvc === undefined)
    return []
  const descriptors = await contentSvc.list(root)
  const docs: SearchDocument[] = []
  for (const col of descriptors) {
    const colDocs = await extractCollectionDocs(col, i18n, defaultLocale, options, searchRoute, routes)
    for (const doc of colDocs)
      docs.push(doc)
  }
  return docs
}

async function extractCollectionDocs(
  col: ContentCollectionDescriptor,
  i18n: ActiveI18nConfig | undefined,
  defaultLocale: string,
  options: SearchPluginOptions,
  searchRoute: string | undefined,
  routes: readonly string[] | undefined,
): Promise<SearchDocument[]> {
  const docs: SearchDocument[] = []
  const localesToScan: Array<string | undefined> = col.localized
    ? [...new Set([...(col.locales ?? []), ...(i18n?.locales ?? []), col.defaultLocale || defaultLocale])]
    : [undefined]

  for (const loc of localesToScan) {
    const entries = await col.all(loc)
    for (const entry of entries) {
      const entryLocale = entry.locale ?? loc ?? col.defaultLocale ?? defaultLocale
      const offSite = [entry.data.url, entry.data.permalink].find(isOffSitePath)
      if (offSite !== undefined) {
        console.warn(`@prunellejs/search: ${col.name}/${entry.slug} has url ${JSON.stringify(offSite)}, which a browser opens on another site, so it is left out of the index: give a path starting with a single /.`)
        continue
      }
      const explicitUrl = sitePath(entry.data.url) ?? sitePath(entry.data.permalink)
      const basePrefix = col.linkPrefix !== undefined ? normalizeUrlPath(col.linkPrefix) : `/${col.name}`
      const rawUrl = explicitUrl ?? (basePrefix === '/' ? `/${entry.slug}` : `${basePrefix}/${entry.slug}`)
      const url = explicitUrl !== undefined ? normalizeUrlPath(rawUrl) : localizePath(rawUrl, entryLocale, i18n)
      if (isExcludedPath(url, options.exclude, searchRoute, i18n))
        continue
      // A collection nobody routes (authors, settings) has no page to link to.
      const { basePath } = stripLocalePrefix(url, i18n)
      if (routes !== undefined && !routes.some(route => matchesRoute(route, basePath)))
        continue
      const doc = extractMarkdownDocument(entry, url, entryLocale, options.maxBodyLength)
      if (doc !== undefined)
        docs.push(doc)
    }
  }
  return docs
}

// `//host` and `/\host` look like paths but a browser opens them on another host.
function isOffSitePath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && (value[1] === '/' || value[1] === '\\')
}

function sitePath(value: unknown): string | undefined {
  return typeof value === 'string' && value.startsWith('/') && !isOffSitePath(value) ? value : undefined
}

function collectPrerenderedDocuments(
  ctx: FinalizeBuildContext,
  i18n: ActiveI18nConfig | undefined,
  defaultLocale: string,
  options: SearchPluginOptions,
  searchRoute: string | undefined,
): { docs: SearchDocument[], left: Set<string> } {
  const baseDir = ctx.prerenderDir ?? ctx.outDir
  const docs: SearchDocument[] = []
  // Pages the index leaves out (noindex, data-search-ignore), so no collection entry puts them back.
  const left = new Set<string>()

  for (const route of ctx.routes) {
    if (route.prerendered === undefined)
      continue
    for (const [url, relFile] of Object.entries(route.prerendered)) {
      if (isExcludedPath(url, options.exclude, searchRoute, i18n))
        continue
      const abs = join(baseDir, relFile)
      if (!existsSync(abs))
        continue
      const html = readFileSync(abs, 'utf8')
      const { locale: prefixLocale } = stripLocalePrefix(url, i18n)
      const fallbackLocale = prefixLocale ?? i18n?.defaultLocale ?? defaultLocale
      const doc = extractHtmlDocument(html, url, {
        fallbackLocale,
        includeNoindex: options.includeNoindex,
        maxBodyLength: options.maxBodyLength,
      })
      if (doc === undefined) {
        left.add(normalizeUrlPath(url))
        continue
      }
      if (doc.locale.length === 0)
        doc.locale = defaultLocale
      docs.push(doc)
    }
  }
  return { docs, left }
}

async function resolveExtraDocuments(options: SearchPluginOptions): Promise<SearchDocument[]> {
  if (options.documents === undefined)
    return []
  const raw = typeof options.documents === 'function' ? await options.documents() : options.documents
  return [...raw]
}

function applyTransform(docs: readonly SearchDocument[], transform: SearchPluginOptions['transformDocument']): SearchDocument[] {
  if (transform === undefined)
    return [...docs]
  const out: SearchDocument[] = []
  for (const doc of docs) {
    const next = transform(doc)
    if (next !== undefined)
      out.push(next)
  }
  return out
}

function resolveRuntimeLocale(
  explicitParam: string | null,
  locals: Record<string, unknown>,
  i18n: ActiveI18nConfig | undefined,
  fallbackLocale: string,
): { locale: string, explicitLocale: string | undefined } {
  const explicit = explicitParam?.trim()
  if (explicit && explicit.length > 0)
    return { locale: explicit, explicitLocale: explicit }
  const fromLocals = typeof locals.locale === 'string' && locals.locale.length > 0 ? locals.locale : undefined
  return { locale: fromLocals ?? i18n?.defaultLocale ?? fallbackLocale, explicitLocale: undefined }
}

const LIVE_INDEX_TTL_MS = 60_000

interface SearchRuntimeService {
  loadIndex: (locale: string) => Promise<SearchIndex>
  defaultLocale: string
  i18n?: ActiveI18nConfig | undefined
}

const SEARCH_RUNTIME_SERVICE = serviceKey<SearchRuntimeService>('prunelle.search.runtime')

/**
 * Returns the active server's `SearchIndex` for `locale` (defaulting to the current request's locale
 * or the configured default locale), reading the built index from disk or the live dev index without
 * making an HTTP request. Pass `search({ route: false })` to pair it with your own `/search` route.
 */
export async function getSearchIndex(locale?: string): Promise<SearchIndex> {
  const svc = getAppContext()?.inject(SEARCH_RUNTIME_SERVICE)
  if (svc === undefined)
    throw new Error('prunelle: getSearchIndex() requires the `@prunellejs/search` plugin to be registered on the active server: add `search()` to `plugins` in `prunelle.config.ts`.')
  const locals = (currentRequest()?.ctx.locals ?? {}) as Record<string, unknown>
  const { locale: resolved } = resolveRuntimeLocale(locale ?? null, locals, svc.i18n, svc.defaultLocale)
  return svc.loadIndex(resolved)
}

function pickLocaleRecord<T>(map: Record<string, T> | undefined, locale: string, defaultLocale: string): T | undefined {
  if (map === undefined)
    return undefined
  const lower = locale.toLowerCase()
  const primary = lower.split('-')[0] ?? ''
  return map[locale] ?? map[lower] ?? map[primary] ?? map[defaultLocale]
}

function createRuntimeIndexLoader(
  api: ServerPluginAPI,
  options: SearchPluginOptions,
  searchRoute: string | undefined,
  i18n: ActiveI18nConfig | undefined,
  contentSvc: ContentCollectionsService | undefined,
  buildData: SearchBuildData | undefined,
  defaultLocale: string,
  routes: readonly string[] | undefined,
) {
  const indexCache = new Map<string, SearchIndex>()
  let liveIndexesCache: { expiresAt: number, promise: Promise<Map<string, SearchIndex>> } | undefined

  const readBuiltIndex = (locale: string): SearchIndex | undefined => {
    if (buildData === undefined)
      return undefined
    const rel = pickLocaleRecord(buildData.files, locale, buildData.defaultLocale)
    if (rel === undefined)
      return undefined
    const cached = indexCache.get(rel)
    if (cached !== undefined)
      return cached
    const abs = join(api.outDir, 'public', rel)
    if (!existsSync(abs))
      return undefined
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as SearchIndex
    indexCache.set(rel, parsed)
    return parsed
  }

  const computeLiveIndexes = async (locales?: readonly string[]): Promise<Map<string, SearchIndex>> => {
    const colDocs = await collectCollectionDocuments(contentSvc, api.root, i18n, defaultLocale, options, searchRoute, routes)
    const extraDocs = await resolveExtraDocuments(options)
    const transformed = applyTransform([...colDocs, ...extraDocs], options.transformDocument)
    return buildLocaleIndexes(transformed, {
      locales: locales ?? i18n?.locales,
      defaultLocale,
      maxBodyLength: options.maxBodyLength,
      excerptLength: options.excerptLength,
    })
  }

  const pickLiveLocale = (indexes: Map<string, SearchIndex>, locale: string): SearchIndex => {
    const lower = locale.toLowerCase()
    const primary = lower.split('-')[0] ?? ''
    return indexes.get(locale)
      ?? indexes.get(lower)
      ?? indexes.get(primary)
      ?? indexes.get(defaultLocale)
      ?? { version: 2, locale, documents: [], terms: [], postings: [] }
  }

  const buildLiveIndex = async (locale: string): Promise<SearchIndex> => {
    if (api.dev) {
      const indexes = await computeLiveIndexes(i18n?.locales ?? [locale])
      return pickLiveLocale(indexes, locale)
    }
    const now = Date.now()
    if (liveIndexesCache === undefined || now >= liveIndexesCache.expiresAt) {
      const promise = computeLiveIndexes().catch((err) => {
        if (liveIndexesCache?.promise === promise)
          liveIndexesCache = undefined
        throw err
      })
      liveIndexesCache = { expiresAt: now + LIVE_INDEX_TTL_MS, promise }
    }
    const indexes = await liveIndexesCache.promise
    return pickLiveLocale(indexes, locale)
  }

  return async (locale: string): Promise<SearchIndex> => {
    if (!api.dev) {
      const built = readBuiltIndex(locale)
      if (built !== undefined)
        return built
    }
    return buildLiveIndex(locale)
  }
}

/**
 * `@prunellejs/search` plugin: builds per-locale JSON search indexes from prerendered pages and
 * `@prunellejs/content` collections at build time, emits them via `emitPublic`, and serves a
 * zero-JS accessible `GET /search` page. Ships 0 B of JS on pages that do not import `@prunellejs/search/client`.
 */
export function search(options: SearchPluginOptions = {}): PrunellePlugin {
  const indexPath = cleanIndexPath(options.indexPath)
  const routePath = options.route === false ? undefined : normalizeUrlPath(options.route ?? '/search')

  return definePlugin({
    name: '@prunellejs/search',
    after: ['@prunellejs/i18n', '@prunellejs/content'],
    readsLocals: ['locale'],

    build(ctx) {
      if (ctx.isStatic && routePath !== undefined)
        console.warn(`@prunellejs/search: \`prunelle build --static\` cannot serve the server-side \`GET ${routePath}\` route; JSON indexes are still emitted under \`/${indexPath}/\`. Use \`@prunellejs/search/client\` (\`createSearchSource()\` / \`searchSite()\`) and set \`search({ route: false })\` to silence this warning.`)
    },

    async afterPrerender(ctx) {
      const i18n = ctx.inject(I18N_CONFIG_SERVICE)
      const contentSvc = ctx.inject(CONTENT_COLLECTIONS_SERVICE)
      const defaultLocale = options.defaultLocale ?? i18n?.defaultLocale ?? 'en'

      const routes = ctx.routes.map(route => route.path)
      const prerendered = collectPrerenderedDocuments(ctx, i18n, defaultLocale, options, routePath)
      const collectionDocs = (await collectCollectionDocuments(contentSvc, ctx.root, i18n, defaultLocale, options, routePath, routes))
        .filter(doc => !prerendered.left.has(doc.url))
      const extraDocs = await resolveExtraDocuments(options)
      const allDocs = applyTransform([...prerendered.docs, ...collectionDocs, ...extraDocs], options.transformDocument)

      const indexes = buildLocaleIndexes(allDocs, {
        locales: i18n?.locales,
        defaultLocale,
        maxBodyLength: options.maxBodyLength,
        excerptLength: options.excerptLength,
      })

      const files: Record<string, string> = {}
      const locales: string[] = []
      for (const [locale, index] of indexes) {
        const rel = `${indexPath}/${locale}.json`
        ctx.emitPublic(rel, JSON.stringify(index))
        files[locale] = rel
        locales.push(locale)
      }
      locales.sort()

      const data: SearchBuildData = {
        indexPath,
        defaultLocale,
        locales,
        files,
        routes,
      }
      ctx.setData({ ...data })
    },

    server(api) {
      const i18n = api.inject(I18N_CONFIG_SERVICE)
      const contentSvc = api.inject(CONTENT_COLLECTIONS_SERVICE)
      const buildData = api.getBuildData<SearchBuildData>()
      const defaultLocale = options.defaultLocale ?? i18n?.defaultLocale ?? buildData?.defaultLocale ?? 'en'
      const loadIndex = createRuntimeIndexLoader(api, options, routePath, i18n, contentSvc, buildData, defaultLocale, buildData?.routes)
      api.provide(SEARCH_RUNTIME_SERVICE, { loadIndex, defaultLocale, i18n })

      // In dev mode, serve `/<indexPath>/<locale>.json` dynamically so client search works without a build.
      if (api.dev) {
        api.route('GET', `/${indexPath}/:file`, async (ctx) => {
          const file = ctx.params.file ?? ''
          if (!file.endsWith('.json'))
            return new Response('Not Found', { status: 404 })
          const locale = file.slice(0, -'.json'.length)
          if (locale.length === 0 || locale.includes('/') || locale.includes('..'))
            return new Response('Not Found', { status: 404 })
          const index = await loadIndex(locale)
          return ctx.json(index)
        })
      }

      if (routePath !== undefined) {
        const rateLimit = options.rateLimit === false ? undefined : options.rateLimit ?? { max: 60, windowMs: 60_000 }
        api.route('GET', routePath, async (ctx) => {
          const query = ctx.url.searchParams.get('q') ?? ''
          const locals = ctx.locals as Record<string, unknown>
          const { locale, explicitLocale } = resolveRuntimeLocale(ctx.url.searchParams.get('locale'), locals, i18n, defaultLocale)
          const index = await loadIndex(locale)
          const hits = query.trim().length > 0
            ? queryIndex(index, query, { limit: options.limit, excerptLength: options.excerptLength })
            : []
          const localizeFn = typeof locals.localize === 'function' ? locals.localize as (path: string) => string : undefined
          const action = localizeFn !== undefined ? localizeFn(routePath) : routePath
          const html = renderSearchPage({
            action,
            query,
            locale,
            hits,
            explicitLocale,
            labels: options.labels,
          })
          return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        }, { rateLimit })
      }
    },
  })
}
