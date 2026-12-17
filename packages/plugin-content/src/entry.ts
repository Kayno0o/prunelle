// Shared entry construction, lazy Markdown render-config resolution, sorting, and filtering helpers.

import type {
  BaseCollectionOptions,
  CollectionRenderConfig,
  ContentEntry,
  RenderedMarkdown,
  RenderMarkdownOptions,
} from './types'
import { devFromEnv } from 'prunelle/server'
import { currentApp } from './app'
import { renderMarkdown } from './markdown'

export interface RenderConfigLoader {
  ensureSync: () => RenderMarkdownOptions
  ensureAsync: () => Promise<RenderMarkdownOptions>
}

export type RenderConfigOptions = Pick<
  BaseCollectionOptions<never>,
  'highlight' | 'components' | 'headingLinks' | 'resolveImage' | 'trusted' | 'render'
>

export function createRenderConfigLoader(
  label: string,
  options: RenderConfigOptions,
): RenderConfigLoader {
  const baseRenderOpts: RenderMarkdownOptions = {
    highlight: options.highlight,
    components: options.components,
    headingLinks: options.headingLinks,
    resolveImage: options.resolveImage,
    trusted: options.trusted,
  }
  let resolvedRenderOpts: RenderMarkdownOptions | undefined = options.render === undefined ? baseRenderOpts : undefined
  let pendingRenderOpts: Promise<RenderMarkdownOptions> | undefined

  function mergeRenderConfig(cfg: CollectionRenderConfig): RenderMarkdownOptions {
    return {
      highlight: cfg.highlight ?? baseRenderOpts.highlight,
      components: cfg.components ?? baseRenderOpts.components,
      headingLinks: cfg.headingLinks ?? baseRenderOpts.headingLinks,
      resolveImage: cfg.resolveImage !== undefined ? cfg.resolveImage : baseRenderOpts.resolveImage,
      trusted: cfg.trusted !== undefined ? cfg.trusted : baseRenderOpts.trusted,
    }
  }

  function ensureSync(): RenderMarkdownOptions {
    if (resolvedRenderOpts !== undefined)
      return resolvedRenderOpts
    const loaded = options.render!()
    if (loaded instanceof Promise) {
      pendingRenderOpts ??= loaded.then((cfg) => {
        resolvedRenderOpts = mergeRenderConfig(cfg)
        return resolvedRenderOpts
      }).catch((err) => {
        pendingRenderOpts = undefined
        throw err
      })
      throw new Error(
        `@prunellejs/content: collection "${label}" uses an async "render" loader; call \`await entry.render()\` (e.g. in \`load()\`) before reading \`entry.html\` or \`entry.headings\`.`,
      )
    }
    resolvedRenderOpts = mergeRenderConfig(loaded)
    return resolvedRenderOpts
  }

  async function ensureAsync(): Promise<RenderMarkdownOptions> {
    if (resolvedRenderOpts !== undefined)
      return resolvedRenderOpts
    pendingRenderOpts ??= Promise.resolve(options.render!()).then((cfg) => {
      resolvedRenderOpts = mergeRenderConfig(cfg)
      return resolvedRenderOpts
    }).catch((err) => {
      pendingRenderOpts = undefined
      throw err
    })
    return pendingRenderOpts
  }

  return { ensureSync, ensureAsync }
}

export interface BuildContentEntryParams<TData> {
  slug: string
  linkPrefix?: string | undefined
  locale?: string | undefined
  file: string
  data: TData
  body: string
  renderLoader: RenderConfigLoader
}

export function normalizeLinkPrefix(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (trimmed === '')
    return '/'
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

export function formatEntryUrl(slug: string, linkPrefix: string): string {
  const base = normalizeLinkPrefix(linkPrefix).replace(/\/+$/, '')
  return `${base}/${slug}`
}

export function buildContentEntry<TData>(params: BuildContentEntryParams<TData>): ContentEntry<TData> {
  const { slug, linkPrefix, locale, file, data, body, renderLoader } = params
  const url = linkPrefix !== undefined ? formatEntryUrl(slug, linkPrefix) : undefined
  const wordCount = body.trim().split(/\s+/).filter(Boolean).length
  const readingMinutes = Math.max(1, Math.ceil(wordCount / 220))
  let renderedCache: RenderedMarkdown | undefined

  const getRenderedSync = (): RenderedMarkdown => {
    renderedCache ??= renderMarkdown(body, { ...renderLoader.ensureSync(), locale, file })
    return renderedCache
  }

  const renderAsync = async (): Promise<RenderedMarkdown> => {
    if (renderedCache === undefined) {
      const opts = await renderLoader.ensureAsync()
      renderedCache ??= renderMarkdown(body, { ...opts, locale, file })
    }
    return renderedCache
  }

  return {
    slug,
    ...(url !== undefined ? { url } : {}),
    ...(locale !== undefined ? { locale } : {}),
    file,
    data,
    body,
    get html() {
      return getRenderedSync().html
    },
    get headings() {
      return getRenderedSync().headings
    },
    wordCount,
    readingMinutes,
    render: renderAsync,
  }
}

export function isDevMode(): boolean {
  return currentApp.dev() ?? devFromEnv()
}

export function isDraft(data: unknown): boolean {
  return data !== null && typeof data === 'object' && (data as Record<string, unknown>).draft === true
}

function entryTimestamp(data: unknown): number {
  const raw = data !== null && typeof data === 'object' ? (data as Record<string, unknown>).date : undefined
  if (raw instanceof Date)
    return raw.getTime()
  if (typeof raw === 'string' || typeof raw === 'number')
    return Date.parse(String(raw))
  return Number.NaN
}

export function defaultSort<T>(a: ContentEntry<T>, b: ContentEntry<T>): number {
  const at = entryTimestamp(a.data)
  const bt = entryTimestamp(b.data)
  const aDated = !Number.isNaN(at)
  const bDated = !Number.isNaN(bt)
  if (aDated !== bDated)
    return aDated ? -1 : 1
  if (aDated && bDated && at !== bt)
    return bt - at
  return a.slug.localeCompare(b.slug)
}

export function filterByTag<T>(entries: readonly ContentEntry<T>[], tag: string): ContentEntry<T>[] {
  const needle = tag.toLowerCase()
  return entries.filter((e) => {
    const tags = e.data !== null && typeof e.data === 'object' ? (e.data as Record<string, unknown>).tags : undefined
    return Array.isArray(tags) && tags.some(t => String(t).toLowerCase() === needle)
  })
}

export function formatPaths<T>(entries: readonly ContentEntry<T>[], prefix = ''): string[] {
  const base = prefix.replace(/\/+$/, '')
  return entries.map(e => `${base}/${e.slug}`)
}
