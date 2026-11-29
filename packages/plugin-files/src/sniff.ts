// Magic-byte MIME type detection and allowlist matching (never trusts client-supplied File.type or extensions).

export const DEFAULT_ALLOWED_MIMES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'application/pdf',
]

const PNG_SIG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
const JPEG_SIG = [0xFF, 0xD8, 0xFF]
const GIF87_SIG = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]
const GIF89_SIG = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]
const PDF_SIG = [0x25, 0x50, 0x44, 0x46, 0x2D]
const GZIP_SIG = [0x1F, 0x8B, 0x08]
const OGG_SIG = [0x4F, 0x67, 0x67, 0x53]
const EBML_SIG = [0x1A, 0x45, 0xDF, 0xA3]
const ID3_SIG = [0x49, 0x44, 0x33]
const ICO_SIG = [0x00, 0x00, 0x01, 0x00]
const RIFF_SIG = [0x52, 0x49, 0x46, 0x46]
const FTYP_SIG = [0x66, 0x74, 0x79, 0x70]

const AVIF_BRANDS = new Set(['avif', 'avis'])
const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'M4V ',
  'M4A ',
  'avc1',
  'qt  ',
  'dash',
  'msdh',
  'msix',
  'f4v ',
])

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'text/plain': 'txt',
  'text/html': 'html',
  'application/xml': 'xml',
  'application/octet-stream': 'bin',
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function hasBytesAt(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.byteLength < offset + expected.length)
    return false
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected[i])
      return false
  }
  return true
}

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  )
}

function sniffRiff(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 12 || !hasBytesAt(bytes, 0, RIFF_SIG))
    return undefined
  const form = readAscii4(bytes, 8)
  if (form === 'WEBP')
    return 'image/webp'
  if (form === 'WAVE')
    return 'audio/wav'
  return undefined
}

function sniffIsoBmff(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength < 12 || !hasBytesAt(bytes, 4, FTYP_SIG))
    return undefined

  const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
  const scanEnd = Math.min(bytes.byteLength, boxSize >= 12 ? boxSize : bytes.byteLength, 128)
  const major = readAscii4(bytes, 8)
  if (AVIF_BRANDS.has(major))
    return 'image/avif'

  let hasMp4Brand = MP4_BRANDS.has(major)
  for (let offset = 16; offset + 4 <= scanEnd; offset += 4) {
    const brand = readAscii4(bytes, offset)
    if (AVIF_BRANDS.has(brand))
      return 'image/avif'
    if (MP4_BRANDS.has(brand))
      hasMp4Brand = true
  }
  return hasMp4Brand ? 'video/mp4' : undefined
}

function sniffZip(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4B)
    return false
  const b2 = bytes[2]!
  const b3 = bytes[3]!
  return (b2 === 0x03 && b3 === 0x04)
    || (b2 === 0x05 && b3 === 0x06)
    || (b2 === 0x07 && b3 === 0x08)
}

function sniffWebm(bytes: Uint8Array): boolean {
  if (!hasBytesAt(bytes, 0, EBML_SIG))
    return false
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 64))
  for (let i = 4; i + 4 <= head.length; i++) {
    if (head[i] === 0x77 && head[i + 1] === 0x65 && head[i + 2] === 0x62 && head[i + 3] === 0x6D)
      return true
  }
  return false
}

function sniffMp3Frame(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 2)
    return false
  const b0 = bytes[0]!
  const b1 = bytes[1]!
  // MPEG frame sync: 11 leading 1-bits (`0xFF`, top 3 bits of b1 set), valid version (!= 01), valid layer (!= 00).
  return b0 === 0xFF && (b1 & 0xE0) === 0xE0 && (b1 & 0x18) !== 0x08 && (b1 & 0x06) !== 0x00
}

