// RSS 2.0 XML feed generation and ETag matching for @prunellejs/content.

import type { AnyCollection, Collection, ContentEntry } from './types'
import { escXml } from 'prunelle/server'
import { currentApp } from './app'

export interface RssFeedConfig<
  TData = Record<string, unknown>,
  TCol extends AnyCollection<TData> = Collection<TData>,
> {
  /** Public path for the RSS XML file (default: '/rss.xml'). */
  path?: string | undefined
  title: string
  description: string
  /** Public site origin; defaults to `PrunelleConfig.site` when registered via `content()`. */
  site?: string | undefined
  collection: TCol
  locale?: string | undefined
  /** URL prefix prepended to each entry's slug (e.g. '/blog'). */
  linkPrefix?: string | undefined
  mapItem?: ((entry: ContentEntry<TData>) => {
    title: string
    description?: string | undefined
    date?: string | Date | undefined
    link?: string | undefined
  }) | undefined
}

export interface ContentFeed {
  readonly path?: string | undefined
  readonly title: string
  readonly description: string
  readonly site?: string | undefined
  readonly collection: AnyCollection<unknown>
  readonly locale?: string | undefined
  readonly linkPrefix?: string | undefined
  readonly mapItem?: ((entry: ContentEntry<never>) => {
    title: string
    description?: string | undefined
    date?: string | Date | undefined
    link?: string | undefined
  }) | undefined
}

function formatPubDate(value: string | Date | undefined): string {
  if (value === undefined || value === '')
    return ''
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? '' : `<pubDate>${date.toUTCString()}</pubDate>`
}

function encodePathSegments(path: string): string {
  return path.split('/').map(seg => encodeURIComponent(seg)).join('/')
}

function buildRssXml<TData>(
  feed: Pick<RssFeedConfig<TData, AnyCollection<TData>>, 'title' | 'description' | 'site' | 'linkPrefix' | 'mapItem' | 'collection'>,
  entries: readonly ContentEntry<TData>[],
): string {
  const site = (feed.site ?? currentApp.site() ?? '').replace(/\/$/, '')
  const rawPrefix = feed.linkPrefix ?? feed.collection.linkPrefix ?? ''
  const prefix = encodePathSegments(rawPrefix.replace(/\/+$/, ''))
  const items = entries
    .filter(entry => entry.data === null || typeof entry.data !== 'object' || (entry.data as Record<string, unknown>).draft !== true)
    .map((entry) => {
      const rawData = (entry.data !== null && typeof entry.data === 'object' ? entry.data : {}) as Record<string, unknown>
      const defaultLink = `${site}${prefix}/${encodePathSegments(entry.slug)}`
      const mapped = feed.mapItem
        ? feed.mapItem(entry)
        : {
            title: String(rawData.title ?? entry.slug),
            description: typeof rawData.description === 'string' ? rawData.description : undefined,
            date: rawData.date as string | Date | undefined,
            link: defaultLink,
          }
      const link = mapped.link ?? defaultLink
      const pubDate = formatPubDate(mapped.date)
      const desc = mapped.description ? `<description>${escXml(mapped.description)}</description>` : ''
      return `<item><title>${escXml(mapped.title)}</title><link>${escXml(link)}</link><guid>${escXml(link)}</guid>${pubDate}${desc}</item>`
    }).join('')

  return `<?xml version="1.0" encoding="UTF-8"?>`
    + `<rss version="2.0"><channel>`
    + `<title>${escXml(feed.title)}</title>`
    + `<link>${escXml(site)}</link>`
    + `<description>${escXml(feed.description)}</description>`
    + items
    + `</channel></rss>`
}

export function renderRss<TData>(feed: RssFeedConfig<TData>): string {
  const entries = feed.collection.all(feed.locale) as ContentEntry<TData>[] | Promise<ContentEntry<TData>[]>
  if (entries instanceof Promise)
    throw new TypeError('@prunellejs/content: renderRss() is synchronous; use `await renderRssAsync()` for loader-backed collections.')
  return buildRssXml(feed, entries)
}

export async function renderRssAsync<TData>(feed: RssFeedConfig<TData, AnyCollection<TData>>): Promise<string> {
  const entries = await feed.collection.all(feed.locale)
  return buildRssXml(feed, entries)
}

export function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch)
    return false
  const trimmed = ifNoneMatch.trim()
  if (trimmed === '*')
    return true
  const target = etag.replace(/^W\//, '')
  return trimmed.split(',').some(part => part.trim().replace(/^W\//, '') === target)
}
