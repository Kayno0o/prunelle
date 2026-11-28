// Loader-backed async collection implementation (`defineCollection({ load, ... })`) for headless CMSs, databases, and APIs.

import type { AppRuntimeContext, RequestContext } from 'prunelle/internal/server'
import type { StandardSchemaV1 } from 'prunelle/server'
import type {
  AsyncCollection,
  ContentEntry,
  InternalCollection,
  LoadedEntryInput,
  LoaderCollectionOptions,
} from './types'
import { relative } from 'node:path'
import { currentRequest, getAppContext } from 'prunelle/internal/server'
import { formatIssuePath, formatSchemaIssues, validateSchema } from 'prunelle/server'
import { currentApp } from './app'
import {
  buildContentEntry,
  createRenderConfigLoader,
  defaultSort,
  filterByTag,
  formatPaths,
  isDevMode,
  isDraft,
} from './entry'
import { currentDiscoverFile, registerLoadedCollection } from './registry'
import { CONTENT_PRERENDER_SERVICE } from './service'
import {
  COLLECTION_DIR_FOR_ROOT_KEY,
  COLLECTION_META_KEY,
  COLLECTION_VALIDATE_KEY,
  COLLECTION_VERSION_KEY,
} from './types'

function cleanSlug(rawSlug: unknown, collectionName: string): string {
  if (typeof rawSlug !== 'string' || rawSlug.trim() === '')
    throw new Error(`@prunellejs/content: entry in collection "${collectionName}" is missing a non-empty string "slug".`)
  const cleaned = rawSlug.trim().replace(/^\/+|\/+$/g, '')
  if (cleaned === '')
    throw new Error(`@prunellejs/content: entry in collection "${collectionName}" has an empty "slug".`)
  return cleaned
}

function getOrCreateLocaleMap<K extends object, T>(
  store: WeakMap<K, Map<string, Promise<ContentEntry<T>[]>>>,
  key: K,
): Map<string, Promise<ContentEntry<T>[]>> {
  let map = store.get(key)
  if (map === undefined) {
    map = new Map()
    store.set(key, map)
  }
  return map
}

function formatCheckPrefix(root: string, sourceFile: string | undefined): string {
  if (sourceFile === undefined)
    return ''
  const rel = relative(root, sourceFile).replace(/\\/g, '/')
  return `${rel}:1:1: error: `
}

async function validateLoadedEntriesForCheck(params: {
  name: string
  root: string
  sourceFile: string | undefined
  localized: boolean
  defaultLocale: string
  locales: readonly string[] | undefined
  schema: StandardSchemaV1 | undefined
  load: LoaderCollectionOptions<unknown>['load']
}): Promise<string[]> {
  const { name, root, sourceFile, localized, defaultLocale, locales, schema, load } = params
  const prefix = formatCheckPrefix(root, sourceFile)
  const errors: string[] = []
  const seenEntries = new Set<string>()

  const configuredLocales = localized ? (locales ?? currentApp.locales()) : undefined
  const runs: Array<{ locale: string | undefined, filterByLocale: boolean }> = !localized
    ? [{ locale: undefined, filterByLocale: false }]
    : configuredLocales !== undefined && configuredLocales.length > 0
      ? [...new Set(configuredLocales)].map(locale => ({ locale, filterByLocale: true }))
      : [{ locale: defaultLocale, filterByLocale: false }]

  for (const run of runs) {
    let rawEntries: LoadedEntryInput[]
    try {
      rawEntries = await load(localized ? { locale: run.locale } : {})
    }
    catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const locNote = run.locale !== undefined ? ` (locale "${run.locale}")` : ''
      errors.push(`${prefix}@prunellejs/content: collection "${name}"${locNote} loader failed: ${msg}`)
      continue
    }

    for (const raw of rawEntries) {
      if (run.filterByLocale && raw.locale !== undefined && raw.locale !== run.locale)
        continue
      if (typeof raw.slug !== 'string' || raw.slug.trim() === '') {
        errors.push(`${prefix}@prunellejs/content: collection "${name}": entry is missing a non-empty string "slug"`)
        continue
      }
      const slug = raw.slug.trim().replace(/^\/+|\/+$/g, '')
      const entryLocale = localized ? (raw.locale ?? run.locale) : raw.locale
      const dedupeKey = `${entryLocale ?? ''}\0${slug}`
      if (seenEntries.has(dedupeKey))
        continue
      seenEntries.add(dedupeKey)

      if (schema === undefined)
        continue
      const checked = await validateSchema(schema, raw.data)
      if (!checked.ok) {
        const locSuffix = entryLocale !== undefined ? ` (${entryLocale})` : ''
        for (const issue of checked.issues) {
          const path = formatIssuePath(issue)
          errors.push(`${prefix}@prunellejs/content: collection "${name}" entry "${slug}"${locSuffix}: ${path ? `${path}: ` : ''}${issue.message}`)
        }
      }
    }
  }
  return errors
}

