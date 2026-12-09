// Request parsing and client-address helpers shared by the auth routes.

import type { PluginRouteOptions, ServerPluginAPI } from 'prunelle/config'
import type { CookieOptions, RateLimiter, RequestContext, TrustProxy } from 'prunelle/server'
import type { AuthFormMessage, AuthFormMessages } from './form-messages'
import type { RateLimitOptions } from './index'
import { getClientIp, rateLimitAddress, readStringFields, safeRedirect, wantsJson } from 'prunelle/server'
import { AuthBanned } from './events'
import { AuthRefusal } from './hooks'
import { normalizeEmail } from './store'

/** Every auth cookie: HttpOnly and Lax, and essential, since no one can sign in without it. */
export function authCookie(secure: boolean, maxAgeSeconds: number): CookieOptions {
  return { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: maxAgeSeconds, category: 'essential' }
}

export function fail(ctx: RequestContext, status: number, error: string): Response {
  return ctx.json({ ok: false, error }, { status })
}

/** A JSON caller gets the error as JSON; a form goes back to its page with the error's code, which `auth.formMessage(url)` reads. */
export function respondAuthError(ctx: RequestContext, status: number, message: AuthFormMessage): Response {
  const back = formPagePath(ctx, 'error', message.code)
  if (back === undefined)
    return ctx.json({ ok: false, error: message.text, code: message.code }, { status })
  return ctx.redirect(back, 303)
}

/** The same-origin page a form was posted from (its Referer), with `param` set to `code` and any earlier error or notice dropped; `undefined` for a JSON caller or a page that cannot be told. */
export function formPagePath(ctx: RequestContext, param: 'error' | 'notice', code: string): string | undefined {
  const referer = ctx.request.headers.get('referer')
  if (wantsJson(ctx.request) || referer === null)
    return undefined
  const from = URL.parse(referer)
  if (from === null || from.origin !== (ctx.request.headers.get('origin') ?? ctx.url.origin))
    return undefined
  from.searchParams.delete('error')
  from.searchParams.delete('notice')
  from.searchParams.set(param, code)
  const path = safeRedirect(`${from.pathname}${from.search}`, '')
  return path === '' ? undefined : path
}

export function isPasswordTooLong(password: string, max: number): boolean {
  return password.length > max || Buffer.byteLength(password, 'utf8') > max
}

/** Appends `?error=` or `?notice=` to a relative path, dropping any earlier error or notice param. */
export function withQueryParam(path: string, param: 'error' | 'notice', value: string): string {
  const parsed = new URL(path, 'http://local.invalid')
  parsed.searchParams.delete('error')
  parsed.searchParams.delete('notice')
  parsed.searchParams.set(param, value)
  return `${parsed.pathname}${parsed.search}${parsed.hash}`
}

export function escapeHtml(value: string): string {
  return Bun.escapeHTML(value)
}

