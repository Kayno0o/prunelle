// Which locale a visitor gets on `/`: the one they picked, else the best their browser asks for; and which locales are written right to left.

import type { CookieDeclaration } from 'prunelle/config'
import type { Middleware, RequestContext } from 'prunelle/server'

export const LOCALE_COOKIE = 'pru-locale'
export const LOCALE_COOKIE_MAX_AGE = 31_536_000
export const SWITCH_PATH = '/_i18n/switch'

export const LOCALE_COOKIE_DECLARATION: CookieDeclaration = {
  name: LOCALE_COOKIE,
  purpose: { en: 'Remembers the language you chose for this site.', fr: 'Retient la langue que vous avez choisie pour ce site.' },
  category: 'essential',
  maxAge: LOCALE_COOKIE_MAX_AGE,
}

const RTL_LANGUAGES = new Set(['ar', 'arc', 'ckb', 'dv', 'fa', 'he', 'iw', 'ks', 'ps', 'sd', 'syr', 'ug', 'ur', 'yi'])
const RTL_SCRIPTS = new Set(['arab', 'hebr', 'syrc', 'thaa', 'nkoo', 'adlm', 'rohg'])
const SCRIPT_RE = /^[a-z]{4}$/

/** Whether a locale is written right to left: its language does, or its script subtag (`-Arab`, `-Hebr`) says so. */
export function isRtl(locale: string): boolean {
  const [language = '', ...subtags] = locale.toLowerCase().split('-')
  const script = subtags.find(tag => SCRIPT_RE.test(tag))
  return script !== undefined ? RTL_SCRIPTS.has(script) : RTL_LANGUAGES.has(language)
}

/** The locales an `Accept-Language` header asks for, by weight, highest first, `q=0` left out. */
export function acceptedLanguages(header: string | null): string[] {
  if (header === null)
    return []
  const weighted: Array<{ tag: string, q: number, order: number }> = []
  for (const [order, part] of header.split(',').entries()) {
    const [rawTag = '', ...params] = part.split(';')
    const tag = rawTag.trim().toLowerCase()
    const qParam = params.map(p => p.trim()).find(p => p.startsWith('q='))
    const q = qParam === undefined ? 1 : Number(qParam.slice(2))
    if (tag !== '' && Number.isFinite(q) && q > 0)
      weighted.push({ tag, q, order })
  }
  return weighted.sort((a, b) => b.q - a.q || a.order - b.order).map(w => w.tag)
}

/** The locale of `locales` that best answers an `Accept-Language` header: an exact tag first, then the same language (`fr-CA` for `fr`, `fr` for `fr-CA`), in the header's order. */
export function bestLocale(header: string | null, locales: readonly string[]): string | undefined {
  const lower = locales.map(locale => locale.toLowerCase())
  for (const tag of acceptedLanguages(header)) {
    const exact = lower.indexOf(tag)
    if (exact !== -1)
      return locales[exact]
    const language = tag.split('-')[0]
    const sameLanguage = lower.findIndex(locale => locale.split('-')[0] === language)
    if (sameLanguage !== -1)
      return locales[sameLanguage]
  }
  return undefined
}

/** The locale a visitor prefers: the one they picked on this site, else their browser's best match, else undefined. */
export function preferredLocale(ctx: RequestContext, locales: readonly string[]): string | undefined {
  const chosen = ctx.cookies.get(LOCALE_COOKIE)
  if (chosen !== undefined && locales.includes(chosen))
    return chosen
  return bestLocale(ctx.request.headers.get('accept-language'), locales)
}

/** A path of this site to go back to after switching locale: relative, never `//host` or `/\host`, which a browser reads as another site. */
export function safeReturnPath(raw: string | null): string {
  if (raw === null || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\'))
    return '/'
  return raw
}

const VARY = 'Accept-Language, Cookie'

/** Sends `/` to the home of the visitor's preferred locale when it is not the default one, which the canonical redirect handles; the answer varies by language and cookie, so a cache keeps one per visitor kind. */
export function createDetectMiddleware(opts: { locales: readonly string[], defaultLocale: string, home: (locale: string) => string }): Middleware {
  return async (ctx, next) => {
    const method = ctx.request.method
    if ((method !== 'GET' && method !== 'HEAD') || ctx.url.pathname !== '/')
      return next()
    const preferred = preferredLocale(ctx, opts.locales)
    if (preferred !== undefined && preferred !== opts.defaultLocale) {
      const res = ctx.redirect(`${opts.home(preferred)}${ctx.url.search}`, 302)
      res.headers.append('vary', VARY)
      return res
    }
    const res = await next()
    res.headers.append('vary', VARY)
    return res
  }
}
