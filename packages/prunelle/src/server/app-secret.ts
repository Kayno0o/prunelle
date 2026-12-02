// The app's signing secret, and one key per purpose derived from it with HKDF so a token made for one use never verifies for another.
// HMAC goes through Bun.CryptoHasher, never `node:crypto`, which would add 2 MB to the server's RSS.

import { workerOf, WORKERS_SECRET_ENV } from './workers'

const EPHEMERAL_SECRET_KEY = Symbol.for('pru.form.secret')
const keyCache = new Map<string, Buffer>()

export const hmac = (key: string | Buffer, data: string | Buffer): Buffer => new Bun.CryptoHasher('sha256', key).update(data).digest()

/** A random secret that dies with this start: the process's, or the one a `prunelle start --workers` gives all its workers. A plugin derives its own ephemeral keys from it with `deriveKey`, so the workers agree on them. */
export function startSecret(): string {
  const g = globalThis as Record<symbol, string | undefined>
  // Read in a worker only: a value left in the shell of a lone process would make its secret fixed and known.
  let secret = g[EPHEMERAL_SECRET_KEY] ?? (workerOf() === undefined ? undefined : process.env[WORKERS_SECRET_ENV])
  if (secret === undefined) {
    secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
    g[EPHEMERAL_SECRET_KEY] = secret
  }
  return secret
}

/** The configured secret (`PRUNELLE_FORM_SECRET`, then `AUTH_SECRET`), or `startSecret()`. */
export function appSecret(): { secret: string, ephemeral: boolean } {
  const configured = process.env.PRUNELLE_FORM_SECRET || process.env.AUTH_SECRET
  return configured ? { secret: configured, ephemeral: false } : { secret: startSecret(), ephemeral: true }
}

/** A 32-byte key for `purpose` (`"form-timestamp"`, `"action-flash"`), HKDF-SHA256 (RFC 5869) of the app secret (or of `secret`, for a plugin with a secret of its own) with `"prunelle"` as salt and the purpose as `info`. */
export function deriveKey(purpose: string, secret: string = appSecret().secret): Buffer {
  const id = `${purpose}\0${secret}`
  let key = keyCache.get(id)
  if (key === undefined) {
    // One SHA-256 block is the 32 bytes asked for, so the expand step is its first round alone.
    key = hmac(hmac('prunelle', secret), Buffer.concat([Buffer.from(purpose), Buffer.of(1)]))
    if (keyCache.size > 16)
      keyCache.clear()
    keyCache.set(id, key)
  }
  return key
}

/**
 * Compares two secrets (tokens, MACs, OAuth states) in constant time: both are hashed first, so neither their content nor their length shows in the timing.
 * The digests are XORed byte by byte rather than passed to `node:crypto`.
 */
export function safeEqual(a: string, b: string): boolean {
  const x = new Bun.CryptoHasher('sha256').update(a).digest()
  const y = new Bun.CryptoHasher('sha256').update(b).digest()
  let diff = 0
  for (let i = 0; i < x.length; i++)
    diff |= x[i]! ^ y[i]!
  return diff === 0
}

/** `<signature>.<payload>`: the payload as is, behind the HMAC-SHA256 (base64url) of it under the key for `purpose`, derived from the app secret or from `secret`. */
export function signPayload(purpose: string, payload: string, secret?: string): string {
  return `${hmac(deriveKey(purpose, secret), payload).toString('base64url')}.${payload}`
}

/** The payload of a `signPayload` value made for `purpose` (and `secret`), or undefined when it is not one or its signature does not match. */
export function verifyPayload(purpose: string, signed: string, secret?: string): string | undefined {
  const dot = signed.indexOf('.')
  if (dot <= 0)
    return undefined
  const payload = signed.slice(dot + 1)
  return safeEqual(signed.slice(0, dot), hmac(deriveKey(purpose, secret), payload).toString('base64url')) ? payload : undefined
}
