// Built-in spam & abuse protection for public server actions: honeypot field + HMAC-signed render timestamp.

import type { ActionContext } from './action'
import type { RateLimit } from './rate-limit'
import { getAppContext } from '../plugins/context'
import { appSecret, deriveKey, safeEqual } from './app-secret'
import { nodeEnv } from './env'
import { assertRateLimit } from './rate-limit'

export const DEFAULT_HONEYPOT_FIELD = '_pru_hp'
export const FORM_TIMESTAMP_FIELD = '_pru_ts'
/** A signed timestamp older than this is refused: a form left open longer is rendered again. */
export const MAX_FORM_AGE_MS = 2 * 60 * 60 * 1000
/** What every refusal says, whichever check failed, so a bot learns nothing about which one it tripped. */
const REJECTED = 'Submission rejected'

export interface ActionProtectOptions {
  /** Sliding-window rate limit for submissions to this action. */
  rateLimit?: RateLimit<ActionContext> | undefined
  /** Hidden trap input name (`true` uses `_pru_hp`, or pass a custom field name). Non-empty values are rejected. */
  honeypot?: boolean | string | undefined
  /** Minimum elapsed milliseconds between SSR render and submit; enforced with an HMAC-signed `_pru_ts` token. */
  minTime?: number | undefined
}

const DIGITS_RE = /^\d+$/
const TIMESTAMP_PURPOSE = 'form-timestamp'

// At definition, so a deploy that signs with a per-process key says so at start, not on the first submit.
function warnEphemeralSecret(): void {
  if (nodeEnv() === 'production' && appSecret().ephemeral)
    console.warn('prunelle: protect.minTime is signing form timestamps with a key made at this start because PRUNELLE_FORM_SECRET and AUTH_SECRET are unset, so a restart or a second instance refuses every form already rendered: set PRUNELLE_FORM_SECRET to 32 random bytes or more.')
}

function timestampSignature(payload: string): string {
  return new Bun.CryptoHasher('sha256', deriveKey(TIMESTAMP_PURPOSE)).update(payload).digest('hex')
}

function timestampPayload(ts: string, actionUrl: string): string {
  return actionUrl !== '' ? `${ts}\0${actionUrl}` : ts
}

function escapeAttrValue(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Returns the configured honeypot field name, or `undefined` when honeypot is disabled. */
export function honeypotFieldName(protect: ActionProtectOptions | undefined): string | undefined {
  if (protect?.honeypot === true)
    return DEFAULT_HONEYPOT_FIELD
  if (typeof protect?.honeypot === 'string') {
    const trimmed = protect.honeypot.trim()
    return trimmed !== '' ? trimmed : undefined
  }
  return undefined
}

/** Whether `protect` requires reading the request body (honeypot or minTime). */
export function needsProtectBody(protect: ActionProtectOptions | undefined): boolean {
  return honeypotFieldName(protect) !== undefined || protect?.minTime !== undefined
}

/** Validates `ActionProtectOptions` eagerly when `action()` is defined. */
export function assertActionProtect(protect: ActionProtectOptions): void {
  if (protect.rateLimit !== undefined)
    assertRateLimit(protect.rateLimit, 'an action')
  if (protect.minTime !== undefined && (!Number.isFinite(protect.minTime) || protect.minTime < 0))
    throw new Error(`prunelle: protect.minTime of an action is ${String(protect.minTime)}; give a non-negative number of milliseconds.`)
  if (typeof protect.honeypot === 'string' && protect.honeypot.trim() === '')
    throw new Error('prunelle: protect.honeypot of an action must be a non-empty field name.')
  // parseFormData nests `a.b` and `a[]`, so the field a bot fills would never be found under its own name.
  if (typeof protect.honeypot === 'string' && /[.[\]]/.test(protect.honeypot))
    throw new Error(`prunelle: protect.honeypot "${protect.honeypot.trim()}" holds a "." or a "[", which the form parser nests, so the trap would never trip: name it with letters, digits, "-" or "_", such as "website_url".`)
  if (protect.minTime !== undefined)
    warnEphemeralSecret()
}

/** Creates an HMAC-SHA256 signed timestamp token (`<timestampMs>.<signatureHex>`), optionally bound to `actionUrl`. */
export function signFormTimestamp(timestampMs = Date.now(), actionUrl = ''): string {
  const ts = String(Math.trunc(timestampMs))
  const sig = timestampSignature(timestampPayload(ts, actionUrl))
  return `${ts}.${sig}`
}

/** Verifies an HMAC-signed `_pru_ts` token against `minTimeMs`, the two-hour expiry window, and optional `actionUrl`. */
export function verifyFormTimestamp(
  token: unknown,
  minTimeMs: number,
  now = Date.now(),
  actionUrl = '',
): { ok: true } | { ok: false, reason: string } {
  if (typeof token !== 'string')
    return { ok: false, reason: 'Missing form timestamp' }
  const dot = token.indexOf('.')
  if (dot <= 0 || dot === token.length - 1)
    return { ok: false, reason: 'Invalid form timestamp' }
  const tsStr = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  if (!DIGITS_RE.test(tsStr))
    return { ok: false, reason: 'Invalid form timestamp' }
  const expected = timestampSignature(timestampPayload(tsStr, actionUrl))
  if (!safeEqual(sig, expected))
    return { ok: false, reason: 'Invalid form timestamp' }
  const ts = Number(tsStr)
  if (!Number.isFinite(ts))
    return { ok: false, reason: 'Invalid form timestamp' }
  const elapsed = now - ts
  if (elapsed < minTimeMs)
    return { ok: false, reason: 'Form submitted too quickly' }
  if (elapsed > MAX_FORM_AGE_MS)
    return { ok: false, reason: 'Form submission expired' }
  return { ok: true }
}

function isNonEmptyFieldValue(value: unknown): boolean {
  if (Array.isArray(value))
    return value.some(v => v !== '' && v != null)
  return value !== '' && value != null
}

/** Returns a shallow copy of `rawBody` with internal Prunelle protection fields removed. */
export function stripProtectFields(protect: ActionProtectOptions | undefined, rawBody: unknown): unknown {
  if (protect === undefined || rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody))
    return rawBody
  const hpField = honeypotFieldName(protect)
  const hasMinTime = protect.minTime !== undefined
  if (hpField === undefined && !hasMinTime)
    return rawBody
  const obj = rawBody as Record<string, unknown>
  const dropHp = hpField !== undefined && Object.hasOwn(obj, hpField)
  const dropTs = hasMinTime && Object.hasOwn(obj, FORM_TIMESTAMP_FIELD)
  if (!dropHp && !dropTs)
    return rawBody
  const entries: [string, unknown][] = []
  for (const [k, v] of Object.entries(obj)) {
    if ((dropHp && k === hpField) || (dropTs && k === FORM_TIMESTAMP_FIELD))
      continue
    entries.push([k, v])
  }
  return Object.fromEntries(entries)
}

