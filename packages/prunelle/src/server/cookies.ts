// Typed cookie jar for RequestContext (lazy Cookie header parsing, validated & deduplicated Set-Cookie serialization).

import type { TrustProxy } from './security'
import { getAppContext } from '../plugins/context'
import { serviceKey } from '../plugins/services'
import { COOKIE_INVENTORY } from './cookie-inventory'
import { isHttpsRequest } from './security'

export interface CookieOptions {
  path?: string | undefined
  domain?: string | undefined
  maxAge?: number | undefined
  expires?: Date | undefined
  httpOnly?: boolean | undefined
  secure?: boolean | undefined
  sameSite?: 'strict' | 'lax' | 'none' | undefined
  /** Consent category required before setting this cookie, or `'essential'` for a cookie the site cannot work without; omitted, it counts as essential and `prunelle dev` warns. */
  category?: string | undefined
  /** What the cookie is for, as `<CookieTable>` lists it: read from the source by `prunelle build`, so write it as a literal; ignored when setting the cookie. */
  purpose?: string | undefined
}

const EPOCH_DATE = new Date(0)

const warnedUncategorized = new Set<string>()

// Once per cookie name and process, in dev only: production has no one to read it.
function warnUncategorized(name: string): void {
  if (warnedUncategorized.has(name) || getAppContext()?.dev !== true)
    return
  warnedUncategorized.add(name)
  console.warn(`prunelle: cookie "${name}" was set without a category, so it counts as essential and is set without consent: pass { category: 'essential' } when the site cannot work without it, or its consent category (such as 'analytics') so it waits for the visitor's consent.`)
}

// A category consent does not declare is never granted, so its cookie would vanish without a trace: same once-per-name dev warning.
function warnUndeclaredCategory(name: string, category: string): void {
  if (warnedUncategorized.has(name) || getAppContext()?.dev !== true)
    return
  warnedUncategorized.add(name)
  console.warn(`prunelle: cookie "${name}" was not set: its category "${category}" is not declared in consent.categories of prunelle.config.ts, so no visitor can ever grant it: fix the category name, or declare it there.`)
}

// The cookies this server instance set under each consent category, kept on AppRuntimeContext so servers stay isolated,
// paired with COOKIE_INVENTORY so consent withdrawal also expires declared cookies across restarts and worker processes.
const MAX_REMEMBERED_PER_CATEGORY = 200
type CategoryCookieMap = Map<string, Map<string, Pick<CookieOptions, 'path' | 'domain'>>>
const SET_COOKIES_BY_CATEGORY = serviceKey<CategoryCookieMap>('prunelle.cookies.byCategory')

function rememberUnderCategory(category: string, name: string, options: CookieOptions): void {
  const appCtx = getAppContext()
  if (appCtx === undefined)
    return
  let byCategory = appCtx.inject(SET_COOKIES_BY_CATEGORY)
  if (byCategory === undefined) {
    byCategory = new Map()
    appCtx.provide(SET_COOKIES_BY_CATEGORY, byCategory)
  }
  let names = byCategory.get(category)
  if (names === undefined) {
    names = new Map()
    byCategory.set(category, names)
  }
  if (names.size < MAX_REMEMBERED_PER_CATEGORY || names.has(name))
    names.set(name, { path: options.path, domain: options.domain })
}

/** Expires, on the visitor's browser, each cookie of these refused categories that the request still carries. */
export function expireCookiesOf(jar: Cookies, categories: Iterable<string>): void {
  const appCtx = getAppContext()
  const byCategory = appCtx?.inject(SET_COOKIES_BY_CATEGORY)
  const inventory = appCtx?.inject(COOKIE_INVENTORY)
  for (const category of categories) {
    const expired = new Set<string>()
    for (const [name, scope] of byCategory?.get(category) ?? []) {
      expired.add(name)
      if (jar.get(name) !== undefined)
        jar.delete(name, scope)
    }
    for (const row of inventory?.rows ?? []) {
      if (row.category === category && row.name !== undefined && !expired.has(row.name) && jar.get(row.name) !== undefined) {
        expired.add(row.name)
        jar.delete(row.name)
      }
    }
  }
}

export interface Cookies {
  get(name: string): string | undefined
  set(name: string, value: string, options?: CookieOptions): void
  delete(name: string, options?: Pick<CookieOptions, 'path' | 'domain' | 'secure'>): void
  all(): Record<string, string>
}

const VALID_COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const UNSAFE_ATTR_VAL = /[;\r\n\u0000-\u001F\u007F]/

function parseCookieHeader(header: string | null): Map<string, string> {
  const map = new Map<string, string>()
  if (!header)
    return map
  const parts = header.split(';')
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    const eq = part.indexOf('=')
    if (eq <= 0)
      continue
    const name = part.slice(0, eq).trim()
    // RFC 6265 §5.4: more specific path cookies come first, so first wins.
    if (name === '' || map.has(name))
      continue
    const raw = part.slice(eq + 1).trim()
    try {
      map.set(name, decodeURIComponent(raw))
    }
    catch {
      map.set(name, raw)
    }
  }
  return map
}

