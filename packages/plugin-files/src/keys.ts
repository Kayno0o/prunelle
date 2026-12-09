// Path traversal defense, key/prefix normalization, URL encoding, TTL parsing, and HMAC URL signing.

import type { TtlInput } from './types'
import { deriveKey, safeEqual } from 'prunelle/server'
import { FilesError } from './types'

const SIGNING_PURPOSE = 'files-url'
const UTF8_ENCODER = new TextEncoder()
const MAX_KEY_LENGTH = 1024
// POSIX NAME_MAX is 255 UTF-8 bytes and disk metadata appends `.json` (5 bytes); capping each segment at 240 UTF-8 bytes keeps memory and disk aligned.
const MAX_SEGMENT_BYTES = 240
const MAX_DECODE_PASSES = 6
// Matches ASCII C0 controls (including NUL 0x00) and DEL (0x7f).
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/
// Catches single- or multi-percent-encoded `/`, `\`, or NUL (`%2f`, `%5c`, `%00`, `%252f`, ...).
export const ENCODED_FORBIDDEN_RE = /%(?:25)*(?:2f|5c|00)/i
// Catches single- or multi-percent-encoded `.` or `..` segments even when mixed with malformed escapes.
const ENCODED_DOT_TOKEN_RE = /^(?:\.|%(?:25)*2e){1,2}$/i
const TTL_STRING_RE = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i

const TTL_UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400,
}

function invalidKey(label: string, reason: string): never {
  throw new FilesError('INVALID_KEY', `@prunellejs/files: invalid ${label}: ${reason}.`, 400)
}

function safeDecodeOnce(value: string): string {
  try {
    return decodeURIComponent(value)
  }
  catch {
    return value
  }
}

function assertSafeSegment(segment: string, label: string): void {
  if (segment.length === 0)
    invalidKey(label, 'empty path segment is not allowed')
  if (Buffer.byteLength(segment, 'utf8') > MAX_SEGMENT_BYTES)
    invalidKey(label, `segment exceeds ${MAX_SEGMENT_BYTES} UTF-8 bytes`)
  if (segment === '.' || segment === '..')
    invalidKey(label, 'path traversal segment ("." or "..") is not allowed')
  if (ENCODED_DOT_TOKEN_RE.test(segment))
    invalidKey(label, 'encoded path traversal segment is not allowed')

  let current = segment
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
    if (CONTROL_CHAR_RE.test(current))
      invalidKey(label, 'control characters and NUL bytes are not allowed')
    if (current.includes('\\'))
      invalidKey(label, 'backslashes are not allowed')
    if (pass > 0 && current.includes('/'))
      invalidKey(label, 'encoded path separators are not allowed')
    if (current === '.' || current === '..' || ENCODED_DOT_TOKEN_RE.test(current))
      invalidKey(label, 'encoded path traversal segment is not allowed')
    if (ENCODED_FORBIDDEN_RE.test(current))
      invalidKey(label, 'encoded separator or NUL byte is not allowed')

    const next = safeDecodeOnce(current)
    if (next === current)
      break
    current = next
  }
}

function assertRawKeyBasics(raw: string, label: string): void {
  if (typeof raw !== 'string' || raw.length === 0)
    invalidKey(label, 'value must be a non-empty string')
  if (raw.length > MAX_KEY_LENGTH)
    invalidKey(label, `length exceeds ${MAX_KEY_LENGTH} characters`)
  if (CONTROL_CHAR_RE.test(raw))
    invalidKey(label, 'control characters and NUL bytes are not allowed')
  if (raw.includes('\\'))
    invalidKey(label, 'backslashes are not allowed')
  if (raw.startsWith('/'))
    invalidKey(label, 'leading slash is not allowed')
  if (ENCODED_FORBIDDEN_RE.test(raw))
    invalidKey(label, 'encoded separator or NUL byte is not allowed')
}

/**
 * Validates and normalizes a storage file key.
 * Rejects leading/trailing slashes, empty segments, `.` / `..`, backslashes, NUL/control characters,
 * and single- or multi-percent-encoded traversal sequences (`%2e%2e`, `%252e%252e`, `%2f`, `%5c`, `%00`).
 */
export function normalizeFileKey(key: string): string {
  assertRawKeyBasics(key, 'file key')
  if (key.endsWith('/'))
    invalidKey('file key', 'trailing slash is not allowed')

  const segments = key.split('/')
  for (let i = 0; i < segments.length; i++)
    assertSafeSegment(segments[i]!, 'file key')
  return segments.join('/')
}

/**
 * Validates and normalizes a storage key prefix (used for `put({ prefix })`, `list(prefix)`, and `deleteWhere(prefix)`).
 * Strips a single trailing slash when present so `'users/42/'` and `'users/42'` normalize identically.
 */
export function normalizeFilePrefix(prefix: string, options?: { allowEmpty?: boolean | undefined }): string {
  if (prefix === '') {
    if (options?.allowEmpty === true)
      return ''
    invalidKey('file prefix', 'prefix must not be empty')
  }
  assertRawKeyBasics(prefix, 'file prefix')
  const trimmed = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
  if (trimmed.length === 0)
    invalidKey('file prefix', 'prefix must not be empty')

  const segments = trimmed.split('/')
  for (let i = 0; i < segments.length; i++)
    assertSafeSegment(segments[i]!, 'file prefix')
  return segments.join('/')
}

/** Segment-boundary prefix match so `'users/4'` matches `'users/4/a.png'` without touching `'users/42/b.png'`. */
export function keyMatchesPrefix(key: string, normalizedPrefix: string): boolean {
  if (normalizedPrefix === '')
    return true
  return key === normalizedPrefix || key.startsWith(`${normalizedPrefix}/`)
}

