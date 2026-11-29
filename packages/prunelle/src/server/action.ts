// Unified server actions: works as both progressive <form action={fn} method="post"> and typed island RPC.

import type { ActionProtectOptions } from './action-protect'
import type { Cookies } from './cookies'
import type { PrunelleLocals } from './index'
import type { RateLimit, RateLimiter } from './rate-limit'
import type { TrustProxy } from './security'
import type { InferInput, InferOutput, StandardSchemaIssue, StandardSchemaV1, ValidationFailure, ValidationResult } from './standard-schema'
import { assertActionProtect, needsProtectBody, verifyActionProtection } from './action-protect'
import { wantsJson } from './http'
import { assertRateLimit, hitFor, tooManyRequests } from './rate-limit'
import { currentRequest } from './request-scope'
import { isTrustedOrigin } from './security'
import { validateSchema } from './standard-schema'

export type { ActionProtectOptions } from './action-protect'

declare module './index' {
  interface PrunelleLocals {
    actionError?: ActionErrorFlash | undefined
  }
}

export const ACTION_ERROR_COOKIE = '__pru_action_err'

const MAX_FLASH_COOKIE_BYTES = 3500
const MAX_FLASH_FIELD_CHARS = 512
// Substrings that are unambiguously sensitive even inside compound identifiers.
const SENSITIVE_SUBSTRING_RE = /password|passwd|passphrase|passcode|motdepasse|secret|token|jeton|credit|debit|card|carte|iban|routing|account|compte|bank|banque|bancaire|securite|vitale|passeport|passport|fiscal|impot|crypto|sante|medical|health|biometr|credential|private|session|bearer|csrf|xsrf|naissance/i
// Short acronyms/words matched only on token boundaries (after camelCase/punctuation/accent normalization) to avoid false positives like `subscribe`, `article`, `souvenir`, or `description`.
const SENSITIVE_TOKEN_RE = /\b(?:mot de passe|mdp|pwd|pin|cvv|cvc|csc|ccv|rib|bic|sepa|cb|nir|secu|insee|cni|siret|siren|permis|ssn|sin|nin|tin|pan|otp|totp|mfa|2fa|auth|key|cle|code|tax|jwt)\b/i

function isSensitiveField(name: string): boolean {
  const normalized = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
  return SENSITIVE_SUBSTRING_RE.test(normalized) || SENSITIVE_TOKEN_RE.test(normalized)
}

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return undefined
  const out: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string')
      return undefined
    out[k] = v
  }
  return out
}

function parseActionErrorFlash(raw: unknown): ActionErrorFlash | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.action !== 'string' || typeof rec.error !== 'string')
    return undefined
  const fieldErrors = rec.fieldErrors === undefined ? undefined : parseStringRecord(rec.fieldErrors)
  if (rec.fieldErrors !== undefined && fieldErrors === undefined)
    return undefined
  const values = rec.values === undefined ? undefined : parseStringRecord(rec.values)
  if (rec.values !== undefined && values === undefined)
    return undefined
  return {
    action: rec.action,
    error: rec.error,
    ...(fieldErrors !== undefined ? { fieldErrors } : {}),
    ...(values !== undefined ? { values } : {}),
  }
}

/** Hydrates `ctx.locals.actionError` from `__pru_action_err` without clearing the cookie yet; returns true when the cookie was present. */
export function hydrateActionErrorFlash(ctx: Pick<ActionContext, 'cookies' | 'locals'>): boolean {
  const rawFlash = ctx.cookies.get(ACTION_ERROR_COOKIE)
  if (rawFlash === undefined)
    return false
  try {
    const parsed = parseActionErrorFlash(JSON.parse(rawFlash))
    if (parsed !== undefined)
      ctx.locals.actionError = parsed
  }
  catch {}
  return true
}

/** Converts 3xx action/middleware redirects into a 204 + `x-pru-redirect` header for `actionStub` (`x-pru-action: 1`), preventing double-fetch and cross-origin CORS failures in browsers. */
export function finishActionRedirect(res: Response, request: Request): Response {
  if (request.headers.get('x-pru-action') !== '1' || res.status < 300 || res.status >= 400)
    return res
  const location = res.headers.get('location')
  if (location === null)
    return res
  const headers = new Headers()
  for (const cookie of res.headers.getSetCookie())
    headers.append('set-cookie', cookie)
  headers.set('x-pru-redirect', location)
  return new Response(null, { status: 204, headers })
}