/** The page a mailed link opens: one button posting the token back, so a mail scanner's GET leaves the link unused. No script or style, so any CSP lets it through. For a link asked for in another browser it names the address and posts `confirm` too. */
export function linkConfirmPage(copy: { title: string, button: string, otherBrowser?: string }, fields: Record<string, string>, otherBrowserOf?: string): Response {
  const warning = otherBrowserOf === undefined ? '' : `<p>This link was asked for in another browser or on another device, and it ${copy.otherBrowser ?? 'opens'} <strong>${escapeHtml(otherBrowserOf)}</strong>. Continue only if you asked for it with that address.</p>`
  let inputs = otherBrowserOf === undefined ? '' : '<input type="hidden" name="confirm" value="other-browser">'
  for (const [name, value] of Object.entries(fields))
    inputs += `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${copy.title}</title></head><body><main><h1>${copy.title}</h1>${warning}<form method="post">${inputs}<button type="submit">${copy.button}</button></form></main></body></html>`
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

export function withNoStore(res: Response): Response {
  if (res.headers.has('cache-control'))
    return res
  try {
    res.headers.set('cache-control', 'no-store')
    return res
  }
  catch {
    const headers = new Headers(res.headers)
    headers.set('cache-control', 'no-store')
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

export async function parseBody(ctx: RequestContext): Promise<Record<string, string> | Response> {
  try {
    return await readStringFields(ctx.request)
  }
  catch {
    return fail(ctx, 400, 'Invalid request body')
  }
}

export async function parseJsonBody(ctx: RequestContext): Promise<Record<string, unknown> | Response> {
  try {
    const raw = await ctx.request.text()
    if (!raw.trim())
      return {}
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      return fail(ctx, 400, 'Invalid JSON body')
    return parsed as Record<string, unknown>
  }
  catch {
    return fail(ctx, 400, 'Invalid JSON body')
  }
}

export type AuthRouteRegistrar = (
  method: 'GET' | 'POST',
  path: string,
  routeCfg: { limit?: string, readBody?: boolean },
  handler: (ctx: RequestContext, body: Record<string, string>) => Response | Promise<Response>,
) => void

export function createAuthRouteRegistrar(
  api: ServerPluginAPI,
  basePath: string,
  authRouteOpts: PluginRouteOptions,
  limits: AuthLimits,
  messages: AuthFormMessages,
): AuthRouteRegistrar {
  return (method, path, routeCfg, handler) => {
    api.route(method, `${basePath}${path}`, async (ctx) => {
      if (routeCfg.limit !== undefined) {
        const limited = await limits.limitIp(ctx, routeCfg.limit)
        if (limited)
          return withNoStore(limited)
      }
      let body: Record<string, string> = {}
      if (routeCfg.readBody) {
        const parsed = await parseBody(ctx)
        if (parsed instanceof Response)
          return withNoStore(parsed)
        body = parsed
      }
      try {
        return withNoStore(await handler(ctx, body))
      }
      catch (err) {
        if (err instanceof AuthRefusal || err instanceof AuthBanned)
          return withNoStore(respondAuthError(ctx, 403, messages[err.code]))
        throw err
      }
    }, method === 'POST' ? authRouteOpts : undefined)
  }
}

// Control characters (C0, DEL, C1 such as U+0085), whitespace, and the characters that split or wrap an address list.
const EMAIL_FORBIDDEN_RE = /[\u0000-\u001F\u007F-\u009F\s,;<>]/

export function isValidEmail(email: string): boolean {
  const e = email.trim()
  const at = e.indexOf('@')
  return at > 0 && at === e.lastIndexOf('@') && e.indexOf('.', at + 2) > at + 1 && !EMAIL_FORBIDDEN_RE.test(e)
}

export function resolveClientIp(ctx: RequestContext, trustProxy: TrustProxy): string {
  return ctx.ip?.trim() || getClientIp(ctx.request, trustProxy) || 'unknown'
}

/** What a mail is for: each purpose has its own budget per address, so asking for one kind never uses up another's. */
export type MailPurpose = 'verify-email' | 'magic-link' | 'reset-password' | 'org-invite' | 'change-email'

export interface AuthLimits {
  /** The 429 to answer when this address is past the limit of `scope`, else `undefined`. */
  limitIp: (ctx: RequestContext, scope: string) => Promise<Response | undefined>
  /** The 429 to answer when this normalized email is past its mail budget for `purpose` (a reset's is per client address) or past the total of its group, the resets or all the other purposes; nothing is counted without an email. */
  limitMail: (ctx: RequestContext, email: string | undefined, purpose: MailPurpose) => Promise<Response | undefined>
  /** The 429 to answer, before the password is checked, when this client is past its own wrong passwords on the account, or the account is past its ceiling across clients and this client's slow throttle slot, or the slots of all clients together, are taken. */
  refuseLockedAccount: (ctx: RequestContext, key: string) => Promise<Response | undefined>
  /** Counts a wrong password against the account and against this client's share of it. */
  countFailedSignin: (ctx: RequestContext, key: string) => Promise<void>
  /** The 429 to answer, before a second factor is checked, when this account is past its wrong second-factor attempts across addresses. */
  refuseLockedSecondFactor: (ctx: RequestContext, userId: string) => Promise<Response | undefined>
  /** Counts a wrong TOTP, recovery code or passkey assertion against the account, answering the 429 once it reaches the limit. */
  countFailedSecondFactor: (ctx: RequestContext, userId: string) => Promise<Response | undefined>
}

export interface AuthLimiters {
  attempts: RateLimiter
  mails: RateLimiter
  mailsTotal: RateLimiter
  failures: RateLimiter
  clientFailures: RateLimiter
  signinThrottle: RateLimiter
  signinThrottleTotal: RateLimiter
  secondFactors: RateLimiter
}

// Mails to one address in a window, as a multiple of one purpose's budget: a total for the resets and another for every other kind, so a flood stays bounded (12 mails by default) and one kind never uses up the other's.
const MAIL_TOTAL_FACTOR = 2

// Wrong passwords one client may send on one account per hour before that client alone is refused, so a guesser locks out only its own address.
const CLIENT_FAILURES = 10
// Past the account's ceiling across clients, each client address is let through one password attempt per this long, and the addresses together at most SLOTS_PER_ACCOUNT of them: guessing stays slow whoever sends it. An attacker holding that many addresses can still use up the account's slots, so the owner is refused for good only against such an attacker.
const THROTTLE_MS = 30_000
const SLOTS_PER_ACCOUNT = 10
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-proto', 'x-real-ip', 'forwarded']

export function createAuthLimiters(api: ServerPluginAPI, rateLimit: RateLimitOptions | false | undefined): AuthLimiters | undefined {
  if (rateLimit === false)
    return undefined
  const mailsPerAddress = rateLimit?.mailsPerAddress ?? 3
  return {
    attempts: api.rateLimiter({ max: rateLimit?.max ?? 15, windowMs: rateLimit?.windowMs ?? 60_000 }, 'attempts'),
    mails: api.rateLimiter({ max: mailsPerAddress, windowMs: 600_000 }, 'mails'),
    mailsTotal: api.rateLimiter({ max: mailsPerAddress * MAIL_TOTAL_FACTOR, windowMs: 600_000 }, 'mails-total'),
    failures: api.rateLimiter({ max: rateLimit?.failuresPerAccount ?? 100, windowMs: 3_600_000 }, 'failures'),
    clientFailures: api.rateLimiter({ max: CLIENT_FAILURES, windowMs: 3_600_000 }, 'client-failures'),
    signinThrottle: api.rateLimiter({ max: 1, windowMs: THROTTLE_MS }, 'signin-throttle'),
    signinThrottleTotal: api.rateLimiter({ max: SLOTS_PER_ACCOUNT, windowMs: THROTTLE_MS }, 'signin-throttle-total'),
    secondFactors: api.rateLimiter({ max: rateLimit?.twoFactorFailuresPerAccount ?? 10, windowMs: 3_600_000 }, 'second-factors'),
  }
}

function tooMany(ctx: RequestContext, retryAfter: number): Response | undefined {
  if (retryAfter === 0)
    return undefined
  const refused = fail(ctx, 429, 'Too many requests')
  refused.headers.set('retry-after', String(retryAfter))
  return refused
}

export function authLimits(limiters: AuthLimiters | undefined, getTrustProxy: () => TrustProxy): AuthLimits {
  const clientKey = (ctx: RequestContext, key: string): string => `signin:${key}:${rateLimitAddress(resolveClientIp(ctx, getTrustProxy()))}`
  // Behind a proxy the server does not trust, `ctx.ip` is the proxy and shared by every user, so a per-client count would lock them all out together: those requests count per account only.
  const tellsClients = (ctx: RequestContext): boolean => {
    const trust = getTrustProxy()
    return (trust !== false && trust !== 0) || !FORWARDING_HEADERS.some(name => ctx.request.headers.has(name))
  }
  return {
    limitIp: async (ctx, scope) => tooMany(ctx, await limiters?.attempts.hit(`${scope}:ip:${rateLimitAddress(resolveClientIp(ctx, getTrustProxy()))}`) ?? 0),
    async limitMail(ctx, email, purpose) {
      const normalized = normalizeEmail(email ?? '')
      if (!normalized || limiters === undefined)
        return undefined
      // A reset counts per client address and under a total of its own, apart from the other kinds: an attacker's requests use up their own address's budget, not the owner's, and many addresses can still fill the total.
      const isReset = purpose === 'reset-password'
      const totalKey = isReset ? `reset:${normalized}` : normalized
      const budgetKey = isReset ? `${purpose}:${normalized}:${rateLimitAddress(resolveClientIp(ctx, getTrustProxy()))}` : `${purpose}:${normalized}`
      const overTotal = await limiters.mailsTotal.peek(totalKey)
      if (overTotal > 0)
        return tooMany(ctx, overTotal)
      const overPurpose = await limiters.mails.hit(budgetKey)
      if (overPurpose > 0)
        return tooMany(ctx, overPurpose)
      await limiters.mailsTotal.hit(totalKey)
      return undefined
    },
    async refuseLockedAccount(ctx, key) {
      if (!key || limiters === undefined)
        return undefined
      const perClient = tellsClients(ctx)
      if (perClient) {
        const ownLock = tooMany(ctx, await limiters.clientFailures.peek(clientKey(ctx, key)))
        if (ownLock)
          return ownLock
      }
      if (await limiters.failures.peek(`signin:${key}`) === 0)
        return undefined
      // Each client address has its own slot, so one polling it never takes another's, and the slots of all addresses together stay under a ceiling.
      const slot = tooMany(ctx, await limiters.signinThrottle.hit(perClient ? clientKey(ctx, key) : key))
      if (slot || !perClient)
        return slot
      return tooMany(ctx, await limiters.signinThrottleTotal.hit(key))
    },
    async countFailedSignin(ctx, key) {
      if (!key || limiters === undefined)
        return
      await limiters.failures.hit(`signin:${key}`)
      if (tellsClients(ctx))
        await limiters.clientFailures.hit(clientKey(ctx, key))
    },
    refuseLockedSecondFactor: async (ctx, userId) => tooMany(ctx, await limiters?.secondFactors.peek(userId) ?? 0),
    async countFailedSecondFactor(ctx, userId) {
      await limiters?.secondFactors.hit(userId)
      return tooMany(ctx, await limiters?.secondFactors.peek(userId) ?? 0)
    },
  }
}

export function formatSessionIp(ip: string, mode: boolean | 'truncate'): string | undefined {
  if (mode === false || ip === 'unknown')
    return undefined
  if (mode === true)
    return ip
  // Truncate mode: IPv4 -> /24, IPv4-mapped IPv6 -> /120, IPv6 -> /48
  const v4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(ip)
  if (v4)
    return `${v4[1]}.0`
  const v4Mapped = /^(::ffff:\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/i.exec(ip)
  if (v4Mapped)
    return `${v4Mapped[1]}.0`
  if (ip.includes(':')) {
    const [head = '', tail = ''] = ip.split('::')
    const headParts = head ? head.split(':').filter(Boolean) : []
    const tailParts = ip.includes('::') && tail ? tail.split(':').filter(Boolean) : []
    const full = ip.includes('::')
      ? [...headParts, ...Array.from({ length: Math.max(0, 8 - headParts.length - tailParts.length) }, () => '0'), ...tailParts]
      : headParts
    if (full.length >= 3)
      return `${full.slice(0, 3).join(':')}::`
  }
  return undefined
}

export const TLS_PROXY_WARNING = 'prunelle: @prunellejs/auth saw a request over plain HTTP that carries x-forwarded-proto: https, so a TLS proxy sits in front, but neither `site` nor `trustProxy` is set and the session cookie goes out without Secure and without the __Host- prefix: set `site` to the public https origin in prunelle.config.ts, or `trustProxy` to the proxy the server runs behind.'

/** Whether the request came over plain HTTP from a proxy that says it spoke https. */
export function isTlsProxyOverHttp(ctx: RequestContext): boolean {
  return ctx.url.protocol === 'http:' && ctx.request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https'
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** The origin a mailed link or a WebAuthn ceremony is bound to: `site`, else the request's own on a loopback host only, as elsewhere its Host header is the client's to choose. */
export function linkOrigin(site: string | undefined, url: URL): string | undefined {
  if (site !== undefined)
    return site
  return LOOPBACK_HOSTS.has(url.hostname) ? url.origin : undefined
}
