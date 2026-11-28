// @prunellejs/cms — Schema-driven dev-only CMS plugin for Prunelle Markdown content collections.

import type { PrunellePlugin } from 'prunelle/config'
import type { CmsGuard } from './handlers'
import { CONTENT_COLLECTIONS_SERVICE, definePlugin } from 'prunelle/config'
import { registerCmsRoutes } from './handlers'
import { checkCollectionSchema } from './schema'

export type { CmsGuard } from './handlers'
export type { CmsField, CmsFieldKind, CmsSchemaIssue, ParsedCmsSchema } from './schema'

export interface CmsOptions {
  /** Access guard run on every CMS route. Return `false` for 403 Forbidden, or return a `Response` (e.g. a login redirect). */
  guard?: CmsGuard | undefined
  /** Base URL path where the dev CMS is mounted (default: `'/_pru/cms'`). */
  basePath?: string | undefined
}

function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? '/_pru/cms').trim()
  if (trimmed.length === 0 || trimmed === '/')
    return '/_pru/cms'
  const withLead = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withLead.endsWith('/') ? withLead.slice(0, -1) : withLead
}

/**
 * Registers the dev-only schema-driven CMS for `@prunellejs/content` collections.
 * Mounts zero routes in production (`dev: false`), emits nothing on `--static`, and ships 0 B to public pages.
 */
export function cms(options: CmsOptions = {}): PrunellePlugin {
  const basePath = normalizeBasePath(options.basePath)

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
    server(api) {
      if (!api.dev)
        return
      registerCmsRoutes(api, { basePath, guard: options.guard })
    },
  })
}
