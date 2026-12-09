// RFC 8291 Web Push message encryption (aes128gcm / RFC 8188), SSRF endpoint validation, and delivery.

import type {
  FetchLike,
  PushPayload,
  PushSendOptions,
  PushSendResult,
  PushSubscriptionData,
  PwaPushOptions,
} from './types'
import {
  base64UrlDecode,
  createVapidAuthorizationHeader,
  decodeP256PublicKey,
  resolveVapidConfig,
} from './vapid'

const DEFAULT_RECORD_SIZE = 4096
const DEFAULT_TTL_SECONDS = 86_400
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_PINNED_ADDRESSES = 4
const HEADER_SIZE = 86
const AES_GCM_TAG_BYTES = 16
// RFC 8030 §7.2 / RFC 8291 §4 cap the encrypted HTTP body at 4096 bytes (3993 bytes of single-record plaintext).
const MAX_WEB_PUSH_BODY_BYTES = 4096
const MAX_WEB_PUSH_PLAINTEXT_BYTES = MAX_WEB_PUSH_BODY_BYTES - HEADER_SIZE - AES_GCM_TAG_BYTES - 1
const MAX_TOPIC_LEN = 32
const TOPIC_RE = /^[A-Za-z0-9_-]+$/
const VALID_URGENCIES = new Set(['very-low', 'low', 'normal', 'high'])
const ENCODER = new TextEncoder()
const WEBPUSH_INFO_PREFIX = ENCODER.encode('WebPush: info\0')
const CEK_INFO = ENCODER.encode('Content-Encoding: aes128gcm\0')
const NONCE_INFO = ENCODER.encode('Content-Encoding: nonce\0')

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0
  for (const p of parts)
    total += p.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

function xorNonce(baseNonce: Uint8Array, seq: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12)
  out.set(baseNonce)
  // RFC 8188 Section 2.3: XOR 96-bit big-endian sequence number into the last 6 bytes (safe JS integer range).
  let rem = seq
  for (let i = 11; i >= 6 && rem > 0; i--) {
    out[i] = out[i]! ^ (rem & 0xFF)
    rem = Math.floor(rem / 256)
  }
  return out
}

async function deriveContentKeyAndNonce(
  ecdhSecret: Uint8Array<ArrayBuffer>,
  authSecret: Uint8Array<ArrayBuffer>,
  uaPublicBytes: Uint8Array<ArrayBuffer>,
  asPublicBytes: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
): Promise<{ cek: CryptoKey, nonce: Uint8Array<ArrayBuffer> }> {
  const ecdhKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits'])
  const keyInfo = concatBytes(WEBPUSH_INFO_PREFIX, uaPublicBytes, asPublicBytes)
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: authSecret, info: keyInfo },
      ecdhKey,
      256,
    ),
  )

  const ikmKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  const cekBits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: CEK_INFO },
      ikmKey,
      128,
    ),
  )
  const nonce = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: NONCE_INFO },
      ikmKey,
      96,
    ),
  )
  const cek = await crypto.subtle.importKey('raw', cekBits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
  return { cek, nonce }
}

export interface EncryptWebPushOptions {
  /** RFC 8188 record size in bytes (default: `4096`). */
  recordSize?: number | undefined
  /** Optional deterministic 16-byte salt (for RFC 8291 test vectors). */
  salt?: Uint8Array<ArrayBuffer> | undefined
  /** Optional deterministic ephemeral P-256 ECDH key pair (for RFC 8291 test vectors). */
  asKeyPair?: CryptoKeyPair | undefined
}

function assertWebPushPayloadLimit(plaintextBytes: number, rs: number): void {
  const maxChunkPlain = rs - AES_GCM_TAG_BYTES - 1
  const records = Math.max(1, Math.ceil(plaintextBytes / maxChunkPlain))
  const encryptedBytes = HEADER_SIZE + plaintextBytes + records * (AES_GCM_TAG_BYTES + 1)
  if (encryptedBytes > MAX_WEB_PUSH_BODY_BYTES) {
    throw new Error(
      `prunelle: @prunellejs/pwa Web Push payload is ${plaintextBytes} bytes (${encryptedBytes} bytes encrypted), exceeding the ${MAX_WEB_PUSH_PLAINTEXT_BYTES}-byte plaintext / ${MAX_WEB_PUSH_BODY_BYTES}-byte encrypted body limit (RFC 8030/8291)`,
    )
  }
}

