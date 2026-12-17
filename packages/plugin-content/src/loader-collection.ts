// Loader-backed async collection implementation (`defineCollection({ load, ... })`) for headless CMSs, databases, and APIs.

import type { AppRuntimeContext, RequestContext, StandardSchemaV1 } from 'prunelle/server'
import type {
  AsyncCollection,
  CollectionCheckResult,
  ContentEntry,
  InternalCollection,
  LoadedEntryInput,
  LoaderCollectionOptions,
} from './types'
import { relative } from 'node:path'
import { currentRequest, formatIssuePath, formatSchemaIssues, getAppContext, validateSchema } from 'prunelle/server'
import { currentApp } from './app'
import {
  buildContentEntry,
  createRenderConfigLoader,
  defaultSort,
  filterByTag,
  formatPaths,
  isDevMode,
  isDraft,
  normalizeLinkPrefix,
} from './entry'
import { currentDiscoverFile, registerLoadedCollection } from './registry'
import { CONTENT_PRERENDER_SERVICE, isBuildFinished } from './service'
import {
  COLLECTION_DIR_FOR_ROOT_KEY,
  COLLECTION_META_KEY,
  COLLECTION_VALIDATE_KEY,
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

function formatCheckPrefix(root: string, sourceFile: string | undefined, severity: 'error' | 'warning' = 'error'): string {
  if (sourceFile === undefined)
    return ''
  const rel = relative(root, sourceFile).replace(/\\/g, '/')
  return `${rel}:1:1: ${severity}: `
}

const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNABORTED',
  'EPIPE',
  'ConnectionRefused',
  'FailedToOpenSocket',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_NETWORK',
  'ERR_INTERNET_DISCONNECTED',
])

const NETWORK_ERROR_MSG_RE = /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNRESET|ETIMEDOUT|ECONNABORTED|EPIPE)\b|unable to connect|fetch failed|failed to fetch|network(?: error| request failed)?|socket hang up|getaddrinfo|loader took over \d+ ms|timed out|offline/i

function isNetworkOrOfflineError(err: unknown, depth = 0): boolean {
  if (depth > 4 || err === null || typeof err !== 'object')
    return false
  const record = err as { code?: unknown, name?: unknown, message?: unknown, cause?: unknown }
  if (typeof record.code === 'string' && NETWORK_ERROR_CODES.has(record.code))
    return true
  if (record.name === 'AbortError' || record.name === 'TimeoutError')
    return true
  if (typeof record.message === 'string' && NETWORK_ERROR_MSG_RE.test(record.message))
    return true
  return record.cause !== undefined && isNetworkOrOfflineError(record.cause, depth + 1)
}

async function validateLoadedEntriesForCheck(params: {
  name: string
  root: string
  sourceFile: string | undefined
  localized: boolean
  defaultLocale: string
  locales: readonly string[] | undefined
  schema: StandardSchemaV1 | undefined
  load: (ctx: { locale?: string | undefined }) => Promise<LoadedEntryInput[]>
}): Promise<CollectionCheckResult> {
  const { name, root, sourceFile, localized, defaultLocale, locales, schema, load } = params
  const errPrefix = formatCheckPrefix(root, sourceFile, 'error')
  const warnPrefix = formatCheckPrefix(root, sourceFile, 'warning')
  const errors: string[] = []
  const warnings: string[] = []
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
      if (isNetworkOrOfflineError(err))
        warnings.push(`${warnPrefix}@prunellejs/content: skipped check for collection "${name}"${locNote} because its loader could not reach the source (${msg})`)
      else
        errors.push(`${errPrefix}@prunellejs/content: collection "${name}"${locNote} loader failed: ${msg}`)
      continue
    }

    for (const raw of rawEntries) {
      if (run.filterByLocale && raw.locale !== undefined && raw.locale !== run.locale)
        continue
      if (typeof raw.slug !== 'string' || raw.slug.trim() === '') {
        errors.push(`${errPrefix}@prunellejs/content: collection "${name}": entry is missing a non-empty string "slug"`)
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
          errors.push(`${errPrefix}@prunellejs/content: collection "${name}" entry "${slug}"${locSuffix}: ${path ? `${path}: ` : ''}${issue.message}`)
        }
      }
    }
  }
  return { errors, warnings }
}

const DEFAULT_TIMEOUT_MS = 30_000

function checkDurations(name: string, { ttlMs, timeoutMs }: { ttlMs?: number | undefined, timeoutMs?: number | undefined }): void {
  if (ttlMs !== undefined && !(ttlMs >= 0))
    throw new Error(`@prunellejs/content: collection "${name}" has ttlMs ${ttlMs}: give 0 or a positive number of milliseconds.`)
  if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0))
    throw new Error(`@prunellejs/content: collection "${name}" has timeoutMs ${timeoutMs}: give a positive number of milliseconds.`)
}

interface SharedLoad<TData> {
  pending: Promise<ContentEntry<TData>[]>
  // When the load finished, once it did: from then on it is reused for ttlMs.
  doneAt?: number
}

// Runs a collection's loader with a timeout signal, and fails when it times out even if the loader ignores the signal.
function createLoadRunner(name: string, timeoutMs: number, load: LoaderCollectionOptions<unknown>['load']) {
  async function run(ctx: { locale?: string | undefined }): Promise<LoadedEntryInput[]> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`@prunellejs/content: collection "${name}" loader took over ${timeoutMs} ms: raise timeoutMs, or make the source answer sooner.`)), timeoutMs)
    try {
      return await new Promise<LoadedEntryInput[]>((resolve, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
        Promise.resolve(load({ ...ctx, signal: controller.signal })).then(resolve, reject)
      })
    }
    finally {
      clearTimeout(timer)
    }
  }
  return { run }
}

