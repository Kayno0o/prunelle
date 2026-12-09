/** Metadata a file can carry about the person or device behind it. */
export type ImageMetadataKind = 'exif' | 'xmp' | 'iptc' | 'comment' | 'text'

export interface StrippedImage {
  /** The image without its metadata, the input itself when nothing was removed. */
  bytes: Uint8Array<ArrayBuffer>
  removed: ImageMetadataKind[]
}

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]

function ascii(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length))
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

// The EXIF Orientation tag of IFD0 (from either raw TIFF or an `Exif\0\0`-prefixed payload), so a stripped photo still displays the right way up.
function exifOrientation(payload: Uint8Array): number | undefined {
  const hasPrefix = payload.length >= EXIF_HEADER.length && EXIF_HEADER.every((b, i) => payload[i] === b)
  const tiff = hasPrefix ? payload.subarray(EXIF_HEADER.length) : payload
  if (tiff.length < 8)
    return undefined
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength)
  const order = view.getUint16(0)
  if (order !== 0x4949 && order !== 0x4D4D)
    return undefined
  const little = order === 0x4949
  if (view.getUint16(2, little) !== 42)
    return undefined
  const ifd = view.getUint32(4, little)
  if (ifd + 2 > tiff.length)
    return undefined
  const count = view.getUint16(ifd, little)
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > tiff.length)
      return undefined
    if (view.getUint16(entry, little) === 0x0112)
      return view.getUint16(entry + 8, little)
  }
  return undefined
}

// A minimal big-endian TIFF IFD0 carrying only the Orientation tag (26 bytes, even length).
function orientationTiff(orientation: number): Uint8Array {
  return new Uint8Array([
    0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, orientation >> 8, orientation & 0xFF, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ])
}

// An APP1 segment holding only an Orientation tag.
function orientationSegment(orientation: number): Uint8Array {
  return new Uint8Array([0xFF, 0xE1, 0x00, 0x22, ...EXIF_HEADER, ...orientationTiff(orientation)])
}

const CRC32_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
  CRC32_TABLE[n] = c >>> 0
}

function crc32(bytes: Uint8Array): number {
  let c = 0xFFFFFFFF
  for (let i = 0; i < bytes.length; i++)
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xFF]! ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

function pngOrientationChunk(orientation: number): Uint8Array {
  const tiff = orientationTiff(orientation)
  const chunk = new Uint8Array(12 + tiff.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, tiff.length)
  chunk.set([0x65, 0x58, 0x49, 0x66], 4)
  chunk.set(tiff, 8)
  view.setUint32(8 + tiff.length, crc32(chunk.subarray(4, 8 + tiff.length)))
  return chunk
}

function webpOrientationChunk(orientation: number): Uint8Array {
  const tiff = orientationTiff(orientation)
  const chunk = new Uint8Array(8 + tiff.length)
  chunk.set([0x45, 0x58, 0x49, 0x46], 0)
  new DataView(chunk.buffer).setUint32(4, tiff.length, true)
  chunk.set(tiff, 8)
  return chunk
}

function jpegSegmentKind(marker: number, payload: Uint8Array): ImageMetadataKind | undefined {
  if (marker === 0xE1)
    return EXIF_HEADER.every((b, i) => payload[i] === b) ? 'exif' : 'xmp'
  if (marker === 0xED)
    return 'iptc'
  if (marker === 0xFE)
    return 'comment'
  return undefined
}

function isStandaloneJpegMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7) || marker === 0xD9
}

function stripJpeg(bytes: Uint8Array<ArrayBuffer>, dry: boolean): StrippedImage {
  const kept: Uint8Array[] = [bytes.subarray(0, 2)]
  const removed = new Set<ImageMetadataKind>()
  let orientation: number | undefined
  let insertAt = 1
  let at = 2
  while (at < bytes.length) {
    if (bytes[at] !== 0xFF)
      return { bytes, removed: [] }
    const start = at
    while (at < bytes.length && bytes[at] === 0xFF)
      at++
    if (at >= bytes.length)
      return { bytes, removed: [] }
    const marker = bytes[at]!
    if (marker === 0x00)
      return { bytes, removed: [] }
    if (marker === 0xDA) {
      kept.push(bytes.subarray(start))
      at = bytes.length
      break
    }
    if (isStandaloneJpegMarker(marker)) {
      kept.push(bytes.subarray(start, at + 1))
      at += 1
      if (marker === 0xD9)
        break
      continue
    }
    if (at + 3 > bytes.length)
      return { bytes, removed: [] }
    const length = (bytes[at + 1]! << 8) | bytes[at + 2]!
    const end = at + 1 + length
    if (length < 2 || end > bytes.length)
      return { bytes, removed: [] }
    const payload = bytes.subarray(at + 3, end)
    const kind = jpegSegmentKind(marker, payload)
    if (kind === undefined) {
      if (kept.length === 1 && marker === 0xE0)
        insertAt = 2
      kept.push(bytes.subarray(start, end))
    }
    else {
      removed.add(kind)
      if (kind === 'exif')
        orientation ??= exifOrientation(payload)
    }
    at = end
  }
  if (at !== bytes.length || removed.size === 0)
    return { bytes, removed: [] }
  if (dry)
    return { bytes, removed: [...removed] }
  if (orientation !== undefined && orientation > 1 && orientation <= 8)
    kept.splice(insertAt, 0, orientationSegment(orientation))
  return { bytes: concat(kept), removed: [...removed] }
}

