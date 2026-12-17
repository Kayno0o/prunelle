// Shared public and internal types and symbol keys for @prunellejs/content.

import type { ContentImageResolver, ContentImageResult } from 'prunelle/config'
import type { StandardSchemaV1 } from 'prunelle/server'

export const COLLECTION_VALIDATE_KEY = Symbol.for('pru.content.validateAll')
export const COLLECTION_DIR_FOR_ROOT_KEY = Symbol.for('pru.content.dirForRoot')
export const COLLECTION_OWNER_ROOT_KEY = Symbol.for('pru.content.ownerRoot')
export const COLLECTION_META_KEY = Symbol.for('pru.content.meta')

export interface InternalCollectionMeta {
  readonly name: string
  readonly dir?: string | undefined
  readonly linkPrefix?: string | undefined
  readonly localized: boolean
  readonly defaultLocale: string
  readonly locales?: readonly string[] | undefined
  readonly schema?: StandardSchemaV1 | undefined
  readonly isAsync: boolean
}

export interface ContentHeading {
  level: number
  id: string
  text: string
}

export interface RenderedMarkdown {
  readonly html: string
  readonly headings: readonly ContentHeading[]
  readonly wordCount: number
  readonly readingMinutes: number
}

export interface ContentEntry<TData = Record<string, unknown>> {
  readonly slug: string
  /** Site-relative entry URL derived from `defineCollection({ linkPrefix })` + `slug` when `linkPrefix` is set. */
  readonly url?: string | undefined
  readonly locale?: string | undefined
  readonly file: string
  readonly data: TData
  readonly body: string
  readonly html: string
  readonly headings: readonly ContentHeading[]
  readonly wordCount: number
  readonly readingMinutes: number
  /** Lazily resolves async collection renderers (`highlight`, `components`) and renders Markdown once. */
  render(): Promise<RenderedMarkdown>
}

export type MarkdownComponent = (props: never) => unknown
export type CodeHighlighter = (code: string, language: string | undefined) => string
export type MarkdownImageResult = ContentImageResult
export type MarkdownImageResolver = ContentImageResolver

export interface CollectionRenderConfig {
  /** Custom syntax highlighter for fenced code blocks (e.g. Shiki). */
  highlight?: CodeHighlighter | undefined
  /** Embedded Prunelle TSX components usable directly inside Markdown (`<Note>`, `<BarChart rows={[...]} />`). */
  components?: Record<string, MarkdownComponent> | undefined
  /** Wrap h2-h6 headings in self-referencing `<a href="#id">` links. */
  headingLinks?: boolean | undefined
  /** Optional image resolver (set to `false` to disable automatic `@prunellejs/images` optimization). */
  resolveImage?: MarkdownImageResolver | false | undefined
  /** Opt out of default Markdown HTML sanitization for fully trusted content (default: false). */
  trusted?: boolean | undefined
}

export interface RenderMarkdownOptions {
  highlight?: CodeHighlighter | undefined
  components?: Record<string, MarkdownComponent> | undefined
  /** Wrap h2-h6 headings in self-referencing `<a href="#id">` links. */
  headingLinks?: boolean | undefined
  /** Active locale passed into embedded components as `props.locale`. */
  locale?: string | undefined
  /** Optional image resolver for rewriting `<img src="...">` (defaults to auto-wired `@prunellejs/images` when active; `false` disables). */
  resolveImage?: MarkdownImageResolver | false | undefined
  /** Source file path passed to `resolveImage`. */
  file?: string | undefined
  /** Opt out of default Markdown HTML sanitization for fully trusted content (default: false). */
  trusted?: boolean | undefined
}

export interface CollectionLoadContext {
  /** Requested locale when `localized: true`; `undefined` otherwise. */
  readonly locale?: string | undefined
  /** Aborted after `timeoutMs`: pass it to `fetch()` or the database client. */
  readonly signal: AbortSignal
}

export interface LoadedEntryInput {
  /** Entry slug used for `.get(slug)` and `.paths(prefix)`. */
  readonly slug: string
  /** Raw entry metadata validated against `schema` when configured. */
  readonly data: unknown
  /** Optional Markdown body rendered through the standard content pipeline. */
  readonly body?: string | undefined
  /** Optional locale tag; when `localized: true`, entries with a non-matching locale are filtered out. */
  readonly locale?: string | undefined
  /** Optional upstream identifier (e.g. CMS record ID) surfaced as `entry.file`. */
  readonly id?: string | undefined
}

export type CollectionLoader = (
  ctx: CollectionLoadContext,
) => LoadedEntryInput[] | Promise<LoadedEntryInput[]>

