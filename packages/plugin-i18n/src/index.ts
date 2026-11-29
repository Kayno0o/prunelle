// @prunellejs/i18n — opt-in locale routing, <html lang> & link rewriting, localized prerendering,
// hreflang alternates, Intl formatters, and CLI missing-key check.
// Implemented 100% through PrunellePlugin public hooks — zero i18n logic in @prunellejs/core.

import type { ActiveI18nConfig, PrunellePlugin } from 'prunelle/config'
import { definePlugin, I18N_CONFIG_SERVICE } from 'prunelle/config'
import { escAttr, isTrustedOrigin } from 'prunelle/server'

declare module 'prunelle/server' {
  interface PrunelleLocals {
    locale?: string | undefined
    t?: ((key: string) => string) | undefined
    localize?: ((path: string, targetLocale?: string) => string) | undefined
    alternates?: (() => Array<{ locale: string, href: string }>) | undefined
  }
}

export interface I18nOptions {
  locales: string[]
  defaultLocale: string
  messages?: Record<string, Record<string, string>> | undefined
  /** Prefix URLs for default locale too (default: false). */
  prefixDefault?: boolean | undefined
  /** Optional site origin (e.g. 'https://example.com') to auto-inject <link rel="alternate" hreflang="..."> tags. */
  site?: string | undefined
}

const HTML_TOKEN_RE = /<(\/?)(pre|code|textarea)(?=[\s>/])[^>]*>|<a\b([^>]*?)\bhref="(\/[^"]*)"([^>]*)>/gi
const NON_HTML_EXT_RE = /\.(?:xml|json|txt|pdf|ico|png|jpe?g|gif|svg|webp|avif|webmanifest|zip|tar|gz|bz2|xz|7z|css|m?js|cjs|wasm|map|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|wav|csv|tsv|rss|atom|ics|vcf|epub|docx?|xlsx?|pptx?)$/i

function isSkippedI18nPath(pathname: string, assetPrefix: string, assetPrefixSlash: string): boolean {
  return pathname === assetPrefix
    || pathname.startsWith(assetPrefixSlash)
    || pathname === '/_i18n'
    || pathname.startsWith('/_i18n/')
    || pathname === '/api'
    || pathname.startsWith('/api/')
    || pathname === '/auth'
    || pathname.startsWith('/auth/')
    || NON_HTML_EXT_RE.test(pathname)
}

