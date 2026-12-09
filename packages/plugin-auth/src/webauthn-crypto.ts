// Pure TypeScript + Web Crypto WebAuthn L2 primitives: minimal CBOR decoder,
// authenticatorData parser, COSE-to-JWK converter (ES256, RS256, EdDSA), and DER ECDSA verification.

import { fromBase64Url, sha256Bytes, toBase64Url } from './crypto'

const MAX_CBOR_DEPTH = 16
const UTF8_DECODER = new TextDecoder()
// WebAuthn L2 caps a credential ID at 1023 bytes; a 2048-bit RSA modulus is 256.
const MAX_CREDENTIAL_ID_BYTES = 1023
const MIN_RSA_MODULUS_BYTES = 256
// NIST P-256 (secp256r1) curve parameters: y^2 = x^3 - 3x + b (mod p).
// Only ES256 (P-256, COSE alg -7 / crv 1) is supported for EC keys; P-384 and P-521 are not accepted.
const P256_P = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFFn
const P256_B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604Bn
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n
  for (let i = 0; i < bytes.length; i++)
    value = (value << 8n) | BigInt(bytes[i]!)
  return value
}

// Validates P-256 curve membership in JS so off-curve points never reach BoringSSL's EC import path (#523).
function isOnP256Curve(xBytes: Uint8Array, yBytes: Uint8Array): boolean {
  if (xBytes.length !== 32 || yBytes.length !== 32)
    return false
  const x = bytesToBigInt(xBytes)
  const y = bytesToBigInt(yBytes)
  if (x >= P256_P || y >= P256_P)
    return false
  const lhs = (y * y) % P256_P
  const rhs = ((((x * x) % P256_P) * x - 3n * x + P256_B) % P256_P + P256_P) % P256_P
  return lhs === rhs
}

function assertValidP256Jwk(jwk: JsonWebKey): void {
  if (
    jwk.kty !== 'EC'
    || jwk.crv !== 'P-256'
    || typeof jwk.x !== 'string'
    || typeof jwk.y !== 'string'
    || !BASE64URL_RE.test(jwk.x)
    || !BASE64URL_RE.test(jwk.y)
    || !isOnP256Curve(fromBase64Url(jwk.x), fromBase64Url(jwk.y))
  ) {
    throw new Error('prunelle: ES256 passkey public key is not a valid P-256 curve point')
  }
}

export const COSE_ALG_ES256 = -7
export const COSE_ALG_RS256 = -257
export const COSE_ALG_EDDSA = -8

interface CborDecodeResult {
  value: unknown
  nextOffset: number
}