export interface ActionOptions {
  /** Explicit allowlist of form field names permitted in the progressive-form validation error flash cookie. */
  flashFields?: readonly string[] | undefined
  /** How often one client may submit it: past `max` per `windowMs`, a call from script gets a 429 with `Retry-After` and a form comes back with the error. */
  rateLimit?: RateLimit<ActionContext> | undefined
  /** Public form spam & abuse protection: rate limit, hidden honeypot field, and minimum render-to-submit time. */
  protect?: ActionProtectOptions | undefined
}

export interface ActionErrorFlash {
  action: string
  error: string
  fieldErrors?: Record<string, string> | undefined
  values?: Record<string, string> | undefined
}

export function getActionError(locals?: PrunelleLocals): ActionErrorFlash | undefined {
  return locals?.actionError
}

export interface ActionContext {
  request: Request
  url: URL
  cookies: Cookies
  locals: PrunelleLocals
  ip?: string | undefined
  redirect: (location: string, status?: 301 | 302 | 303 | 307 | 308) => Response
  deny: (status: number, message: string, fieldErrors?: Record<string, string>) => Response
}

export type ActionResult<Output> =
  | { ok: true, data: Output }
  | { ok: false, status: number, error: string, fieldErrors?: Record<string, string>, issues?: ReadonlyArray<StandardSchemaIssue> }

export interface ServerAction<Input, Output> {
  (input: Input): Promise<ActionResult<Output>>
  readonly __pruAction: true
  readonly url: string
  readonly schema: StandardSchemaV1 | undefined
  readonly flashFields: readonly string[] | undefined
  readonly rateLimit: RateLimit<ActionContext> | undefined
  readonly protect: ActionProtectOptions | undefined
  readonly handler: (input: never, ctx: ActionContext) => Output | Response | Promise<Output | Response>
  toString(): string
}

export function actionHash(relFile: string, exportName: string): string {
  const h = Bun.hash.wyhash(`${relFile}#${exportName}`).toString(36)
  return `${exportName.toLowerCase()}-${h.slice(0, 8)}`
}

export function action<S extends StandardSchemaV1, Output>(
  schema: S,
  handler: (input: InferOutput<S>, ctx: ActionContext) => Output | Response | Promise<Output | Response>,
  options?: ActionOptions,
): ServerAction<InferInput<S>, Exclude<Output, Response>>
export function action<Output>(
  handler: (ctx: ActionContext) => Output | Response | Promise<Output | Response>,
  options?: ActionOptions,
): ServerAction<void, Exclude<Output, Response>>
export function action(
  schemaOrHandler: StandardSchemaV1 | ((ctx: ActionContext) => unknown),
  maybeHandlerOrOpts?: ((input: never, ctx: ActionContext) => unknown) | ActionOptions,
  maybeOpts?: ActionOptions,
): ServerAction<unknown, unknown> {
  const hasSchema = typeof schemaOrHandler !== 'function'
  const schema = hasSchema ? schemaOrHandler : undefined
  const handler = hasSchema
    ? (maybeHandlerOrOpts as (input: never, ctx: ActionContext) => unknown)
    : ((_input: never, ctx: ActionContext) => (schemaOrHandler as (c: ActionContext) => unknown)(ctx))
  const options = hasSchema ? maybeOpts : (maybeHandlerOrOpts as ActionOptions | undefined)
  if (options?.protect !== undefined)
    assertActionProtect(options.protect)
  const effectiveRateLimit = options?.protect?.rateLimit ?? options?.rateLimit
  if (effectiveRateLimit !== undefined && options?.protect?.rateLimit === undefined)
    assertRateLimit(effectiveRateLimit, 'an action')

  const fn = (async (input: unknown) => {
    const scope = currentRequest()
    if (scope === undefined)
      throw new Error(`prunelle: ${fn.name || 'a server action'} was called outside a request; call it from a route, load(), middleware or another action, or with app.submit in a test.`)
    return scope.actions.invoke(fn, input, scope.ctx)
  }) as unknown as ServerAction<unknown, unknown> & { url: string }

  Object.defineProperties(fn, {
    // The registry names it after its export.
    name: { value: '', configurable: true },
    __pruAction: { value: true, enumerable: false },
    schema: { value: schema, enumerable: false },
    flashFields: { value: options?.flashFields, enumerable: false },
    rateLimit: { value: effectiveRateLimit, enumerable: false },
    protect: { value: options?.protect, enumerable: false },
    handler: { value: handler, enumerable: false },
    url: { value: '', writable: true, enumerable: true },
    toString: {
      value() {
        return fn.url
      },
      enumerable: false,
    },
  })

  return fn
}

