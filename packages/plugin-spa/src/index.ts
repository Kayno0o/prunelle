// @prunellejs/spa — opt-in full-page SPA navigation with persistent `[data-persist]` islands. 0 B when uninstalled.

import type { PrunellePlugin } from 'prunelle/config'
import { resolve } from 'node:path'
import { definePlugin } from 'prunelle/config'
import { escAttr } from 'prunelle/server'

export interface SpaOptions {
  /** Path prefixes that must always perform a full browser navigation instead of an SPA swap (e.g. custom auth base paths). */
  skipPaths?: readonly string[] | undefined
}

// Inline style hashed automatically by core's `headTagStyleHashes`: navigating from an island-less page to an island or `<Suspense>` page needs 0 extra stylesheet network requests and never injects an unhashed `<style>`.
const SPA_ISLAND_STYLE_TAG = '<style>pru-island,pru-slot,pru-s{display:contents}</style>'

export function spa(options?: SpaOptions): PrunellePlugin {
  const skipPaths = options?.skipPaths
    ?.map(p => p.trim().replace(/\/+$/, ''))
    .filter(p => p.length > 0)
  return definePlugin({
    name: '@prunellejs/spa',
    clientEntry: resolve(import.meta.dir, 'client.ts'),
    build(ctx) {
      ctx.addHead(SPA_ISLAND_STYLE_TAG)
      if (skipPaths && skipPaths.length > 0)
        ctx.addHead(`<meta name="pru-spa-skip" content="${escAttr(skipPaths.join(','))}">`)
    },
  })
}
