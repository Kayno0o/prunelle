// What a build leaves in the image cache, and how many images the runtime stores must be able to hold.

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

/** Cache files a prerendering build did not register: `og-<n>` is the cache of public `og/<n>`, `md-<n>` that of public `img/<n>`, and `md-<stem>-<hash>.json` the meta of a kept variant. Runtime restart-survival `ogsrc-*.svg` files belong to dynamic routes: `pruneCardSources` caps them. */
export function unusedOgAndMdCacheFiles(cacheEntries: readonly string[], publicFiles: readonly string[]): string[] {
  const kept = new Set<string>()
  for (const rel of publicFiles) {
    if (rel.startsWith('og/'))
      kept.add(`og-${basename(rel)}`)
    else if (rel.startsWith('img/')) {
      const variant = `md-${basename(rel)}`
      kept.add(variant)
      // `md-<stem>-<hash>.json` describes the variants `md-<stem>-<hash>-<width>w.<format>`.
      kept.add(variant.replace(/-\d+w\.\w+$/, '.json'))
    }
  }
  return cacheEntries.filter(entry => (entry.startsWith('og-') || entry.startsWith('md-')) && !kept.has(entry))
}

export function removeUnusedOgAndMd(cacheRoot: string, publicFiles: readonly string[]): void {
  if (!existsSync(cacheRoot))
    return
  for (const entry of unusedOgAndMdCacheFiles(readdirSync(cacheRoot), publicFiles))
    rmSync(join(cacheRoot, entry), { force: true })
}

/** The most `ogsrc-*.svg` files a cache folder keeps: more cards than that rendered at runtime and the oldest go, with their cached PNG. */
export const MAX_CARD_SOURCES = 1024

export function pruneCardSources(cacheDir: string, keepName: string, max = MAX_CARD_SOURCES): void {
  const sources = readdirSync(cacheDir).filter(name => name.startsWith('ogsrc-') && name.endsWith('.svg') && name !== keepName)
  const excess = sources.length + 1 - max
  if (excess <= 0)
    return
  const oldestFirst = sources.map(name => ({ name, at: statSync(join(cacheDir, name)).mtimeMs })).sort((a, b) => a.at - b.at)
  for (const { name } of oldestFirst.slice(0, excess)) {
    rmSync(join(cacheDir, name), { force: true })
    rmSync(join(cacheDir, `og-${name.slice('ogsrc-'.length, -'.svg'.length)}.png`), { force: true })
  }
}

/** How many `og/` and `img/` files the build registered, kept in its plugin data: what the runtime stores must hold at least. */
export interface KnownImages {
  knownOg?: number | undefined
  knownImg?: number | undefined
}

export function knownImages(publicFiles: readonly string[]): Required<KnownImages> {
  let knownOg = 0
  let knownImg = 0
  for (const rel of publicFiles) {
    if (rel.startsWith('og/'))
      knownOg++
    else if (rel.startsWith('img/'))
      knownImg++
  }
  return { knownOg, knownImg }
}

export const MIN_OG_ENTRIES = 256
export const MIN_IMG_ENTRIES = 4096

/** The size of the `/og/` and `/img/` stores: twice what the build knows, never under its floor, so an image the HTML references is served and a flood of unique URLs still cannot grow a store for ever. */
export function runtimeStoreLimits(known: KnownImages | undefined): [maxOg: number, maxImg: number] {
  return [Math.max(MIN_OG_ENTRIES, (known?.knownOg ?? 0) * 2), Math.max(MIN_IMG_ENTRIES, (known?.knownImg ?? 0) * 2)]
}
