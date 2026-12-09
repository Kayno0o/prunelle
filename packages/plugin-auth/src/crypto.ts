// Zero-dependency Bun-native crypto helpers for @prunellejs/auth.
// Uses crypto.getRandomValues, Bun.CryptoHasher (SHA-256 / HMAC-SHA256), and Bun.password (Argon2id).

import { nodeEnv, signPayload, verifyPayload } from 'prunelle/server'

export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

export function fromBase64Url(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64url'))
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return toBase64Url(bytes)
}

export function sha256Hex(value: string): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(value)
  return hasher.digest('hex')
}

export function sha256Bytes(value: string | Uint8Array): Uint8Array {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(value)
  return new Uint8Array(hasher.digest())
}

const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()
const HKDF_SALT = UTF8_ENCODER.encode('prunelle-auth-v1')
const TOTP_KEY_INFO = UTF8_ENCODER.encode('totp-secret-aes-256-gcm')

async function deriveAesKey(masterSecret: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    UTF8_ENCODER.encode(masterSecret),
    'HKDF',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: TOTP_KEY_INFO },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function encryptSecret(masterSecret: string, plaintext: string): Promise<string> {
  const key = await deriveAesKey(masterSecret)
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    UTF8_ENCODER.encode(plaintext),
  )
  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(ct))}`
}

export async function decryptSecret(masterSecret: string, encoded: string): Promise<string> {
  const parts = encoded.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1' || !parts[1] || !parts[2])
    throw new Error('prunelle: invalid encrypted secret format')
  const key = await deriveAesKey(masterSecret)
  const iv = fromBase64Url(parts[1])
  const ct = fromBase64Url(parts[2])
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(iv) },
    key,
    new Uint8Array(ct),
  )
  return UTF8_DECODER.decode(plain)
}

export function pkceChallenge(verifier: string): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(verifier)
  return hasher.digest().toString('base64url')
}


/** What a signed auth cookie is for: its MAC covers it, so a cookie of one kind never verifies as another. */
export type SignedPurpose = 'oauth' | '2fa' | 'webauthn'

/** `payload` as base64url JSON, signed by prunelle's `signPayload` under the auth secret for `purpose`, so it fits a cookie. */
export function signJson(secret: string, purpose: SignedPurpose, payload: unknown): string {
  return signPayload(`auth-${purpose}`, Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'), secret)
}

/** The value a `signJson` token for `purpose` carries, or undefined when its signature does not match. */
export function verifyJson<T>(secret: string, purpose: SignedPurpose, token: string): T | undefined {
  const encoded = verifyPayload(`auth-${purpose}`, token, secret)
  if (encoded === undefined)
    return undefined
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T
  }
  catch {
    return undefined
  }
}

const PROD_ARGON2 = { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 } as const
// Real Argon2id verification without paying the production KDF cost on every test sign-up/sign-in.
const TEST_ARGON2 = { algorithm: 'argon2id', memoryCost: 1024, timeCost: 1 } as const
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

/** The weak parameters need NODE_ENV=test and a test file as the entry (`bun test`): NODE_ENV alone is not enough, since a deployed server started with it by mistake would write weak hashes. */
export function argon2Params(env: string | undefined = nodeEnv(), main: string = Bun.main): typeof PROD_ARGON2 | typeof TEST_ARGON2 {
  return env === 'test' && TEST_FILE_RE.test(main) ? TEST_ARGON2 : PROD_ARGON2
}

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, argon2Params())
}

const ARGON2_PARAMS_RE = /^\$argon2id\$v=\d+\$m=(\d+),t=(\d+),/

/** Whether `storedHash` is Argon2id and weaker than what `hashPassword` makes now: less memory or fewer passes, and not more of the other. Another algorithm is left alone, as the column may be shared with another system. */
export function passwordNeedsRehash(storedHash: string, current: { memoryCost: number, timeCost: number } = argon2Params()): boolean {
  const found = ARGON2_PARAMS_RE.exec(storedHash)
  if (found === null)
    return false
  const memory = Number(found[1])
  const passes = Number(found[2])
  return (memory < current.memoryCost || passes < current.timeCost) && memory <= current.memoryCost && passes <= current.timeCost
}

// Lazily computed dummy Argon2id hashes (one per parameter set) so unknown-email sign-in spends the same CPU time as a real check.
const dummyHashes = new Map<number, Promise<string>>()
function getDummyHash(): Promise<string> {
  const cost = argon2Params().memoryCost
  let dummy = dummyHashes.get(cost)
  if (dummy === undefined) {
    dummy = hashPassword('prunelle-auth-dummy-timing-shield')
    dummyHashes.set(cost, dummy)
  }
  return dummy
}

export async function verifyPassword(password: string, storedHash: string | undefined): Promise<boolean> {
  if (!storedHash) {
    await Bun.password.verify(password, await getDummyHash())
    return false
  }
  try {
    return await Bun.password.verify(password, storedHash)
  }
  catch {
    return false
  }
}
