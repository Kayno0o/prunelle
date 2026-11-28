// Dev-only per-request entry tracking and zero-impact HTML comment anchors for @prunellejs/cms in-page editing.

import type { AccessedContentEntry } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import { currentRequest } from 'prunelle/internal/server'
import { currentApp } from './app'

const MAX_TRACKED_ENTRIES = 50

interface RequestEntryBucket {
  readonly primary: Map<string, AccessedContentEntry>
  readonly secondary: Map<string, AccessedContentEntry>
}

const ACCESSED_STORAGE_KEY = Symbol.for('pru.content.accessedByRequest')
// Shared across bundled server routes and the host plugin instance; WeakMap releases entries once the request ends.
const accessedByRequest: WeakMap<RequestContext, RequestEntryBucket> = ((globalThis as Record<symbol, WeakMap<RequestContext, RequestEntryBucket> | undefined>)[ACCESSED_STORAGE_KEY] ??= new WeakMap())

function entryKey(entry: AccessedContentEntry): string {
  return `${entry.collection}\0${entry.locale ?? ''}\0${entry.slug}`
}

function encodeCmsAnchorPart(value: string): string {
  // Encode `-` as `%2D` so `--` can never appear inside an HTML5 comment node.
  return encodeURIComponent(value).replaceAll('-', '%2D')
}

function isDevActive(): boolean {
  return currentApp.dev() ?? (process.env.PRUNELLE_DEV === '1')
}

/** Records a file-backed entry read during the active dev request (`primary: true` for `.get()`, `false` for `.all()`). */
export function recordAccessedEntry(entry: AccessedContentEntry, primary: boolean): void {
  if (!isDevActive())
    return
  const reqCtx = currentRequest()?.ctx
  if (reqCtx === undefined)
    return
  let bucket = accessedByRequest.get(reqCtx)
  if (bucket === undefined) {
    bucket = { primary: new Map(), secondary: new Map() }
    accessedByRequest.set(reqCtx, bucket)
  }
  const key = entryKey(entry)
  if (primary) {
    bucket.secondary.delete(key)
    if (!bucket.primary.has(key) && bucket.primary.size < MAX_TRACKED_ENTRIES)
      bucket.primary.set(key, entry)
  }
  else if (!bucket.primary.has(key) && !bucket.secondary.has(key) && bucket.secondary.size < MAX_TRACKED_ENTRIES) {
    bucket.secondary.set(key, entry)
  }
}

/** Returns file-backed entries accessed during `ctx`, with direct `.get()` reads ordered before `.all()` reads. */
export function getAccessedEntries(ctx: RequestContext): readonly AccessedContentEntry[] {
  const bucket = accessedByRequest.get(ctx)
  if (bucket === undefined)
    return []
  return [...bucket.primary.values(), ...bucket.secondary.values()]
}

/** True only when rendering a file-backed entry during an active dev request with `@prunellejs/cms` inline mode enabled. */
export function shouldWrapCmsBody(collectionName: string | undefined): collectionName is string {
  return collectionName !== undefined
    && isDevActive()
    && currentApp.cmsInline()
    && currentRequest() !== undefined
}

/** Wraps rendered Markdown HTML in zero-impact HTML comment anchors for in-page CMS body editing. */
export function wrapCmsBodyHtml(
  collection: string,
  slug: string,
  locale: string | undefined,
  html: string,
): string {
  const token = `${encodeCmsAnchorPart(collection)}:${encodeCmsAnchorPart(slug)}:${encodeCmsAnchorPart(locale ?? '')}:__body`
  return `<!--pru-cms:${token}-->${html}<!--/pru-cms-->`
}