/** Returns `true` when two distinct normalized keys would collide in hierarchical object or `.json` metadata trees. */
export function keysConflict(a: string, b: string): boolean {
  if (a === b)
    return false
  return b.startsWith(`${a}/`)
    || a.startsWith(`${b}/`)
    || b.startsWith(`${a}.json/`)
    || a.startsWith(`${b}.json/`)
}

/** Validates `key` and percent-encodes each path segment for safe inclusion in a URL pathname. */
export function encodeKeySegments(key: string): string {
  const normalized = normalizeFileKey(key)
  return normalized.split('/').map(seg => encodeURIComponent(seg)).join('/')
}

/** Validates and normalizes `createFiles({ basePath })`. */
export function normalizeBasePath(basePath: string | undefined): string {
  const raw = basePath ?? '/files'
  if (!raw.startsWith('/'))
    throw new FilesError('INVALID_CONFIG', `@prunellejs/files: basePath must start with "/", got ${JSON.stringify(raw)}.`, 500)
  const trimmed = raw.endsWith('/') && raw.length > 1 ? raw.slice(0, -1) : raw
  if (trimmed === '/')
    throw new FilesError('INVALID_CONFIG', '@prunellejs/files: basePath cannot be "/"; use a dedicated prefix such as "/files".', 500)
  return trimmed
}

/** Parses a TTL given in positive seconds or a duration string (`'30s'`, `'10m'`, `'1h'`, `'7d'`). */
export function parseTtlSeconds(ttl: TtlInput): number {
  if (typeof ttl === 'number') {
    if (!Number.isFinite(ttl) || ttl <= 0)
      throw new FilesError('INVALID_TTL', `@prunellejs/files: TTL must be a positive finite number of seconds, got ${String(ttl)}.`, 400)
    return Math.ceil(ttl)
  }
  if (typeof ttl === 'string') {
    const match = TTL_STRING_RE.exec(ttl.trim())
    if (match === null)
      throw new FilesError('INVALID_TTL', `@prunellejs/files: invalid TTL ${JSON.stringify(ttl)}; use seconds or a duration like "30s", "10m", "1h", or "7d".`, 400)
    const amount = Number(match[1])
    const unit = TTL_UNIT_SECONDS[match[2]!.toLowerCase()]
    if (!Number.isFinite(amount) || amount <= 0 || unit === undefined)
      throw new FilesError('INVALID_TTL', `@prunellejs/files: TTL must be greater than zero, got ${JSON.stringify(ttl)}.`, 400)
    return Math.ceil(amount * unit)
  }
  throw new FilesError('INVALID_TTL', '@prunellejs/files: TTL must be a number of seconds or a duration string.', 400)
}

/** Computes a URL-safe base64 HMAC-SHA256 signature binding `key` and expiry timestamp `expUnixSec`, under a key derived from `secret` for file URLs alone. */
export function signFileUrl(key: string, expUnixSec: number, secret: string): string {
  return new Bun.CryptoHasher('sha256', deriveKey(SIGNING_PURPOSE, secret))
    .update(`${expUnixSec}\n${key}`)
    .digest('base64url')
}

/** Constant-time verification of a signed file URL's expiry and HMAC-SHA256 signature. */
export function verifyFileSignature(
  key: string,
  expInput: string | number | null | undefined,
  sigInput: string | null | undefined,
  secret: string,
  nowMs: number,
): boolean {
  if (sigInput === null || sigInput === undefined || sigInput.length === 0)
    return false
  if (expInput === null || expInput === undefined)
    return false

  let exp: number
  if (typeof expInput === 'number') {
    exp = expInput
  }
  else {
    if (!/^\d+$/.test(expInput))
      return false
    exp = Number(expInput)
  }

  if (!Number.isSafeInteger(exp) || exp <= 0)
    return false
  if (nowMs >= exp * 1000)
    return false

  const expected = signFileUrl(key, exp, secret)
  return safeEqual(sigInput, expected)
}

/** Sanitizes an optional original filename into a URL-safe stem (never keeping its untrusted extension). */
export function sanitizeFilenameStem(filename: string | undefined): string {
  if (filename === undefined || filename.length === 0)
    return ''
  const base = filename.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  const rawStem = dot > 0 ? base.slice(0, dot) : base
  const clean = rawStem
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return clean
}

// RFC 5987 §3.2.1 `attr-char` byte allowlist.
const RFC5987_ATTR_CHAR = new Set<number>(
  Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$&+-.^_`|~", c => c.charCodeAt(0)),
)

function encodeRfc5987(value: string): string {
  const bytes = UTF8_ENCODER.encode(value)
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    out += RFC5987_ATTR_CHAR.has(b)
      ? String.fromCharCode(b)
      : `%${b.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

function asciiFallbackFilename(name: string): string {
  const ascii = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x20-\x7E]|["\\;]/g, '_')
    .trim()
  if (ascii.length === 0)
    return 'download'
  const dot = ascii.lastIndexOf('.')
  const stem = dot > 0 ? ascii.slice(0, dot) : ascii
  const ext = dot > 0 ? ascii.slice(dot) : ''
  if (/[a-zA-Z0-9]/.test(stem))
    return ascii
  return ext.length > 1 && /^\.[a-zA-Z0-9]+$/.test(ext) ? `download${ext}` : 'download'
}

/** Formats an RFC 6266 / RFC 5987 `Content-Disposition: attachment` header value for a file key. */
export function formatAttachmentDisposition(key: string): string {
  const base = (key.split('/').pop() ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
  const raw = base.length > 0 ? base : 'download'
  const fallback = asciiFallbackFilename(raw)
  if (fallback === raw)
    return `attachment; filename="${fallback}"`
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(raw)}`
}
