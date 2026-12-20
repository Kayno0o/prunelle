// Unified server actions: works as both progressive <form action={fn} method="post"> and typed island RPC.

import type { ActionProtectOptions } from './action-protect'
import type { Cookies } from './cookies'
import type { RequestContext } from './http'
import type { PrunelleLocals } from './public'
import type { RateLimit, RateLimiter } from './rate-limit'
import type { RouteSecurity } from './route-contract'
import type { TrustProxy } from './security'
import type { InferInput, InferOutput, StandardSchemaIssue, StandardSchemaV1, ValidationFailure, ValidationResult } from './standard-schema'
import { ACTION_ERROR_COOKIE, ACTION_ERROR_MAX_AGE, buildActionErrorFlash, flashAllowlist } from './action-flash'
import { assertActionProtect, needsProtectBody, verifyActionProtection } from './action-protect'
import { extractFormSchema } from './form-schema'
import { isExternalRedirect, wantsJson } from './http'
import { assertRateLimit, hitFor, tooManyRequests } from './rate-limit'
import { currentRequest } from './request-scope'
import { assertMaxBodySize, assertStandardSchemaOption, normalizeSecurity } from './route-contract'
import { isTrustedOrigin } from './security'
import { validateSchema } from './standard-schema'

export { ACTION_ERROR_COOKIE, hydrateActionErrorFlash } from './action-flash'
export type { ActionProtectOptions } from './action-protect'

declare module './public' {
  interface PrunelleLocals {
    actionError?: ActionErrorFlash | undefined
  }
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
  // The call from an island follows a target on another site only when the app said it chose it.
  if (isExternalRedirect(res))
    headers.set('x-pru-redirect-external', '1')
  return new Response(null, { status: 204, headers })
}

export interface ActionOptions {
  /** The form fields an error puts back in the form, in place of the fields the schema declares (minus anything that reads as a secret); a schema with no JSON Schema output declares none, so list them here. */
  flashFields?: readonly string[] | undefined
  /** How often one client may submit it: past `max` per `windowMs`, a call from script gets a 429 with `Retry-After` and a form comes back with the error. */
  rateLimit?: RateLimit<ActionContext> | undefined
  /** Public form spam & abuse protection: rate limit, hidden honeypot field, and minimum render-to-submit time. */
  protect?: ActionProtectOptions | undefined
  /** The largest body, in bytes, this action accepts, above or below the global `maxRequestBodySize`; a body past it gets a 413 before it is read whole. It never changes what any other route accepts. */
  maxBodySize?: number | undefined
  /** Standard Schema describing the action's return value (`data` inside `{ ok: true, data }`), for `api.surface()` and `@prunellejs/openapi`. */
  response?: StandardSchemaV1 | undefined
  /** Auth/security requirement metadata for `api.surface()` and `@prunellejs/openapi`. */
  security?: RouteSecurity | readonly RouteSecurity[] | undefined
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
  redirect: RequestContext['redirect']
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
  readonly maxBodySize: number | undefined
  readonly response: StandardSchemaV1 | undefined
  readonly security: readonly RouteSecurity[] | undefined
  readonly handler: (input: never, ctx: ActionContext) => Output | Response | Promise<Output | Response>
  toString(): string
}

export { actionHash } from './action-hash'

const actionNames = new WeakMap<object, string>()

