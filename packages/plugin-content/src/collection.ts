// Typed file-backed and loader-backed Markdown collections with caching, schema validation, localization, and lazy renderers.

import type {
  AsyncCollection,
  Collection,
  CollectionOptions,
  CollectionOptionsWithoutSchema,
  CollectionOptionsWithSchema,
  LoaderCollectionOptions,
  LoaderCollectionOptionsWithoutSchema,
  LoaderCollectionOptionsWithSchema,
} from './types'
import { createFileCollection } from './file-collection'
import { createLoaderCollection } from './loader-collection'

export {
  DEFINE_COLLECTION_RE,
  discoverAppCollections,
  registeredCollections,
  walkCollectionDefFiles,
} from './registry'

export {
  COLLECTION_DIR_FOR_ROOT_KEY,
  COLLECTION_META_KEY,
  COLLECTION_OWNER_ROOT_KEY,
  COLLECTION_VALIDATE_KEY,
  COLLECTION_VERSION_KEY,
} from './types'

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
  InternalCollection,
  InternalCollectionMeta,
  LoadedEntryInput,
  LoaderCollectionOptions,
  LoaderCollectionOptionsWithoutSchema,
  LoaderCollectionOptionsWithSchema,
  MarkdownComponent,
  MarkdownImageResolver,
  MarkdownImageResult,
  RenderedMarkdown,
  RenderMarkdownOptions,
} from './types'

export function defineCollection<TData>(options: CollectionOptionsWithSchema<TData>): Collection<TData>
export function defineCollection(options: CollectionOptionsWithoutSchema): Collection<Record<string, unknown>>
export function defineCollection<TData>(options: LoaderCollectionOptionsWithSchema<TData>): AsyncCollection<TData>
export function defineCollection(options: LoaderCollectionOptionsWithoutSchema): AsyncCollection<Record<string, unknown>>
export function defineCollection<TData = Record<string, unknown>>(
  options: CollectionOptions<TData> | LoaderCollectionOptions<TData>,
): Collection<TData> | AsyncCollection<TData> {
  if (typeof options.load === 'function')
    return createLoaderCollection(options as LoaderCollectionOptions<TData>)
  return createFileCollection(options as CollectionOptions<TData>)
}
