// @prunellejs/seo — SEO metadata, titleTemplate, JSON-LD, sitemap.xml, redirects, manifest, favicon, and self-hosted fonts.
// Built strictly on the public PrunellePlugin API (server, build, transformHtml).

import type { Html } from 'prunelle'
import type { ActiveI18nConfig, BuildPluginContext, DocumentHeadContext, PrunellePlugin, ServerPluginAPI, WebManifestIcon, WebManifestInfo } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import { existsSync, readFileSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'
import { definePlugin, I18N_CONFIG_SERVICE, WEB_MANIFEST_SERVICE } from 'prunelle/config'
import { getAppContext } from 'prunelle/internal/server'
import { escAttr, escJson, raw } from 'prunelle/server'
import { checkSeo } from './check'
import { emitRedirectsFile, emitSitemap, isErrorLikePath, localizeRedirectTarget, normalizePathname, stripLocaleFromPath } from './sitemap'

export interface FontEntry {
  family: string
  /** Local relative path or package specifier (e.g. '@fontsource/inter/files/inter-latin-400-normal.woff2'). */
  src: string
  weight?: number | string | undefined
  style?: 'normal' | 'italic' | undefined
  display?: 'swap' | 'optional' | 'fallback' | 'block' | undefined
  /** Optional CSS `unicode-range` descriptor (e.g. `'U+0000-00FF, U+0131'`). Entries with a `unicodeRange` do not auto-preload unless `preload: true`. */
  unicodeRange?: string | undefined
  preload?: boolean | undefined
}

export interface ManifestOptions {
  name?: string | undefined
  shortName?: string | undefined
  description?: string | undefined
  themeColor?: string | undefined
  backgroundColor?: string | undefined
  display?: 'standalone' | 'minimal-ui' | 'fullscreen' | 'browser' | undefined
  startUrl?: string | undefined
  icons?: WebManifestIcon[] | undefined
}

export type RedirectTarget = string | { to: string, status?: 301 | 302 | 307 | 308 | undefined }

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
  redirects?: Record<string, RedirectTarget> | undefined
  favicon?: string | string[] | undefined
  manifest?: ManifestOptions | undefined
  fonts?: FontEntry[] | undefined
}

const CANONICAL_LINK_RE = /<link rel="canonical" href="[^"]*">/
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

function resolveFileOrPkg(root: string, spec: string): string | undefined {
  const local = resolve(root, spec)
  if (existsSync(local))
    return local
  try {
    return Bun.resolveSync(spec, root)
  }
  catch {
    return undefined
  }
}

function readPngSize(bytes: Uint8Array): { width: number, height: number } | undefined {
  if (bytes.byteLength < 24)
    return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0) !== 0x89504E47 || view.getUint32(4) !== 0x0D0A1A0A)
    return undefined
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  return width > 0 && height > 0 ? { width, height } : undefined
}

