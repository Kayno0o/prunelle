// @prunellejs/i18n — opt-in locale routing, <html lang> & link rewriting, localized prerendering,
// hreflang alternates, Intl formatters, and CLI missing-key check.
// Implemented 100% through PrunellePlugin public hooks — zero i18n logic in @prunellejs/core.

import type { ActiveI18nConfig, PrunellePlugin, ServerPluginAPI } from 'prunelle/config'
import type { Middleware, RequestContext } from 'prunelle/server'
import type { I18nKey, I18nVars, Messages } from './messages'
import type { CanonicalRouteIndex, I18nBuildData, RouteLangIndex } from './routes'
import { definePlugin, I18N_CONFIG_SERVICE } from 'prunelle/config'
import { escAttr, isTrustedOrigin, safeRedirect } from 'prunelle/server'
import { clientLinkScript, withClientLinks } from './client-links'
import { createDetectMiddleware, isRtl, LOCALE_COOKIE, LOCALE_COOKIE_DECLARATION, LOCALE_COOKIE_MAX_AGE, SWITCH_PATH } from './detect'
import { cachedIntl } from './intl-cache'
import { missingKeys, orphanKeys, pluralProblems, runI18nCheck, translate, writeMessageKeyTypes } from './messages'
import { buildCanonicalRouteIndex, buildRouteLangIndex, collectI18nBuildData, collectRouteLangs, isCanonicalHtmlTarget, matchRouteLang, normalizePathname } from './routes'

export { acceptedLanguages, bestLocale, isRtl } from './detect'
export { translate } from './messages'
export type { I18nKey, I18nKeys, I18nVars, Message, Messages, PluralMessage } from './messages'

declare module 'prunelle/server' {
  interface PrunelleLocals {
    locale?: string | undefined
    t?: ((key: I18nKey, vars?: I18nVars) => string) | undefined
    localize?: ((path: string, targetLocale?: string) => string) | undefined
    /** A link that switches to `locale` on the page being shown and keeps the choice, for a language menu. */
    switchLocale?: ((locale: string) => string) | undefined
    alternates?: (() => Array<{ locale: string, href: string }>) | undefined
  }
}

export interface I18nOptions {
  locales: string[]
  defaultLocale: string
  /** Per locale, per key: a text, or one per plural form (`{ one: '{count} note', other: '{count} notes' }`) that `t(key, { count })` picks. */
  messages?: Messages | undefined
  /** Prefix URLs for default locale too (default: false). */
  prefixDefault?: boolean | undefined
  /** Send `/` to the locale the visitor picked, else to the best match of their browser's languages (default: true). */
  detectLocale?: boolean | undefined
  /** Optional site origin (e.g. 'https://example.com') to auto-inject <link rel="alternate" hreflang="..."> tags. */
  site?: string | undefined
}

