// The plugin `defineConfig` adds for the config keys that need a hook (`redirects`, `favicon`, `fonts`), so the app declares them once and installs nothing.

import type { RedirectTarget } from './redirects'
import type { ActiveI18nConfig } from './services'
import type { FontEntry } from './site-assets'
import type { PrunelleConfig, PrunellePlugin } from './types'
import { extname } from 'node:path'
import { emitRedirectsFile, registerRedirects } from './redirects'
import { I18N_CONFIG_SERVICE } from './services'
import { emitFavicons, emitFonts, shouldPreloadFont } from './site-assets'

export const SITE_CONFIG_PLUGIN = 'prunelle'
const MAX_FONT_PRELOADS = 2

export interface SiteConfigKeys {
  redirects?: Record<string, RedirectTarget> | undefined
  favicon?: string | string[] | undefined
  fonts?: FontEntry[] | undefined
}

/** The plugin for the `redirects`, `favicon` and `fonts` of `config`, or none when it sets none of them. */
export function siteConfigPlugin(config: SiteConfigKeys): PrunellePlugin | undefined {
  const { redirects, favicon, fonts } = config
  if (redirects === undefined && favicon === undefined && (fonts === undefined || fonts.length === 0))
    return undefined
  return {
    name: SITE_CONFIG_PLUGIN,
    after: ['@prunellejs/i18n'],

    check(ctx) {
      const preloaded = fonts?.filter(f => shouldPreloadFont(f, extname(f.src).toLowerCase() || '.woff2')).length ?? 0
      if (preloaded > MAX_FONT_PRELOADS)
        ctx.warn(`[fonts/excessive-preload] \`fonts\` preloads ${preloaded} fonts, which delays initial rendering and downloads unused weights: set \`preload: false\` on non-critical fonts so at most ${MAX_FONT_PRELOADS} are preloaded.`)
    },

    server(api) {
      if (redirects !== undefined)
        registerRedirects(api, redirects, api.inject<ActiveI18nConfig>(I18N_CONFIG_SERVICE))
    },

    build(ctx) {
      if (favicon !== undefined)
        emitFavicons(ctx, favicon)
      if (fonts !== undefined && fonts.length > 0)
        emitFonts(ctx, fonts)
    },

    afterPrerender(ctx) {
      if (ctx.isStatic && redirects !== undefined)
        emitRedirectsFile(ctx, redirects, ctx.inject<ActiveI18nConfig>(I18N_CONFIG_SERVICE))
    },
  }
}

/** `config` with the plugin for its site keys put first, whether it went through `defineConfig` or is a bare object; a config that sets none, or has the plugin already, is returned as it is. */
export function withSiteConfigPlugin<T extends PrunelleConfig>(config: T): T {
  if (config.plugins?.some(p => p.name === SITE_CONFIG_PLUGIN) === true)
    return config
  const plugin = siteConfigPlugin(config)
  return plugin === undefined ? config : { ...config, plugins: [plugin, ...(config.plugins ?? [])] }
}