function emitFavicons(ctx: BuildPluginContext, favicon: string | string[]): WebManifestIcon[] {
  const favicons = Array.isArray(favicon) ? favicon : [favicon]
  const resolved: Array<{ abs: string, ext: string, bytes: Uint8Array }> = []
  const extCounts = new Map<string, number>()
  for (const fav of favicons) {
    const abs = resolveFileOrPkg(ctx.root, fav)
    if (abs === undefined)
      throw new Error(`@prunellejs/seo: favicon "${fav}" is neither a file under the app root nor a package file: fix the path given to \`seo({ favicon })\`.`)
    const ext = extname(abs).toLowerCase()
    const key = ext === '.svg' ? '.svg' : ext === '.png' ? '.png' : '.ico'
    extCounts.set(key, (extCounts.get(key) ?? 0) + 1)
    resolved.push({ abs, ext: key, bytes: new Uint8Array(readFileSync(abs)) })
  }

  const usedNames = new Set<string>()
  const manifestIcons: WebManifestIcon[] = []
  for (const item of resolved) {
    const size = item.ext === '.png' ? readPngSize(item.bytes) : undefined
    let outName: string
    if ((extCounts.get(item.ext) ?? 0) === 1) {
      outName = `favicon${item.ext}`
    }
    else {
      const stem = basename(item.abs, extname(item.abs)).toLowerCase().replace(/[^a-z0-9-_]/g, '-') || 'favicon'
      const candidate = `${stem}${item.ext}`
      if (!usedNames.has(candidate)) {
        outName = candidate
      }
      else if (size !== undefined && !usedNames.has(`${stem}-${size.width}x${size.height}${item.ext}`)) {
        outName = `${stem}-${size.width}x${size.height}${item.ext}`
      }
      else {
        outName = `${stem}-${Bun.hash(item.bytes).toString(36).slice(0, 6)}${item.ext}`
      }
    }
    usedNames.add(outName)
    const href = ctx.emitPublic(outName, item.bytes)
    const type = item.ext === '.svg' ? 'image/svg+xml' : item.ext === '.png' ? 'image/png' : 'image/x-icon'
    const sizesAttr = size !== undefined ? ` sizes="${size.width}x${size.height}"` : ''
    ctx.addHead(`<link rel="icon" href="${escAttr(href)}" type="${type}"${sizesAttr}>`)
    if (item.ext === '.svg')
      manifestIcons.push({ src: href, sizes: 'any', type })
    else if (size !== undefined)
      manifestIcons.push({ src: href, sizes: `${size.width}x${size.height}`, type })
  }
  return manifestIcons
}

function deriveFaviconIconsForCheck(root: string, favicon: string | string[] | undefined): WebManifestIcon[] {
  if (favicon === undefined)
    return []
  const favicons = Array.isArray(favicon) ? favicon : [favicon]
  const icons: WebManifestIcon[] = []
  for (const fav of favicons) {
    const abs = resolveFileOrPkg(root, fav)
    if (abs === undefined)
      continue
    const ext = extname(abs).toLowerCase()
    if (ext === '.svg') {
      icons.push({ src: `/${basename(abs)}`, sizes: 'any', type: 'image/svg+xml' })
    }
    else if (ext === '.png') {
      const size = readPngSize(new Uint8Array(readFileSync(abs)))
      if (size !== undefined)
        icons.push({ src: `/${basename(abs)}`, sizes: `${size.width}x${size.height}`, type: 'image/png' })
    }
  }
  return icons
}

function buildManifestInfo(options: SeoPluginOptions, derivedIcons: readonly WebManifestIcon[]): WebManifestInfo | undefined {
  const m = options.manifest
  if (m === undefined)
    return undefined
  const icons = m.icons ?? (derivedIcons.length > 0 ? derivedIcons : undefined)
  return {
    name: m.name ?? options.name ?? '',
    shortName: m.shortName ?? m.name ?? options.name ?? '',
    startUrl: m.startUrl ?? '/',
    display: m.display ?? 'standalone',
    ...(icons !== undefined ? { icons } : {}),
    source: '@prunellejs/seo',
  }
}

function emitManifest(ctx: BuildPluginContext, options: SeoPluginOptions, faviconIcons: readonly WebManifestIcon[]): void {
  const m = options.manifest
  if (m === undefined)
    return
  const info = buildManifestInfo(options, faviconIcons)!
  const defaultDesc = typeof options.description === 'string'
    ? options.description
    : (options.description ? Object.values(options.description)[0] : undefined)
  const body = JSON.stringify({
    name: info.name,
    short_name: info.shortName,
    description: m.description ?? defaultDesc,
    start_url: info.startUrl,
    display: info.display,
    theme_color: m.themeColor,
    background_color: m.backgroundColor,
    ...(info.icons !== undefined && info.icons.length > 0 ? { icons: info.icons } : {}),
  }, null, 2)
  const href = ctx.emitPublic('manifest.webmanifest', body)
  ctx.addHead(`<link rel="manifest" href="${escAttr(href)}">`)
  if (m.themeColor)
    ctx.addHead(`<meta name="theme-color" content="${escAttr(m.themeColor)}">`)
  ctx.provide(WEB_MANIFEST_SERVICE, info)
}

