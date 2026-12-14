// @prunellejs/seo - SEO metadata, titleTemplate, JSON-LD and sitemap.xml.
// Built strictly on the public PrunellePlugin API (server, build, transformHtml).

import type { Html } from 'prunelle'
import type { ActiveI18nConfig, DocumentHeadContext, PrunellePlugin } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import { definePlugin, I18N_CONFIG_SERVICE } from 'prunelle/config'
import { escAttr, escJson, getAppContext, raw } from 'prunelle/server'
import { checkSeo } from './check'
import { emitSitemap, isErrorLikePath, normalizePathname } from './sitemap'

export interface SeoPluginOptions {
  site?: string | undefined
  name?: string | undefined
  titleTemplate?: string | undefined
  description?: string | Record<string, string> | undefined
  image?: string | undefined
  imageAlt?: string | undefined
  locale?: string | Record<string, string> | undefined
  jsonLd?: Record<string, unknown>[] | undefined
  sitemap?: boolean | undefined
  sitemapExclude?: string[] | undefined
  extraUrls?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>) | undefined
  /** Moved to `defineConfig({ redirects })`: `prunelle check` warns while it is set here. */
  redirects?: never
  /** Moved to `defineConfig({ favicon })`. */
  favicon?: never
  /** Moved to `defineConfig({ fonts })`. */
  fonts?: never
  /** Removed: `pwa({ manifest })` of `@prunellejs/pwa` serves the Web App Manifest. */
  manifest?: never
}

// A list page past the first, the one query parameter a canonical link keeps: page 1 is the bare URL.
const LIST_PAGE_RE = /^(?:[2-9]|[1-9]\d+)$/
const ABSOLUTE_URL_RE = /^(?:https?:)?\/\//i
const HTML_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|#39|#x27|#34|#38|#60|#62);/gi
const HTML_ENTITY_MAP: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': '\'',
  '&#39;': '\'',
  '&#x27;': '\'',
  '&#34;': '"',
  '&#38;': '&',
  '&#60;': '<',
  '&#62;': '>',
}

function normalizeSite(site: string | undefined): string | undefined {
  const clean = site?.replace(/\/$/, '')
  return clean !== undefined && clean !== '' ? clean : undefined
}

function decodeBasicHtmlEntities(text: string): string {
  return text.includes('&') ? text.replace(HTML_ENTITY_RE, m => HTML_ENTITY_MAP[m.toLowerCase()] ?? m) : text
}

function serializeJsonLd(schema: Record<string, unknown>): string {
  const payload = '@context' in schema ? schema : { '@context': 'https://schema.org', ...schema }
  return `<script type="application/ld+json">${escJson(JSON.stringify(payload))}</script>`
}

/** Render a page-specific JSON-LD script inside `<Head>{jsonLd({ ... })}</Head>`. */
export function jsonLd(schema: Record<string, unknown>): Html {
  return raw(serializeJsonLd(schema))
}

function resolveFallbackDescription(
  description: SeoPluginOptions['description'],
  ctx: RequestContext,
  i18nCfg: ActiveI18nConfig | undefined,
): string | undefined {
  if (typeof description === 'string')
    return description
  if (description === undefined)
    return undefined
  const loc = 'locale' in ctx.locals && typeof ctx.locals.locale === 'string' ? ctx.locals.locale : undefined
  const fallbackLoc = i18nCfg?.defaultLocale
  return (loc && description[loc]) ?? (fallbackLoc && description[fallbackLoc]) ?? Object.values(description)[0]
}

function toOgLocale(tag: string): string {
  try {
    const loc = new Intl.Locale(tag.replaceAll('_', '-'))
    const max = loc.region !== undefined ? loc : loc.maximize()
    return max.region !== undefined ? `${max.language}_${max.region}` : max.language
  }
  catch {
    return tag.replaceAll('-', '_')
  }
}

function matchesLanguageWithoutRegion(tag: string, configured: string): boolean {
  if (tag.includes('-') || tag.includes('_'))
    return false
  const cfgLang = configured.split(/[-_]/, 1)[0]
  return cfgLang !== undefined && cfgLang.toLowerCase() === tag.toLowerCase()
}

function resolveOgLocale(
  localeOpt: SeoPluginOptions['locale'],
  reqLocale: string | undefined,
  i18nCfg: ActiveI18nConfig | undefined,
): string | undefined {
  if (typeof localeOpt === 'object') {
    if (reqLocale !== undefined)
      return localeOpt[reqLocale] ?? toOgLocale(reqLocale)
    if (i18nCfg !== undefined)
      return localeOpt[i18nCfg.defaultLocale] ?? toOgLocale(i18nCfg.defaultLocale)
    return Object.values(localeOpt)[0]
  }
  if (typeof localeOpt === 'string') {
    if (reqLocale === undefined || matchesLanguageWithoutRegion(reqLocale, localeOpt))
      return localeOpt
    return toOgLocale(reqLocale)
  }
  return reqLocale !== undefined ? toOgLocale(reqLocale) : undefined
}

