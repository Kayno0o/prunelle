// Shared entry construction, lazy Markdown render-config resolution, sorting, and filtering helpers.

import type {
  BaseCollectionOptions,
  CollectionRenderConfig,
  ContentEntry,
  RenderedMarkdown,
  RenderMarkdownOptions,
} from './types'
import { devFromEnv } from 'prunelle/internal/server'
import { currentApp } from './app'
import { renderMarkdown } from './markdown'
import { shouldWrapCmsBody, wrapCmsBodyHtml } from './tracking'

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
  locale?: string | undefined
  file: string
  data: TData
  body: string
  renderLoader: RenderConfigLoader
  /** Set for file-backed collections so dev inline CMS can anchor rendered Markdown bodies. */
  collectionName?: string | undefined
}

export function buildContentEntry<TData>(params: BuildContentEntryParams<TData>): ContentEntry<TData> {
  const { slug, locale, file, data, body, renderLoader, collectionName } = params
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
    if (shouldWrapCmsBody(collectionName)) {
      return {
        ...renderedCache,
        html: wrapCmsBodyHtml(collectionName, slug, locale, renderedCache.html),
      }
    }
    return renderedCache
  }

  return {
    slug,
    ...(locale !== undefined ? { locale } : {}),
    file,
    data,
    body,
    get html() {
      const raw = getRenderedSync().html
      return shouldWrapCmsBody(collectionName)
        ? wrapCmsBodyHtml(collectionName, slug, locale, raw)
        : raw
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

export function defaultSort<T>(a: ContentEntry<T>, b: ContentEntry<T>): number {
  const ad = a.data !== null && typeof a.data === 'object' ? (a.data as Record<string, unknown>).date : undefined
  const bd = b.data !== null && typeof b.data === 'object' ? (b.data as Record<string, unknown>).date : undefined
  const at = ad instanceof Date ? ad.getTime() : (typeof ad === 'string' || typeof ad === 'number' ? Date.parse(String(ad)) : Number.NaN)
  const bt = bd instanceof Date ? bd.getTime() : (typeof bd === 'string' || typeof bd === 'number' ? Date.parse(String(bd)) : Number.NaN)
  if (!Number.isNaN(at) && !Number.isNaN(bt) && at !== bt)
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
  const base = prefix.replace(/\/$/, '')
  return entries.map(e => `${base}/${e.slug}`)
}