export function shouldPreloadFont(font: FontEntry, ext: string): boolean {
  if (ext !== '.woff2')
    return false
  if (font.preload !== undefined)
    return font.preload
  return font.unicodeRange === undefined || font.unicodeRange.trim() === ''
}

function fontFormatForExt(ext: string): string {
  if (ext === '.woff2')
    return 'woff2'
  if (ext === '.woff')
    return 'woff'
  if (ext === '.otf')
    return 'opentype'
  return 'truetype'
}

function emitFonts(ctx: BuildPluginContext, fonts: FontEntry[]): void {
  const cssRules: string[] = []
  for (const font of fonts) {
    const abs = resolveFileOrPkg(ctx.root, font.src)
    if (abs === undefined)
      throw new Error(`@prunellejs/seo: could not resolve font "${font.src}"`)
    const bytes = new Uint8Array(readFileSync(abs))
    const hash = Bun.hash(bytes).toString(36)
    const ext = extname(abs).toLowerCase() || '.woff2'
    const stem = basename(abs, ext).toLowerCase().replace(/[^a-z0-9-_]/g, '-')
    const url = ctx.emitAsset(`fonts/${stem}-${hash}${ext}`, bytes)
    const weight = font.weight ?? 400
    const style = font.style ?? 'normal'
    const display = font.display ?? 'swap'
    const format = fontFormatForExt(ext)
    const range = font.unicodeRange?.trim().replace(/;+$/, '')
    const unicodeRange = range !== undefined && range !== '' ? `unicode-range:${range};` : ''
    cssRules.push(`@font-face{font-family:${JSON.stringify(font.family)};font-style:${style};font-weight:${weight};font-display:${display};${unicodeRange}src:url(${JSON.stringify(url)}) format(${JSON.stringify(format)});}`)
    if (shouldPreloadFont(font, ext))
      ctx.addHead(`<link rel="preload" href="${escAttr(url)}" as="font" type="font/woff2" crossorigin>`)
  }
  if (cssRules.length > 0) {
    const css = cssRules.join('\n')
    const cssHash = Bun.hash(css).toString(36)
    const cssUrl = ctx.emitAsset(`fonts-${cssHash}.css`, css)
    ctx.addStyle(cssUrl)
  }
}