function addOgLocales(head: DocumentHeadContext, ctx: RequestContext, options: SeoPluginOptions, i18nCfg: ActiveI18nConfig | undefined): void {
  const reqLocale = 'locale' in ctx.locals && typeof ctx.locals.locale === 'string' ? ctx.locals.locale : undefined
  // i18n sets `head.lang` to the page's own `export const lang`, which differs from the request's locale for a single-language page.
  const ownLang = i18nCfg !== undefined && head.lang !== undefined && head.lang !== (reqLocale ?? i18nCfg.defaultLocale) ? head.lang : undefined
  const ogLocale = resolveOgLocale(options.locale, ownLang ?? reqLocale, i18nCfg)
  if (ogLocale !== undefined && !head.headHtml.includes('property="og:locale"'))
    head.add(`<meta property="og:locale" content="${escAttr(ogLocale)}">`)
  if (i18nCfg === undefined || ownLang !== undefined || i18nCfg.locales.length < 2 || head.headHtml.includes('property="og:locale:alternate"'))
    return
  const currentLoc = reqLocale ?? i18nCfg.defaultLocale
  const emitted = new Set<string>()
  if (ogLocale !== undefined)
    emitted.add(ogLocale)
  for (const loc of i18nCfg.locales) {
    if (loc === currentLoc)
      continue
    const altOg = resolveOgLocale(options.locale, loc, i18nCfg)
    if (altOg !== undefined && !emitted.has(altOg)) {
      emitted.add(altOg)
      head.add(`<meta property="og:locale:alternate" content="${escAttr(altOg)}">`)
    }
  }
}

function applySeoHead(
  head: DocumentHeadContext,
  ctx: RequestContext,
  options: SeoPluginOptions,
  site: string | undefined,
  i18nCfg: ActiveI18nConfig | undefined,
): void {
  if (options.titleTemplate || options.name) {
    if (head.title !== undefined) {
      const hasBrand = options.name !== undefined
        && (head.title.includes(options.name) || decodeBasicHtmlEntities(head.title).includes(options.name))
      if (options.titleTemplate && !hasBrand) {
        const safeTemplate = escAttr(options.titleTemplate)
        head.title = safeTemplate.replace('%s', () => head.title!)
      }
    }
    else if (options.name) {
      head.title = escAttr(options.name)
    }
  }

  addOgLocales(head, ctx, options, i18nCfg)

  const fallbackDesc = resolveFallbackDescription(options.description, ctx, i18nCfg)
  if (fallbackDesc && !head.headHtml.includes('name="description"')) {
    const content = escAttr(fallbackDesc)
    head.add(`<meta name="description" content="${content}">`)
    if (!head.headHtml.includes('property="og:description"'))
      head.add(`<meta property="og:description" content="${content}">`)
  }

  if (options.image && !head.headHtml.includes('property="og:image"')) {
    const imgUrl = ABSOLUTE_URL_RE.test(options.image) || !site
      ? options.image
      : `${site}${options.image.startsWith('/') ? '' : '/'}${options.image}`
    head.add(`<meta property="og:image" content="${escAttr(imgUrl)}">`)
    if (!head.headHtml.includes('name="twitter:card"'))
      head.add('<meta name="twitter:card" content="summary_large_image">')
    if (options.imageAlt && !head.headHtml.includes('property="og:image:alt"'))
      head.add(`<meta property="og:image:alt" content="${escAttr(options.imageAlt)}">`)
  }

  if (site && !head.headHtml.includes('rel="canonical"') && head.status < 400 && !isErrorLikePath(ctx.url.pathname, i18nCfg)) {
    const page = ctx.url.searchParams.get('page')
    const pageQuery = page !== null && LIST_PAGE_RE.test(page) ? `?page=${page}` : ''
    const canonical = escAttr(`${site}${normalizePathname(ctx.url.pathname)}${pageQuery}`)
    head.add(`<link rel="canonical" href="${canonical}">`)
  }
}

export function seo(options: SeoPluginOptions = {}): PrunellePlugin {
  const configuredSite = normalizeSite(options.site)

  return definePlugin({
    name: '@prunellejs/seo',
    after: ['@prunellejs/i18n'],
    readsLocals: ['locale'],

    requires(ctx) {
      return (configuredSite ?? normalizeSite(ctx.site)) === undefined
        ? ['no `site`, so pages go out with no canonical link, no absolute `og:image` and no sitemap: set `site` in `prunelle.config.ts` (or pass it to `seo()`).']
        : []
    },

    check(ctx) {
      return checkSeo(ctx, options, configuredSite ?? normalizeSite(ctx.site))
    },

    build(ctx) {
      if (options.name)
        ctx.addHead(`<meta property="og:site_name" content="${escAttr(options.name)}">`)
      if (options.jsonLd) {
        for (const schema of options.jsonLd)
          ctx.addHead(serializeJsonLd(schema))
      }
    },

    afterPrerender(ctx) {
      const site = configuredSite ?? normalizeSite(ctx.site)
      if (site && options.sitemap !== false)
        return emitSitemap(ctx, site, options, ctx.inject<ActiveI18nConfig>(I18N_CONFIG_SERVICE))
    },

    head(head, ctx) {
      const appCtx = getAppContext()
      const site = configuredSite ?? normalizeSite(appCtx?.site)
      const i18nCfg = appCtx?.inject<ActiveI18nConfig>(I18N_CONFIG_SERVICE)
      applySeoHead(head, ctx, options, site, i18nCfg)
    },
  })
}
