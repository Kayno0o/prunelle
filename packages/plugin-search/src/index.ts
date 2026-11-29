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
import { CONTENT_COLLECTIONS_SERVICE, definePlugin, I18N_CONFIG_SERVICE } from 'prunelle/config'
import { buildLocaleIndexes, extractHtmlDocument, extractMarkdownDocument, normalizeUrlPath } from './extract'
import { queryIndex } from './engine'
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
): Promise<SearchDocument[]> {
  if (contentSvc === undefined)
    return []
  const descriptors = await contentSvc.list(root)
  const docs: SearchDocument[] = []
  for (const col of descriptors) {
    const colDocs = await extractCollectionDocs(col, i18n, defaultLocale, options, searchRoute)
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
): Promise<SearchDocument[]> {
  const docs: SearchDocument[] = []
  const localesToScan: Array<string | undefined> = col.localized
    ? [...new Set([...(col.locales ?? []), ...(i18n?.locales ?? []), col.defaultLocale || defaultLocale])]
    : [undefined]

  for (const loc of localesToScan) {
    const entries = await col.all(loc)
    for (const entry of entries) {
      const entryLocale = entry.locale ?? loc ?? col.defaultLocale ?? defaultLocale
      const explicitUrl = typeof entry.data.url === 'string' && entry.data.url.startsWith('/')
        ? entry.data.url
        : typeof entry.data.permalink === 'string' && entry.data.permalink.startsWith('/')
          ? entry.data.permalink
          : undefined
      const basePrefix = col.linkPrefix !== undefined ? normalizeUrlPath(col.linkPrefix) : `/${col.name}`
      const rawUrl = explicitUrl ?? (basePrefix === '/' ? `/${entry.slug}` : `${basePrefix}/${entry.slug}`)
      const url = explicitUrl !== undefined ? normalizeUrlPath(rawUrl) : localizePath(rawUrl, entryLocale, i18n)
      if (isExcludedPath(url, options.exclude, searchRoute, i18n))
        continue
      const doc = extractMarkdownDocument(entry, url, entryLocale, options.maxBodyLength)
      if (doc !== undefined)
        docs.push(doc)
    }
  }
  return docs
}

function collectPrerenderedDocuments(
  ctx: FinalizeBuildContext,
  i18n: ActiveI18nConfig | undefined,
  defaultLocale: string,
  options: SearchPluginOptions,
  searchRoute: string | undefined,
): SearchDocument[] {
  const baseDir = ctx.prerenderDir ?? ctx.outDir
  const docs: SearchDocument[] = []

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
      const fallbackLocale = prefixLocale ?? (i18n !== undefined ? i18n.defaultLocale : undefined)
      const doc = extractHtmlDocument(html, url, {
        fallbackLocale,
        includeNoindex: options.includeNoindex,
        maxBodyLength: options.maxBodyLength,
      })
      if (doc !== undefined) {
        if (doc.locale.length === 0)
          doc.locale = defaultLocale
        docs.push(doc)
      }
    }
  }
  return docs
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
) {
  const indexCache = new Map<string, SearchIndex>()
  let liveIndexesCache: { expiresAt: number, promise: Promise<Map<string, SearchIndex>> } | undefined

  const readBuiltIndex = (locale: string): SearchIndex | undefined => {
    if (buildData === undefined)
      return undefined
    const embedded = pickLocaleRecord(buildData.indexes, locale, buildData.defaultLocale)
    if (embedded !== undefined)
      return embedded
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
    const colDocs = await collectCollectionDocuments(contentSvc, api.root, i18n, defaultLocale, options, searchRoute)
    const extraDocs = await resolveExtraDocuments(options)
    const transformed = applyTransform([...colDocs, ...extraDocs], options.transformDocument)
    return buildLocaleIndexes(transformed, {
      locales: locales ?? i18n?.locales,
      defaultLocale,
      maxBodyLength: options.maxBodyLength,
    })
  }

  const pickLiveLocale = (indexes: Map<string, SearchIndex>, locale: string): SearchIndex => {
    const lower = locale.toLowerCase()
    const primary = lower.split('-')[0] ?? ''
    return indexes.get(locale)
      ?? indexes.get(lower)
      ?? indexes.get(primary)
      ?? indexes.get(defaultLocale)
      ?? { version: 1, locale, generatedAt: new Date().toISOString(), documents: [] }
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
  let activeI18n: ActiveI18nConfig | undefined
  let activeContent: ContentCollectionsService | undefined

  return definePlugin({
    name: '@prunellejs/search',
    after: ['@prunellejs/i18n', '@prunellejs/content'],
    readsLocals: ['locale'],

    build(ctx) {
      activeI18n = ctx.inject(I18N_CONFIG_SERVICE)
      activeContent = ctx.inject(CONTENT_COLLECTIONS_SERVICE)
    },

    async afterPrerender(ctx) {
      const i18n = ctx.inject(I18N_CONFIG_SERVICE) ?? activeI18n
      const contentSvc = ctx.inject(CONTENT_COLLECTIONS_SERVICE) ?? activeContent
      const defaultLocale = options.defaultLocale ?? i18n?.defaultLocale ?? 'en'

      const prerenderDocs = collectPrerenderedDocuments(ctx, i18n, defaultLocale, options, routePath)
      const collectionDocs = await collectCollectionDocuments(contentSvc, ctx.root, i18n, defaultLocale, options, routePath)
      const extraDocs = await resolveExtraDocuments(options)
      const allDocs = applyTransform([...prerenderDocs, ...collectionDocs, ...extraDocs], options.transformDocument)

      const indexes = buildLocaleIndexes(allDocs, {
        locales: i18n?.locales,
        defaultLocale,
        maxBodyLength: options.maxBodyLength,
      })

      const files: Record<string, string> = {}
      const builtIndexes: Record<string, SearchIndex> = {}
      const locales: string[] = []
      for (const [locale, index] of indexes) {
        const rel = `${indexPath}/${locale}.json`
        ctx.emitPublic(rel, JSON.stringify(index))
        files[locale] = rel
        builtIndexes[locale] = index
        locales.push(locale)
      }
      locales.sort()

      const data: SearchBuildData = {
        indexPath,
        defaultLocale,
        locales,
        files,
        indexes: builtIndexes,
      }
      ctx.setData({ ...data })
    },

    server(api) {
      const i18n = api.inject(I18N_CONFIG_SERVICE) ?? activeI18n
      const contentSvc = api.inject(CONTENT_COLLECTIONS_SERVICE) ?? activeContent
      const buildData = api.getBuildData<SearchBuildData>()
      const defaultLocale = options.defaultLocale ?? i18n?.defaultLocale ?? buildData?.defaultLocale ?? 'en'
      const loadIndex = createRuntimeIndexLoader(api, options, routePath, i18n, contentSvc, buildData, defaultLocale)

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