const PNG_METADATA: Record<string, ImageMetadataKind> = { eXIf: 'exif', iTXt: 'text', tEXt: 'text', zTXt: 'text', tIME: 'text' }

function stripPng(bytes: Uint8Array<ArrayBuffer>, dry: boolean): StrippedImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kept: Uint8Array[] = [bytes.subarray(0, 8)]
  const removed = new Set<ImageMetadataKind>()
  let orientation: number | undefined
  let at = 8
  while (at + 12 <= bytes.length) {
    const size = view.getUint32(at)
    const end = at + 12 + size
    if (size > bytes.length - at - 12 || end > bytes.length)
      return { bytes, removed: [] }
    const type = ascii(bytes, at + 4, 4)
    const kind = type === 'iTXt' && ascii(bytes, at + 8, 17) === 'XML:com.adobe.xmp' ? 'xmp' : PNG_METADATA[type]
    if (kind === undefined) {
      kept.push(bytes.subarray(at, end))
    }
    else {
      removed.add(kind)
      if (kind === 'exif')
        orientation ??= exifOrientation(bytes.subarray(at + 8, at + 8 + size))
    }
    at = end
  }
  if (at !== bytes.length || removed.size === 0)
    return { bytes, removed: [] }
  if (dry)
    return { bytes, removed: [...removed] }
  if (orientation !== undefined && orientation > 1 && orientation <= 8)
    kept.splice(kept.length > 1 ? 2 : 1, 0, pngOrientationChunk(orientation))
  return { bytes: concat(kept), removed: [...removed] }
}

const WEBP_METADATA: Record<string, ImageMetadataKind> = { 'EXIF': 'exif', 'XMP ': 'xmp' }

function stripWebp(bytes: Uint8Array<ArrayBuffer>, dry: boolean): StrippedImage {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kept: Uint8Array[] = []
  const removed = new Set<ImageMetadataKind>()
  let orientation: number | undefined
  let at = 12
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at + 4, true)
    const end = Math.min(at + 8 + size + (size & 1), bytes.length)
    if (size > bytes.length - at - 8 || at + 8 + size > bytes.length)
      return { bytes, removed: [] }
    const kind = WEBP_METADATA[ascii(bytes, at, 4)]
    if (kind === undefined) {
      if (!dry)
        kept.push(bytes.slice(at, end))
    }
    else {
      removed.add(kind)
      if (kind === 'exif')
        orientation ??= exifOrientation(bytes.subarray(at + 8, at + 8 + size))
    }
    at = end
  }
  if (removed.size === 0)
    return { bytes, removed: [] }
  if (dry)
    return { bytes, removed: [...removed] }
  const keptOrientation = orientation !== undefined && orientation > 1 && orientation <= 8 ? orientation : undefined
  const vp8x = kept.find(chunk => ascii(chunk, 0, 4) === 'VP8X')
  if (vp8x !== undefined)
    vp8x[8] = keptOrientation !== undefined ? ((vp8x[8]! & ~0x04) | 0x08) : (vp8x[8]! & ~0x0C)
  if (keptOrientation !== undefined)
    kept.push(webpOrientationChunk(keptOrientation))
  const body = concat(kept)
  const header = new Uint8Array(12)
  header.set(bytes.subarray(0, 12))
  new DataView(header.buffer).setUint32(4, body.length + 4, true)
  return { bytes: concat([header, body]), removed: [...removed] }
}

/** Removes EXIF (GPS position, device serial), XMP, IPTC and text metadata from a JPEG, PNG or WebP file while preserving its EXIF orientation. Other formats and unreadable files come back unchanged. */
export function stripImageMetadata(bytes: Uint8Array<ArrayBuffer>): StrippedImage {
  return strip(bytes, false)
}

/** What `stripImageMetadata` would remove, found without building the stripped copy. */
export function imageMetadataKinds(bytes: Uint8Array<ArrayBuffer>): ImageMetadataKind[] {
  return strip(bytes, true).removed
}

function strip(bytes: Uint8Array<ArrayBuffer>, dry: boolean): StrippedImage {
  if (bytes[0] === 0xFF && bytes[1] === 0xD8)
    return stripJpeg(bytes, dry)
  if (ascii(bytes, 1, 3) === 'PNG')
    return stripPng(bytes, dry)
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP')
    return stripWebp(bytes, dry)
  return { bytes, removed: [] }
}
