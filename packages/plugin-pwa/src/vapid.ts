// RFC 8292 VAPID key generation and ES256 JWT signing using Web Crypto (zero npm dependencies).

import type { VapidConfig, VapidKeyPair } from './types'

const B64URL_RE = /^[A-Za-z0-9_-]+$/
const DEFAULT_VAPID_EXP_SECONDS = 12 * 60 * 60
const MAX_VAPID_EXP_SECONDS = 24 * 60 * 60
const VAPID_JWT_HEADER_B64 = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))

/** Encodes raw bytes as URL-safe base64 without `=` padding. */
export function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url')
}

/** Decodes URL-safe (or standard) base64 without padding into a fresh `Uint8Array<ArrayBuffer>`. */
export function base64UrlDecode(input: string): Uint8Array<ArrayBuffer> {
  const trimmed = input.trim().replace(/=+$/, '')
  if (trimmed === '' || trimmed.length % 4 === 1)
    throw new Error('prunelle: @prunellejs/pwa invalid base64url encoding')
  const normalized = trimmed.replace(/\+/g, '-').replace(/\//g, '_')
  if (!B64URL_RE.test(normalized))
    throw new Error('prunelle: @prunellejs/pwa invalid base64url characters')
  const buf = Buffer.from(normalized, 'base64url')
  const out = new Uint8Array(buf.byteLength)
  out.set(buf)
  return out
}

function padLeft32(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.byteLength === 32) {
    const out = new Uint8Array(32)
    out.set(bytes)
    return out
  }
  if (bytes.byteLength > 32)
    throw new Error(`prunelle: @prunellejs/pwa invalid P-256 private scalar length (${bytes.byteLength} bytes, expected 32)`)
  const out = new Uint8Array(32)
  out.set(bytes, 32 - bytes.byteLength)
  return out
}

/** Validates an uncompressed 65-byte P-256 public key and returns its decoded bytes. */
export function decodeP256PublicKey(encoded: string, label: string): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = base64UrlDecode(encoded)
  }
  catch (error) {
    throw new Error(`prunelle: @prunellejs/pwa invalid ${label} key (must be URL-safe base64)`, { cause: error })
  }
  if (bytes.byteLength !== 65 || bytes[0] !== 0x04)
    throw new Error(`prunelle: @prunellejs/pwa invalid ${label} key (expected 65-byte uncompressed P-256 public key starting with 0x04)`)
  return bytes
}

/** Validates a 32-byte P-256 private scalar and returns its decoded bytes. */
export function decodeP256PrivateKey(encoded: string): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = base64UrlDecode(encoded)
  }
  catch (error) {
    throw new Error('prunelle: @prunellejs/pwa invalid VAPID privateKey (must be URL-safe base64)', { cause: error })
  }
  if (bytes.byteLength !== 32)
    throw new Error(`prunelle: @prunellejs/pwa invalid VAPID privateKey (${bytes.byteLength} bytes, expected 32-byte P-256 private scalar)`)
  return bytes
}

/** Generates a fresh P-256 VAPID key pair (`publicKey`: 65 bytes raw, `privateKey`: 32 bytes scalar `d`, both URL-safe base64). */
export async function generateVapidKeys(): Promise<VapidKeyPair> {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey))
  const jwkPriv = await crypto.subtle.exportKey('jwk', keyPair.privateKey)
  if (typeof jwkPriv.d !== 'string')
    throw new Error('prunelle: @prunellejs/pwa failed to export generated VAPID private key')
  const rawPriv = padLeft32(base64UrlDecode(jwkPriv.d))
  return {
    publicKey: base64UrlEncode(rawPub),
    privateKey: base64UrlEncode(rawPriv),
  }
}

export interface ResolvedVapidConfig {
  readonly publicKey: string
  readonly privateKey: string
  readonly subject: string
}

