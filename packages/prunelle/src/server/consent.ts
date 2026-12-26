// CNIL/RGPD one-declaration consent: cookie parsing/serialization, RequestConsent view, and zero-JS POST /_pru/consent endpoint.

import type { PluginRouteOptions } from '../plugins/types'
import type { RequestContext } from './http'
import type { TrustProxy } from './security'
import { expireCookiesOf } from './cookies'
import { wantsJson } from './http'
import { isTrustedOrigin, safeRedirect } from './security'

export const DEFAULT_CONSENT_COOKIE = 'pru_consent'
/** 180 days in seconds (CNIL 6-month guideline for consent retention). */
export const DEFAULT_CONSENT_MAX_AGE = 15_552_000
export const DEFAULT_CONSENT_ENDPOINT = '/_pru/consent'
// v1 held the granted categories alone; v2 adds when the visitor chose and the policy version they chose under.
const LEGACY_COOKIE_PREFIX = 'v1:'
const COOKIE_PREFIX = 'v2:'
const POLICY_VERSION_RE = /^[\w.-]{1,32}$/

export interface ConsentConfig {
  /** Non-essential consent categories (e.g. `['analytics', 'media']` or `{ analytics: 'Audience measurement' }`). */
  categories: readonly string[] | Readonly<Record<string, string>>
  /** Cookie name storing consent choices (default: `'pru_consent'`). */
  cookieName?: string | undefined
  /** Max-Age in seconds (default: `15552000` = 180 days, CNIL 6-month guideline). */
  maxAge?: number | undefined
  /** POST endpoint path handling consent form submissions (default: `'/_pru/consent'`). */
  endpoint?: string | undefined
  /** Version of the cookie policy (letters, digits, `.`, `-`, `_`): changing it asks every visitor again. */
  version?: string | undefined
}

export interface RequestConsent {
  readonly decided: boolean
  /** When the visitor made the choice in force, kept in the consent cookie as proof. */
  readonly decidedAt: Date | undefined
  readonly categories: readonly string[]
  /** Each category's label, from `consent.categories`, the name itself when given as a list. */
  readonly labels: Readonly<Record<string, string>>
  /** Path the consent form posts to. */
  readonly endpoint: string
  /** The app's `lang`, which picks the language of the default texts of `<ConsentBanner>` and `<ConsentPreferences>`. */
  readonly lang: string
  has(category: string): boolean
  all(): Record<string, boolean>
}

export interface NormalizedConsentConfig {
  readonly categories: readonly string[]
  readonly categorySet: ReadonlySet<string>
  readonly labels: Readonly<Record<string, string>>
  readonly cookieName: string
  readonly maxAge: number
  readonly endpoint: string
  readonly version: string
  readonly lang: string
}

class NormalizedConsent implements NormalizedConsentConfig {
  readonly categories: readonly string[]
  readonly categorySet: ReadonlySet<string>
  readonly labels: Readonly<Record<string, string>>
  readonly cookieName: string
  readonly maxAge: number
  readonly endpoint: string
  readonly version: string
  readonly lang: string

  constructor(
    categories: readonly string[],
    categorySet: ReadonlySet<string>,
    labels: Readonly<Record<string, string>>,
    cookieName: string,
    maxAge: number,
    endpoint: string,
    version: string,
    lang: string,
  ) {
    this.categories = categories
    this.categorySet = categorySet
    this.labels = labels
    this.cookieName = cookieName
    this.maxAge = maxAge
    this.endpoint = endpoint
    this.version = version
    this.lang = lang
  }
}

const EMPTY_CONSENT: RequestConsent = {
  decided: false,
  decidedAt: undefined,
  categories: [],
  labels: {},
  endpoint: DEFAULT_CONSENT_ENDPOINT,
  lang: 'en',
  has: category => category === 'essential',
  all: () => ({}),
}

