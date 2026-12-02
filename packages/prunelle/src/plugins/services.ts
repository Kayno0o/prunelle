// Service keys: `serviceKey` for any plugin, and the keys shared between two plugins, kept in core as contracts so neither depends on the other.

import type { RequestContext } from '../server/http'
import type { StandardSchemaV1 } from '../server/standard-schema'

declare const SERVICE_TYPE: unique symbol

/** Names a service and the type of its value; `provide` and `inject` take one instead of a string. */
export interface ServiceKey<T> {
  readonly name: string
  readonly [SERVICE_TYPE]?: T
}

export function serviceKey<T>(name: string): ServiceKey<T> {
  return { name }
}

export interface ActiveI18nConfig {
  readonly locales: readonly string[]
  readonly defaultLocale: string
  readonly prefixDefault: boolean
}

export const I18N_CONFIG_SERVICE = serviceKey<ActiveI18nConfig>('prunelle.i18n.config')

/** Set by `@prunellejs/ui` when it emits its grammar layer, so `@prunellejs/tailwind` places the `kui` layer between its base and utilities layers. */
export const UI_KUI_LAYER_SERVICE = serviceKey<boolean>('prunelle.ui.kuiLayer')

export interface ContentImageResult {
  src: string
  srcset?: string | undefined
  avifSrcset?: string | undefined
  sizes?: string | undefined
  width?: number | undefined
  height?: number | undefined
  loading?: 'lazy' | 'eager' | undefined
}

export type ContentImageResolver = (src: string, file: string | undefined) => ContentImageResult | string | undefined

export const CONTENT_IMAGE_RESOLVER_SERVICE = serviceKey<ContentImageResolver>('prunelle.content.imageResolver')

export interface ContentCollectionEntrySummary {
  readonly slug: string
  readonly locale?: string | undefined
  readonly file?: string | undefined
  readonly data: Record<string, unknown>
  readonly body: string
}

export interface ContentCollectionDescriptor {
  /** Collection identifier (directory basename or explicit name). */
  readonly name: string
  /** Optional URL prefix registered via feeds or collection config (e.g. '/blog'). */
  readonly linkPrefix?: string | undefined
  /** Absolute directory path for file-backed collections; undefined for loader-backed collections. */
  readonly dir?: string | undefined
  readonly localized: boolean
  readonly defaultLocale: string
  readonly locales?: readonly string[] | undefined
  readonly schema?: StandardSchemaV1 | undefined
  all(locale?: string): readonly ContentCollectionEntrySummary[] | Promise<readonly ContentCollectionEntrySummary[]>
  get(slug: string, locale?: string): ContentCollectionEntrySummary | undefined | Promise<ContentCollectionEntrySummary | undefined>
  clearCache(): void
}

export interface AccessedContentEntry {
  readonly collection: string
  readonly slug: string
  readonly locale?: string | undefined
}

export interface ContentCollectionsService {
  list(root?: string): readonly ContentCollectionDescriptor[] | Promise<readonly ContentCollectionDescriptor[]>
  discover?(root: string): Promise<readonly ContentCollectionDescriptor[]>
  /** Returns file-backed content entries accessed during the given dev request (primary `get()` entries first). */
  accessedEntries?(ctx: RequestContext): readonly AccessedContentEntry[]
}

export const CONTENT_COLLECTIONS_SERVICE = serviceKey<ContentCollectionsService>('prunelle.content.collections')

/** Provided by `@prunellejs/cms` in dev mode when in-page editing is enabled so `@prunellejs/content` emits body anchor comments. */
export const CMS_INLINE_ENABLED_SERVICE = serviceKey<boolean>('prunelle.cms.inline')

export interface JobsQueueOptions {
  attempts?: number | undefined
  backoff?: 'exponential' | 'fixed' | number | undefined
  timeout?: number | undefined
}

export interface JobsEnqueueOptions {
  delay?: number | undefined
  key?: string | undefined
}

export interface JobsService {
  queue<T = unknown>(name: string, handler: (data: T) => void | Promise<void>, options?: JobsQueueOptions): void
  enqueue<T = unknown>(name: string, data: T, options?: JobsEnqueueOptions): Promise<void> | void
  drain?(options?: { now?: number | undefined, includeDelayed?: boolean | undefined }): Promise<number>
  /** Runs `handler` on a 5-field cron, in one process of the app per tick. */
  schedule?(name: string, cron: string, handler: () => void | Promise<void>, options?: { timeZone?: string | undefined }): void
}

export const JOBS_SERVICE = serviceKey<JobsService>('prunelle.jobs.service')

/** The rows a plugin keeps about one user, which `@prunellejs/auth` adds to an account's export and erases with it. */
export interface UserDataService {
  /** Keyed by where the rows come from, such as a table name. */
  exportUser(userId: string): Promise<Record<string, unknown>>
  /** A throw keeps the account. */
  deleteUser(userId: string): Promise<void>
}

/** Provided by `@prunellejs/db`, read by `@prunellejs/auth` when it exports or deletes an account. */
export const USER_DATA_SERVICE = serviceKey<UserDataService>('prunelle.userData')

export interface WebManifestIcon {
  readonly src: string
  readonly sizes?: string | undefined
  readonly type?: string | undefined
  readonly purpose?: string | undefined
}

export interface WebManifestInfo {
  readonly name?: string | undefined
  readonly shortName?: string | undefined
  readonly startUrl?: string | undefined
  readonly display?: string | undefined
  readonly icons?: readonly WebManifestIcon[] | undefined
  readonly source?: string | undefined
}

export const WEB_MANIFEST_SERVICE = serviceKey<WebManifestInfo>('prunelle.webManifest')

/** A public uploaded file, found by the path it is served at. */
export interface PublicFile {
  readonly contentType: string
  /** Changes whenever the bytes do. */
  readonly etag: string
  bytes(): Promise<Uint8Array<ArrayBuffer>>
}

export interface PublicFilesService {
  /** The public file served at `path` (`/files/avatars/a.jpg`); undefined for a path it does not serve, a missing file and a private one. */
  find(path: string): Promise<PublicFile | undefined>
}

/** Provided by `@prunellejs/files`, read by `@prunellejs/images` to resize an upload. */
export const PUBLIC_FILES_SERVICE = serviceKey<PublicFilesService>('prunelle.files.public')