// One pass over the page: comments and whole <script>/<style> elements are matched to be skipped, <pre>/<code>/<textarea> tags track depth, <a>, <form>, <button> and <input> start tags are rewritten.
const HTML_TOKEN_RE = /<!--[\s\S]*?-->|<(script|style)(?=[\s>/])[^<>]*>[\s\S]*?<\/\1\s*>|<(\/?)(pre|code|textarea)(?=[\s>/])[^<>]*>|<(a|form|button|input)(?=[\s>/])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi
// One attribute of a start tag: optional leading separator, name, and optional `= value` (quoted or unquoted).
const ATTR_RE = /([\s/]*)([^\s"'<>/=]+)(?:(\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s<>]+)))?/g
const NON_HTML_EXT_RE = /\.(?:xml|json|txt|pdf|ico|png|jpe?g|gif|svg|webp|avif|webmanifest|zip|tar|gz|bz2|xz|7z|css|m?js|cjs|wasm|map|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|wav|csv|tsv|rss|atom|ics|vcf|epub|docx?|xlsx?|pptx?)$/i
const LOCALE_HEADER = 'x-pru-locale'
const LOCALE_FORM_FIELD = '_pru_locale'

function linkAttrForTag(tag: string): string {
  const lower = tag.toLowerCase()
  if (lower === 'form')
    return 'action'
  if (lower === 'button' || lower === 'input')
    return 'formaction'
  return 'href'
}

function rewriteLinkAttrs(attrs: string, linkAttr: string, localizeHref: (href: string) => string | undefined): string {
  ATTR_RE.lastIndex = 0
  let seenHref = false
  let hrefReplacement: { start: number, end: number, text: string } | undefined
  let match: RegExpExecArray | null
  while ((match = ATTR_RE.exec(attrs)) !== null) {
    const name = match[2]!.toLowerCase()
    if (name === 'data-no-localize')
      return attrs
    if (name === linkAttr && !seenHref) {
      seenHref = true
      const double = match[4]
      const single = match[5]
      const unquoted = match[6]
      const value = double ?? single ?? unquoted
      const next = value !== undefined ? localizeHref(value) : undefined
      if (next !== undefined) {
        const quote = double !== undefined ? '"' : single !== undefined ? '\'' : ''
        hrefReplacement = {
          start: match.index,
          end: match.index + match[0].length,
          text: `${match[1]}${match[2]}${match[3]}${quote}${next}${quote}`,
        }
      }
    }
  }
  if (hrefReplacement === undefined)
    return attrs
  return `${attrs.slice(0, hrefReplacement.start)}${hrefReplacement.text}${attrs.slice(hrefReplacement.end)}`
}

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
  const localizeHref = (href: string): string | undefined => {
    if (!href.startsWith('/') || href.startsWith('//'))
      return undefined
    const cut = href.search(/[?#]/)
    const pathOnly = cut === -1 ? href : href.slice(0, cut)
    const suffix = cut === -1 ? '' : href.slice(cut)
    if (isSkippedI18nPath(pathOnly, assetPrefix, assetPrefixSlash))
      return undefined
    const seg = pathOnly.slice(1).split('/', 1)[0]
    if (seg !== undefined && localeSet.has(seg))
      return undefined
    // `href` is already extracted from a quoted HTML attribute; only escape the prepended locale segment to avoid double-escaping `&amp;`.
    return pathOnly === '/' ? `/${escapedLocale}${suffix}` : `/${escapedLocale}${href}`
  }
  return html.replace(
    HTML_TOKEN_RE,
    (match, rawTag: string | undefined, slash: string | undefined, skipTag: string | undefined, linkTag: string | undefined, attrs: string | undefined) => {
      if (rawTag !== undefined || match.startsWith('<!--'))
        return match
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
      if (inTextarea || codePreDepth > 0 || attrs === undefined || linkTag === undefined)
        return match
      const rewritten = rewriteLinkAttrs(attrs, linkAttrForTag(linkTag), localizeHref)
      return rewritten === attrs ? match : `<${linkTag}${rewritten}>`
    },
  )
}

function collapseLeadingSlashes(p: string): string {
  if (!p)
    return '/'
  const collapsed = p.replace(/^\/+/, '/')
  return collapsed.startsWith('/') ? collapsed : `/${collapsed}`
}

function splitPathAndSuffix(input: string): { path: string, suffix: string } {
  const cut = input.search(/[?#]/)
  return cut === -1 ? { path: input, suffix: '' } : { path: input.slice(0, cut), suffix: input.slice(cut) }
}

export function stripLocalePrefix(pathname: string, locales: readonly string[]): { locale: string | undefined, path: string } {
  const { path: rawPath, suffix } = splitPathAndSuffix(pathname)
  const normalized = collapseLeadingSlashes(rawPath)
  const parts = normalized.split('/')
  const first = parts[1]
  if (first !== undefined && locales.includes(first)) {
    const rest = collapseLeadingSlashes(`/${parts.slice(2).join('/')}`)
    const cleanRest = rest === '/' ? '/' : rest.replace(/\/+$/, '') || '/'
    return { locale: first, path: `${cleanRest}${suffix}` }
  }
  return { locale: undefined, path: `${normalized}${suffix}` }
}

export function localizePath(
  pathname: string,
  targetLocale: string,
  defaultLocale: string,
  locales: readonly string[],
  prefixDefault = false,
): string {
  const { path } = stripLocalePrefix(pathname, locales)
  const { path: rawPath, suffix } = splitPathAndSuffix(path)
  const safePath = collapseLeadingSlashes(rawPath)
  if (targetLocale === defaultLocale && !prefixDefault)
    return `${safePath}${suffix}`
  return safePath === '/' ? `/${targetLocale}${suffix}` : `/${targetLocale}${safePath}${suffix}`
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

const ISO_DATE_ONLY_RE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/
const dateFormat = cachedIntl(Intl.DateTimeFormat)
const numberFormat = cachedIntl(Intl.NumberFormat)

export function formatDate(
  value: Date | string | number,
  locale: string,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'long' },
): string {
  const isDateOnly = typeof value === 'string' && ISO_DATE_ONLY_RE.test(value.trim())
  const d = value instanceof Date ? value : new Date(isDateOnly ? value.trim() : value)
  const fmtOptions = isDateOnly && options.timeZone === undefined ? { ...options, timeZone: 'UTC' } : options
  return dateFormat(locale, fmtOptions).format(d)
}

export function formatNumber(
  value: number,
  locale: string,
  options?: Intl.NumberFormatOptions,
): string {
  return numberFormat(locale, options).format(value)
}

const LOCALE_TAG_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i

function validateOptions({ locales, defaultLocale }: I18nOptions): void {
  const fail = (what: string, fix: string): never => {
    throw new Error(`@prunellejs/i18n: ${what}: ${fix}.`)
  }
  if (locales.length === 0)
    fail('locales is empty', "list at least one locale tag, for example locales: ['en']")
  const seen = new Set<string>()
  for (const loc of locales) {
    if (!LOCALE_TAG_RE.test(loc))
      fail(`"${loc}" is not a valid locale tag`, "use a BCP 47 tag such as 'en' or 'fr-CA'")
    if (seen.has(loc))
      fail(`locale "${loc}" is listed twice`, 'remove the duplicate from locales')
    seen.add(loc)
  }
  if (!seen.has(defaultLocale))
    fail(`defaultLocale "${defaultLocale}" is not in locales`, 'add it to locales or pick one of them')
}

/** A successful HTML page, as opposed to a plugin or API route answering JSON, XML or a stream, or a 404. */
function isHtmlPage(res: Response): boolean {
  return res.status >= 200 && res.status < 300 && (res.headers.get('content-type') ?? '').startsWith('text/html')
}

interface CanonicalRedirectOptions {
  readonly locales: readonly string[]
  readonly defaultLocale: string
  readonly prefixDefault: boolean
  readonly assetPrefix: string
  readonly assetPrefixSlash: string
  readonly canonicalRoutes: CanonicalRouteIndex | undefined
  readonly routeLangIndex: () => RouteLangIndex
  readonly renderedAppPages: WeakSet<RequestContext>
}

// One URL per page: the default locale is prefixed (301 away) only with prefixDefault, and unprefixed (302 to the prefix) only without it.
// Matching against the build's prerendered HTML URLs and SSR HTML page routes lets us redirect before load() / downstream middleware
// and avoids 404s on dynamic prerendered routes, while leaving plugin routes, API routes and missing pages alone.
// A single-language page is never served under a locale prefix: that URL answers a 308 to the page.
function createCanonicalRedirectMiddleware(opts: CanonicalRedirectOptions): Middleware {
  const { locales, defaultLocale, prefixDefault, assetPrefix, assetPrefixSlash, canonicalRoutes, routeLangIndex, renderedAppPages } = opts
  return async (ctx, next) => {
    const method = ctx.request.method
    if (method !== 'GET' && method !== 'HEAD')
      return next()
    const rawPath = ctx.url.pathname
    const { locale, path } = stripLocalePrefix(rawPath, locales)
    // A single-language page is one URL, the unprefixed one the sitemap lists.
    if (locale !== undefined && matchRouteLang(routeLangIndex(), path, ctx.params) !== undefined)
      return ctx.redirect(`${path}${ctx.url.search}`, 308)
    let target: string
    let status: 301 | 302
    if (locale === undefined && prefixDefault) {
      if (isSkippedI18nPath(rawPath, assetPrefix, assetPrefixSlash))
        return next()
      if (matchRouteLang(routeLangIndex(), path, ctx.params) !== undefined)
        return next()
      target = normalizePathname(localizePath(rawPath, defaultLocale, defaultLocale, locales, true))
      status = 302
    }
    else if (locale === defaultLocale && !prefixDefault) {
      target = path
      status = 301
    }
    else {
      return next()
    }
    if (canonicalRoutes !== undefined) {
      if (isCanonicalHtmlTarget(canonicalRoutes, target, path, ctx.params))
        return ctx.redirect(`${target}${ctx.url.search}`, status)
      return next()
    }
    const res = await next()
    if (!isHtmlPage(res) || !renderedAppPages.has(ctx))
      return res
    void res.body?.cancel()
    return ctx.redirect(`${target}${ctx.url.search}`, status)
  }
}

interface ActionLocaleResolution {
  locale: string | undefined
  path: string
  explicit: boolean
}

function resolveActionRequestLocale(
  ctx: RequestContext,
  locales: readonly string[],
  localeSet: ReadonlySet<string>,
  defaultLocale: string,
  prefixDefault: boolean,
  trustedOrigins: ReadonlySet<string> | undefined,
  trustProxy: ServerPluginAPI['trustProxy'],
): ActionLocaleResolution {
  const headerLocale = ctx.request.headers.get(LOCALE_HEADER)?.trim()
  if (headerLocale !== undefined && localeSet.has(headerLocale))
    return { locale: headerLocale, path: '/', explicit: true }

  let path = '/'
  const referer = ctx.request.headers.get('referer')
  if (referer !== null && URL.canParse(referer)) {
    const refUrl = new URL(referer)
    if (isTrustedOrigin(refUrl.origin, ctx.request, trustedOrigins, trustProxy, ctx.url)) {
      const fromRef = stripLocalePrefix(refUrl.pathname, locales)
      path = fromRef.path
      if (fromRef.locale !== undefined)
        return { locale: fromRef.locale, path, explicit: false }
      if (!prefixDefault)
        return { locale: defaultLocale, path, explicit: false }
    }
  }

  const cookieLocale = ctx.cookies.get(LOCALE_COOKIE)
  if (cookieLocale !== undefined && localeSet.has(cookieLocale))
    return { locale: cookieLocale, path, explicit: false }

  return { locale: undefined, path, explicit: false }
}

async function readActionLocaleField(request: Request): Promise<string | undefined> {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('application/x-www-form-urlencoded')) {
    try {
      const text = await request.clone().text()
      return new URLSearchParams(text).get(LOCALE_FORM_FIELD) ?? undefined
    }
    catch {
      return undefined
    }
  }
  if (contentType.includes('multipart/form-data')) {
    try {
      const formData = await request.clone().formData()
      const val = formData.get(LOCALE_FORM_FIELD)
      return typeof val === 'string' ? val : undefined
    }
    catch {
      return undefined
    }
  }
  return undefined
}

interface I18nState {
  readonly locales: readonly string[]
  readonly defaultLocale: string
  readonly messages: Messages
  readonly prefixDefault: boolean
  readonly detectLocale: boolean
  readonly siteOption: string | undefined
  readonly localeSet: ReadonlySet<string>
  readonly sharedConfig: ActiveI18nConfig
  readonly renderedAppPages: WeakSet<RequestContext>
  activeSite: string | undefined
  activeAssetPrefix: string
  routeLangs: Record<string, string>
  routeLangIndex: RouteLangIndex
  /** The routes whose islands can render a link, once the build says which; `undefined` while it has not. */
  islandLinkIndex: RouteLangIndex | undefined
}

function attachI18nLocals(state: I18nState, ctx: RequestContext, active: string, path: string): void {
  const { locales, defaultLocale, messages, prefixDefault } = state
  ctx.locals.locale = active
  ctx.locals.t = (key, vars) => translate(messages, active, defaultLocale, key, vars)
  ctx.locals.localize = (p: string, target = active) => localizePath(p, target, defaultLocale, locales, prefixDefault)
  ctx.locals.switchLocale = target => `${SWITCH_PATH}?${new URLSearchParams({ locale: target, to: `${path}${ctx.url.search}` })}`
  ctx.locals.alternates = () => alternateLinks(path, { site: state.activeSite, locales, defaultLocale, prefixDefault })
}

function registerI18nServer(state: I18nState, api: ServerPluginAPI): void {
  const { locales, defaultLocale, prefixDefault, detectLocale, localeSet, sharedConfig, renderedAppPages } = state
  if (state.siteOption === undefined && api.site !== undefined)
    state.activeSite = api.site.replace(/\/$/, '')
  if (api.assetPrefix)
    state.activeAssetPrefix = api.assetPrefix.replace(/\/+$/, '') || '/_pru'
  const assetPrefixSlash = `${state.activeAssetPrefix}/`
  const actionPrefix = `${assetPrefixSlash}action/`
  const trustedOrigins = api.trustedOrigins.length > 0 ? new Set(api.trustedOrigins) : undefined
  const buildData = api.getBuildData<I18nBuildData>()
  const canonicalRoutes = buildCanonicalRouteIndex(buildData)
  if (buildData !== undefined) {
    state.routeLangs = buildData.routeLangs ?? {}
    state.routeLangIndex = buildRouteLangIndex(buildData.routeLangs)
    state.islandLinkIndex = islandLinkIndexOf(buildData.islandLinkRoutes)
  }
  const actionFallbackPaths = new WeakMap<RequestContext, string>()
  api.provide(I18N_CONFIG_SERVICE, sharedConfig)

  // Rewrite /fr/about -> /about and attach locale + helpers onto ctx.locals
  api.rewrite((pathname, ctx) => {
    const stripped = stripLocalePrefix(pathname, locales)
    let matched = stripped.locale
    let path = stripped.path
    // Server action URLs live under <assetPrefix>/action/<id> without a locale prefix; recover locale from header, trusted Referer, or cookie.
    if (matched === undefined && pathname.startsWith(actionPrefix)) {
      const resolved = resolveActionRequestLocale(ctx, locales, localeSet, defaultLocale, prefixDefault, trustedOrigins, api.trustProxy)
      matched = resolved.locale
      path = resolved.path
      if (!resolved.explicit)
        actionFallbackPaths.set(ctx, path)
    }
    attachI18nLocals(state, ctx, matched ?? defaultLocale, path)
    return stripped.locale !== undefined ? stripped.path : undefined
  })

  api.use(async (ctx, next) => {
    const path = ctx.request.method === 'POST' ? actionFallbackPaths.get(ctx) : undefined
    if (path !== undefined) {
      const fieldLocale = await readActionLocaleField(ctx.request)
      if (fieldLocale !== undefined && localeSet.has(fieldLocale))
        attachI18nLocals(state, ctx, fieldLocale, path)
    }
    return next()
  }, { scope: `${state.activeAssetPrefix}/action` })

  const home = (locale: string): string => normalizePathname(localizePath('/', locale, defaultLocale, locales, prefixDefault))
  if (detectLocale)
    api.use(createDetectMiddleware({ locales, defaultLocale, home }), { scope: '/', exact: true })

  api.use(createCanonicalRedirectMiddleware({
    locales,
    defaultLocale,
    prefixDefault,
    assetPrefix: state.activeAssetPrefix,
    assetPrefixSlash,
    canonicalRoutes,
    routeLangIndex: () => state.routeLangIndex,
    renderedAppPages,
  }), { scope: 'rendered' })

  api.route('GET', '/_i18n/locales', ctx =>
    ctx.json({ locales, defaultLocale, current: ctx.locals.locale ?? defaultLocale }))

  // A language menu's link: keeps the choice so `/` sends the visitor there next time, then shows the same page in that locale.
  api.route('GET', SWITCH_PATH, (ctx) => {
    const locale = ctx.url.searchParams.get('locale')
    if (locale === null || !localeSet.has(locale))
      return ctx.deny(400, `locale must be one of ${locales.join(', ')}`)
    if (detectLocale)
      ctx.cookies.set(LOCALE_COOKIE, locale, { httpOnly: true, sameSite: 'lax', path: '/', maxAge: LOCALE_COOKIE_MAX_AGE, category: 'essential' })
    const to = safeRedirect(ctx.url.searchParams.get('to'))
    return ctx.redirect(localizePath(to, locale, defaultLocale, locales, prefixDefault), 303)
  })
}

function islandLinkIndexOf(routes: readonly string[] | undefined): RouteLangIndex | undefined {
  return Array.isArray(routes) ? buildRouteLangIndex(Object.fromEntries(routes.map(path => [path, path]))) : undefined
}

function expandPrerenderPaths(state: I18nState, paths: readonly string[], routePath: string | undefined): string[] {
  if (routePath !== undefined && Object.hasOwn(state.routeLangs, routePath))
    return [...new Set(paths)]
  const { locales, defaultLocale, prefixDefault } = state
  const out = new Set<string>()
  for (const raw of paths) {
    const { locale } = stripLocalePrefix(raw, locales)
    if (locale !== undefined) {
      // The default locale is only ever served unprefixed when prefixDefault is off: `/en/x` is a redirect, never a page.
      out.add(locale === defaultLocale && !prefixDefault ? localizePath(raw, locale, defaultLocale, locales, false) : raw)
      continue
    }
    for (const loc of locales)
      out.add(localizePath(raw, loc, defaultLocale, locales, prefixDefault))
  }
  return [...out]
}

export function i18n(options: I18nOptions): PrunellePlugin {
  validateOptions(options)
  const { locales, defaultLocale, messages = {}, prefixDefault = false, detectLocale = true } = options
  const linkScript = clientLinkScript(locales, NON_HTML_EXT_RE)
  const state: I18nState = {
    locales,
    defaultLocale,
    messages,
    prefixDefault,
    detectLocale,
    siteOption: options.site,
    localeSet: new Set(locales),
    sharedConfig: { locales, defaultLocale, prefixDefault },
    renderedAppPages: new WeakSet<RequestContext>(),
    activeSite: options.site?.replace(/\/$/, ''),
    activeAssetPrefix: '/_pru',
    routeLangs: {},
    routeLangIndex: buildRouteLangIndex(undefined),
    islandLinkIndex: undefined,
  }

  return definePlugin({
    name: '@prunellejs/i18n',
    enforce: 'pre',
    providesLocals: ['locale', 't', 'localize', 'switchLocale', 'alternates'],
    cookies: detectLocale ? [LOCALE_COOKIE_DECLARATION] : [],
    inlineScripts: [linkScript],

    build(ctx) {
      if (ctx.routesDir !== undefined)
        writeMessageKeyTypes(ctx.root, ctx.routesDir, Object.keys(messages[defaultLocale] ?? {}))
      if (options.site === undefined && ctx.site !== undefined)
        state.activeSite = ctx.site.replace(/\/$/, '')
      if (ctx.assetPrefix)
        state.activeAssetPrefix = ctx.assetPrefix.replace(/\/+$/, '') || '/_pru'
      state.routeLangs = collectRouteLangs(ctx.root, ctx.routesDir, ctx.routes)
      state.routeLangIndex = buildRouteLangIndex(state.routeLangs)
      const data = collectI18nBuildData(ctx.routes, state.routeLangs)
      state.islandLinkIndex = islandLinkIndexOf(data.islandLinkRoutes)
      ctx.setData({ ...data })
      ctx.provide(I18N_CONFIG_SERVICE, state.sharedConfig)
    },

    afterPrerender(ctx) {
      ctx.setData({ ...collectI18nBuildData(ctx.routes, state.routeLangs) })
    },

    server(api) {
      registerI18nServer(state, api)
    },

    prerenderPaths(paths, route) {
      return expandPrerenderPaths(state, paths, route?.path)
    },

    head(head, ctx) {
      state.renderedAppPages.add(ctx)
      const strippedPath = ctx.url !== undefined ? stripLocalePrefix(ctx.url.pathname, locales).path : undefined
      const routeLang = strippedPath !== undefined ? matchRouteLang(state.routeLangIndex, strippedPath, ctx.params ?? {}) : undefined
      if (routeLang !== undefined) {
        head.lang = routeLang
        head.routeLang = routeLang
        if (isRtl(routeLang))
          head.htmlAttrs.dir = 'rtl'
        return
      }
      const locale = ctx.locals.locale ?? defaultLocale
      head.lang = locale
      if (isRtl(locale))
        head.htmlAttrs.dir = 'rtl'

      if (state.activeSite && strippedPath !== undefined) {
        const links = alternateLinks(strippedPath, { site: state.activeSite, locales, defaultLocale, prefixDefault })
        for (const l of links)
          head.add(`<link rel="alternate" hreflang="${escAttr(l.locale)}" href="${escAttr(l.href)}">`)
        const base = links.find(l => l.locale === defaultLocale)
        if (base !== undefined)
          head.add(`<link rel="alternate" hreflang="x-default" href="${escAttr(base.href)}">`)
      }
    },

    transformHtml(html, ctx) {
      const locale = ctx.locals.locale ?? defaultLocale
      // Prefix internal <a href="/..."> links for non-default locales only
      if (locale === defaultLocale && !prefixDefault)
        return html
      const localized = localizeHtmlLinks(html, locale, state.localeSet, state.activeAssetPrefix)
      // A page whose islands render no link needs no script; with no build data yet, any island may.
      const index = state.islandLinkIndex
      // A page that can swap to another route (spa, a Region) keeps the script of its document, so it carries it whenever some route needs it.
      const swaps = index !== undefined && (index.staticRoutes.size > 0 || index.dynamicRoutes.length > 0) && (html.includes('name="pru-spa-skip"') || html.includes('data-pru-target='))
      if (index !== undefined && !swaps && matchRouteLang(index, stripLocalePrefix(ctx.url.pathname, locales).path, ctx.params ?? {}) === undefined)
        return localized
      return withClientLinks(localized, linkScript, state.activeAssetPrefix, swaps)
    },

    check(ctx) {
      writeMessageKeyTypes(ctx.root, ctx.routesDir, Object.keys(messages[defaultLocale] ?? {}))
      for (const { locale, key } of missingKeys(messages, locales, defaultLocale))
        ctx.error(`[i18n] ${locale}: missing translation key "${key}"`)
      for (const { locale, key } of orphanKeys(messages, locales, defaultLocale))
        ctx.warn(`[i18n] ${locale}: orphan translation key "${key}" (not in ${defaultLocale})`)
      for (const problem of pluralProblems(messages, locales, defaultLocale))
        ctx[problem.level](`[i18n] ${problem.text}`)
    },

    commands: {
      'i18n-check': (args) => {
        runI18nCheck(messages, locales, defaultLocale, args)
      },
    },
  })
}