function readCborUint(bytes: Uint8Array, offset: number, ai: number): { value: number, nextOffset: number } {
  if (ai < 24)
    return { value: ai, nextOffset: offset }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (ai === 24) {
    if (offset + 1 > bytes.length)
      throw new Error('prunelle: truncated CBOR uint8')
    return { value: bytes[offset]!, nextOffset: offset + 1 }
  }
  if (ai === 25) {
    if (offset + 2 > bytes.length)
      throw new Error('prunelle: truncated CBOR uint16')
    return { value: view.getUint16(offset, false), nextOffset: offset + 2 }
  }
  if (ai === 26) {
    if (offset + 4 > bytes.length)
      throw new Error('prunelle: truncated CBOR uint32')
    return { value: view.getUint32(offset, false), nextOffset: offset + 4 }
  }
  if (ai === 27) {
    if (offset + 8 > bytes.length)
      throw new Error('prunelle: truncated CBOR uint64')
    const big = view.getBigUint64(offset, false)
    if (big > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error('prunelle: CBOR integer exceeds safe range')
    return { value: Number(big), nextOffset: offset + 8 }
  }
  throw new Error(`prunelle: unsupported CBOR additional info ${ai}`)
}

function decodeCborSimple(bytes: Uint8Array, offset: number, ai: number): CborDecodeResult {
  if (ai === 20)
    return { value: false, nextOffset: offset }
  if (ai === 21)
    return { value: true, nextOffset: offset }
  if (ai === 22)
    return { value: null, nextOffset: offset }
  if (ai === 23)
    return { value: undefined, nextOffset: offset }
  if (ai === 25 && offset + 2 <= bytes.length)
    return { value: 0, nextOffset: offset + 2 }
  if (ai === 26 && offset + 4 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { value: view.getFloat32(offset, false), nextOffset: offset + 4 }
  }
  if (ai === 27 && offset + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { value: view.getFloat64(offset, false), nextOffset: offset + 8 }
  }
  throw new Error(`prunelle: unsupported CBOR simple value ${ai}`)
}

export function decodeCbor(bytes: Uint8Array, offset = 0, depth = 0): CborDecodeResult {
  if (depth > MAX_CBOR_DEPTH)
    throw new Error('prunelle: CBOR nesting limit exceeded')
  if (offset >= bytes.length)
    throw new Error('prunelle: unexpected end of CBOR data')

  const initial = bytes[offset]!
  const major = initial >>> 5
  const ai = initial & 0x1F
  let pos = offset + 1

  if (major === 7)
    return decodeCborSimple(bytes, pos, ai)

  const arg = readCborUint(bytes, pos, ai)
  pos = arg.nextOffset

  if (major === 0)
    return { value: arg.value, nextOffset: pos }
  if (major === 1)
    return { value: -1 - arg.value, nextOffset: pos }
  if (major === 2) {
    if (pos + arg.value > bytes.length)
      throw new Error('prunelle: truncated CBOR byte string')
    return { value: bytes.slice(pos, pos + arg.value), nextOffset: pos + arg.value }
  }
  if (major === 3) {
    if (pos + arg.value > bytes.length)
      throw new Error('prunelle: truncated CBOR text string')
    return { value: UTF8_DECODER.decode(bytes.subarray(pos, pos + arg.value)), nextOffset: pos + arg.value }
  }
  if (major === 4) {
    const arr: unknown[] = []
    for (let i = 0; i < arg.value; i++) {
      const item = decodeCbor(bytes, pos, depth + 1)
      arr.push(item.value)
      pos = item.nextOffset
    }
    return { value: arr, nextOffset: pos }
  }
  if (major === 5) {
    const map = new Map<unknown, unknown>()
    for (let i = 0; i < arg.value; i++) {
      const k = decodeCbor(bytes, pos, depth + 1)
      if (map.has(k.value))
        throw new Error('prunelle: duplicate CBOR map key')
      const v = decodeCbor(bytes, k.nextOffset, depth + 1)
      map.set(k.value, v.value)
      pos = v.nextOffset
    }
    return { value: map, nextOffset: pos }
  }
  if (major === 6)
    return decodeCbor(bytes, pos, depth + 1)
  throw new Error(`prunelle: unsupported CBOR major type ${major}`)
}

/** Decodes one CBOR item that must span all of `bytes`, so nothing can ride after it unsigned or unparsed. */
export function decodeCborExact(bytes: Uint8Array): unknown {
  const decoded = decodeCbor(bytes)
  if (decoded.nextOffset !== bytes.length)
    throw new Error('prunelle: trailing bytes after CBOR data')
  return decoded.value
}

export interface ParsedAuthData {
  rpIdHash: Uint8Array
  flags: number
  up: boolean
  uv: boolean
  at: boolean
  signCount: number
  aaguid?: string | undefined
  credentialId?: Uint8Array | undefined
  cosePublicKey?: Map<unknown, unknown> | undefined
}

function formatAaguid(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function parseAuthenticatorData(authData: Uint8Array): ParsedAuthData {
  if (authData.length < 37)
    throw new Error('prunelle: authenticatorData too short')
  const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength)
  const rpIdHash = authData.slice(0, 32)
  const flags = authData[32]!
  const up = (flags & 0x01) !== 0
  const uv = (flags & 0x04) !== 0
  const at = (flags & 0x40) !== 0
  const signCount = view.getUint32(33, false)

  if (!at) {
    expectAuthDataEnd(authData, flags, 37)
    return { rpIdHash, flags, up, uv, at, signCount }
  }

  if (authData.length < 55)
    throw new Error('prunelle: attested credential data truncated')
  const aaguid = formatAaguid(authData.subarray(37, 53))
  const credIdLen = view.getUint16(53, false)
  if (credIdLen === 0 || credIdLen > MAX_CREDENTIAL_ID_BYTES || 55 + credIdLen >= authData.length)
    throw new Error('prunelle: invalid credential ID length')
  const credentialId = authData.slice(55, 55 + credIdLen)
  const decoded = decodeCbor(authData, 55 + credIdLen)
  if (!(decoded.value instanceof Map))
    throw new Error('prunelle: COSE public key must be a CBOR map')
  expectAuthDataEnd(authData, flags, decoded.nextOffset)

  return { rpIdHash, flags, up, uv, at, signCount, aaguid, credentialId, cosePublicKey: decoded.value }
}

// Only an extensions map, announced by the ED flag, may follow the fixed part and the credential.
function expectAuthDataEnd(authData: Uint8Array, flags: number, offset: number): void {
  let end = offset
  if ((flags & 0x80) !== 0) {
    const extensions = decodeCbor(authData, offset)
    if (!(extensions.value instanceof Map))
      throw new Error('prunelle: authenticatorData extensions must be a CBOR map')
    end = extensions.nextOffset
  }
  if (end !== authData.length)
    throw new Error('prunelle: trailing bytes after authenticatorData')
}

export function coseKeyToJwk(cose: Map<unknown, unknown>): { algorithm: number, jwk: JsonWebKey } {
  const kty = cose.get(1)
  const alg = cose.get(3)

  if (kty === 2 && alg === COSE_ALG_ES256) {
    const crv = cose.get(-1)
    const x = cose.get(-2)
    const y = cose.get(-3)
    if (crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array) || !isOnP256Curve(x, y))
      throw new Error('prunelle: invalid ES256 COSE public key')
    return {
      algorithm: COSE_ALG_ES256,
      jwk: { kty: 'EC', crv: 'P-256', x: toBase64Url(x), y: toBase64Url(y), ext: true },
    }
  }

  if (kty === 3 && alg === COSE_ALG_RS256) {
    const n = cose.get(-1)
    const e = cose.get(-2)
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array) || n.length === 0 || e.length === 0)
      throw new Error('prunelle: invalid RS256 COSE public key')
    const firstSignificant = n.findIndex(byte => byte !== 0)
    if (firstSignificant === -1 || n.length - firstSignificant < MIN_RSA_MODULUS_BYTES)
      throw new Error('prunelle: RS256 passkey key is shorter than 2048 bits')
    return {
      algorithm: COSE_ALG_RS256,
      jwk: { kty: 'RSA', n: toBase64Url(n), e: toBase64Url(e), ext: true },
    }
  }

  if (kty === 1 && alg === COSE_ALG_EDDSA) {
    const crv = cose.get(-1)
    const x = cose.get(-2)
    if (crv !== 6 || !(x instanceof Uint8Array) || x.length !== 32)
      throw new Error('prunelle: invalid EdDSA COSE public key')
    return {
      algorithm: COSE_ALG_EDDSA,
      jwk: { kty: 'OKP', crv: 'Ed25519', x: toBase64Url(x), ext: true },
    }
  }

  throw new Error(`prunelle: unsupported COSE key algorithm (${String(alg)})`)
}