export function createLoaderCollection<TData = Record<string, unknown>>(
  options: LoaderCollectionOptions<TData>,
): AsyncCollection<TData> {
  const name = options.name ?? 'collection'
  const localized = options.localized ?? false
  const getDefaultLocale = (): string => options.defaultLocale ?? currentApp.defaultLocale() ?? 'en'
  const allowsDrafts = (): boolean => options.includeDrafts ?? isDevMode()
  const renderLoader = createRenderConfigLoader(name, options)
  const sourceFile = currentDiscoverFile()

  let buildCache = new WeakMap<AppRuntimeContext, Map<string, Promise<ContentEntry<TData>[]>>>()
  let requestCache = new WeakMap<RequestContext, Map<string, Promise<ContentEntry<TData>[]>>>()
  let lastBuildCtx: WeakRef<AppRuntimeContext> | undefined
  let cacheVersion = 0

  function resolveCacheMap(): Map<string, Promise<ContentEntry<TData>[]>> | undefined {
    const reqCtx = currentRequest()?.ctx
    const appCtx = getAppContext()
    if (reqCtx === undefined && appCtx !== undefined) {
      lastBuildCtx = new WeakRef(appCtx)
      return getOrCreateLocaleMap(buildCache, appCtx)
    }
    if (reqCtx !== undefined) {
      const buildCtx = lastBuildCtx?.deref()
      if (
        buildCtx !== undefined
        && appCtx !== undefined
        && appCtx.root === buildCtx.root
        && appCtx.outDir === buildCtx.outDir
      )
        return getOrCreateLocaleMap(buildCache, buildCtx)
      if (appCtx?.inject(CONTENT_PRERENDER_SERVICE) === true)
        return getOrCreateLocaleMap(buildCache, appCtx)
      return getOrCreateLocaleMap(requestCache, reqCtx)
    }
    return undefined
  }

  async function loadValidatedEntries(targetLocale: string | undefined): Promise<ContentEntry<TData>[]> {
    const rawEntries = await options.load(localized ? { locale: targetLocale } : {})
    const entries: ContentEntry<TData>[] = []
    for (const raw of rawEntries) {
      if (localized && raw.locale !== undefined && raw.locale !== targetLocale)
        continue
      const slug = cleanSlug(raw.slug, name)
      let data: TData
      if (options.schema !== undefined) {
        const checked = await validateSchema(options.schema, raw.data)
        if (!checked.ok) {
          throw new Error(
            `@prunellejs/content: invalid entry "${slug}" in collection "${name}": ${formatSchemaIssues(checked.issues)}`,
          )
        }
        data = checked.value
      }
      else {
        data = (raw.data !== null && typeof raw.data === 'object' ? raw.data : {}) as TData
      }
      const entryLocale = localized ? (raw.locale ?? targetLocale) : raw.locale
      const file = raw.id ?? `${name}:${slug}`
      entries.push(buildContentEntry({
        slug,
        locale: entryLocale,
        file,
        data,
        body: raw.body ?? '',
        renderLoader,
      }))
    }
    entries.sort(options.sort ?? defaultSort)
    return entries
  }

  function loadCached(locale?: string): Promise<ContentEntry<TData>[]> {
    const targetLocale = localized ? (locale ?? getDefaultLocale()) : undefined
    const cacheKey = targetLocale ?? ''
    const bucket = resolveCacheMap()
    if (bucket !== undefined) {
      const hit = bucket.get(cacheKey)
      if (hit !== undefined)
        return hit
      const pending = loadValidatedEntries(targetLocale).catch((err) => {
        bucket.delete(cacheKey)
        throw err
      })
      bucket.set(cacheKey, pending)
      return pending
    }
    return loadValidatedEntries(targetLocale)
  }

  async function all(locale?: string): Promise<ContentEntry<TData>[]> {
    const entries = await loadCached(locale)
    return allowsDrafts() ? entries.slice() : entries.filter(e => !isDraft(e.data))
  }

  async function get(slug: string, locale?: string): Promise<ContentEntry<TData> | undefined> {
    const clean = slug.replace(/^\/+|\/+$/g, '')
    const entries = await all(locale)
    return entries.find(e => e.slug === clean)
  }

  const col: AsyncCollection<TData> & InternalCollection = {
    name,
    all,
    get,
    byTag: async (tag, locale) => filterByTag(await all(locale), tag),
    paths: async (prefix = '', locale) => formatPaths(await all(locale), prefix),
    clearCache() {
      buildCache = new WeakMap()
      requestCache = new WeakMap()
      lastBuildCtx = undefined
      cacheVersion++
    },
    [COLLECTION_VERSION_KEY]: () => cacheVersion,
    [COLLECTION_VALIDATE_KEY]: (root: string) => validateLoadedEntriesForCheck({
      name,
      root,
      sourceFile,
      localized,
      defaultLocale: getDefaultLocale(),
      locales: options.locales,
      schema: options.schema,
      load: options.load,
    }),
    [COLLECTION_DIR_FOR_ROOT_KEY]: () => undefined,
    [COLLECTION_META_KEY]: () => ({
      name,
      localized,
      defaultLocale: getDefaultLocale(),
      locales: options.locales ?? (localized ? currentApp.locales() : undefined),
      schema: options.schema,
      isAsync: true,
    }),
  }

  registerLoadedCollection(col, options.name, localized)
  return col
}