function localizeHtmlLinks(
  html: string,
  locale: string,
  localeSet: ReadonlySet<string>,
  assetPrefix: string,
): string {
  const assetPrefixSlash = `${assetPrefix}/`
  const escapedLocale = escAttr(locale)
  let inTextarea = false
  let codePreDepth = 0
  HTML_TOKEN_RE.lastIndex = 0
  return html.replace(
    HTML_TOKEN_RE,
    (match, slash: string | undefined, skipTag: string | undefined, before: string | undefined, href: string | undefined, after: string | undefined) => {
      if (skipTag !== undefined) {
        const tag = skipTag.toLowerCase()
        const isClosing = slash === '/'
        const isSelfClosing = !isClosing && match.endsWith('/>')
        if (inTextarea) {
          if (isClosing && tag === 'textarea')
            inTextarea = false
        }
        else if (tag === 'textarea') {
          if (!isClosing && !isSelfClosing)
            inTextarea = true
        }
        else if (isClosing) {
          if (codePreDepth > 0)
            codePreDepth--
        }
        else if (!isSelfClosing) {
          codePreDepth++
        }
        return match
      }
      if (inTextarea || codePreDepth > 0 || href === undefined)
        return match
      const pre = before ?? ''
      const post = after ?? ''
      if (pre.includes('data-no-localize') || post.includes('data-no-localize') || href.startsWith('//'))
        return match
      const cut = href.search(/[?#]/)
      const pathOnly = cut === -1 ? href : href.slice(0, cut)
      if (isSkippedI18nPath(pathOnly, assetPrefix, assetPrefixSlash))
        return match
      const seg = pathOnly.slice(1).split('/', 1)[0]
      if (seg !== undefined && localeSet.has(seg))
        return match
      // `href` is already extracted from a double-quoted HTML attribute; only escape the prepended locale segment to avoid double-escaping `&amp;`.
      const prefixed = href === '/' ? `/${escapedLocale}` : `/${escapedLocale}${href}`
      return `<a${pre}href="${prefixed}"${post}>`
    },
  )
}

function collapseLeadingSlashes(p: string): string {
  if (!p)
    return '/'
  const collapsed = p.replace(/^\/+/, '/')
  return collapsed.startsWith('/') ? collapsed : `/${collapsed}`
}

export function stripLocalePrefix(pathname: string, locales: readonly string[]): { locale: string | undefined, path: string } {
  const normalized = collapseLeadingSlashes(pathname)
  const parts = normalized.split('/')
  const first = parts[1]
  if (first !== undefined && locales.includes(first)) {
    const rest = collapseLeadingSlashes(`/${parts.slice(2).join('/')}`)
    return { locale: first, path: rest === '/' ? '/' : rest.replace(/\/+$/, '') || '/' }
  }
  return { locale: undefined, path: normalized }
}

export function localizePath(
  pathname: string,
  targetLocale: string,
  defaultLocale: string,
  locales: readonly string[],
  prefixDefault = false,
): string {
  const { path } = stripLocalePrefix(pathname, locales)
  const safePath = collapseLeadingSlashes(path)
  if (targetLocale === defaultLocale && !prefixDefault)
    return safePath
  return safePath === '/' ? `/${targetLocale}` : `/${targetLocale}${safePath}`
}

export function alternateLinks(
  pathname: string,
  options: { site?: string | undefined, locales: readonly string[], defaultLocale: string, prefixDefault?: boolean | undefined },
): Array<{ locale: string, href: string }> {
  const origin = options.site ? options.site.replace(/\/$/, '') : ''
  return options.locales.map(loc => ({
    locale: loc,
    href: `${origin}${localizePath(pathname, loc, options.defaultLocale, options.locales, options.prefixDefault)}`,
  }))
}

export function formatDate(
  value: Date | string | number,
  locale: string,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'long' },
): string {
  const d = value instanceof Date ? value : new Date(value)
  return new Intl.DateTimeFormat(locale, options).format(d)
}

export function formatNumber(
  value: number,
  locale: string,
  options?: Intl.NumberFormatOptions,
): string {
  return new Intl.NumberFormat(locale, options).format(value)
}

export function i18n(options: I18nOptions): PrunellePlugin {
  const { locales, defaultLocale, messages = {}, prefixDefault = false } = options
  let activeSite = options.site?.replace(/\/$/, '')
  let activeAssetPrefix = '/_pru'
  const localeSet = new Set(locales)
  const sharedConfig: ActiveI18nConfig = { locales, defaultLocale, prefixDefault }

  function translate(locale: string, key: string): string {
    return messages[locale]?.[key] ?? messages[defaultLocale]?.[key] ?? key
  }

  function* missingKeys(): Generator<{ locale: string, key: string }> {
    const baseKeys = Object.keys(messages[defaultLocale] ?? {})
    for (const locale of locales) {
      if (locale === defaultLocale)
        continue
      const dict = messages[locale] ?? {}
      for (const key of baseKeys) {
        if (!(key in dict))
          yield { locale, key }
      }
    }
  }

  return definePlugin({
    name: '@prunellejs/i18n',
    enforce: 'pre',
    providesLocals: ['locale', 't', 'localize', 'alternates'],

    build(ctx) {
      if (options.site === undefined && ctx.site !== undefined)
        activeSite = ctx.site.replace(/\/$/, '')
      if (ctx.assetPrefix)
        activeAssetPrefix = ctx.assetPrefix.replace(/\/+$/, '') || '/_pru'
      ctx.provide(I18N_CONFIG_SERVICE, sharedConfig)
    },

    server(api) {
      if (options.site === undefined && api.site !== undefined)
        activeSite = api.site.replace(/\/$/, '')
      if (api.assetPrefix)
        activeAssetPrefix = api.assetPrefix.replace(/\/+$/, '') || '/_pru'
      const assetPrefixSlash = `${activeAssetPrefix}/`
      const actionPrefix = `${assetPrefixSlash}action/`
      const trustedOrigins = api.trustedOrigins.length > 0 ? new Set(api.trustedOrigins) : undefined
      api.provide(I18N_CONFIG_SERVICE, sharedConfig)

      // Rewrite /fr/about -> /about and attach locale + helpers onto ctx.locals
      api.rewrite((pathname, ctx) => {
        const stripped = stripLocalePrefix(pathname, locales)
        let matched = stripped.locale
        let path = stripped.path
        // Server action URLs live under <assetPrefix>/action/<id> without a locale prefix; recover locale from trusted Referer.
        if (matched === undefined && pathname.startsWith(actionPrefix)) {
          const referer = ctx.request.headers.get('referer')
          if (referer !== null && URL.canParse(referer)) {
            const refUrl = new URL(referer)
            if (isTrustedOrigin(refUrl.origin, ctx.request, trustedOrigins, api.trustProxy, ctx.url)) {
              const fromRef = stripLocalePrefix(refUrl.pathname, locales)
              matched = fromRef.locale
              path = fromRef.path
            }
          }
        }
        const active = matched ?? defaultLocale
        ctx.locals.locale = active
        ctx.locals.t = (key: string) => translate(active, key)
        ctx.locals.localize = (p: string, target = active) => localizePath(p, target, defaultLocale, locales, prefixDefault)
        ctx.locals.alternates = () => alternateLinks(path, { site: activeSite, locales, defaultLocale, prefixDefault })
        return stripped.locale !== undefined ? stripped.path : undefined
      })

      if (prefixDefault) {
        // Every prerendered path carries a locale prefix (`prerenderPaths`), so prerendered pages skip this redirect.
        api.use((ctx, next) => {
          const method = ctx.request.method
          if (method !== 'GET' && method !== 'HEAD')
            return next()
          const rawPath = ctx.url.pathname
          if (isSkippedI18nPath(rawPath, activeAssetPrefix, assetPrefixSlash))
            return next()
          if (stripLocalePrefix(rawPath, locales).locale !== undefined)
            return next()
          const target = localizePath(rawPath, defaultLocale, defaultLocale, locales, true)
          return ctx.redirect(`${target}${ctx.url.search}`, 302)
        }, { scope: 'rendered' })
      }

      api.route('GET', '/_i18n/locales', ctx =>
        ctx.json({ locales, defaultLocale, current: ctx.locals.locale ?? defaultLocale }))
    },

    prerenderPaths(paths) {
      const out = new Set<string>()
      for (const raw of paths) {
        if (stripLocalePrefix(raw, locales).locale !== undefined) {
          out.add(raw)
          continue
        }
        for (const loc of locales)
          out.add(localizePath(raw, loc, defaultLocale, locales, prefixDefault))
      }
      return [...out]
    },

    head(head, ctx) {
      const locale = ctx.locals.locale ?? defaultLocale
      head.lang = locale

      if (activeSite) {
        const { path } = stripLocalePrefix(ctx.url.pathname, locales)
        const links = alternateLinks(path, { site: activeSite, locales, defaultLocale, prefixDefault })
        for (const l of links)
          head.add(`<link rel="alternate" hreflang="${escAttr(l.locale)}" href="${escAttr(l.href)}">`)
      }
    },

    transformHtml(html, ctx) {
      const locale = ctx.locals.locale ?? defaultLocale
      // Prefix internal <a href="/..."> links for non-default locales only
      if (locale === defaultLocale && !prefixDefault)
        return html
      return localizeHtmlLinks(html, locale, localeSet, activeAssetPrefix)
    },

    check(ctx) {
      for (const { locale, key } of missingKeys())
        ctx.error(`[i18n] ${locale}: missing translation key "${key}"`)
    },

    commands: {
      'i18n-check': () => {
        let missing = 0
        for (const { locale, key } of missingKeys()) {
          console.log(`[i18n] ${locale}: missing "${key}"`)
          missing++
        }
        if (missing === 0)
          console.log('[i18n] all locales complete')
      },
    },
  })
}