// At runtime, per locale, the load every request shares while it runs and for ttlMs after.
function createSharedLoads<TData>(ttlMs: number) {
  let shared = new Map<string, SharedLoad<TData>>()
  function get(key: string, start: () => Promise<ContentEntry<TData>[]>): Promise<ContentEntry<TData>[]> {
    const hit = shared.get(key)
    if (hit !== undefined && (hit.doneAt === undefined || Date.now() - hit.doneAt < ttlMs))
      return hit.pending
    // A load cleared while it ran forgets itself from its own map, never from the one that replaced it.
    const map = shared
    const load: SharedLoad<TData> = { pending: start() }
    const forget = (): void => {
      map.delete(key)
    }
    map.set(key, load)
    load.pending.then(() => {
      if (ttlMs > 0)
        load.doneAt = Date.now()
      else
        forget()
    }, forget)
    return load.pending
  }
  return { get, clear: () => { shared = new Map() } }
}

export function createLoaderCollection<TData = Record<string, unknown>>(
  options: LoaderCollectionOptions<TData>,
): AsyncCollection<TData> {
  const name = options.name ?? 'collection'
  const linkPrefix = options.linkPrefix !== undefined ? normalizeLinkPrefix(options.linkPrefix) : undefined
  checkDurations(name, options)
  const ttlMs = options.ttlMs ?? 0
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const localized = options.localized ?? false
  const getDefaultLocale = (): string => options.defaultLocale ?? currentApp.defaultLocale() ?? 'en'
  const allowsDrafts = (): boolean => options.includeDrafts ?? isDevMode()
  const renderLoader = createRenderConfigLoader(name, options)
  const sourceFile = currentDiscoverFile()

  let buildCache = new WeakMap<AppRuntimeContext, Map<string, Promise<ContentEntry<TData>[]>>>()
  let requestCache = new WeakMap<RequestContext, Map<string, Promise<ContentEntry<TData>[]>>>()
  let lastBuildCtx: WeakRef<AppRuntimeContext> | undefined
  const runner = createLoadRunner(name, timeoutMs, options.load)
  const shared = createSharedLoads<TData>(ttlMs)

  // The cache of the build, or of the request (`runtime`), the current code runs in.
  function resolveCacheMap(): { bucket: Map<string, Promise<ContentEntry<TData>[]>>, runtime: boolean } | undefined {
    const reqCtx = currentRequest()?.ctx
    const appCtx = getAppContext()
    if (reqCtx === undefined && appCtx !== undefined) {
      lastBuildCtx = new WeakRef(appCtx)
      return { bucket: getOrCreateLocaleMap(buildCache, appCtx), runtime: false }
    }
    if (reqCtx !== undefined) {
      if (appCtx?.inject(CONTENT_PRERENDER_SERVICE) === true) {
        const buildCtx = lastBuildCtx?.deref()
        if (
          buildCtx !== undefined
          && !isBuildFinished(buildCtx)
          && appCtx.root === buildCtx.root
          && appCtx.outDir === buildCtx.outDir
        )
          return { bucket: getOrCreateLocaleMap(buildCache, buildCtx), runtime: false }
        return { bucket: getOrCreateLocaleMap(buildCache, appCtx), runtime: false }
      }
      return { bucket: getOrCreateLocaleMap(requestCache, reqCtx), runtime: true }
    }
    return undefined
  }


  async function loadValidatedEntries(targetLocale: string | undefined): Promise<ContentEntry<TData>[]> {
    const rawEntries = await runner.run(localized ? { locale: targetLocale } : {})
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
        linkPrefix,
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
    const scope = resolveCacheMap()
    if (scope === undefined)
      return loadValidatedEntries(targetLocale)
    const { bucket, runtime } = scope
    const hit = bucket.get(cacheKey)
    if (hit !== undefined)
      return hit
    const pending = (runtime ? shared.get(cacheKey, () => loadValidatedEntries(targetLocale)) : loadValidatedEntries(targetLocale)).catch((err) => {
      bucket.delete(cacheKey)
      throw err
    })
    bucket.set(cacheKey, pending)
    return pending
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
    ...(linkPrefix !== undefined ? { linkPrefix } : {}),
    all,
    get,
    byTag: async (tag, locale) => filterByTag(await all(locale), tag),
    paths: async (prefix = linkPrefix ?? '', locale) => formatPaths(await all(locale), prefix),
    clearCache() {
      buildCache = new WeakMap()
      requestCache = new WeakMap()
      lastBuildCtx = undefined
      shared.clear()
    },
    [COLLECTION_VALIDATE_KEY]: (root: string) => validateLoadedEntriesForCheck({
      name,
      root,
      sourceFile,
      localized,
      defaultLocale: getDefaultLocale(),
      locales: options.locales,
      schema: options.schema,
      load: runner.run,
    }),
    [COLLECTION_DIR_FOR_ROOT_KEY]: () => undefined,
    [COLLECTION_META_KEY]: () => ({
      name,
      ...(linkPrefix !== undefined ? { linkPrefix } : {}),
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