export function normalizeConsentConfig(config: ConsentConfig | undefined, lang = 'en'): NormalizedConsentConfig | undefined {
  if (config === undefined)
    return undefined
  const rawList = Array.isArray(config.categories) ? config.categories : Object.keys(config.categories)
  const given: Readonly<Record<string, string>> = Array.isArray(config.categories) ? {} : config.categories as Readonly<Record<string, string>>
  const categories: string[] = []
  const categorySet = new Set<string>()
  const labels: Record<string, string> = {}
  for (const item of rawList) {
    const name = item.trim()
    if (name === '' || name === 'essential' || categorySet.has(name))
      continue
    if (name.includes(',') || name.includes(':'))
      throw new Error(`prunelle: consent category "${name}" cannot contain "," or ":"`)
    if (name === 'action' || name === 'redirect' || name === 'categories')
      throw new Error(`prunelle: consent category "${name}" is reserved by the consent form; choose another category name.`)
    categorySet.add(name)
    categories.push(name)
    labels[name] = given[item]?.trim() || name
  }
  const version = config.version?.trim() ?? ''
  if (version !== '' && !POLICY_VERSION_RE.test(version))
    throw new Error(`prunelle: consent version "${config.version}" must be 1 to 32 letters, digits, ".", "-" or "_", such as '2026-11' or '3'`)
  const rawEndpoint = (config.endpoint ?? DEFAULT_CONSENT_ENDPOINT).trim()
  const endpoint = rawEndpoint.startsWith('/') ? rawEndpoint : `/${rawEndpoint}`
  return new NormalizedConsent(
    categories,
    categorySet,
    labels,
    config.cookieName ?? DEFAULT_CONSENT_COOKIE,
    config.maxAge ?? DEFAULT_CONSENT_MAX_AGE,
    endpoint,
    version,
    lang,
  )
}

interface ParsedConsent { decided: boolean, decidedAt: Date | undefined, granted: Set<string> }

function grantedOf(list: string, declared: ReadonlySet<string>): Set<string> {
  const granted = new Set<string>()
  for (const part of list.split(',')) {
    const cat = part.trim()
    if (declared.has(cat))
      granted.add(cat)
  }
  return granted
}

/** Reads `v2:<seconds>:<policy version>:<categories>`; a choice made under another policy version, or more than `maxAge` seconds ago, counts as no choice. */
export function parseConsentCookie(raw: string | undefined, declared: ReadonlySet<string>, version = '', maxAge?: number, now = Date.now()): ParsedConsent {
  const none: ParsedConsent = { decided: false, decidedAt: undefined, granted: new Set() }
  if (raw === undefined)
    return none
  if (raw.startsWith(LEGACY_COOKIE_PREFIX))
    return version === '' ? { decided: true, decidedAt: undefined, granted: grantedOf(raw.slice(LEGACY_COOKIE_PREFIX.length), declared) } : none
  if (!raw.startsWith(COOKIE_PREFIX))
    return none
  const parts = raw.slice(COOKIE_PREFIX.length).split(':')
  if (parts.length !== 3)
    return none
  const [seconds, storedVersion, list] = parts
  const at = Number(seconds)
  if (list === undefined || storedVersion !== version || !Number.isSafeInteger(at) || at <= 0)
    return none
  if (maxAge !== undefined && (at + maxAge) * 1000 < now)
    return none
  return { decided: true, decidedAt: new Date(at * 1000), granted: grantedOf(list, declared) }
}

export function serializeConsentCookie(granted: ReadonlySet<string>, declared: readonly string[], version = '', decidedAt = new Date()): string {
  const ordered = declared.filter(cat => granted.has(cat))
  return `${COOKIE_PREFIX}${Math.floor(decidedAt.getTime() / 1000)}:${version}:${ordered.join(',')}`
}

export function createRequestConsent(
  rawCookie: string | undefined,
  config: NormalizedConsentConfig | undefined,
  resolveLang?: () => string | undefined,
): RequestConsent {
  if (config === undefined)
    return EMPTY_CONSENT
  const { decided, decidedAt, granted } = parseConsentCookie(rawCookie, config.categorySet, config.version, config.maxAge)
  return {
    decided,
    decidedAt,
    categories: config.categories,
    labels: config.labels,
    endpoint: config.endpoint,
    get lang(): string {
      return resolveLang?.() ?? config.lang
    },
    has(category: string): boolean {
      return category === 'essential' || granted.has(category)
    },
    all(): Record<string, boolean> {
      const out: Record<string, boolean> = {}
      for (const cat of config.categories)
        out[cat] = granted.has(cat)
      return out
    },
  }
}

function isTruthyFormValue(value: FormDataEntryValue | null): boolean {
  if (typeof value !== 'string')
    return false
  const norm = value.trim().toLowerCase()
  return norm !== '' && norm !== 'false' && norm !== '0' && norm !== 'off' && norm !== 'no'
}

