// `defineConfig({ redirects })`: HTTP redirects served by the app and, in a static export, written to `_redirects`.

import type { RequestContext } from '../server/index'
import type { FinalizeBuildContext, ServerPluginAPI } from './types'
import type { ActiveI18nConfig } from './services'

const REDIRECT_STATUSES = [301, 302, 307, 308] as const

type RedirectStatus = typeof REDIRECT_STATUSES[number]

const isRedirectStatus = (status: number): status is RedirectStatus => (REDIRECT_STATUSES as readonly number[]).includes(status)

const listOf = (items: readonly string[], last = 'and'): string => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1)}`

export type RedirectTarget = string | { to: string, status?: RedirectStatus | undefined }

const DYNAMIC_PATH_RE = /[*:]/

export function normalizePathname(pathname: string): string {
  const withSlash = pathname.startsWith('/') ? pathname : `/${pathname}`
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') || '/' : withSlash
}

function stripLocale(pathname: string, i18n: ActiveI18nConfig): { locale: string, hasPrefix: boolean, basePath: string } {
  const normalized = normalizePathname(pathname)
  const first = normalized.split('/')[1]
  if (first !== undefined && i18n.locales.includes(first))
    return { locale: first, hasPrefix: true, basePath: normalizePathname(normalized.slice(first.length + 1)) }
  return { locale: i18n.defaultLocale, hasPrefix: false, basePath: normalized }
}

function localizePath(basePath: string, locale: string, i18n: ActiveI18nConfig): string {
  const clean = normalizePathname(basePath)
  if (locale === i18n.defaultLocale && !i18n.prefixDefault)
    return clean
  return clean === '/' ? `/${locale}` : `/${locale}${clean}`
}

function localizeTarget(to: string, locale: string, i18n: ActiveI18nConfig): string {
  if (!to.startsWith('/') || to.startsWith('//'))
    return to
  const cut = to.search(/[?#]/)
  const pathname = cut === -1 ? to : to.slice(0, cut)
  const stripped = stripLocale(pathname, i18n)
  return stripped.hasPrefix ? to : `${localizePath(stripped.basePath, locale, i18n)}${cut === -1 ? '' : to.slice(cut)}`
}

function parts(target: RedirectTarget): { to: string, status: RedirectStatus } {
  return typeof target === 'string' ? { to: target, status: 301 } : { to: target.to, status: target.status ?? 301 }
}

// The request's query follows the redirect, merged after the target's own.
function withQuery(to: string, search: string): string {
  if (search === '' || search === '?')
    return to
  const hash = to.indexOf('#')
  const base = hash === -1 ? to : to.slice(0, hash)
  const joined = base.includes('?') ? `${base}&${search.slice(1)}` : `${base}${search}`
  return hash === -1 ? joined : `${joined}${to.slice(hash)}`
}

const pathOnly = (value: string): string => normalizePathname(value.split(/[?#]/)[0] ?? '')

// The path that `from` leads back to by following `targets`, or undefined when the chain ends.
function cycleFrom(from: string, targets: ReadonlyMap<string, string>): string[] | undefined {
  const chain = [from]
  for (let next = targets.get(from); next !== undefined; next = targets.get(next)) {
    const at = chain.indexOf(next)
    if (at !== -1)
      return chain.slice(at)
    chain.push(next)
  }
  return undefined
}

/** The problems of a config's `redirects`: a source without a leading slash, an empty target, a status the server does not take, a redirect to itself and a chain that sends back to where it began, however long. */
export function redirectProblems(redirects: Record<string, RedirectTarget>): string[] {
  const problems: string[] = []
  const targets = new Map<string, string>()
  for (const [from, target] of Object.entries(redirects)) {
    const { to, status } = parts(target)
    if (!from.startsWith('/'))
      problems.push(`redirects "${from}" does not start with "/", so it never matches: write "/${from}"`)
    if (typeof to !== 'string' || to === '')
      problems.push(`redirects "${from}" has an empty target: give the path or URL it goes to`)
    else if (to.startsWith('/') && !to.startsWith('//'))
      targets.set(pathOnly(from), pathOnly(to))
    if (!isRedirectStatus(status))
      problems.push(`redirects "${from}" has status ${status}: use ${listOf(REDIRECT_STATUSES.map(s => String(s)), 'or')}`)
  }
  const reported = new Set<string>()
  for (const from of targets.keys()) {
    const cycle = cycleFrom(from, targets)
    if (cycle === undefined || reported.has(cycle.toSorted().join('\0')))
      continue
    reported.add(cycle.toSorted().join('\0'))
    problems.push(cycle.length === 1
      ? `redirects "${cycle[0]}" redirects to itself and would answer forever: remove it or point it elsewhere`
      : `redirects ${listOf(cycle.map(path => `"${path}"`))} redirect to each other and would answer forever: remove one`)
  }
  return problems
}

export function registerRedirects(api: ServerPluginAPI, redirects: Record<string, RedirectTarget>, i18n: ActiveI18nConfig | undefined): void {
  for (const [from, target] of Object.entries(redirects)) {
    const { to, status } = parts(target)
    // A source with a locale prefix is matched before i18n strips it, so on the raw path, by a middleware scoped to it that leaves every other page alone.
    if (i18n !== undefined && stripLocale(from, i18n).hasPrefix) {
      const source = normalizePathname(from)
      api.use((ctx, next) => {
        const read = ctx.request.method === 'GET' || ctx.request.method === 'HEAD'
        return read && normalizePathname(ctx.url.pathname) === source ? ctx.redirect(withQuery(to, ctx.url.search), status, { external: true }) : next()
      }, { scope: source })
      continue
    }
    const handler = (ctx: RequestContext): Response => {
      if (i18n === undefined)
        return ctx.redirect(withQuery(to, ctx.url.search), status, { external: true })
      const locale = 'locale' in ctx.locals && typeof ctx.locals.locale === 'string' ? ctx.locals.locale : i18n.defaultLocale
      return ctx.redirect(withQuery(localizeTarget(to, locale, i18n), ctx.url.search), status, { external: true })
    }
    api.route('GET', from, handler)
    api.route('HEAD', from, handler)
  }
}

// A static export has no server to run the redirect routes, so `prunelle build --static` writes exact rules to `_redirects`, followed by the rules of the app's own `public/_redirects` if it has one (Netlify and Cloudflare Pages read it too), and states them in its Caddy and nginx snippets. Sources holding a route pattern (`:` or `*`) are left out, and unprefixed rules expand across all configured locales.
export function emitRedirectsFile(ctx: FinalizeBuildContext, redirects: Record<string, RedirectTarget>, i18n: ActiveI18nConfig | undefined, ownRules?: string | undefined): void {
  const localized = i18n !== undefined && i18n.locales.length > 0 ? i18n : undefined
  const explicitPrefixed = new Set<string>()
  if (localized !== undefined) {
    for (const from of Object.keys(redirects)) {
      if (!DYNAMIC_PATH_RE.test(from) && stripLocale(from, localized).hasPrefix)
        explicitPrefixed.add(normalizePathname(from))
    }
  }
  const lines: string[] = []
  for (const [from, target] of Object.entries(redirects)) {
    if (DYNAMIC_PATH_RE.test(from))
      continue
    const { to, status } = parts(target)
    if (localized === undefined) {
      lines.push(`${from} ${to} ${status}`)
    }
    else if (stripLocale(from, localized).hasPrefix) {
      lines.push(`${normalizePathname(from)} ${to} ${status}`)
    }
    else {
      for (const loc of localized.locales) {
        const locFrom = localizePath(from, loc, localized)
        if (!explicitPrefixed.has(locFrom))
          lines.push(`${locFrom} ${localizeTarget(to, loc, localized)} ${status}`)
      }
    }
  }
  if (lines.length > 0 && ownRules !== undefined && ownRules.trim() !== '')
    lines.push(ownRules.trim())
  if (lines.length > 0)
    ctx.emitPublic('_redirects', `${lines.join('\n')}\n`)
}