export function setActionName(act: object, name: string): void {
  actionNames.set(act, name)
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
  if (options?.maxBodySize !== undefined)
    assertMaxBodySize(options.maxBodySize, 'an action\'s')
  const responseSchema = options?.response === undefined ? undefined : assertStandardSchemaOption(options.response, 'an action\'s response')
  const security = normalizeSecurity(options?.security, 'an action\'s')
  const effectiveRateLimit = options?.protect?.rateLimit ?? options?.rateLimit
  if (effectiveRateLimit !== undefined && options?.protect?.rateLimit === undefined)
    assertRateLimit(effectiveRateLimit, 'an action')

  const fn = (async (input: unknown) => {
    const scope = currentRequest()
    if (scope === undefined)
      throw new Error(`prunelle: ${actionNames.get(fn) || 'a server action'} was called outside a request; call it from a route, load(), middleware or another action, or with app.submit in a test.`)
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
    maxBodySize: { value: options?.maxBodySize, enumerable: false },
    response: { value: responseSchema, enumerable: false },
    security: { value: security, enumerable: false },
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

const UNSAFE_NESTED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_NESTED_DEPTH = 10

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Blob)
}

/** A form field whose name both holds a value and nests dotted fields (`a` and `a.b`): the body has no shape that keeps both. */
export class FormFieldConflict extends Error {
  constructor(readonly field: string) {
    super(`form field "${field}" conflicts with another field`)
  }
}

function appendFormValue(target: Map<string, unknown>, key: string, value: FormDataEntryValue, forceArray: boolean, rawKey: string): void {
  if (!target.has(key)) {
    target.set(key, forceArray ? [value] : value)
    return
  }
  const prev = target.get(key)
  if (prev instanceof Map)
    throw new FormFieldConflict(rawKey)
  if (Array.isArray(prev))
    prev.push(value)
  else
    target.set(key, [prev, value])
}

function mapToRecord(map: Map<string, unknown>): Record<string, unknown> {
  const entries: [string, unknown][] = []
  for (const [k, v] of map)
    entries.push([k, v instanceof Map ? mapToRecord(v) : v])
  return Object.fromEntries(entries)
}

/** Parses `FormData` into a plain record, mapping trailing `[]` names to arrays and dotted names (`a.b`, `a.b.c`) to nested objects safely; throws `FormFieldConflict` when a name both holds a value and nests others. */
export function parseFormData(formData: FormData): Record<string, unknown> {
  const out = new Map<string, unknown>()
  for (const [rawKey, val] of formData.entries()) {
    const forceArray = rawKey.length > 2 && rawKey.endsWith('[]')
    const key = forceArray ? rawKey.slice(0, -2) : rawKey
    if (!key.includes('.')) {
      appendFormValue(out, key, val, forceArray, rawKey)
      continue
    }
    const parts = key.split('.')
    if (parts.some(p => UNSAFE_NESTED_KEYS.has(p)))
      continue
    if (parts.length > MAX_NESTED_DEPTH || parts.some(p => p.length === 0)) {
      appendFormValue(out, key, val, forceArray, rawKey)
      continue
    }
    let cur = out
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!
      if (!cur.has(seg)) {
        const next = new Map<string, unknown>()
        cur.set(seg, next)
        cur = next
        continue
      }
      const held = cur.get(seg)
      if (!(held instanceof Map))
        throw new FormFieldConflict(rawKey)
      cur = held
    }
    appendFormValue(cur, parts[parts.length - 1]!, val, forceArray, rawKey)
  }
  return mapToRecord(out)
}

