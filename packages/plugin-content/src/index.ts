// @prunellejs/content — Zero-dependency Bun-native Markdown collections (file-backed or headless CMS loaders),
// nested YAML frontmatter (Bun.YAML), Shiki/custom highlight hook, MDX-lite embedded TSX components, localized collections, TOC, and RSS (`0 KB` client JS).

import type { PrunellePlugin } from 'prunelle/config'
import type { AnyCollection, InternalCollection } from './types'
import type { ContentFeed, RssFeedConfig } from './rss'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CONTENT_COLLECTIONS_SERVICE, definePlugin, isInside } from 'prunelle/config'
import { currentApp } from './app'
import {
  COLLECTION_DIR_FOR_ROOT_KEY,
  COLLECTION_OWNER_ROOT_KEY,
  COLLECTION_VALIDATE_KEY,
  COLLECTION_VERSION_KEY,
  DEFINE_COLLECTION_RE,
  discoverAppCollections,
  registeredCollections,
  walkCollectionDefFiles,
} from './collection'
import { etagMatches, renderRssAsync } from './rss'
import { CONTENT_PRERENDER_SERVICE, createCollectionsService } from './service'

export { defineCollection } from './collection'
export type {
  AnyCollection,
  AsyncCollection,
  BaseCollectionOptions,
  CodeHighlighter,
  Collection,
  CollectionLoadContext,
  CollectionLoader,
  CollectionOptions,
  CollectionOptionsWithoutSchema,
  CollectionOptionsWithSchema,
  CollectionRenderConfig,
  ContentEntry,
  ContentHeading,
  LoadedEntryInput,
  LoaderCollectionOptions,
  LoaderCollectionOptionsWithoutSchema,
  LoaderCollectionOptionsWithSchema,
  MarkdownComponent,
  MarkdownImageResolver,
  MarkdownImageResult,
  RenderedMarkdown,
  RenderMarkdownOptions,
} from './collection'
export { parseFrontmatter } from './frontmatter'
export { renderMarkdown } from './markdown'
export { renderRss, renderRssAsync } from './rss'
export type { ContentFeed, RssFeedConfig } from './rss'

const STATIC_COLLECTION_DIR_RE = /\bdefineCollection\s*(?:<[^>]*>)?\s*\(\s*\{[\s\S]*?\bdir\s*:\s*(['"`])([^'"`]+)\1/g

function discoverStaticCollectionDirs(root: string): string[] {
  const absRoot = resolve(root)
  const srcDir = resolve(absRoot, 'src')
  const found: string[] = []
  for (const file of walkCollectionDefFiles(srcDir)) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    }
    catch {
      continue
    }
    if (!DEFINE_COLLECTION_RE.test(text))
      continue
    STATIC_COLLECTION_DIR_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = STATIC_COLLECTION_DIR_RE.exec(text)) !== null) {
      const dir = resolve(absRoot, m[2]!)
      if (existsSync(dir) && isInside(absRoot, dir, { orSame: true }))
        found.push(dir)
    }
  }
  return found
}

function feedFile(feed: ContentFeed): string {
  return (feed.path ?? '/rss.xml').replace(/^\/+/, '')
}