/** Validates RFC 8292 VAPID subject (`mailto:` or `https:` URI). */
export function validateVapidSubject(subject: string): string {
  const trimmed = subject.trim()
  if (trimmed === '')
    throw new Error('prunelle: @prunellejs/pwa VAPID subject is required: set `push.subject` or `VAPID_SUBJECT` (e.g. `mailto:admin@example.com` or `https://example.com`)')
  if (trimmed.startsWith('mailto:')) {
    if (!trimmed.includes('@') || trimmed.length <= 8)
      throw new Error(`prunelle: @prunellejs/pwa invalid VAPID subject "${trimmed}": use a valid mailto: address or https:// URL`)
    return trimmed
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch (error) {
    throw new Error(`prunelle: @prunellejs/pwa invalid VAPID subject "${trimmed}": use a mailto: address or https:// URL`, { cause: error })
  }
  if (parsed.protocol !== 'https:')
    throw new Error(`prunelle: @prunellejs/pwa invalid VAPID subject "${trimmed}": subject URL must use https: or mailto:`)
  return trimmed
}

/** Resolves complete VAPID credentials from call overrides, plugin options, and environment variables. */
export function resolveVapidConfig(
  pluginConfig?: VapidConfig,
  callOverride?: VapidConfig,
): ResolvedVapidConfig {
  const publicKey = (callOverride?.publicKey ?? pluginConfig?.publicKey ?? process.env.VAPID_PUBLIC_KEY ?? '').trim()
  const privateKey = (callOverride?.privateKey ?? pluginConfig?.privateKey ?? process.env.VAPID_PRIVATE_KEY ?? '').trim()
  const subject = (callOverride?.subject ?? pluginConfig?.subject ?? process.env.VAPID_SUBJECT ?? '').trim()

  if (publicKey === '' || privateKey === '') {
    throw new Error(
      'prunelle: @prunellejs/pwa VAPID keys are not configured: run `prunelle pwa-vapid` and set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT (or pass them in `pwa({ push })`)',
    )
  }
  decodeP256PublicKey(publicKey, 'VAPID publicKey')
  decodeP256PrivateKey(privateKey)
  return {
    publicKey,
    privateKey,
    subject: validateVapidSubject(subject),
  }
}

export interface VapidHeaderResult {
  readonly authorization: string
  readonly token: string
  readonly publicKey: string
}

/** Signs an RFC 8292 VAPID ES256 JWT and formats the `Authorization: vapid t=..., k=...` header value. */
export async function createVapidAuthorizationHeader(params: {
  audience: string
  vapid: ResolvedVapidConfig
  expirationSeconds?: number | undefined
  nowMs?: number | undefined
}): Promise<VapidHeaderResult> {
  const pubBytes = decodeP256PublicKey(params.vapid.publicKey, 'VAPID publicKey')
  const privBytes = decodeP256PrivateKey(params.vapid.privateKey)

  const x = base64UrlEncode(pubBytes.subarray(1, 33))
  const y = base64UrlEncode(pubBytes.subarray(33, 65))
  const d = base64UrlEncode(privBytes)

  const signingKey = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x, y, d, ext: false },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )

  const expSpan = Math.min(
    Math.max(1, Math.floor(params.expirationSeconds ?? DEFAULT_VAPID_EXP_SECONDS)),
    MAX_VAPID_EXP_SECONDS,
  )
  const exp = Math.floor((params.nowMs ?? Date.now()) / 1000) + expSpan
  const payload = {
    aud: params.audience,
    exp,
    sub: params.vapid.subject,
  }
  const payloadB64 = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)))
  const signingInput = `${VAPID_JWT_HEADER_B64}.${payloadB64}`
  const signingBytes = new TextEncoder().encode(signingInput)

  // Web Crypto ECDSA produces IEEE P1363 raw 64-byte (r || s) directly, matching JWS ES256 (RFC 7515).
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, signingBytes),
  )
  const token = `${signingInput}.${base64UrlEncode(sig)}`
  return {
    authorization: `vapid t=${token}, k=${params.vapid.publicKey}`,
    token,
    publicKey: params.vapid.publicKey,
  }
}