async function parseActionBody(boundedReq: Request): Promise<unknown> {
  const contentType = (boundedReq.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('application/json'))
    return boundedReq.json()

  if (contentType.includes('multipart/form-data') || contentType.includes('application/x-www-form-urlencoded'))
    return parseFormData(await boundedReq.formData())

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

function issuePathSegments(issue: StandardSchemaIssue): string[] | undefined {
  if (!issue.path || issue.path.length === 0 || issue.path.length > MAX_NESTED_DEPTH)
    return undefined
  const out: string[] = []
  for (const seg of issue.path) {
    const key = typeof seg === 'object' && seg !== null ? seg.key : seg
    if (typeof key !== 'string' || key.length === 0 || (issue.path.length > 1 && UNSAFE_NESTED_KEYS.has(key)))
      return undefined
    out.push(key)
  }
  return out
}

function getAtPath(obj: Record<string, unknown>, path: readonly string[]): { has: boolean, value: unknown } {
  let cur: unknown = obj
  for (let i = 0; i < path.length - 1; i++) {
    if (!isPlainRecord(cur) || !Object.hasOwn(cur, path[i]!))
      return { has: false, value: undefined }
    cur = cur[path[i]!]
  }
  const leaf = path[path.length - 1]!
  if (!isPlainRecord(cur) || !Object.hasOwn(cur, leaf))
    return { has: false, value: undefined }
  return { has: true, value: cur[leaf] }
}

function withPathUpdate(obj: Record<string, unknown>, path: readonly string[], depth: number, value: unknown, remove: boolean): Record<string, unknown> | undefined {
  const seg = path[depth]!
  if (depth === path.length - 1) {
    const entries: [string, unknown][] = []
    let replaced = false
    for (const [k, v] of Object.entries(obj)) {
      if (k === seg) {
        replaced = true
        if (!remove)
          entries.push([k, value])
      }
      else {
        entries.push([k, v])
      }
    }
    if (!replaced && !remove)
      entries.push([seg, value])
    return Object.fromEntries(entries)
  }
  if (!Object.hasOwn(obj, seg) || !isPlainRecord(obj[seg]))
    return undefined
  const updatedChild = withPathUpdate(obj[seg], path, depth + 1, value, remove)
  if (updatedChild === undefined)
    return undefined
  const entries: [string, unknown][] = []
  for (const [k, v] of Object.entries(obj))
    entries.push([k, k === seg ? updatedChild : v])
  return Object.fromEntries(entries)
}

// Coerces known array fields declared in the schema's JSON Schema before validation so single-checked or unchecked checkbox groups work regardless of custom/localized error messages.
function coerceFormArraysFromSchema(schema: StandardSchemaV1, body: Record<string, unknown>): { body: Record<string, unknown>, hasJsonSchema: boolean } {
  const extracted = extractFormSchema(schema)
  if (!extracted.ok)
    return { body, hasJsonSchema: false }
  let out: Record<string, unknown> | undefined
  for (const [pathKey, constraint] of extracted.fields) {
    if (constraint.isArray !== true)
      continue
    const path = pathKey.split('.')
    if (path.length > MAX_NESTED_DEPTH || path.some(p => p.length === 0 || (path.length > 1 && UNSAFE_NESTED_KEYS.has(p))))
      continue
    const current = getAtPath(out ?? body, path)
    if (current.has) {
      if (Array.isArray(current.value))
        continue
      out = withPathUpdate(out ?? body, path, 0, [current.value], false) ?? out
    }
    else if (constraint.required === true) {
      out = withPathUpdate(out ?? body, path, 0, [], false) ?? out
    }
  }
  return { body: out ?? body, hasJsonSchema: true }
}

const ARRAY_WORD_RE = /\barray\b/i
const NON_ARRAY_TYPE_RE = /\b(?:string|number|boolean|object|file|date|bigint|symbol)\b/i

function looksLikeFormArrayMismatch(issue: StandardSchemaIssue): boolean {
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
  // A message in another language says nothing either way, so the field is tried as an array, which is kept only where it clears the issue.
  return !NON_ARRAY_TYPE_RE.test(issue.message)
}

// A form sends one checked box as a single value and none as nothing, so a field the schema wants as an array fails. Each failing field whose issue looks like a missing/non-array type mismatch is retried as an array, and the array is kept only where it clears that field's issue.
async function retryWithFormArrays(schema: StandardSchemaV1, body: Record<string, unknown>, failed: ValidationFailure): Promise<ValidationResult<unknown>> {
  let retried: Record<string, unknown> = body
  const wrapped = new Map<string, string[]>()
  for (const issue of failed.issues) {
    const path = issuePathSegments(issue)
    if (path === undefined)
      continue
    const pathKey = path.join('.')
    if (wrapped.has(pathKey))
      continue
    const current = getAtPath(retried, path)
    if (Array.isArray(current.value) || !looksLikeFormArrayMismatch(issue))
      continue
    const next = withPathUpdate(retried, path, 0, current.has ? [current.value] : [], false)
    if (next !== undefined) {
      retried = next
      wrapped.set(pathKey, path)
    }
  }
  if (wrapped.size === 0)
    return failed
  const second = await validateSchema(schema, retried)
  if (second.ok)
    return second
  const stillFailing = new Set(second.issues.map(i => issuePathSegments(i)?.join('.')))
  const kept = [...wrapped.keys()].filter(k => !stillFailing.has(k))
  if (kept.length === 0)
    return failed
  for (const [pathKey, path] of wrapped) {
    if (kept.includes(pathKey))
      continue
    const orig = getAtPath(body, path)
    retried = withPathUpdate(retried, path, 0, orig.value, !orig.has) ?? retried
  }
  return kept.length === wrapped.size ? second : validateSchema(schema, retried)
}

function collectFlashEntries(rawBody: unknown, prefix: string, entries: [string, string][], depth: number): void {
  if (!isPlainRecord(rawBody) || depth > MAX_NESTED_DEPTH)
    return
  for (const [k, v] of Object.entries(rawBody)) {
    const full = prefix === '' ? k : `${prefix}.${k}`
    if (typeof v === 'string')
      entries.push([full, v])
    else if (isPlainRecord(v))
      collectFlashEntries(v, full, entries, depth + 1)
  }
}

function flattenFlashBody(rawBody: unknown): unknown {
  if (!isPlainRecord(rawBody))
    return rawBody
  const entries: [string, string][] = []
  collectFlashEntries(rawBody, '', entries, 0)
  return Object.fromEntries(entries)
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
      // A body that is not JSON after all falls through to the status-only result below.
      const body = await result.clone().json().catch(() => undefined) as Record<string, unknown> | null | undefined
      if (body !== undefined) {
        if (typeof body === 'object' && body !== null && 'ok' in body)
          return body as unknown as ActionResult<O>
        if (ok)
          return { ok: true, data: body as O }
        if (body !== null) {
          return {
            ok: false,
            status: result.status,
            error: typeof body.error === 'string' ? body.error : result.statusText,
            ...(body.fieldErrors !== undefined ? { fieldErrors: body.fieldErrors as Record<string, string> } : {}),
          }
        }
      }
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
    ctx.cookies.set(ACTION_ERROR_COOKIE, buildActionErrorFlash(act.url, error, fieldErrors, flattenFlashBody(rawBody), flashAllowlist(act)), {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: ACTION_ERROR_MAX_AGE,
      category: 'essential',
    })
    return new Response(null, { status: 303, headers: { location: back.href } })
  }

  // Enforce rate limit before parsing bodies or running schema/protection checks so invalid floods cannot bypass throttling.
  const retryAfter = limiter !== undefined && act.rateLimit !== undefined ? await hitFor(limiter, act.rateLimit, ctx) : 0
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
    catch (error) {
      if (!(error instanceof FormFieldConflict))
        return Response.json({ ok: false, status: 400, error: 'Invalid request body' }, { status: 400 })
      const fieldErrors = { [error.field]: 'This field conflicts with another field of the form' }
      return flashAndRedirect('Invalid request body', fieldErrors, undefined)
        ?? Response.json({ ok: false, status: 400, error: 'Invalid request body', fieldErrors }, { status: 400 })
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
    const formBody = !isJsonBody(request) && isPlainRecord(cleanBody) ? cleanBody : undefined
    const coerced = formBody !== undefined ? coerceFormArraysFromSchema(act.schema, formBody) : undefined
    let checked = await validateSchema(act.schema, coerced !== undefined ? coerced.body : cleanBody)
    if (!checked.ok && formBody !== undefined && coerced !== undefined && !coerced.hasJsonSchema)
      checked = await retryWithFormArrays(act.schema, formBody, checked)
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