function serializeCookie(name: string, value: string, options: CookieOptions = {}, defaultSecure = false): string {
  if (!VALID_COOKIE_NAME.test(name))
    throw new TypeError(`prunelle: invalid cookie name "${name}"`)
  const path = options.path ?? '/'
  if (UNSAFE_ATTR_VAL.test(path))
    throw new TypeError(`prunelle: invalid cookie path "${path}"`)
  if (options.domain !== undefined && UNSAFE_ATTR_VAL.test(options.domain))
    throw new TypeError(`prunelle: invalid cookie domain "${options.domain}"`)

  const secure = options.secure ?? defaultSecure
  const sameSite = options.sameSite ?? 'lax'
  if (sameSite === 'none' && !secure)
    throw new Error(`prunelle: Cookie "${name}" with sameSite: "none" requires secure: true`)

  let encoded: string
  try {
    encoded = encodeURIComponent(value)
  }
  catch {
    throw new TypeError(`prunelle: invalid cookie value for "${name}": contains an unpaired UTF-16 surrogate; sanitize with value.toWellFormed() before setting the cookie.`)
  }
  let out = `${name}=${encoded}`
  out += `; Path=${path}`
  if (options.domain !== undefined)
    out += `; Domain=${options.domain}`
  if (options.maxAge !== undefined) {
    if (!Number.isFinite(options.maxAge))
      throw new TypeError(`prunelle: invalid cookie maxAge "${options.maxAge}"`)
    // A fraction above zero rounds up: flooring 0.5 to 0 would delete the cookie it sets.
    out += `; Max-Age=${options.maxAge > 0 ? Math.ceil(options.maxAge) : Math.floor(options.maxAge)}`
  }
  if (options.expires !== undefined) {
    if (Number.isNaN(options.expires.getTime()))
      throw new TypeError('prunelle: invalid cookie expires: pass a valid Date.')
    out += `; Expires=${options.expires.toUTCString()}`
  }
  if (options.httpOnly ?? true)
    out += '; HttpOnly'
  if (secure)
    out += '; Secure'
  out += `; SameSite=${sameSite[0]!.toUpperCase()}${sameSite.slice(1)}`
  return out
}

function cookieKey(name: string, options?: Pick<CookieOptions, 'path' | 'domain'>): string {
  return `${name}\0${options?.path ?? '/'}\0${options?.domain ?? ''}`
}

export class CookieStore implements Cookies {
  #rawHeader: string | null
  #request: Request | undefined
  #trustProxy: TrustProxy
  #httpsSite: boolean
  #isHttps: boolean | undefined
  #values: Map<string, string> | undefined
  #headers: Map<string, string> | undefined
  readonly #isConsentGranted: ((category: string) => boolean) | undefined
  readonly #isDeclared: ((category: string) => boolean) | undefined

  constructor(cookieHeader: string | null, isHttps = false, isConsentGranted?: (category: string) => boolean, isDeclared?: (category: string) => boolean) {
    this.#rawHeader = cookieHeader
    this.#trustProxy = false
    this.#httpsSite = isHttps
    this.#isHttps = isHttps
    this.#isConsentGranted = isConsentGranted
    this.#isDeclared = isDeclared
  }

  /** Lazily reads `cookie` and HTTPS status from `request` only when cookies are actually inspected or written. */
  static fromRequest(
    request: Request,
    trustProxy: TrustProxy,
    httpsSite: boolean,
    isConsentGranted?: (category: string) => boolean,
    isDeclared?: (category: string) => boolean,
  ): CookieStore {
    const store = new CookieStore(null, httpsSite, isConsentGranted, isDeclared)
    store.#request = request
    store.#trustProxy = trustProxy
    store.#httpsSite = httpsSite
    store.#isHttps = httpsSite ? true : undefined
    return store
  }

  #resolveHttps(): boolean {
    if (this.#isHttps === undefined)
      this.#isHttps = this.#httpsSite || (this.#request !== undefined && isHttpsRequest(this.#request, this.#trustProxy))
    return this.#isHttps
  }

  #ensureValues(): Map<string, string> {
    if (this.#values === undefined) {
      const header = this.#request !== undefined ? this.#request.headers.get('cookie') : this.#rawHeader
      this.#values = parseCookieHeader(header)
      this.#rawHeader = null
    }
    return this.#values
  }

  get(name: string): string | undefined {
    return this.#ensureValues().get(name)
  }

  set(name: string, value: string, options?: CookieOptions): void {
    if (options?.category === undefined)
      warnUncategorized(name)
    else if (options.category !== 'essential') {
      if (this.#isConsentGranted === undefined || !this.#isConsentGranted(options.category)) {
        if (this.#isDeclared?.(options.category) === false)
          warnUndeclaredCategory(name, options.category)
        return
      }
      rememberUnderCategory(options.category, name, options)
    }
    const serialized = serializeCookie(name, value, options, this.#resolveHttps())
    this.#ensureValues().set(name, value)
    ;(this.#headers ??= new Map()).set(cookieKey(name, options), serialized)
  }

  delete(name: string, options?: Pick<CookieOptions, 'path' | 'domain' | 'secure'>): void {
    this.#ensureValues().delete(name)
    const opts: CookieOptions = { path: options?.path, domain: options?.domain, secure: options?.secure, maxAge: 0, expires: EPOCH_DATE }
    ;(this.#headers ??= new Map()).set(cookieKey(name, options), serializeCookie(name, '', opts, this.#resolveHttps()))
  }

  all(): Record<string, string> {
    return Object.fromEntries(this.#ensureValues())
  }

  get hasChanges(): boolean {
    return this.#headers !== undefined && this.#headers.size > 0
  }

  applyTo(headers: Headers): void {
    if (this.#headers === undefined)
      return
    for (const serialized of this.#headers.values())
      headers.append('set-cookie', serialized)
  }
}