export function content<const TDataList extends readonly unknown[] = readonly unknown[]>(options?: {
  feeds?: { [K in keyof TDataList]: RssFeedConfig<TDataList[K], AnyCollection<TDataList[K]>> } | undefined
  collections?: readonly AnyCollection<unknown>[] | undefined
}): PrunellePlugin
export function content(options: { feeds?: readonly ContentFeed[] | undefined, collections?: readonly AnyCollection<unknown>[] | undefined } = {}): PrunellePlugin {
  const feeds = options.feeds ?? []
  const extraCollections = options.collections ?? []
  const feedLinkPrefixes = new Map<InternalCollection, string>()
  for (const f of feeds) {
    const col = f.collection as InternalCollection
    if (f.linkPrefix !== undefined && !feedLinkPrefixes.has(col))
      feedLinkPrefixes.set(col, f.linkPrefix)
  }

  function dirOf(c: InternalCollection, root?: string): string | undefined {
    const resolver = c[COLLECTION_DIR_FOR_ROOT_KEY]
    if (resolver !== undefined)
      return resolver(root)
    return c.dir
  }

  function activeCollections(root?: string): InternalCollection[] {
    const out = new Set<InternalCollection>()
    for (const f of feeds)
      out.add(f.collection as InternalCollection)
    for (const c of extraCollections)
      out.add(c as InternalCollection)
    const absRoot = root !== undefined ? resolve(root) : currentApp.root()
    for (const c of registeredCollections.values()) {
      const owner = c[COLLECTION_OWNER_ROOT_KEY]
      if (owner !== undefined && absRoot !== undefined && owner !== absRoot)
        continue
      const dir = dirOf(c, absRoot)
      if (dir === undefined) {
        if (owner !== undefined || absRoot === undefined)
          out.add(c)
        continue
      }
      if (!existsSync(dir))
        continue
      if (absRoot === undefined || isInside(absRoot, dir, { orSame: true }))
        out.add(c)
    }
    return [...out]
  }

  const collectionsService = createCollectionsService(
    activeCollections,
    col => feedLinkPrefixes.get(col),
  )

  return definePlugin({
    name: '@prunellejs/content',
    after: ['@prunellejs/i18n', '@prunellejs/images'],
    watchPaths: (root) => {
      const dirs = new Set<string>()
      for (const c of activeCollections(root)) {
        const dir = dirOf(c, root)
        if (dir !== undefined)
          dirs.add(dir)
      }
      for (const dir of discoverStaticCollectionDirs(root))
        dirs.add(dir)
      return [...dirs]
    },
    requires(ctx) {
      return feeds
        .filter(feed => (feed.site ?? ctx.site) === undefined)
        .map(feed => `the feed at ${feed.path ?? '/rss.xml'} has no \`site\`, so its links are relative and feed readers cannot open them: set \`site\` in \`prunelle.config.ts\` (or on the feed).`)
    },
    async check(ctx) {
      await discoverAppCollections(ctx.root)
      ctx.provide?.(CONTENT_COLLECTIONS_SERVICE, collectionsService)
      const seen = new Set<string>()
      for (const c of activeCollections(ctx.root)) {
        const validate = c[COLLECTION_VALIDATE_KEY]
        if (validate === undefined)
          continue
        for (const err of await validate(ctx.root)) {
          if (seen.has(err))
            continue
          seen.add(err)
          ctx.error(err)
        }
      }
    },
    async build(ctx) {
      ctx.provide(CONTENT_COLLECTIONS_SERVICE, collectionsService)
      const emittedFeeds: string[] = []
      for (const feed of feeds) {
        const rel = feedFile(feed)
        ctx.emitPublic(rel, await renderRssAsync({ ...feed, site: feed.site ?? ctx.site } as RssFeedConfig<unknown, AnyCollection<unknown>>))
        // A loader-backed feed changes without a rebuild, so it keeps its runtime route over the built file.
        if (feed.collection.dir !== undefined)
          emittedFeeds.push(rel)
      }
      ctx.setData({ emittedFeeds })
    },
    afterPrerender(ctx) {
      ctx.provide(CONTENT_COLLECTIONS_SERVICE, collectionsService)
    },
    server(api) {
      api.provide(CONTENT_COLLECTIONS_SERVICE, collectionsService)
      if (api.config?.prerender === true)
        api.provide(CONTENT_PRERENDER_SERVICE, true)
      const emitted = new Set(api.getBuildData<{ emittedFeeds?: string[] }>()?.emittedFeeds ?? [])
      for (const feed of feeds) {
        const path = feed.path ?? '/rss.xml'
        // Plugin routes shadow public files: a production server serves the file the build already wrote.
        if (!api.dev && emitted.has(feedFile(feed)))
          continue
        const isFileBacked = feed.collection.dir !== undefined
        let memo: { xml: string, etag: string, version: number } | undefined
        api.route('GET', path, async (ctx) => {
          const versionFn = (feed.collection as unknown as Record<symbol, (() => number) | undefined>)[COLLECTION_VERSION_KEY]
          const version = versionFn ? versionFn() : -1
          let current: { xml: string, etag: string }
          if (isFileBacked && !api.dev && memo !== undefined && memo.version === version) {
            current = memo
          }
          else {
            const xml = await renderRssAsync({ ...feed, site: feed.site ?? api.site } as RssFeedConfig<unknown, AnyCollection<unknown>>)
            const etag = `"${Bun.hash(xml).toString(36)}"`
            current = { xml, etag }
            if (isFileBacked)
              memo = { xml, etag, version }
          }
          if (etagMatches(ctx.request.headers.get('if-none-match'), current.etag)) {
            return new Response(null, {
              status: 304,
              headers: { etag: current.etag },
            })
          }
          return new Response(current.xml, {
            headers: {
              'content-type': 'application/rss+xml; charset=utf-8',
              'etag': current.etag,
            },
          })
        })
      }
    },
  })
}
