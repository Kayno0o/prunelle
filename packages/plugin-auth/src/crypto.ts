// Zero-dependency Bun-native crypto helpers for @prunellejs/auth.
// Uses crypto.getRandomValues, Bun.CryptoHasher (SHA-256 / HMAC-SHA256), and Bun.password (Argon2id).

import { safeEqual } from 'prunelle/server'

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

const HKDF_SALT = new TextEncoder().encode('prunelle-auth-v1')
const TOTP_KEY_INFO = new TextEncoder().encode('totp-secret-aes-256-gcm')

async function deriveAesKey(masterSecret: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(masterSecret),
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
    new TextEncoder().encode(plaintext),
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
  return new TextDecoder().decode(plain)
}

export function pkceChallenge(verifier: string): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(verifier)
  return hasher.digest().toString('base64url')
}


/** What a signed auth cookie is for: its MAC covers it, so a cookie of one kind never verifies as another. */
export type SignedPurpose = 'oauth' | '2fa' | 'webauthn'

function payloadMac(secret: string, purpose: SignedPurpose, encoded: string): string {
  return new Bun.CryptoHasher('sha256', secret).update(`${purpose}.${encoded}`).digest().toString('base64url')
}

export function signPayload(secret: string, purpose: SignedPurpose, payload: unknown): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${encoded}.${payloadMac(secret, purpose, encoded)}`
}

export function verifyPayload<T>(secret: string, purpose: SignedPurpose, token: string): T | undefined {
  const dot = token.indexOf('.')
  if (dot <= 0)
    return undefined
  const encoded = token.slice(0, dot)
  const providedMac = token.slice(dot + 1)
  const expectedMac = payloadMac(secret, purpose, encoded)
  if (!safeEqual(providedMac, expectedMac))
    return undefined
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T
  }
  catch {
    return undefined
  }
}

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 19456, timeCost: 2 })
}

// Lazily computed dummy Argon2id hash so unknown-email sign-in spends the same CPU time as a real check.
let dummyHashPromise: Promise<string> | undefined
function getDummyHash(): Promise<string> {
  return (dummyHashPromise ??= hashPassword('prunelle-auth-dummy-timing-shield'))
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