export interface BaseCollectionOptions<TData = Record<string, unknown>> {
  /** Collection identifier for diagnostics and search (defaults to `dir` basename or `'collection'`). */
  name?: string | undefined
  /** URL prefix prepended to each entry's slug (e.g. `'/blog'`); populates `entry.url`, defaults `col.paths()`, RSS feeds, and `@prunellejs/search`. */
  linkPrefix?: string | undefined
  /** When true, queries are scoped by locale. */
  localized?: boolean | undefined
  /** Default locale when `localized: true` and no locale is passed (default: app defaultLocale or `'en'`). */
  defaultLocale?: string | undefined
  /** Known locales for localized collections (used by `prunelle check` and search). */
  locales?: readonly string[] | undefined
  /** Optional Standard Schema (Zod, Valibot, ArkType, custom) to validate entry metadata. */
  schema?: StandardSchemaV1<unknown, TData> | undefined
  /** Custom syntax highlighter for fenced code blocks (e.g. Shiki). */
  highlight?: CodeHighlighter | undefined
  /** Embedded Prunelle TSX components usable directly inside Markdown (`<Note>`, `<BarChart rows={[...]} />`). */
  components?: Record<string, MarkdownComponent> | undefined
  /** Wrap h2-h6 headings in self-referencing `<a href="#id">` links. */
  headingLinks?: boolean | undefined
  /** Optional image resolver for rewriting Markdown images (defaults to auto-wired `@prunellejs/images`; `false` disables). */
  resolveImage?: MarkdownImageResolver | false | undefined
  /** Opt out of default Markdown HTML sanitization for fully trusted collections (default: false). */
  trusted?: boolean | undefined
  /** Lazy renderer loader (`async () => ({ highlight, components })`) so config/index/RSS never load Shiki or TSX components. */
  render?: (() => CollectionRenderConfig | Promise<CollectionRenderConfig>) | undefined
  /** Include entries with `draft: true` (default: `true` in dev, `false` in production/build). */
  includeDrafts?: boolean | undefined
  /** Custom comparator for `all()` (defaults to newest `date` first, then alphabetical `slug`). */
  sort?: ((a: ContentEntry<TData>, b: ContentEntry<TData>) => number) | undefined
}

export interface CollectionOptions<TData = Record<string, unknown>> extends BaseCollectionOptions<TData> {
  /** Directory containing `.md` / `.markdown` files (or `<locale>/*.md` when `localized: true`). */
  dir: string
  load?: undefined
}

export interface CollectionOptionsWithSchema<TData> extends Omit<CollectionOptions<TData>, 'schema'> {
  /** Standard Schema (Zod, Valibot, ArkType, custom) validating frontmatter into `TData`. */
  schema: StandardSchemaV1<unknown, TData>
}

export interface CollectionOptionsWithoutSchema extends Omit<CollectionOptions<Record<string, unknown>>, 'schema'> {
  schema?: undefined
}

export interface LoaderCollectionOptions<TData = Record<string, unknown>> extends BaseCollectionOptions<TData> {
  dir?: undefined
  /** Async or sync loader returning entries from a headless CMS, database, or API. */
  load: CollectionLoader
  /** At runtime, how long every request reuses the entries of a finished load, per locale (default: 0, a load per request; `Infinity` keeps them until the cache is cleared). */
  ttlMs?: number | undefined
  /** How long a load may run before its signal aborts and the load fails (default: 30,000). */
  timeoutMs?: number | undefined
}

export interface LoaderCollectionOptionsWithSchema<TData> extends Omit<LoaderCollectionOptions<TData>, 'schema'> {
  /** Standard Schema (Zod, Valibot, ArkType, custom) validating loaded entry data into `TData`. */
  schema: StandardSchemaV1<unknown, TData>
}

export interface LoaderCollectionOptionsWithoutSchema extends Omit<LoaderCollectionOptions<Record<string, unknown>>, 'schema'> {
  schema?: undefined
}

export interface Collection<TData = Record<string, unknown>> {
  readonly dir: string
  readonly name: string
  readonly linkPrefix?: string | undefined
  all(locale?: string): ContentEntry<TData>[]
  get(slug: string, locale?: string): ContentEntry<TData> | undefined
  byTag(tag: string, locale?: string): ContentEntry<TData>[]
  /** Returns URL paths for `export const prerender = true; export const paths = () => col.paths('/blog')` (defaults to `linkPrefix` when set). */
  paths(prefix?: string, locale?: string): string[]
  clearCache(): void
}

export interface AsyncCollection<TData = Record<string, unknown>> {
  readonly dir?: undefined
  readonly name: string
  readonly linkPrefix?: string | undefined
  all(locale?: string): Promise<ContentEntry<TData>[]>
  get(slug: string, locale?: string): Promise<ContentEntry<TData> | undefined>
  byTag(tag: string, locale?: string): Promise<ContentEntry<TData>[]>
  /** Returns URL paths for `export const prerender = true; export const paths = () => col.paths('/blog')` (defaults to `linkPrefix` when set). */
  paths(prefix?: string, locale?: string): Promise<string[]>
  clearCache(): void
}

export type AnyCollection<TData = Record<string, unknown>> = Collection<TData> | AsyncCollection<TData>

export interface CollectionCheckResult {
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
}

export interface InternalCollection {
  readonly dir?: string | undefined
  readonly name?: string | undefined
  readonly linkPrefix?: string | undefined
  all(locale?: string): ContentEntry<unknown>[] | Promise<ContentEntry<unknown>[]>
  get(slug: string, locale?: string): ContentEntry<unknown> | undefined | Promise<ContentEntry<unknown> | undefined>
  clearCache(): void
  [COLLECTION_VALIDATE_KEY]?: (root: string) => string[] | CollectionCheckResult | Promise<string[] | CollectionCheckResult>
  [COLLECTION_DIR_FOR_ROOT_KEY]?: (root?: string) => string | undefined
  [COLLECTION_OWNER_ROOT_KEY]?: string | undefined
  [COLLECTION_META_KEY]?: (root?: string) => InternalCollectionMeta
}