function registerRedirects(
  api: ServerPluginAPI,
  redirects: Record<string, RedirectTarget>,
  i18nCfg: ActiveI18nConfig | undefined,
): void {
  for (const [from, target] of Object.entries(redirects)) {
    const to = typeof target === 'string' ? target : target.to
    const status = typeof target === 'string' ? 301 : (target.status ?? 301)
    // A source with a locale prefix is matched before i18n strips it, so on the raw path, by a middleware scoped to it that leaves every other page alone.
    if (i18nCfg !== undefined && stripLocaleFromPath(from, i18nCfg).hasPrefix) {
      const source = normalizePathname(from)
      api.use((ctx, next) => {
        const read = ctx.request.method === 'GET' || ctx.request.method === 'HEAD'
        return read && normalizePathname(ctx.url.pathname) === source ? ctx.redirect(to, status, { external: true }) : next()
      }, { scope: source })
      continue
    }
    const handler = (ctx: RequestContext): Response => {
      if (i18nCfg === undefined)
        return ctx.redirect(to, status, { external: true })
      const locale = 'locale' in ctx.locals && typeof ctx.locals.locale === 'string'
        ? ctx.locals.locale
        : i18nCfg.defaultLocale
      return ctx.redirect(localizeRedirectTarget(to, locale, i18nCfg), status, { external: true })
    }
    api.route('GET', from, handler)
    api.route('HEAD', from, handler)
  }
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

function applySeoHead(
  head: DocumentHeadContext,
  ctx: RequestContext,
  options: SeoPluginOptions,
  site: string | undefined,
  i18nCfg: ActiveI18nConfig | undefined,
  errorRequests: WeakSet<Request>,
  seoCanonicalRequests: WeakSet<Request>,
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

  const reqLocale = 'locale' in ctx.locals && typeof ctx.locals.locale === 'string' ? ctx.locals.locale : undefined
  const ogLocale = resolveOgLocale(options.locale, reqLocale, i18nCfg)
  if (ogLocale !== undefined && !head.headHtml.includes('property="og:locale"'))
    head.add(`<meta property="og:locale" content="${escAttr(ogLocale)}">`)
  if (i18nCfg !== undefined && i18nCfg.locales.length > 1 && !head.headHtml.includes('property="og:locale:alternate"')) {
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

  if (site && !head.headHtml.includes('rel="canonical"') && !errorRequests.has(ctx.request) && !isErrorLikePath(ctx.url.pathname, i18nCfg)) {
    const page = ctx.url.searchParams.get('page')
    const pageQuery = page !== null && LIST_PAGE_RE.test(page) ? `?page=${page}` : ''
    const canonical = escAttr(`${site}${normalizePathname(ctx.url.pathname)}${pageQuery}`)
    head.add(`<link rel="canonical" href="${canonical}">`)
    seoCanonicalRequests.add(ctx.request)
  }
}

export function seo(options: SeoPluginOptions = {}): PrunellePlugin {
  const configuredSite = normalizeSite(options.site)
  const errorRequests = new WeakSet<Request>()
  const seoCanonicalRequests = new WeakSet<Request>()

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
      checkSeo(ctx, options, configuredSite ?? normalizeSite(ctx.site))
      const manifestInfo = buildManifestInfo(options, options.manifest?.icons ? [] : deriveFaviconIconsForCheck(ctx.root, options.favicon))
      if (manifestInfo !== undefined)
        ctx.provide?.(WEB_MANIFEST_SERVICE, manifestInfo)
    },

    onError({ request }) {
      errorRequests.add(request)
    },

    server(api) {
      const i18nCfg = api.inject<ActiveI18nConfig>(I18N_CONFIG_SERVICE)
      if (options.redirects !== undefined)
        registerRedirects(api, options.redirects, i18nCfg)

      // Strip auto-injected canonical tag on 4xx/5xx fallback pages (e.g. _404.tsx / load() -> notFound()).
      api.use(async (ctx, next) => {
        const res = await next()
        if (res.status >= 400 && seoCanonicalRequests.has(ctx.request) && !res.headers.has('content-encoding') && (res.headers.get('content-type') ?? '').includes('text/html')) {
          const html = await res.text()
          const cleaned = html.replace(CANONICAL_LINK_RE, '')
          const headers = new Headers(res.headers)
          // The body is read, so the original Response is spent: hand back a fresh one even when nothing was stripped.
          if (cleaned !== html)
            headers.delete('content-length')
          return new Response(cleaned, { status: res.status, statusText: res.statusText, headers })
        }
        return res
      }, { scope: 'dynamic' })
    },

    build(ctx) {
      if (options.name)
        ctx.addHead(`<meta property="og:site_name" content="${escAttr(options.name)}">`)
      if (options.jsonLd) {
        for (const schema of options.jsonLd)
          ctx.addHead(serializeJsonLd(schema))
      }
      const faviconIcons = options.favicon ? emitFavicons(ctx, options.favicon) : []
      emitManifest(ctx, options, faviconIcons)
      if (options.fonts && options.fonts.length > 0)
        emitFonts(ctx, options.fonts)
    },

    afterPrerender(ctx) {
      const site = configuredSite ?? normalizeSite(ctx.site)
      const i18nCfg = ctx.inject<ActiveI18nConfig>(I18N_CONFIG_SERVICE)
      if (ctx.isStatic && options.redirects !== undefined)
        emitRedirectsFile(ctx, options.redirects, i18nCfg)
      if (site && options.sitemap !== false)
        return emitSitemap(ctx, site, options, i18nCfg)
    },

    head(head, ctx) {
      const appCtx = getAppContext()
      const site = configuredSite ?? normalizeSite(appCtx?.site)
      const i18nCfg = appCtx?.inject<ActiveI18nConfig>(I18N_CONFIG_SERVICE)
      applySeoHead(head, ctx, options, site, i18nCfg, errorRequests, seoCanonicalRequests)
    },
  })
}