/**
 * Encrypts a Web Push payload according to RFC 8291 (`aes128gcm`, RFC 8188 content coding).
 * Returns the complete HTTP request body (`salt || rs || idlen || keyid || ciphertext`).
 */
export async function encryptWebPushPayload(
  subscriptionKeys: { p256dh: string, auth: string },
  plaintext: string | Uint8Array,
  options?: EncryptWebPushOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublicBytes = decodeP256PublicKey(subscriptionKeys.p256dh, 'subscription p256dh')
  const authSecret = base64UrlDecode(subscriptionKeys.auth)
  if (authSecret.byteLength !== 16)
    throw new Error(`prunelle: @prunellejs/pwa invalid subscription auth secret (${authSecret.byteLength} bytes, expected 16)`)

  const rs = options?.recordSize ?? DEFAULT_RECORD_SIZE
  if (!Number.isInteger(rs) || rs < AES_GCM_TAG_BYTES + 2)
    throw new Error(`prunelle: @prunellejs/pwa invalid aes128gcm recordSize (${String(rs)})`)

  const rawPlaintext = typeof plaintext === 'string' ? ENCODER.encode(plaintext) : plaintext
  assertWebPushPayloadLimit(rawPlaintext.byteLength, rs)

  const asKeyPair = options?.asKeyPair ?? await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey))
  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  )
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, asKeyPair.privateKey, 256),
  )

  const salt = options?.salt ?? crypto.getRandomValues(new Uint8Array(16))
  if (salt.byteLength !== 16)
    throw new Error(`prunelle: @prunellejs/pwa invalid salt length (${salt.byteLength} bytes, expected 16)`)

  const { cek, nonce: baseNonce } = await deriveContentKeyAndNonce(ecdhSecret, authSecret, uaPublicBytes, asPublicBytes, salt)

  // RFC 8188 header: salt(16) || rs(4 BE) || idlen(1 = 65) || keyid(65) = 86 bytes
  const header = new Uint8Array(HEADER_SIZE)
  header.set(salt, 0)
  new DataView(header.buffer).setUint32(16, rs, false)
  header[20] = asPublicBytes.byteLength
  header.set(asPublicBytes, 21)

  const maxChunkPlain = rs - AES_GCM_TAG_BYTES - 1
  const chunks: Uint8Array[] = [header]

  let offset = 0
  let seq = 0
  do {
    const end = Math.min(offset + maxChunkPlain, rawPlaintext.byteLength)
    const isFinal = end >= rawPlaintext.byteLength
    const slice = rawPlaintext.subarray(offset, end)
    const padded = new Uint8Array(slice.byteLength + 1)
    padded.set(slice, 0)
    padded[slice.byteLength] = isFinal ? 0x02 : 0x01
    const iv = xorNonce(baseNonce, seq)
    const encrypted = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, cek, padded),
    )
    chunks.push(encrypted)
    offset = end
    seq++
  } while (offset < rawPlaintext.byteLength)

  return concatBytes(...chunks)
}

/**
 * Decrypts an RFC 8291 `aes128gcm` Web Push body using the subscriber's P-256 ECDH key pair and 16-byte `auth` secret.
 * Useful for round-trip verification and testing.
 */