const warnedNoTimestamp = new Set<string>()

// Once per action and process, in dev only: in production a submit without the token is a bot's, and only a developer can act on why.
function warnNoTimestamp(actionUrl: string): void {
  if (warnedNoTimestamp.has(actionUrl) || getAppContext()?.dev !== true)
    return
  warnedNoTimestamp.add(actionUrl)
  console.warn(`prunelle: the action at ${actionUrl} refused a submit with no signed ${FORM_TIMESTAMP_FIELD} timestamp, which protect.minTime requires: prunelle signs one only into a <form action={...}> rendered on the server, so a form an island renders in the browser (after a click, say) has none; render the form in the page's first render and hide it until needed, or drop minTime and rely on the honeypot and rateLimit.`)
}

/** Verifies honeypot and signed timestamp protections and returns the body with internal fields stripped. */
export function verifyActionProtection(
  protect: ActionProtectOptions | undefined,
  rawBody: unknown,
  now = Date.now(),
  actionUrl = '',
): { ok: true, cleanedBody: unknown } | { ok: false, error: string, cleanedBody: unknown } {
  if (protect === undefined)
    return { ok: true, cleanedBody: rawBody }
  const hpField = honeypotFieldName(protect)
  const minTime = protect.minTime
  if (hpField === undefined && minTime === undefined)
    return { ok: true, cleanedBody: rawBody }

  const cleanedBody = stripProtectFields(protect, rawBody)
  const obj = rawBody !== null && typeof rawBody === 'object' && !Array.isArray(rawBody)
    ? rawBody as Record<string, unknown>
    : undefined

  if (hpField !== undefined && obj !== undefined && Object.hasOwn(obj, hpField)) {
    if (isNonEmptyFieldValue(obj[hpField]))
      return { ok: false, error: REJECTED, cleanedBody }
  }

  if (minTime !== undefined) {
    const rawTs = obj !== undefined && Object.hasOwn(obj, FORM_TIMESTAMP_FIELD) ? obj[FORM_TIMESTAMP_FIELD] : undefined
    const token = Array.isArray(rawTs) ? rawTs[0] : rawTs
    const tsResult = verifyFormTimestamp(token, minTime, now, actionUrl)
    if (!tsResult.ok) {
      if (token === undefined)
        warnNoTimestamp(actionUrl)
      return { ok: false, error: REJECTED, cleanedBody }
    }
  }

  return { ok: true, cleanedBody }
}

/** Renders the SSR hidden protection inputs (visually hidden honeypot + signed timestamp) for `<form action={fn}>`. */
export function renderProtectFields(protect: ActionProtectOptions | undefined, actionUrl = ''): string {
  if (protect === undefined)
    return ''
  let html = ''
  const hp = honeypotFieldName(protect)
  if (hp !== undefined)
    html += `<input type="text" name="${escapeAttrValue(hp)}" value="" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden">`
  if (protect.minTime !== undefined)
    html += `<input type="hidden" name="${FORM_TIMESTAMP_FIELD}" value="${signFormTimestamp(undefined, actionUrl)}">`
  return html
}
