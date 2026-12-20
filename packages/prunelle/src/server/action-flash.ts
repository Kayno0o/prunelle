// The error flash a progressive form leaves behind: a signed 60 s cookie holding the error, the field errors and the values to put back in the form.

import type { ActionContext, ActionErrorFlash, ServerAction } from './action'
import { signPayload, verifyPayload } from './app-secret'
import { extractFormSchema, isRecord } from './form-schema'

export const ACTION_ERROR_COOKIE = '__pru_action_err'
export const ACTION_ERROR_MAX_AGE = 60

const FLASH_PURPOSE = 'action-flash'
const MAX_FLASH_COOKIE_BYTES = 3500
const MAX_FLASH_FIELD_CHARS = 512
// Substrings that are unambiguously sensitive even inside compound identifiers.
const SENSITIVE_SUBSTRING_RE = /password|passwd|passphrase|passcode|motdepasse|secret|token|jeton|credit|debit|card|carte|iban|routing|account|compte|bank|banque|bancaire|securite|vitale|passeport|passport|fiscal|impot|crypto|sante|medical|health|biometr|credential|private|session|bearer|csrf|xsrf|naissance/i
// Short acronyms/words matched only on token boundaries (after camelCase/punctuation/accent normalization) to avoid false positives like `subscribe`, `article`, `souvenir`, or `description`.
const SENSITIVE_TOKEN_RE = /\b(?:mot de passe|mdp|pwd|pw|pswd|psw|pass|pin|cvv|cvc|csc|ccv|rib|bic|sepa|cb|nir|secu|insee|cni|siret|siren|permis|ssn|sin|nin|tin|pan|otp|totp|mfa|2fa|auth|key|cle|code|tax|jwt)\b/i
// In these pairs `code` names an address or locale field, not a secret: `postalCode`, `zip_code`, `countryCode`, `code_postal`, `codePays`.
const PLAIN_CODE_RE = /\b(?:postal|post|zip|country|pays|lang|language|locale|currency|region|area|dial) code\b|\bcode (?:postal|pays|region|langue)\b/gi

function isSensitiveField(name: string): boolean {
  const normalized = name
    .normalize('NFD')
    .replace(/[\u0300-\u036F]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
  return SENSITIVE_SUBSTRING_RE.test(normalized) || SENSITIVE_TOKEN_RE.test(normalized.replace(PLAIN_CODE_RE, ' '))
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

/** Hydrates `ctx.locals.actionError` from `__pru_action_err` without clearing the cookie yet; returns true when the cookie was present. A cookie whose signature does not match is ignored. */
export function hydrateActionErrorFlash(ctx: Pick<ActionContext, 'cookies' | 'locals'>): boolean {
  const rawFlash = ctx.cookies.get(ACTION_ERROR_COOKIE)
  if (rawFlash === undefined)
    return false
  const payload = verifyPayload(FLASH_PURPOSE, rawFlash)
  if (payload === undefined)
    return true
  let json: unknown
  try {
    json = JSON.parse(payload)
  }
  catch {
    return true
  }
  const parsed = parseActionErrorFlash(json)
  if (parsed !== undefined)
    ctx.locals.actionError = parsed
  return true
}

// A property the schema marks as a secret (`format: "password"`, `writeOnly`).
function isSecretProperty(jsonSchema: Record<string, unknown>, name: string): boolean {
  const props = jsonSchema.properties
  const prop = isRecord(props) ? props[name] : undefined
  return isRecord(prop) && (prop.format === 'password' || prop.writeOnly === true)
}

const derivedFields = new WeakMap<object, ReadonlySet<string>>()

/**
 * The form fields an error may put back in the form: the action's `flashFields` when it lists them, else the fields its schema declares, minus anything that reads as a secret.
 * A schema that cannot describe itself as JSON declares none, so such an action lists `flashFields` to get its form refilled.
 */
export function flashAllowlist(act: Pick<ServerAction<unknown, unknown>, 'schema' | 'flashFields'>): ReadonlySet<string> {
  if (act.flashFields !== undefined)
    return new Set(act.flashFields)
  if (act.schema === undefined)
    return new Set()
  let names = derivedFields.get(act.schema)
  if (names === undefined) {
    const extracted = extractFormSchema(act.schema)
    names = extracted.ok
      ? new Set([...extracted.fields.keys()].filter(name => !isSensitiveField(name) && !isSecretProperty(extracted.jsonSchema, name)))
      : new Set()
    derivedFields.set(act.schema, names)
  }
  return names
}

function encodedFlashSize(flash: ActionErrorFlash): number {
  return Buffer.byteLength(encodeURIComponent(JSON.stringify(flash)), 'utf8')
}

/** The value of the flash cookie: the signed JSON of the error, its field errors, and the allowed fields of the body that fit under 3.5 KB. */
export function buildActionErrorFlash(
  actionUrl: string,
  error: string,
  fieldErrors: Record<string, string> | undefined,
  rawBody: unknown,
  allowed: ReadonlySet<string>,
): string {
  const trimmedError = error.length > 256 ? error.slice(0, 256) : error
  let safeErrors: Record<string, string> | undefined
  if (fieldErrors !== undefined) {
    const errorEntries: [string, string][] = []
    for (const [k, msg] of Object.entries(fieldErrors)) {
      const trimmed = msg.length > 256 ? msg.slice(0, 256) : msg
      errorEntries.push([k, trimmed])
      const candidateErrors = Object.fromEntries(errorEntries)
      if (encodedFlashSize({ action: actionUrl, error: trimmedError, fieldErrors: candidateErrors }) > MAX_FLASH_COOKIE_BYTES) {
        errorEntries.pop()
        break
      }
      safeErrors = candidateErrors
    }
    safeErrors ??= {}
  }

  const base: ActionErrorFlash = safeErrors !== undefined
    ? { action: actionUrl, error: trimmedError, fieldErrors: safeErrors }
    : { action: actionUrl, error: trimmedError }

  let values: Record<string, string> | undefined
  if (rawBody !== null && typeof rawBody === 'object') {
    const valueEntries: [string, string][] = []
    for (const [k, v] of Object.entries(rawBody as Record<string, unknown>)) {
      if (typeof v !== 'string' || v.length > MAX_FLASH_FIELD_CHARS || !allowed.has(k))
        continue
      valueEntries.push([k, v])
      const candidateValues = Object.fromEntries(valueEntries)
      const candidate: ActionErrorFlash = { ...base, values: candidateValues }
      if (encodedFlashSize(candidate) > MAX_FLASH_COOKIE_BYTES) {
        valueEntries.pop()
        break
      }
      values = candidateValues
    }
  }

  const finalFlash: ActionErrorFlash = values !== undefined
    ? { ...base, values }
    : base
  return signPayload(FLASH_PURPOSE, JSON.stringify(finalFlash))
}
