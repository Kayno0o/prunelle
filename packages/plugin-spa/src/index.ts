// @prunellejs/spa — opt-in full-page SPA navigation with persistent `[data-persist]` islands. 0 B when uninstalled.

import type { PrunellePlugin } from 'prunelle/config'
import { resolve } from 'node:path'
import { definePlugin, I18N_CONFIG_SERVICE, serviceKey } from 'prunelle/config'
import { escAttr } from 'prunelle/server'

export interface SpaOptions {
  /** Path prefixes that must always perform a full browser navigation instead of an SPA swap (e.g. custom auth base paths). */
  skipPaths?: readonly string[] | undefined
}

// Inline style hashed automatically by core's `headTagStyleHashes`: navigating from an island-less page to an island or `<Suspense>` page needs 0 extra stylesheet network requests and never injects an unhashed `<style>`.
const SPA_ISLAND_STYLE_TAG = '<style>pru-island,pru-slot,pru-s{display:contents}</style>'

/** Path prefixes a plugin asks spa to leave to the browser, such as the endpoints of a one-time link: the plugin provides it, and spa adds it to its own `skipPaths`. */
const SPA_SKIP_PATHS_SERVICE = serviceKey<readonly string[]>('prunelle.spa.skipPaths')

declare const PRUNELLE_STANDALONE: boolean | undefined

export function spa(options?: SpaOptions): PrunellePlugin {
  if (typeof PRUNELLE_STANDALONE !== 'undefined' && PRUNELLE_STANDALONE) {
    return definePlugin({
      name: '@prunellejs/spa',
      after: ['@prunellejs/auth'],
    })
  }
  return definePlugin({
    name: '@prunellejs/spa',
    after: ['@prunellejs/auth'],
    clientEntry: resolve(import.meta.dir, 'client.ts'),
    build(ctx) {
      ctx.addHead(SPA_ISLAND_STYLE_TAG)
      const skipPaths = [...(options?.skipPaths ?? []), ...(ctx.inject(SPA_SKIP_PATHS_SERVICE) ?? [])]
        .map(p => p.trim().replace(/\/+$/, ''))
        .filter(p => p.length > 0)
      // @prunellejs/i18n reads this meta to know a page can swap to another one, so it is there, empty, whenever i18n is.
      if (skipPaths.length > 0 || ctx.inject(I18N_CONFIG_SERVICE) !== undefined)
        ctx.addHead(`<meta name="pru-spa-skip" content="${escAttr(skipPaths.join(','))}">`)
    },
  })
}