export async function decryptWebPushPayload(
  encryptedBody: Uint8Array,
  uaKeyPair: CryptoKeyPair,
  authSecretEncoded: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (encryptedBody.byteLength < HEADER_SIZE + AES_GCM_TAG_BYTES + 1)
    throw new Error('prunelle: @prunellejs/pwa encrypted Web Push body is too short')

  const salt = new Uint8Array(16)
  salt.set(encryptedBody.subarray(0, 16))
  const rs = new DataView(encryptedBody.buffer, encryptedBody.byteOffset, encryptedBody.byteLength).getUint32(16, false)
  const idlen = encryptedBody[20]!
  if (idlen !== 65 || rs < AES_GCM_TAG_BYTES + 2)
    throw new Error('prunelle: @prunellejs/pwa invalid aes128gcm header')

  const asPublicBytes = new Uint8Array(65)
  asPublicBytes.set(encryptedBody.subarray(21, 21 + 65))
  const uaPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey))
  const authSecret = base64UrlDecode(authSecretEncoded)

  const asPublicKey = await crypto.subtle.importKey('raw', asPublicBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: asPublicKey }, uaKeyPair.privateKey, 256),
  )

  const { cek, nonce: baseNonce } = await deriveContentKeyAndNonce(ecdhSecret, authSecret, uaPublicBytes, asPublicBytes, salt)
  const plainParts: Uint8Array[] = []
  let offset = 21 + idlen
  let seq = 0

  while (offset < encryptedBody.byteLength) {
    const end = Math.min(offset + rs, encryptedBody.byteLength)
    const record = new Uint8Array(end - offset)
    record.set(encryptedBody.subarray(offset, end))
    const iv = xorNonce(baseNonce, seq)
    const decrypted = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, cek, record),
    )
    let padIdx = decrypted.byteLength - 1
    while (padIdx >= 0 && decrypted[padIdx] === 0x00)
      padIdx--
    if (padIdx < 0)
      throw new Error('prunelle: @prunellejs/pwa missing RFC 8188 record delimiter')
    const delimiter = decrypted[padIdx]!
    const isFinal = end >= encryptedBody.byteLength
    if (delimiter !== (isFinal ? 0x02 : 0x01))
      throw new Error(`prunelle: @prunellejs/pwa unexpected RFC 8188 delimiter 0x${delimiter.toString(16)}`)
    plainParts.push(decrypted.subarray(0, padIdx))
    offset = end
    seq++
  }

  return concatBytes(...plainParts)
}

function isPrivateOrBlockedIpv4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224)
    return true
  if (a === 100 && b >= 64 && b <= 127)
    return true
  if (a === 169 && b === 254)
    return true
  if (a === 172 && b >= 16 && b <= 31)
    return true
  if (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    return true
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    return true
  return a === 203 && b === 0 && c === 113
}

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const parts = host.split('.')
  if (parts.length !== 4)
    return undefined
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part))
      return undefined
    const n = Number(part)
    if (n < 0 || n > 255)
      return undefined
    nums.push(n)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function expandIpv6Groups(raw: string): number[] | undefined {
  const host = raw.replace(/^\[|\]$/g, '').split('%')[0]!.toLowerCase()
  if (!host.includes(':'))
    return undefined
  const halves = host.split('::')
  if (halves.length > 2)
    return undefined
  const parseSide = (side: string): number[] | undefined => {
    if (side === '')
      return []
    const out: number[] = []
    for (const seg of side.split(':')) {
      if (seg.includes('.')) {
        const ipv4 = parseIpv4Octets(seg)
        if (ipv4 === undefined)
          return undefined
        out.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3])
      }
      else {
        if (!/^[0-9a-f]{1,4}$/.test(seg))
          return undefined
        out.push(Number.parseInt(seg, 16))
      }
    }
    return out
  }
  const left = parseSide(halves[0]!)
  const right = halves.length === 2 ? parseSide(halves[1]!) : []
  if (left === undefined || right === undefined)
    return undefined
  if (halves.length === 1)
    return left.length === 8 ? left : undefined
  const missing = 8 - left.length - right.length
  if (missing < 1)
    return undefined
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