export function isServerAction(value: unknown): value is ServerAction<unknown, unknown> {
  return typeof value === 'function' && (value as { __pruAction?: boolean }).__pruAction === true
}

async function parseActionBody(boundedReq: Request): Promise<unknown> {
  const contentType = (boundedReq.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('application/json'))
    return boundedReq.json()

  if (contentType.includes('multipart/form-data') || contentType.includes('application/x-www-form-urlencoded')) {
    // A Map then fromEntries makes every name an own property, `constructor` and `__proto__` included.
    const fields = new Map<string, FormDataEntryValue | FormDataEntryValue[]>()
    for (const [key, val] of (await boundedReq.formData()).entries()) {
      const prev = fields.get(key)
      if (prev === undefined) {
        fields.set(key, val)
      }
      else if (Array.isArray(prev)) {
        prev.push(val)
      }
      else {
        fields.set(key, [prev, val])
      }
    }
    return Object.fromEntries(fields)
  }

  return undefined
}

function isJsonBody(request: Request): boolean {
  return (request.headers.get('content-type') ?? '').toLowerCase().includes('application/json')
}

// The page a form came from, when its origin is one this server trusts: where a no-JS submit goes back to.
function trustedReferer(request: Request, trustedOrigins: ReadonlySet<string> | undefined, trustProxy: TrustProxy, requestUrl?: URL): URL | undefined {
  const referer = request.headers.get('referer')
  if (!referer)
    return undefined
  let refUrl: URL
  try {
    refUrl = new URL(referer)
  }
  catch {
    return undefined
  }
  if (refUrl.protocol !== 'http:' && refUrl.protocol !== 'https:')
    return undefined
  return isTrustedOrigin(refUrl.origin, request, trustedOrigins, trustProxy, requestUrl) ? refUrl : undefined
}

function topLevelKey(issue: StandardSchemaIssue): string | undefined {
  const seg = issue.path?.length === 1 ? issue.path[0] : undefined
  const key = typeof seg === 'object' && seg !== null ? seg.key : seg
  return typeof key === 'string' ? key : undefined
}

function setField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

const ARRAY_WORD_RE = /\barray\b/i
const MISSING_WORD_RE = /\b(?:required|missing|undefined)\b/i
const NON_ARRAY_TYPE_RE = /\b(?:string|number|boolean|object|file|date|bigint|symbol)\b/i

function looksLikeFormArrayMismatch(issue: StandardSchemaIssue, body: Record<string, unknown>, key: string): boolean {
  const meta = issue as { code?: unknown, expected?: unknown, type?: unknown }
  if (typeof meta.expected === 'string')
    return ARRAY_WORD_RE.test(meta.expected)
  if (typeof meta.type === 'string') {
    if (meta.type.toLowerCase() === 'array')
      return true
    if (NON_ARRAY_TYPE_RE.test(meta.type))
      return false
  }
  if (typeof meta.code === 'string' && meta.code !== 'invalid_type')
    return false
  if (ARRAY_WORD_RE.test(issue.message))
    return true
  // An unchecked checkbox group is omitted from FormData; generic "Required"/"missing" messages without a non-array type may be expecting [].
  return !Object.hasOwn(body, key) && MISSING_WORD_RE.test(issue.message) && !NON_ARRAY_TYPE_RE.test(issue.message)
}

