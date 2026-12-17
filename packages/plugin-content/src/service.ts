// `CONTENT_COLLECTIONS_SERVICE` adapter and internal prerender marker service for @prunellejs/content.

import type {
  ContentCollectionDescriptor,
  ContentCollectionEntrySummary,
  ContentCollectionsService,
} from 'prunelle/config'
import type { AppRuntimeContext } from 'prunelle/server'
import type { ContentEntry, InternalCollection } from './types'
import { basename } from 'node:path'
import { serviceKey } from 'prunelle/config'
import { discoverAppCollections } from './registry'
import { COLLECTION_DIR_FOR_ROOT_KEY, COLLECTION_META_KEY } from './types'

/** Internal build-time marker provided on the prerender server's AppRuntimeContext so loaded collections cache across prerendered pages. */
export const CONTENT_PRERENDER_SERVICE = serviceKey<boolean>('prunelle.content.prerender')

const finishedBuildContexts = new WeakSet<AppRuntimeContext>()

/** Marks a build's AppRuntimeContext finished once prerendering ends so later builds never reuse its cache. */
export function markBuildFinished(ctx: AppRuntimeContext | undefined): void {
  if (ctx !== undefined)
    finishedBuildContexts.add(ctx)
}

export function isBuildFinished(ctx: AppRuntimeContext): boolean {
  return finishedBuildContexts.has(ctx)
}

function toEntrySummary(entry: ContentEntry<unknown>): ContentCollectionEntrySummary {
  const data = entry.data !== null && typeof entry.data === 'object'
    ? entry.data as Record<string, unknown>
    : {}
  return {
    slug: entry.slug,
    ...(entry.locale !== undefined ? { locale: entry.locale } : {}),
    file: entry.file,
    data,
    body: entry.body,
  }
}

export function toCollectionDescriptor(
  col: InternalCollection,
  options: { root?: string | undefined, linkPrefix?: string | undefined } = {},
): ContentCollectionDescriptor {
  const meta = col[COLLECTION_META_KEY]?.(options.root)
  const dir = meta !== undefined ? meta.dir : (col[COLLECTION_DIR_FOR_ROOT_KEY]?.(options.root) ?? col.dir)
  const name = meta?.name ?? col.name ?? (dir !== undefined ? (basename(dir) || 'collection') : 'collection')
  const localized = meta?.localized ?? false
  const defaultLocale = meta?.defaultLocale ?? 'en'
  const locales = meta?.locales
  const schema = meta?.schema
  const linkPrefix = meta?.linkPrefix ?? col.linkPrefix ?? options.linkPrefix

  return {
    name,
    ...(linkPrefix !== undefined ? { linkPrefix } : {}),
    ...(dir !== undefined ? { dir } : {}),
    localized,
    defaultLocale,
    ...(locales !== undefined ? { locales } : {}),
    ...(schema !== undefined ? { schema } : {}),
    all(locale?: string): readonly ContentCollectionEntrySummary[] | Promise<readonly ContentCollectionEntrySummary[]> {
      const res = col.all(locale)
      if (res instanceof Promise)
        return res.then(list => list.map(toEntrySummary))
      return res.map(toEntrySummary)
    },
    get(slug: string, locale?: string): ContentCollectionEntrySummary | undefined | Promise<ContentCollectionEntrySummary | undefined> {
      const res = col.get(slug, locale)
      if (res instanceof Promise)
        return res.then(entry => (entry !== undefined ? toEntrySummary(entry) : undefined))
      return res !== undefined ? toEntrySummary(res) : undefined
    },
    clearCache() {
      col.clearCache()
    },
  }
}

export function createCollectionsService(
  getActive: (root?: string) => InternalCollection[],
  linkPrefixFor: (col: InternalCollection) => string | undefined,
): ContentCollectionsService {
  const mapAll = (root?: string): ContentCollectionDescriptor[] =>
    getActive(root).map(col => toCollectionDescriptor(col, { root, linkPrefix: linkPrefixFor(col) }))

  return {
    list(root?: string) {
      return mapAll(root)
    },
    async discover(root: string) {
      await discoverAppCollections(root)
      return mapAll(root)
    },
  }
}