function isBlockedSpecialIpv6Prefix(g: readonly number[]): boolean {
  const g0 = g[0]!
  const g1 = g[1]!
  const g2 = g[2]!
  // 64:ff9b::/96 (RFC 6052 well-known NAT64) and 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
  if (g0 === 0x0064 && g1 === 0xFF9B && ((g2 === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g2 === 0x0001))
    return true
  // 100::/64 (RFC 6666 discard-only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g[3] === 0)
    return true
  // 2001::/32 (Teredo), 2001:2::/48 (benchmarking), 2001:10::/28 & 2001:20::/28 (ORCHID), 2001:db8::/32 (documentation)
  if (g0 === 0x2001) {
    const orchid = g1 & 0xFFF0
    if (g1 === 0 || g1 === 0x0DB8 || (g1 === 0x0002 && g2 === 0) || orchid === 0x0010 || orchid === 0x0020)
      return true
  }
  // 2002::/16 (RFC 3056 / 7526 deprecated 6to4)
  return g0 === 0x2002
}

function isBlockedIpv6(host: string): boolean {
  const groups = expandIpv6Groups(host)
  if (groups === undefined)
    return true
  const zero0To3 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0
  // ::/96 (unspecified ::, loopback ::1, deprecated IPv4-compatible ::a.b.c.d)
  if (zero0To3 && groups[4] === 0 && groups[5] === 0)
    return true
  // ::ffff:0:0/96 (IPv4-mapped)
  if (zero0To3 && groups[4] === 0 && groups[5] === 0xFFFF)
    return isPrivateOrBlockedIpv4(groups[6]! >> 8, groups[6]! & 0xFF, groups[7]! >> 8)
  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated)
  if (zero0To3 && groups[4] === 0xFFFF && groups[5] === 0)
    return true
  if (isBlockedSpecialIpv6Prefix(groups))
    return true
  // fc00::/7 (unique local), fe80::/10 (link-local), fec0::/10 (deprecated site-local), ff00::/8 (multicast)
  const first = groups[0]!
  return (first & 0xFE00) === 0xFC00
    || (first & 0xFFC0) === 0xFE80
    || (first & 0xFFC0) === 0xFEC0
    || (first & 0xFF00) === 0xFF00
}

/** Validates a Web Push subscription endpoint URL against SSRF (requires `https:` and blocks loopback/private hosts unless `allowInsecureEndpoint` is true). */
export function validatePushEndpoint(endpoint: string, allowInsecureEndpoint = false): URL {
  let url: URL
  try {
    url = new URL(endpoint)
  }
  catch (error) {
    throw new Error('prunelle: @prunellejs/pwa invalid push subscription endpoint URL', { cause: error })
  }

  if (url.username !== '' || url.password !== '')
    throw new Error('prunelle: @prunellejs/pwa push subscription endpoint must not contain embedded credentials')

  if (allowInsecureEndpoint) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw new Error(`prunelle: @prunellejs/pwa push subscription endpoint must use https: or http:, got "${url.protocol}"`)
    return url
  }

  if (url.protocol !== 'https:')
    throw new Error(`prunelle: @prunellejs/pwa push subscription endpoint must use https:, got "${url.protocol}"`)

  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (host === '' || host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain')
    throw new Error(`prunelle: @prunellejs/pwa refused push endpoint on loopback host "${url.hostname}"`)

  const ipv4 = parseIpv4Octets(host)
  if (ipv4 !== undefined && isPrivateOrBlockedIpv4(ipv4[0], ipv4[1], ipv4[2]))
    throw new Error(`prunelle: @prunellejs/pwa refused push endpoint on private or loopback IP "${url.hostname}"`)

  if (host.includes(':') && isBlockedIpv6(host))
    throw new Error(`prunelle: @prunellejs/pwa refused push endpoint on private or loopback IPv6 "${url.hostname}"`)

  return url
}

type HostLookup = (host: string) => Promise<readonly { address: string }[]>

const lookupAll: HostLookup = host => Bun.dns.lookup(host)

/** Refuses a push host whose name resolves to a loopback or private address, which the URL check alone cannot see, and returns the addresses it checked. */
export async function assertPublicPushHost(host: string, lookup: HostLookup = lookupAll): Promise<string[]> {
  const addresses = (await lookup(host)).map(entry => entry.address)
  for (const address of addresses) {
    const ipv4 = parseIpv4Octets(address)
    const blocked = ipv4 !== undefined
      ? isPrivateOrBlockedIpv4(ipv4[0], ipv4[1], ipv4[2])
      : address.includes(':') && isBlockedIpv6(address)
    if (blocked)
      throw new Error(`prunelle: @prunellejs/pwa refused push endpoint "${host}": it resolves to the private or loopback address ${address}`)
  }
  return addresses
}

function ignoreCancelError(): void {}