// A form sends one checked box as a single value and none as nothing, so a field the schema wants as an array fails. Each failing top-level field whose issue looks like a missing/non-array type mismatch is retried as an array, and the array is kept only where it clears that field's issue.
async function retryWithFormArrays(schema: StandardSchemaV1, body: Record<string, unknown>, failed: ValidationFailure): Promise<ValidationResult<unknown>> {
  const retried = { ...body }
  const wrapped: string[] = []
  for (const issue of failed.issues) {
    const key = topLevelKey(issue)
    if (key === undefined || Array.isArray(retried[key]) || wrapped.includes(key))
      continue
    if (!looksLikeFormArrayMismatch(issue, body, key))
      continue
    setField(retried, key, Object.hasOwn(body, key) ? [body[key]] : [])
    wrapped.push(key)
  }
  if (wrapped.length === 0)
    return failed
  const second = await validateSchema(schema, retried)
  if (second.ok)
    return second
  const stillFailing = new Set(second.issues.map(topLevelKey))
  const kept = wrapped.filter(key => !stillFailing.has(key))
  if (kept.length === 0)
    return failed
  for (const key of wrapped) {
    if (kept.includes(key))
      continue
    if (Object.hasOwn(body, key))
      setField(retried, key, body[key])
    else
      delete retried[key]
  }
  return kept.length === wrapped.length ? second : validateSchema(schema, retried)
}

function encodedFlashSize(flash: ActionErrorFlash): number {
  return Buffer.byteLength(encodeURIComponent(JSON.stringify(flash)), 'utf8')
}

function buildActionErrorFlash(
  actionUrl: string,
  error: string,
  fieldErrors: Record<string, string> | undefined,
  rawBody: unknown,
  flashFields?: readonly string[],
): string {
  const trimmedError = error.length > 256 ? error.slice(0, 256) : error
  const base: ActionErrorFlash = {
    action: actionUrl,
    error: trimmedError,
  }
  if (fieldErrors !== undefined) {
    const safeErrors: Record<string, string> = Object.create(null)
    base.fieldErrors = safeErrors
    for (const [k, msg] of Object.entries(fieldErrors)) {
      const trimmed = msg.length > 256 ? msg.slice(0, 256) : msg
      safeErrors[k] = trimmed
      if (encodedFlashSize(base) > MAX_FLASH_COOKIE_BYTES) {
        delete safeErrors[k]
        break
      }
    }
  }

  const allowSet = flashFields !== undefined ? new Set(flashFields) : undefined
  const values: Record<string, string> = Object.create(null)
  if (rawBody !== null && typeof rawBody === 'object') {
    for (const [k, v] of Object.entries(rawBody as Record<string, unknown>)) {
      if (typeof v !== 'string' || v.length > MAX_FLASH_FIELD_CHARS)
        continue
      if (allowSet !== undefined) {
        if (!allowSet.has(k))
          continue
      }
      else if (isSensitiveField(k)) {
        continue
      }
      values[k] = v
      const candidate: ActionErrorFlash = { ...base, values }
      if (encodedFlashSize(candidate) > MAX_FLASH_COOKIE_BYTES) {
        delete values[k]
        break
      }
    }
  }

  const finalFlash: ActionErrorFlash = {
    ...base,
    ...(Object.keys(values).length > 0 ? { values } : {}),
  }
  return JSON.stringify(finalFlash)
}

/** Programmatic action invocation with Standard Schema validation (used by `ServerPluginAPI.invokeAction` inside middleware chains). */
export async function invokeActionCore<I, O>(
  act: ServerAction<I, O>,
  input: I,
  ctx: ActionContext,
): Promise<ActionResult<O>> {
  let validated: unknown = input
  if (act.schema !== undefined) {
    const checked = await validateSchema(act.schema, input)
    if (!checked.ok) {
      return {
        ok: false,
        status: 400,
        error: 'Validation failed',
        fieldErrors: checked.fieldErrors,
        issues: checked.issues,
      }
    }
    validated = checked.value
  }

  const result = await act.handler(validated as never, ctx)
  if (result instanceof Response) {
    if (result.status >= 300 && result.status < 400)
      return { ok: true, data: result as unknown as O }
    const ok = result.status >= 200 && result.status < 300
    const ct = (result.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('application/json')) {
      try {
        const body = await result.clone().json() as Record<string, unknown>
        if (typeof body === 'object' && body !== null && 'ok' in body)
          return body as unknown as ActionResult<O>
        return ok
          ? { ok: true, data: body as O }
          : {
              ok: false,
              status: result.status,
              error: typeof body.error === 'string' ? body.error : result.statusText,
              ...(body.fieldErrors !== undefined ? { fieldErrors: body.fieldErrors as Record<string, string> } : {}),
            }
      }
      catch {}
    }
    return ok
      ? { ok: true, data: undefined as O }
      : { ok: false, status: result.status, error: (await result.clone().text().catch(() => '')) || result.statusText }
  }
  return { ok: true, data: result as O }
}

