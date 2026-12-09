// Sitemap XML generation and static `_redirects` emission for `@prunellejs/seo`.

import type { ActiveI18nConfig, FinalizeBuildContext } from 'prunelle/config'
import type { RedirectTarget, SeoPluginOptions } from './index'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { escXml } from 'prunelle/server'

const JS_SCANNER = new Bun.Transpiler({ loader: 'js' })
const META_TAG_RE = /<meta\b[^>]*>/gi
const ROBOTS_NAME_RE = /\bname\s*=\s*(?:"robots"|'robots'|robots(?:\s|>|\/|$))/i
const CONTENT_ATTR_RE = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const NOINDEX_TOKEN_RE = /(?:^|[\s,])noindex(?:$|[\s,])/i
const SAFE_SITEMAP_PATH_RE = /^\/[A-Za-z0-9\-._~/]*$/
const XML_FORBIDDEN_RE = /[\0-\x08\v\f\x0E-\x1F\uFFFE\uFFFF\uD800-\uDFFF]/gu
const DYNAMIC_PATH_RE = /[*:]/

// The most URLs one sitemap file may hold (sitemaps.org).
const SITEMAP_MAX_URLS = 50_000

export function normalizePathname(pathname: string): string {
  const withSlash = pathname.startsWith('/') ? pathname : `/${pathname}`
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') || '/' : withSlash
}

export function stripLocaleFromPath(pathname: string, i18n: ActiveI18nConfig): { locale: string, hasPrefix: boolean, basePath: string } {
  const normalized = normalizePathname(pathname)
  const parts = normalized.split('/')
  const first = parts[1]
  if (first !== undefined && i18n.locales.includes(first)) {
    const rest = normalizePathname(`/${parts.slice(2).join('/')}`)
    return { locale: first, hasPrefix: true, basePath: rest }
  }
  return { locale: i18n.defaultLocale, hasPrefix: false, basePath: normalized }
}

export function localizeSitemapPath(basePath: string, locale: string, i18n: ActiveI18nConfig): string {
  const clean = normalizePathname(basePath)
  if (locale === i18n.defaultLocale && !i18n.prefixDefault)
    return clean
  return clean === '/' ? `/${locale}` : `/${locale}${clean}`
}

