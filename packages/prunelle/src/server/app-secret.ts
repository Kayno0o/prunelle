// The app's signing secret, and one key per purpose derived from it with HKDF so a token made for one use never verifies for another.

import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto'

const EPHEMERAL_SECRET_KEY = Symbol.for('pru.form.secret')
const keyCache = new Map<string, Buffer>()

/** The configured secret (`PRUNELLE_FORM_SECRET`, then `AUTH_SECRET`), or one random per process that dies with it. */
export function appSecret(): { secret: string, ephemeral: boolean } {
  const configured = process.env.PRUNELLE_FORM_SECRET || process.env.AUTH_SECRET
  if (configured)
    return { secret: configured, ephemeral: false }
  const g = globalThis as Record<symbol, string | undefined>
  let secret = g[EPHEMERAL_SECRET_KEY]
  if (secret === undefined) {
    secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
    g[EPHEMERAL_SECRET_KEY] = secret
  }
  return { secret, ephemeral: true }
}

/** A 32-byte key for `purpose` (`"form-timestamp"`, `"action-flash"`), HKDF-SHA256 of the app secret with the purpose as `info`. */
export function deriveKey(purpose: string): Buffer {
  const { secret } = appSecret()
  const id = `${purpose}\0${secret}`
  let key = keyCache.get(id)
  if (key === undefined) {
    key = Buffer.from(hkdfSync('sha256', secret, 'prunelle', purpose, 32))
    if (keyCache.size > 16)
      keyCache.clear()
    keyCache.set(id, key)
  }
  return key
}

/** `<signature>.<payload>`: the payload as is, behind the HMAC-SHA256 (base64url) of it under the key for `purpose`. */
export function signPayload(purpose: string, payload: string): string {
  return `${createHmac('sha256', deriveKey(purpose)).update(payload).digest('base64url')}.${payload}`
}

/** The payload of a `signPayload` value, or undefined when it is not one or its signature does not match. */
export function verifyPayload(purpose: string, signed: string): string | undefined {
  const dot = signed.indexOf('.')
  if (dot <= 0)
    return undefined
  const payload = signed.slice(dot + 1)
  const expected = createHmac('sha256', deriveKey(purpose)).update(payload).digest()
  const given = Buffer.from(signed.slice(0, dot), 'base64url')
  return given.length === expected.length && timingSafeEqual(given, expected) ? payload : undefined
}