function resolveConsentRedirect(
  request: Request,
  url: URL,
  formRedirect: string | undefined,
  trustedOrigins: ReadonlySet<string> | undefined,
  trustProxy: TrustProxy,
): string {
  const fromForm = safeRedirect(formRedirect, '')
  if (fromForm !== '')
    return fromForm
  const referer = request.headers.get('referer')
  if (referer !== null) {
    try {
      const refUrl = new URL(referer)
      if (isTrustedOrigin(refUrl.origin, request, trustedOrigins, trustProxy, url))
        return safeRedirect(`${refUrl.pathname}${refUrl.search}`)
    }
    catch {
      return '/'
    }
  }
  return '/'
}

async function parseConsentSubmission(
  request: Request,
  config: NormalizedConsentConfig,
): Promise<{ ok: true, granted: Set<string>, redirect?: string | undefined } | { ok: false, error: string }> {
  const ct = (request.headers.get('content-type') ?? '').toLowerCase()
  const granted = new Set<string>()

  if (ct.includes('application/json')) {
    let body: unknown
    try {
      body = await request.json()
    }
    catch {
      return { ok: false, error: 'Invalid JSON body' }
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body))
      return { ok: false, error: 'Consent payload must be a JSON object' }
    const obj = body as Record<string, unknown>
    if (obj.acceptAll === true || obj.action === 'accept-all') {
      for (const cat of config.categories)
        granted.add(cat)
      return { ok: true, granted }
    }
    if (obj.rejectAll === true || obj.action === 'reject-all')
      return { ok: true, granted }
    if (Array.isArray(obj.categories)) {
      for (const item of obj.categories) {
        if (typeof item === 'string' && config.categorySet.has(item))
          granted.add(item)
      }
      return { ok: true, granted }
    }
    if (obj.categories !== null && typeof obj.categories === 'object') {
      for (const [cat, enabled] of Object.entries(obj.categories as Record<string, unknown>)) {
        if (config.categorySet.has(cat) && enabled === true)
          granted.add(cat)
      }
      return { ok: true, granted }
    }
    return { ok: true, granted }
  }

  let form: FormData
  try {
    form = await request.formData()
  }
  catch {
    return { ok: false, error: 'Invalid form submission' }
  }
  const rawRedirect = form.get('redirect')
  const redirect = typeof rawRedirect === 'string' ? rawRedirect : undefined
  const action = form.get('action')
  if (action === 'accept-all') {
    for (const cat of config.categories)
      granted.add(cat)
    return { ok: true, granted, redirect }
  }
  if (action === 'reject-all')
    return { ok: true, granted, redirect }

  const listed = new Set(form.getAll('categories').filter((v): v is string => typeof v === 'string'))
  for (const cat of config.categories) {
    if (listed.has(cat) || (cat !== 'action' && cat !== 'redirect' && cat !== 'categories' && isTruthyFormValue(form.get(cat))))
      granted.add(cat)
  }
  return { ok: true, granted, redirect }
}

export type ConsentRouteRegistrar = (
  method: string,
  path: string,
  handler: (ctx: RequestContext) => Response | Promise<Response>,
  options?: PluginRouteOptions,
) => void

/** Registers the automatic CSRF-protected `POST /_pru/consent` endpoint when `consent` is configured. */
export function registerConsentRoute(
  register: ConsentRouteRegistrar,
  config: NormalizedConsentConfig,
  trustedOrigins: ReadonlySet<string> | undefined,
  trustProxy: TrustProxy,
): void {
  register('POST', config.endpoint, async (ctx) => {
    const parsed = await parseConsentSubmission(ctx.request, config)
    if (!parsed.ok)
      return ctx.deny(400, parsed.error)

    const cookieVal = serializeConsentCookie(parsed.granted, config.categories, config.version)
    ctx.cookies.set(config.cookieName, cookieVal, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      maxAge: config.maxAge,
      category: 'essential',
    })
    expireCookiesOf(ctx.cookies, config.categories.filter(category => !parsed.granted.has(category)))

    if (wantsJson(ctx.request)) {
      const consent: Record<string, boolean> = {}
      for (const cat of config.categories)
        consent[cat] = parsed.granted.has(cat)
      return ctx.json({ ok: true, decided: true, consent })
    }
    const target = resolveConsentRedirect(ctx.request, ctx.url, parsed.redirect, trustedOrigins, trustProxy)
    // resolveConsentRedirect only returns this site or a trusted origin.
    return ctx.redirect(target, 303, { external: true })
  }, { csrf: true })
}