function readDerLength(der: Uint8Array, offset: number): { length: number, nextOffset: number } {
  if (offset >= der.length)
    throw new Error('prunelle: truncated DER length')
  const first = der[offset]!
  if (first < 0x80)
    return { length: first, nextOffset: offset + 1 }
  const count = first & 0x7F
  if (count === 0 || count > 2 || offset + 1 + count > der.length)
    throw new Error('prunelle: unsupported DER length')
  if (der[offset + 1] === 0x00)
    throw new Error('prunelle: non-minimal DER length')
  let length = 0
  for (let i = 0; i < count; i++)
    length = (length << 8) | der[offset + 1 + i]!
  if (length < 0x80)
    throw new Error('prunelle: non-minimal DER length')
  return { length, nextOffset: offset + 1 + count }
}

function readDerInteger(der: Uint8Array, offset: number, coordSize: number): { value: Uint8Array, nextOffset: number } {
  if (offset >= der.length || der[offset] !== 0x02)
    throw new Error('prunelle: expected DER integer tag')
  const { length, nextOffset } = readDerLength(der, offset + 1)
  if (length === 0 || nextOffset + length > der.length)
    throw new Error('prunelle: truncated DER integer')
  let slice = der.subarray(nextOffset, nextOffset + length)
  if ((slice[0]! & 0x80) !== 0)
    throw new Error('prunelle: DER integer must not be negative')
  if (slice[0] === 0x00) {
    if (slice.length === 1)
      throw new Error('prunelle: DER integer must be positive')
    if ((slice[1]! & 0x80) === 0)
      throw new Error('prunelle: non-minimal DER integer')
    slice = slice.subarray(1)
  }
  if (slice.length > coordSize)
    throw new Error('prunelle: DER integer exceeds coordinate size')
  const out = new Uint8Array(coordSize)
  out.set(slice, coordSize - slice.length)
  return { value: out, nextOffset: nextOffset + length }
}