/** Sends an encrypted RFC 8291 Web Push notification signed with RFC 8292 VAPID. */
export async function sendWebPush(
  subscription: PushSubscriptionData,
  payload: PushPayload | string,
  pluginPushOptions?: PwaPushOptions,
  callOptions?: PushSendOptions,
): Promise<PushSendResult> {
  const allowInsecure = callOptions?.allowInsecureEndpoint ?? pluginPushOptions?.allowInsecureEndpoint ?? false
  const endpointUrl = validatePushEndpoint(subscription.endpoint, allowInsecure)

  const vapid = resolveVapidConfig(pluginPushOptions, callOptions?.vapid)
  const ttl = callOptions?.ttl ?? pluginPushOptions?.ttl ?? DEFAULT_TTL_SECONDS
  if (!Number.isInteger(ttl) || ttl < 0)
    throw new Error(`prunelle: @prunellejs/pwa push TTL must be a non-negative integer, got ${String(ttl)}`)

  const urgency = callOptions?.urgency ?? pluginPushOptions?.urgency
  if (urgency !== undefined && !VALID_URGENCIES.has(urgency))
    throw new Error(`prunelle: @prunellejs/pwa invalid push urgency "${String(urgency)}"`)

  const topic = callOptions?.topic
  if (topic !== undefined && (topic.length === 0 || topic.length > MAX_TOPIC_LEN || !TOPIC_RE.test(topic)))
    throw new Error('prunelle: @prunellejs/pwa push topic must be 1..32 URL-safe base64 characters')

  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const plaintextBytes = ENCODER.encode(serialized)
  assertWebPushPayloadLimit(plaintextBytes.byteLength, DEFAULT_RECORD_SIZE)
  const encryptedBody = await encryptWebPushPayload(subscription.keys, plaintextBytes)
  const { authorization } = await createVapidAuthorizationHeader({
    audience: endpointUrl.origin,
    vapid,
  })

  const headers: Record<string, string> = {
    'Authorization': authorization,
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    'TTL': String(ttl),
  }
  if (urgency !== undefined)
    headers.Urgency = urgency
  if (topic !== undefined)
    headers.Topic = topic

  const injectedFetch = callOptions?.fetch ?? pluginPushOptions?.fetch
  const bareHost = endpointUrl.hostname.replace(/^\[|\]$/g, '')
  const plain = { target: endpointUrl.href, headers, tls: undefined as { serverName: string } | undefined }
  let attempts = [plain]
  if (injectedFetch === undefined && !allowInsecure) {
    const addresses = await assertPublicPushHost(bareHost)
    if (addresses.length > 0 && parseIpv4Octets(bareHost) === undefined && !bareHost.includes(':')) {
      // The request goes to an address that was checked: a second lookup by fetch could answer a private one.
      attempts = addresses.slice(0, MAX_PINNED_ADDRESSES).map((address) => {
        const pinned = new URL(endpointUrl.href)
        pinned.hostname = address.includes(':') ? `[${address}]` : address
        return { target: pinned.href, headers: { ...headers, Host: endpointUrl.host }, tls: { serverName: bareHost } }
      })
    }
  }
  const timeoutMs = callOptions?.timeoutMs ?? pluginPushOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const signal = AbortSignal.timeout(timeoutMs)
  const fetchImpl: FetchLike = injectedFetch ?? fetch
  // A redirect is answered as is: following it would send the signed request to a host the endpoint check never saw.
  const post = (attempt: typeof plain, attemptSignal: AbortSignal): Promise<Response> => fetchImpl(attempt.target, {
    method: 'POST',
    headers: attempt.headers,
    body: encryptedBody,
    redirect: 'manual',
    signal: attemptSignal,
    ...(attempt.tls === undefined ? {} : { tls: attempt.tls }),
  })
  const lastAttempt = attempts.pop()!
  let response: Response | undefined
  // An address that does not connect gives way to the next checked one; one that hangs takes only its share of the timeout, the last address keeping what is left.
  const share = timeoutMs / (attempts.length + 1)
  for (const attempt of attempts) {
    response = await post(attempt, AbortSignal.any([signal, AbortSignal.timeout(share)])).catch(() => undefined)
    if (response !== undefined || signal.aborted)
      break
  }
  response ??= await post(lastAttempt, signal).catch((error: unknown) => {
    if (signal.aborted)
      throw new Error(`prunelle: @prunellejs/pwa push to ${endpointUrl.origin} timed out after ${timeoutMs} ms`, { cause: error })
    throw error
  })

  const result: PushSendResult = {
    ok: response.ok,
    status: response.status,
    gone: response.status === 404 || response.status === 410,
  }
  // Release the underlying socket/stream when the push service sent a body (success or error status).
  await (response.body?.cancel() ?? Promise.resolve()).then(undefined, ignoreCancelError)
  return result
}