export async function executeAction(
  act: ServerAction<unknown, unknown>,
  request: Request,
  ctx: ActionContext,
  trustedOrigins?: ReadonlySet<string>,
  trustProxy: TrustProxy = false,
  limiter?: RateLimiter,
): Promise<Response> {
  const json = wantsJson(request)
  const flashAndRedirect = (error: string, fieldErrors: Record<string, string> | undefined, rawBody: unknown): Response | undefined => {
    const back = json ? undefined : trustedReferer(request, trustedOrigins, trustProxy, ctx.url)
    if (back === undefined)
      return undefined
    ctx.cookies.set(ACTION_ERROR_COOKIE, buildActionErrorFlash(act.url, error, fieldErrors, rawBody, act.flashFields), {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 60,
      category: 'essential',
    })
    return new Response(null, { status: 303, headers: { location: back.href } })
  }

  // Enforce rate limit before parsing bodies or running schema/protection checks so invalid floods cannot bypass throttling.
  const retryAfter = limiter !== undefined && act.rateLimit !== undefined ? hitFor(limiter, act.rateLimit, ctx) : 0
  if (retryAfter > 0) {
    const redirected = flashAndRedirect('Too many requests', undefined, undefined)
    if (redirected === undefined)
      return tooManyRequests(retryAfter)
    redirected.headers.set('retry-after', String(retryAfter))
    return redirected
  }

  let rawBody: unknown
  let input: unknown
  const wantsBody = act.schema !== undefined || needsProtectBody(act.protect)
  if (wantsBody) {
    try {
      rawBody = await parseActionBody(request)
    }
    catch {
      return Response.json({ ok: false, status: 400, error: 'Invalid request body' }, { status: 400 })
    }
  }

  const protectedBody = verifyActionProtection(act.protect, rawBody, Date.now(), act.url)
  const cleanBody = protectedBody.cleanedBody
  if (!protectedBody.ok) {
    const redirected = flashAndRedirect(protectedBody.error, undefined, cleanBody)
    if (redirected !== undefined)
      return redirected
    return Response.json({ ok: false, status: 400, error: protectedBody.error }, { status: 400 })
  }

  if (act.schema !== undefined) {
    let checked = await validateSchema(act.schema, cleanBody)
    if (!checked.ok && !isJsonBody(request) && cleanBody !== null && typeof cleanBody === 'object' && !Array.isArray(cleanBody))
      checked = await retryWithFormArrays(act.schema, cleanBody as Record<string, unknown>, checked)
    if (!checked.ok) {
      // Zero-JS progressive HTML <form> submit: flash fieldErrors + safe submitted values (<4KB) and redirect 303 back to trusted Referer
      const redirected = flashAndRedirect('Validation failed', checked.fieldErrors, cleanBody)
      if (redirected !== undefined)
        return redirected
      return Response.json(
        { ok: false, status: 400, error: 'Validation failed', fieldErrors: checked.fieldErrors, issues: checked.issues },
        { status: 400 },
      )
    }
    input = checked.value
  }

  // Track exact Response instances produced by `ctx.deny()` so zero-JS form submits flash & 303-redirect while custom Responses (redirects, downloads, custom JSON) pass through untouched.
  let deniedResponses: Map<Response, { message: string, fieldErrors?: Record<string, string> | undefined }> | undefined
  const actionCtx: ActionContext = Object.create(ctx, {
    deny: {
      value: (status: number, message: string, fieldErrors?: Record<string, string>) => {
        const res = ctx.deny(status, message, fieldErrors)
        ;(deniedResponses ??= new Map()).set(res, { message, fieldErrors })
        return res
      },
      enumerable: true,
    },
  })

  const result = await act.handler(input as never, actionCtx)
  if (result instanceof Response) {
    const denied = deniedResponses?.get(result)
    if (denied !== undefined) {
      const redirected = flashAndRedirect(denied.message, denied.fieldErrors, cleanBody)
      if (redirected !== undefined)
        return redirected
    }
    return result
  }

  const back = json ? undefined : trustedReferer(request, trustedOrigins, trustProxy, ctx.url)
  if (back !== undefined)
    return new Response(null, { status: 303, headers: { location: back.href } })

  return Response.json({ ok: true, data: result }, { status: 200 })
}