export function derToRawEcdsa(der: Uint8Array, coordSize = 32): Uint8Array {
  if (der.length < 8 || der[0] !== 0x30)
    throw new Error('prunelle: invalid DER ECDSA signature')
  const seq = readDerLength(der, 1)
  if (seq.nextOffset + seq.length !== der.length)
    throw new Error('prunelle: DER ECDSA sequence length mismatch')
  const r = readDerInteger(der, seq.nextOffset, coordSize)
  const s = readDerInteger(der, r.nextOffset, coordSize)
  if (s.nextOffset !== der.length)
    throw new Error('prunelle: trailing bytes in DER ECDSA signature')
  const raw = new Uint8Array(coordSize * 2)
  raw.set(r.value, 0)
  raw.set(s.value, coordSize)
  return raw
}

export async function verifyWebAuthnSignature(
  publicKeyJwkJson: string,
  algorithm: number,
  signature: Uint8Array,
  authenticatorData: Uint8Array,
  clientDataJsonBytes: Uint8Array,
): Promise<boolean> {
  const key = await importPasskeyKey(JSON.parse(publicKeyJwkJson) as JsonWebKey, algorithm)
  const clientHash = sha256Bytes(clientDataJsonBytes)
  const signedData = new Uint8Array(authenticatorData.length + clientHash.length)
  signedData.set(authenticatorData, 0)
  signedData.set(clientHash, authenticatorData.length)

  if (algorithm === COSE_ALG_ES256)
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, new Uint8Array(derToRawEcdsa(signature, 32)), new Uint8Array(signedData))
  if (algorithm === COSE_ALG_RS256)
    return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, new Uint8Array(signature), new Uint8Array(signedData))
  return crypto.subtle.verify({ name: 'Ed25519' }, key, new Uint8Array(signature), new Uint8Array(signedData))
}

/** Validates and imports a passkey's public key for verifying, rejecting off-curve P-256 points in JS before calling Web Crypto so BoringSSL's error queue stays clean. */
export async function importPasskeyKey(jwk: JsonWebKey, algorithm: number): Promise<CryptoKey> {
  if (algorithm === COSE_ALG_ES256) {
    assertValidP256Jwk(jwk)
    return await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  }
  if (algorithm === COSE_ALG_RS256)
    return await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
  if (algorithm === COSE_ALG_EDDSA)
    return await crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['verify'])
  throw new Error(`prunelle: unsupported passkey algorithm ${algorithm}`)
}