function sniffBinaryMime(bytes: Uint8Array): string | undefined {
  if (hasBytesAt(bytes, 0, PNG_SIG))
    return 'image/png'
  if (hasBytesAt(bytes, 0, JPEG_SIG))
    return 'image/jpeg'
  if (hasBytesAt(bytes, 0, GIF87_SIG) || hasBytesAt(bytes, 0, GIF89_SIG))
    return 'image/gif'

  const riff = sniffRiff(bytes)
  if (riff !== undefined)
    return riff

  const iso = sniffIsoBmff(bytes)
  if (iso !== undefined)
    return iso

  if (hasBytesAt(bytes, 0, PDF_SIG))
    return 'application/pdf'
  if (sniffZip(bytes))
    return 'application/zip'
  if (hasBytesAt(bytes, 0, GZIP_SIG))
    return 'application/gzip'
  if (sniffWebm(bytes))
    return 'video/webm'
  if (hasBytesAt(bytes, 0, OGG_SIG))
    return 'audio/ogg'
  if (hasBytesAt(bytes, 0, ID3_SIG) || sniffMp3Frame(bytes))
    return 'audio/mpeg'
  if (hasBytesAt(bytes, 0, ICO_SIG) && bytes.byteLength >= 6 && (bytes[4]! !== 0 || bytes[5]! !== 0))
    return 'image/x-icon'
  return undefined
}

function hasDisallowedBinaryControls(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < limit; i++) {
    const b = bytes[i]!
    if (b === 0x00)
      return true
    if (b < 0x20 && b !== 0x09 && b !== 0x0A && b !== 0x0D && b !== 0x0C)
      return true
  }
  return false
}

function stripLeadingMarkupPrologue(text: string): string {
  let rest = text.replace(/^\uFEFF/, '').trimStart()
  for (let i = 0; i < 8; i++) {
    if (rest.startsWith('<?xml')) {
      const end = rest.indexOf('?>')
      if (end < 0)
        break
      rest = rest.slice(end + 2).trimStart()
      continue
    }
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->')
      if (end < 0)
        break
      rest = rest.slice(end + 3).trimStart()
      continue
    }
    if (/^<!doctype\s+svg\b/i.test(rest)) {
      const end = rest.indexOf('>')
      if (end < 0)
        break
      rest = rest.slice(end + 1).trimStart()
      continue
    }
    break
  }
  return rest
}

function sniffTextMime(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength === 0 || hasDisallowedBinaryControls(bytes))
    return undefined

  // Decode a bounded prefix for markup detection, and validate UTF-8 across the full buffer.
  let fullText: string
  try {
    fullText = UTF8_DECODER.decode(bytes)
  }
  catch {
    return undefined
  }

  const head = fullText.slice(0, 4096)
  const trimmed = head.replace(/^\uFEFF/, '').trimStart()
  if (/^<!doctype\s+html\b/i.test(trimmed) || /^<(?:html|head|body|script)\b/i.test(trimmed))
    return 'text/html'

  const afterPrologue = stripLeadingMarkupPrologue(head)
  if (/^<svg(?:\s|>|\/)/i.test(afterPrologue))
    return 'image/svg+xml'
  if (trimmed.startsWith('<?xml'))
    return 'application/xml'

  return 'text/plain'
}

/**
 * Sniffs the real MIME type from file bytes (magic bytes + UTF-8/SVG/HTML text inspection).
 * Returns `undefined` for empty or unrecognized binary data.
 */
export function sniffMime(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength === 0)
    return undefined
  return sniffBinaryMime(bytes) ?? sniffTextMime(bytes)
}

// Returns whether `detectedMime` matches at least one entry in `allow` (exact MIME, `type/*`, or wildcard `*/*`).
export function mimeMatchesAllowlist(detectedMime: string, allow: readonly string[]): boolean {
  const mime = detectedMime.toLowerCase()
  const slash = mime.indexOf('/')
  const major = slash > 0 ? mime.slice(0, slash) : ''

  for (let i = 0; i < allow.length; i++) {
    const pattern = allow[i]!.trim().toLowerCase()
    if (pattern === '*/*' || pattern === mime)
      return true
    if (pattern.endsWith('/*') && major.length > 0 && pattern.slice(0, -2) === major)
      return true
  }
  return false
}

/** Canonical file extension (without leading dot) for a detected MIME type. */
export function extensionForMime(mime: string): string {
  return MIME_EXTENSIONS[mime.toLowerCase()] ?? 'bin'
}
