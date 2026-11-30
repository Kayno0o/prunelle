// @prunellejs/spa — opt-in in-place navigation: `spa()` swaps whole pages and keeps persistent islands (4.1 KB gzip), `regions()` swaps one <Region> of a page (4.6 KB gzip, on the pages with a <Region>). 0 B when uninstalled.

import type { BuildPluginContext, PrunellePlugin } from 'prunelle/config'
import { resolve } from 'node:path'
import { definePlugin } from 'prunelle/config'
import { escAttr } from 'prunelle/server'
import { checkRegionTargets } from './check'

export interface SpaOptions {
  /** Path prefixes that must always perform a full browser navigation instead of an SPA swap (e.g. custom auth base paths). */
  skipPaths?: readonly string[] | undefined
}

// Shipped as a same-origin stylesheet so navigating from an island-less page to an island/Suspense page
// never needs to inject an unhashed inline <style> tag blocked by the initial page's strict CSP.
const SPA_ISLAND_CSS = 'pru-island,pru-slot,pru-s{display:contents}'

function emitIslandStylesheet(ctx: BuildPluginContext): void {
  ctx.addStyle(ctx.emitAsset('pru-island.css', SPA_ISLAND_CSS))
}

export function spa(options?: SpaOptions): PrunellePlugin {
  const skipPaths = options?.skipPaths
    ?.map(p => p.trim().replace(/\/+$/, ''))
    .filter(p => p.length > 0)
  return definePlugin({
    name: '@prunellejs/spa',
    clientEntry: resolve(import.meta.dir, 'client.ts'),
    build(ctx) {
      emitIslandStylesheet(ctx)
      if (skipPaths && skipPaths.length > 0)
        ctx.addHead(`<meta name="pru-spa-skip" content="${escAttr(skipPaths.join(','))}">`)
    },
  })
}

export function regions(): PrunellePlugin {
  return definePlugin({
    name: '@prunellejs/spa/regions',
    regionClientEntry: resolve(import.meta.dir, 'regions.ts'),
    build: emitIslandStylesheet,
    check: checkRegionTargets,
  })
}
