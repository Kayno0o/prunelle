// @prunellejs/cms — Schema-driven dev-only CMS plugin for Prunelle Markdown content collections.

import type { ContentCollectionsService, PrunellePlugin } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import type { CmsGuard } from './guard'
import { CMS_INLINE_ENABLED_SERVICE, CONTENT_COLLECTIONS_SERVICE, definePlugin } from 'prunelle/config'
import { escAttr } from 'prunelle/server'
import { checkCollectionSchema } from './schema'
import { runGuard } from './guard'

export type { CmsGuard } from './guard'
export type { CmsField, CmsFieldKind, CmsSchemaIssue, ParsedCmsSchema } from './schema'

export interface CmsOptions {
  /** Access guard run on every CMS route and in-page overlay injection. Return `false` for 403 Forbidden, or return a `Response` (e.g. a login redirect). */
  guard?: CmsGuard | undefined
  /** Base URL path where the dev CMS is mounted (default: `'/_pru/cms'`). */
  basePath?: string | undefined
  /** Inject the dev-only Shadow DOM in-page editing overlay on pages rendering file-backed collections (default: `true`). */
  inline?: boolean | undefined
}

interface InlineRequestState {
  readonly service: ContentCollectionsService | undefined
}

function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? '/_pru/cms').trim()
  if (trimmed.length === 0 || trimmed === '/')
    return '/_pru/cms'
  const withLead = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withLead.endsWith('/') ? withLead.slice(0, -1) : withLead
}

function isUnderBasePath(pathname: string, basePath: string): boolean {
  return pathname === basePath || pathname.startsWith(`${basePath}/`)
}

/**
 * Registers the dev-only schema-driven CMS for `@prunellejs/content` collections.
 * Mounts zero routes in production (`dev: false`), emits nothing on `--static`, and ships 0 B to production pages.
 */
export function cms(options: CmsOptions = {}): PrunellePlugin {
  const basePath = normalizeBasePath(options.basePath)
  const inlineEnabled = options.inline !== false
  const devInlineRequests = new WeakMap<RequestContext, InlineRequestState>()

  return definePlugin({
    name: '@prunellejs/cms',
    after: ['@prunellejs/content'],
    async check(ctx) {
      const service = ctx.inject?.(CONTENT_COLLECTIONS_SERVICE)
      if (service === undefined)
        return
      const collections = service.discover !== undefined
        ? await service.discover(ctx.root)
        : await service.list(ctx.root)
      for (const col of collections) {
        if (col.dir === undefined || col.schema === undefined)
          continue
        for (const err of checkCollectionSchema(col.name, col.schema))
          ctx.error(err)
      }
    },
    async server(api) {
      if (!api.dev)
        return
      if (api.devExposed && options.guard === undefined)
        throw new Error('@prunellejs/cms: prunelle dev --host binds an address other machines reach, and the CMS would let them read drafts and write content files: pass cms({ guard: ctx => ... }) to let only you in, or run prunelle dev without --host.')
      // Loaded in dev only: a production server never pays for the editor's handlers, pages and scripts.
      const [{ registerCmsRoutes }, { registerInlineCmsRoutes }] = await Promise.all([import('./handlers'), import('./inline-handlers')])
      if (inlineEnabled) {
        api.provide(CMS_INLINE_ENABLED_SERVICE, true)
        registerInlineCmsRoutes(api, { basePath, guard: options.guard })
        api.use((ctx, next) => {
          devInlineRequests.set(ctx, { service: api.inject(CONTENT_COLLECTIONS_SERVICE) })
          return next()
        }, { scope: 'rendered' })
      }
      registerCmsRoutes(api, { basePath, guard: options.guard })
    },
    async head(docHead, ctx) {
      if (!inlineEnabled)
        return
      const state = devInlineRequests.get(ctx)
      if (state === undefined || isUnderBasePath(ctx.url.pathname, basePath))
        return
      const accessed = state.service?.accessedEntries?.(ctx) ?? []
      if (accessed.length === 0)
        return
      const blocked = await runGuard(options.guard, ctx)
      if (blocked !== undefined)
        return
      const payload = JSON.stringify({ basePath, entries: accessed })
      docHead.add(
        `<meta name="pru-cms-config" content="${escAttr(payload)}">`
        + `<script type="module" src="${escAttr(`${basePath}/_assets/inline.js`)}" defer></script>`,
      )
    },
  })
}