export function localizeRedirectTarget(to: string, locale: string, i18n: ActiveI18nConfig): string {
  if (!to.startsWith('/') || to.startsWith('//'))
    return to
  const cut = to.search(/[?#]/)
  const pathname = cut === -1 ? to : to.slice(0, cut)
  const suffix = cut === -1 ? '' : to.slice(cut)
  const stripped = stripLocaleFromPath(pathname, i18n)
  if (stripped.hasPrefix)
    return to
  return `${localizeSitemapPath(stripped.basePath, locale, i18n)}${suffix}`
}

export function isErrorLikePath(pathname: string, i18n: ActiveI18nConfig | undefined): boolean {
  const base = i18n !== undefined ? stripLocaleFromPath(pathname, i18n).basePath : normalizePathname(pathname)
  return base === '/404' || base === '/500' || base === '/__pru_404__'
}

function isApiPath(pathname: string): boolean {
  const norm = normalizePathname(pathname)
  return norm === '/api' || norm.startsWith('/api/')
}

function isApiRouteFile(outDir: string, relFile: string): boolean {
  const abs = join(outDir, relFile)
  if (!existsSync(abs))
    return false
  try {
    const { exports } = JS_SCANNER.scan(readFileSync(abs, 'utf8'))
    return !exports.includes('default') || exports.includes('GET')
  }
  catch {
    return false
  }
}

function hasNoindexMeta(html: string): boolean {
  const headEnd = html.toLowerCase().indexOf('</head>')
  const slice = headEnd === -1 ? html : html.slice(0, headEnd)
  META_TAG_RE.lastIndex = 0
  let match = META_TAG_RE.exec(slice)
  while (match !== null) {
    const tag = match[0]
    if (ROBOTS_NAME_RE.test(tag)) {
      const contentMatch = CONTENT_ATTR_RE.exec(tag)
      const content = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3]
      if (content !== undefined && NOINDEX_TOKEN_RE.test(content))
        return true
    }
    match = META_TAG_RE.exec(slice)
  }
  return false
}

function isPrerenderedNoindex(baseDir: string, relHtml: string): boolean {
  const abs = join(baseDir, relHtml)
  if (!existsSync(abs))
    return false
  try {
    return hasNoindexMeta(readFileSync(abs, 'utf8'))
  }
  catch {
    return false
  }
}

function encodeSitemapPath(urlPath: string): string {
  if (SAFE_SITEMAP_PATH_RE.test(urlPath))
    return urlPath
  const cut = urlPath.search(/[?#]/)
  const rawPath = (cut === -1 ? urlPath : urlPath.slice(0, cut)).replace(XML_FORBIDDEN_RE, '')
  const suffix = cut === -1 ? '' : urlPath.slice(cut)
  const encoded = rawPath.split('/').map(encodeURIComponent).join('/')
  return `${encoded}${suffix}`
}

// One `sitemap.xml`, or past SITEMAP_MAX_URLS, numbered files under a `sitemap.xml` index so robots.txt keeps its link.
// The robots.txt naming it is written unless the app serves its own, from `public/`, a route or an earlier plugin.
function writeSitemaps(ctx: FinalizeBuildContext, site: string, entries: readonly string[], namespaces: string): void {
  if (!ctx.publicFiles.includes('robots.txt') && !ctx.routes.some(r => r.path === '/robots.txt'))
    ctx.emitPublic('robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${site}/sitemap.xml\n`)
  const urlset = (part: readonly string[]): string =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${namespaces}>\n${part.join('\n')}\n</urlset>\n`
  if (entries.length <= SITEMAP_MAX_URLS) {
    ctx.emitPublic('sitemap.xml', urlset(entries))
    return
  }
  const index: string[] = []
  for (let start = 0; start < entries.length; start += SITEMAP_MAX_URLS) {
    const file = `sitemap-${index.length + 1}.xml`
    ctx.emitPublic(file, urlset(entries.slice(start, start + SITEMAP_MAX_URLS)))
    index.push(`  <sitemap><loc>${escXml(`${site}/${file}`)}</loc></sitemap>`)
  }
  ctx.emitPublic('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${index.join('\n')}\n</sitemapindex>\n`)
}

function finalizeSitemap(
  ctx: FinalizeBuildContext,
  site: string,
  urls: Set<string>,
  extra: readonly string[] | undefined,
  excluded: ReadonlySet<string>,
  i18nCfg: ActiveI18nConfig | undefined,
  singleLanguage: ReadonlySet<string>,
): void {
  if (extra !== undefined) {
    for (const u of extra) {
      if (!excluded.has(u) && !isErrorLikePath(u, i18nCfg))
        urls.add(u)
    }
  }
  const sortedUrls = [...urls].sort()
  if (i18nCfg !== undefined && i18nCfg.locales.length > 0) {
    const localeOrder = new Map(i18nCfg.locales.map((l, idx) => [l, idx]))
    const byBase = new Map<string, Array<{ locale: string, path: string }>>()
    for (const u of sortedUrls) {
      if (singleLanguage.has(u))
        continue
      const { locale, basePath } = stripLocaleFromPath(u, i18nCfg)
      let group = byBase.get(basePath)
      if (group === undefined) {
        group = []
        byBase.set(basePath, group)
      }
      if (!group.some(item => item.locale === locale))
        group.push({ locale, path: u })
    }
    for (const group of byBase.values())
      group.sort((a, b) => (localeOrder.get(a.locale) ?? 999) - (localeOrder.get(b.locale) ?? 999))

    const entries = sortedUrls.map((u) => {
      if (singleLanguage.has(u))
        return `  <url><loc>${escXml(`${site}${encodeSitemapPath(u)}`)}</loc></url>`
      const { basePath } = stripLocaleFromPath(u, i18nCfg)
      const group = byBase.get(basePath) ?? []
      const alts = group
        .map(a => `<xhtml:link rel="alternate" hreflang="${escXml(a.locale)}" href="${escXml(`${site}${encodeSitemapPath(a.path)}`)}"/>`)
        .join('')
      const defaultAlt = group.find(a => a.locale === i18nCfg.defaultLocale)
      const xDefault = defaultAlt !== undefined
        ? `<xhtml:link rel="alternate" hreflang="x-default" href="${escXml(`${site}${encodeSitemapPath(defaultAlt.path)}`)}"/>`
        : ''
      return `  <url><loc>${escXml(`${site}${encodeSitemapPath(u)}`)}</loc>${alts}${xDefault}</url>`
    })
    writeSitemaps(ctx, site, entries, ' xmlns:xhtml="http://www.w3.org/1999/xhtml"')
  }
  else {
    writeSitemaps(ctx, site, sortedUrls.map(u => `  <url><loc>${escXml(`${site}${encodeSitemapPath(u)}`)}</loc></url>`), '')
  }
}

function isPromiseLike<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof value.then === 'function'
}

export function emitSitemap(
  ctx: FinalizeBuildContext,
  site: string,
  options: SeoPluginOptions,
  i18nCfg: ActiveI18nConfig | undefined,
): void | Promise<void> {
  const excluded = new Set(options.sitemapExclude ?? [])
  const prerenderBaseDir = ctx.prerenderDir ?? ctx.outDir
  const urls = new Set<string>()
  // A page written in one language is served at its own path only, whatever the locales: one URL, with no translations to list.
  const singleLanguage = new Set<string>()
  for (const r of ctx.routes) {
    if (r.isApi === true || isApiPath(r.path) || isErrorLikePath(r.path, i18nCfg) || isApiRouteFile(ctx.outDir, r.file))
      continue
    const own = r.lang !== undefined && i18nCfg !== undefined
    if (r.prerendered) {
      for (const [u, relHtml] of Object.entries(r.prerendered)) {
        if (!excluded.has(u) && !isApiPath(u) && !isErrorLikePath(u, i18nCfg) && !isPrerenderedNoindex(prerenderBaseDir, relHtml)) {
          urls.add(u)
          if (own)
            singleLanguage.add(u)
        }
      }
    }
    else if (!r.path.includes(':') && !r.path.includes('*')) {
      if (own) {
        if (!excluded.has(r.path)) {
          urls.add(r.path)
          singleLanguage.add(r.path)
        }
      }
      else if (i18nCfg !== undefined && i18nCfg.locales.length > 0) {
        for (const loc of i18nCfg.locales) {
          const localized = localizeSitemapPath(r.path, loc, i18nCfg)
          if (!excluded.has(localized) && !excluded.has(r.path))
            urls.add(localized)
        }
      }
      else if (!excluded.has(r.path)) {
        urls.add(r.path)
      }
    }
  }
  const extraResult = typeof options.extraUrls === 'function' ? options.extraUrls() : options.extraUrls
  if (extraResult !== undefined && isPromiseLike(extraResult)) {
    return extraResult.then((extra) => {
      finalizeSitemap(ctx, site, urls, extra, excluded, i18nCfg, singleLanguage)
    })
  }
  finalizeSitemap(ctx, site, urls, extraResult, excluded, i18nCfg, singleLanguage)
}

// A static export has no server to run the redirect routes, so `prunelle build --static` writes exact rules to `_redirects` (Netlify and Cloudflare Pages read it too) and states them in its Caddy and nginx snippets. Sources holding a route pattern (`:` or `*`) are left out, and unprefixed rules expand across all configured locales.
export function emitRedirectsFile(ctx: FinalizeBuildContext, redirects: Record<string, RedirectTarget>, i18nCfg: ActiveI18nConfig | undefined): void {
  const explicitPrefixed = new Set<string>()
  if (i18nCfg !== undefined && i18nCfg.locales.length > 0) {
    for (const from of Object.keys(redirects)) {
      if (!DYNAMIC_PATH_RE.test(from) && stripLocaleFromPath(from, i18nCfg).hasPrefix)
        explicitPrefixed.add(normalizePathname(from))
    }
  }
  const lines: string[] = []
  for (const [from, target] of Object.entries(redirects)) {
    if (DYNAMIC_PATH_RE.test(from))
      continue
    const to = typeof target === 'string' ? target : target.to
    const status = typeof target === 'string' ? 301 : (target.status ?? 301)
    if (i18nCfg === undefined || i18nCfg.locales.length === 0) {
      lines.push(`${from} ${to} ${status}`)
      continue
    }
    if (stripLocaleFromPath(from, i18nCfg).hasPrefix) {
      lines.push(`${normalizePathname(from)} ${to} ${status}`)
      continue
    }
    for (const loc of i18nCfg.locales) {
      const locFrom = localizeSitemapPath(from, loc, i18nCfg)
      if (explicitPrefixed.has(locFrom))
        continue
      lines.push(`${locFrom} ${localizeRedirectTarget(to, loc, i18nCfg)} ${status}`)
    }
  }
  if (lines.length > 0)
    ctx.emitPublic('_redirects', `${lines.join('\n')}\n`)
}
