// Image sizes read from the file header, with no decoder and no process.

const SVG_OPEN_TAG_RE = /<svg\b((?:[^<>"']|"[^"]*"|'[^']*')*)\/?>/i
const SVG_ATTR_RE = /\b(width|height|viewBox)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
const SVG_PX_RE = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/i
const SVG_BOX_SEP_RE = /[\s,]+/

/** Pure-JS binary header parser for PNG, GIF, WebP, JPEG, AVIF/HEIF, BMP, ICO, TIFF, and SVG dimensions (zero external dependencies). */
export function readImageDimensions(bytes: Uint8Array): { width: number, height: number } | undefined {
  const len = bytes.byteLength
  if (len < 6)
    return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16, height@20 (uint32BE) + optional eXIf/orNT orientation
  if (len >= 24 && view.getUint32(0) === 0x89504E47 && view.getUint32(4) === 0x0D0A1A0A)
    return pngDimensions(bytes, view)

  // GIF87a / GIF89a: width@6, height@8 (uint16LE)
  if (len >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    const width = view.getUint16(6, true)
    const height = view.getUint16(8, true)
    return width > 0 && height > 0 ? { width, height } : undefined
  }

  if (len >= 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250)
    return webpDimensions(bytes, view)
  if (bytes[0] === 0xFF && bytes[1] === 0xD8)
    return jpegDimensions(bytes, view)
  if (len >= 24 && view.getUint32(4) === 0x66747970)
    return isobmffDimensions(bytes, view)
  if (len >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4D)
    return bmpDimensions(view)
  if (len >= 22 && view.getUint32(0) === 0x00000100)
    return icoDimensions(bytes, view)
  if (len >= 8 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2A && bytes[3] === 0x00) || (bytes[0] === 0x4D && bytes[1] === 0x4D && bytes[2] === 0x00 && bytes[3] === 0x2A)))
    return tiffDimensions(view, len)
  return svgDimensions(bytes)
}

function applyOrientation(width: number, height: number, orientation: number): { width: number, height: number } {
  return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height }
}

/** Reads EXIF orientation from a payload that holds either raw TIFF bytes (`II`/`MM`) or an `Exif\0\0` prefix followed by TIFF. */
function rawOrPrefixedExifOrientation(view: DataView, start: number, end: number): number {
  if (end - start >= 14 && view.getUint32(start) === 0x45786966 && view.getUint16(start + 4) === 0)
    return tiffIfdInfo(view, start + 6, end).orientation
  return tiffIfdInfo(view, start, end).orientation
}

/** PNG: EXIF orientation from an eXIf or ImageMagick orNT chunk (1 when absent). */
function pngOrientation(bytes: Uint8Array, view: DataView): number {
  const len = bytes.byteLength
  let orientation = 1
  let at = 8
  while (at + 12 <= len) {
    const size = view.getUint32(at)
    const dataStart = at + 8
    const dataEnd = dataStart + size
    if (size > len - at - 12)
      break
    const type = view.getUint32(at + 4)
    if (type === 0x65584966) {
      // Standard PNG eXIf chunk (raw TIFF, or Exif\0\0 + TIFF).
      orientation = rawOrPrefixedExifOrientation(view, dataStart, dataEnd)
    }
    else if (type === 0x6F724E54 && size >= 1 && orientation === 1) {
      // ImageMagick orNT chunk: single-byte EXIF orientation (1..8).
      orientation = bytes[dataStart]!
    }
    else if (type === 0x49454E44) {
      break
    }
    at = dataEnd + 4
  }
  return orientation
}

/** PNG: IHDR width/height, swapped when an eXIf or ImageMagick orNT chunk carries orientation 5..8. */
function pngDimensions(bytes: Uint8Array, view: DataView): { width: number, height: number } | undefined {
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  if (width === 0 || height === 0)
    return undefined
  return applyOrientation(width, height, pngOrientation(bytes, view))
}

/** WebP VP8X: EXIF orientation from an EXIF chunk (1 when absent). */
function webpOrientation(view: DataView, len: number): number {
  let at = 12
  while (at + 8 <= len) {
    const size = view.getUint32(at + 4, true)
    if (size > len - at - 8)
      break
    if (view.getUint32(at) === 0x45584946)
      return rawOrPrefixedExifOrientation(view, at + 8, at + 8 + size)
    at += 8 + size + (size & 1)
  }
  return 1
}

/** WebP, RIFF....WEBP: the VP8X, VP8L or VP8 chunk's size, swapped when a VP8X EXIF chunk carries orientation 5..8. */
function webpDimensions(bytes: Uint8Array, view: DataView): { width: number, height: number } | undefined {
  const len = bytes.byteLength
  const chunk = view.getUint32(12)
  // VP8X extended
  if (chunk === 0x56503858) {
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
    return applyOrientation(width, height, webpOrientation(view, len))
  }
  // VP8L lossless
  if (chunk === 0x5650384C && len >= 25 && bytes[20] === 0x2F) {
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3FFF) + 1, height: ((bits >> 14) & 0x3FFF) + 1 }
  }
  // VP8 lossy
  if (chunk === 0x56503820 && bytes[23] === 0x9D && bytes[24] === 0x01 && bytes[25] === 0x2A) {
    const width = view.getUint16(26, true) & 0x3FFF
    const height = view.getUint16(28, true) & 0x3FFF
    return width > 0 && height > 0 ? { width, height } : undefined
  }
  return undefined
}

/** EXIF orientation (1..8) for PNG (`eXIf`/`orNT`) and WebP (`EXIF`), which `Bun.Image`'s JPEG-only `autoOrient` does not rotate. */
export function readNonJpegOrientation(bytes: Uint8Array): number {
  const len = bytes.byteLength
  if (len < 24)
    return 1
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)
  if (view.getUint32(0) === 0x89504E47 && view.getUint32(4) === 0x0D0A1A0A)
    return pngOrientation(bytes, view)
  if (len >= 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250 && view.getUint32(12) === 0x56503858)
    return webpOrientation(view, len)
  return 1
}

interface IsoBox {
  type: number
  payloadStart: number
  end: number
}

function readIsoBox(view: DataView, at: number, limit: number): IsoBox | undefined {
  if (at + 8 > limit)
    return undefined
  let size = view.getUint32(at)
  const type = view.getUint32(at + 4)
  let headerLen = 8
  if (size === 0) {
    size = limit - at
  }
  else if (size === 1) {
    if (at + 16 > limit)
      return undefined
    const hi = view.getUint32(at + 8)
    const lo = view.getUint32(at + 12)
    if (hi > 0x1FFFFF)
      return undefined
    size = hi * 0x100000000 + lo
    headerLen = 16
  }
  if (size < headerLen || at + size > limit)
    return undefined
  return { type, payloadStart: at + headerLen, end: at + size }
}

function parseIpmaBox(bytes: Uint8Array, view: DataView, start: number, end: number, assocs: Map<number, number[]>): void {
  if (start + 8 > end)
    return
  const version = bytes[start]!
  const largeProp = (bytes[start + 3]! & 1) !== 0
  const entryCount = view.getUint32(start + 4)
  let cur = start + 8
  for (let e = 0; e < entryCount; e++) {
    const idSize = version < 1 ? 2 : 4
    if (cur + idSize + 1 > end)
      return
    const itemId = version < 1 ? view.getUint16(cur) : view.getUint32(cur)
    cur += idSize
    const assocCount = bytes[cur++]!
    let list = assocs.get(itemId)
    if (list === undefined) {
      list = []
      assocs.set(itemId, list)
    }
    for (let a = 0; a < assocCount; a++) {
      if (largeProp) {
        if (cur + 2 > end)
          return
        list.push(view.getUint16(cur) & 0x7FFF)
        cur += 2
      }
      else {
        if (cur + 1 > end)
          return
        list.push(bytes[cur++]! & 0x7F)
      }
    }
  }
}

function parseIprpBox(
  bytes: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  ispes: Map<number, { width: number, height: number }>,
  irots: Map<number, number>,
  assocs: Map<number, number[]>,
): void {
  let at = start
  while (at < end) {
    const box = readIsoBox(view, at, end)
    if (box === undefined)
      break
    if (box.type === 0x6970636F) {
      // ipco: 1-based property list
      let pAt = box.payloadStart
      let idx = 1
      while (pAt < box.end) {
        const prop = readIsoBox(view, pAt, box.end)
        if (prop === undefined)
          break
        if (prop.type === 0x69737065 && prop.end - prop.payloadStart >= 12) {
          const width = view.getUint32(prop.payloadStart + 4)
          const height = view.getUint32(prop.payloadStart + 8)
          if (width > 0 && height > 0 && width <= 65535 && height <= 65535)
            ispes.set(idx, { width, height })
        }
        else if (prop.type === 0x69726F74 && prop.end - prop.payloadStart >= 1) {
          irots.set(idx, bytes[prop.payloadStart]! & 0x03)
        }
        idx++
        pAt = prop.end
      }
    }
    else if (box.type === 0x69706D61) {
      parseIpmaBox(bytes, view, box.payloadStart, box.end, assocs)
    }
    at = box.end
  }
}

/** AVIF / HEIF (ISOBMFF): meta -> pitm + iprp (ipco ispe/irot + ipma), swapping width and height for 90°/270° irot. */
function isobmffDimensions(bytes: Uint8Array, view: DataView): { width: number, height: number } | undefined {
  const len = bytes.byteLength
  let at = 0
  while (at < len) {
    const box = readIsoBox(view, at, len)
    if (box === undefined)
      break
    if (box.type === 0x6D657461 && box.payloadStart + 4 <= box.end) {
      let primaryId: number | undefined
      const ispes = new Map<number, { width: number, height: number }>()
      const irots = new Map<number, number>()
      const assocs = new Map<number, number[]>()
      let mAt = box.payloadStart + 4
      while (mAt < box.end) {
        const child = readIsoBox(view, mAt, box.end)
        if (child === undefined)
          break
        if (child.type === 0x7069746D && child.end - child.payloadStart >= 6) {
          const version = bytes[child.payloadStart]!
          if (version === 0)
            primaryId = view.getUint16(child.payloadStart + 4)
          else if (child.end - child.payloadStart >= 8)
            primaryId = view.getUint32(child.payloadStart + 4)
        }
        else if (child.type === 0x69707270) {
          parseIprpBox(bytes, view, child.payloadStart, child.end, ispes, irots, assocs)
        }
        mAt = child.end
      }
      const itemProps = primaryId !== undefined ? assocs.get(primaryId) : undefined
      let dims: { width: number, height: number } | undefined
      let angle = 0
      if (itemProps !== undefined) {
        for (const propIdx of itemProps) {
          dims ??= ispes.get(propIdx)
          const rot = irots.get(propIdx)
          if (rot !== undefined)
            angle = (angle + rot) & 3
        }
      }
      else {
        dims = ispes.values().next().value
        for (const rot of irots.values())
          angle = (angle + rot) & 3
      }
      if (dims !== undefined)
        return (angle & 1) === 1 ? { width: dims.height, height: dims.width } : dims
    }
    at = box.end
  }
  // Fallback for minimal fixtures that embed an 'ispe' box without a full meta container.
  for (let i = 12; i + 16 <= len; i++) {
    if (bytes[i] === 0x69 && bytes[i + 1] === 0x73 && bytes[i + 2] === 0x70 && bytes[i + 3] === 0x65) {
      const width = view.getUint32(i + 8)
      const height = view.getUint32(i + 12)
      if (width > 0 && height > 0 && width <= 65535 && height <= 65535)
        return { width, height }
    }
  }
  return undefined
}

/**
 * A JPEG's size as it is displayed: FF D8 then markers, SOF0..SOF15 (except C4, C8, CC) carrying height@+5 and width@+7,
 * turned a quarter when an earlier Exif segment's Orientation is 5 to 8, as `magick -auto-orient` and browsers turn it.
 */
function jpegDimensions(bytes: Uint8Array, view: DataView): { width: number, height: number } | undefined {
  const len = bytes.byteLength
  let orientation = 1
  let offset = 2
  while (offset + 4 <= len) {
    if (bytes[offset] !== 0xFF)
      return undefined
    while (offset < len && bytes[offset] === 0xFF) offset++
    if (offset >= len)
      return undefined
    const marker = bytes[offset++]!
    if (marker === 0xD9 || marker === 0xDA)
      return undefined
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7))
      continue
    if (offset + 2 > len)
      return undefined
    const segLen = view.getUint16(offset)
    if (segLen < 2 || offset + segLen > len)
      return undefined
    if (marker === 0xE1 && orientation === 1)
      orientation = exifOrientation(view, offset + 2, offset + segLen)
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC && segLen >= 7) {
      const height = view.getUint16(offset + 3)
      const width = view.getUint16(offset + 5)
      if (width === 0 || height === 0)
        return undefined
      return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height }
    }
    offset += segLen
  }
  return undefined
}

/** Reads ImageWidth (0x0100), ImageLength (0x0101), and Orientation (0x0112) from a TIFF header's first IFD. */
function tiffIfdInfo(view: DataView, tiff: number, end: number): { width?: number | undefined, height?: number | undefined, orientation: number } {
  if (end - tiff < 8)
    return { orientation: 1 }
  const order = view.getUint16(tiff)
  if (order !== 0x4949 && order !== 0x4D4D)
    return { orientation: 1 }
  const little = order === 0x4949
  if (view.getUint16(tiff + 2, little) !== 42)
    return { orientation: 1 }
  const ifd = tiff + view.getUint32(tiff + 4, little)
  if (ifd < tiff || ifd + 2 > end)
    return { orientation: 1 }
  const count = view.getUint16(ifd, little)
  let width: number | undefined
  let height: number | undefined
  let orientation = 1
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12
    if (entry + 12 > end)
      break
    const tag = view.getUint16(entry, little)
    const type = view.getUint16(entry + 2, little)
    if (tag === 0x0112)
      orientation = view.getUint16(entry + 8, little)
    else if (tag === 0x0100)
      width = type === 3 ? view.getUint16(entry + 8, little) : type === 4 ? view.getUint32(entry + 8, little) : undefined
    else if (tag === 0x0101)
      height = type === 3 ? view.getUint16(entry + 8, little) : type === 4 ? view.getUint32(entry + 8, little) : undefined
  }
  return { width, height, orientation }
}

/** The Orientation tag (0x0112) of an APP1 segment's first IFD, or 1 when it is no Exif segment, has none or is cut short. */
function exifOrientation(view: DataView, start: number, end: number): number {
  if (end - start < 14 || view.getUint32(start) !== 0x45786966 || view.getUint16(start + 4) !== 0)
    return 1
  return tiffIfdInfo(view, start + 6, end).orientation
}

function bmpDimensions(view: DataView): { width: number, height: number } | undefined {
  const dibSize = view.getUint32(14, true)
  const width = dibSize === 12 ? view.getUint16(18, true) : dibSize >= 40 ? view.getInt32(18, true) : 0
  const height = dibSize === 12 ? view.getUint16(20, true) : dibSize >= 40 ? Math.abs(view.getInt32(22, true)) : 0
  return width > 0 && height > 0 ? { width, height } : undefined
}

function icoDimensions(bytes: Uint8Array, view: DataView): { width: number, height: number } | undefined {
  const count = view.getUint16(4, true)
  if (count === 0)
    return undefined
  let bestW = 0
  let bestH = 0
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16
    if (entry + 16 > bytes.byteLength)
      break
    const w = bytes[entry] === 0 ? 256 : bytes[entry]!
    const h = bytes[entry + 1] === 0 ? 256 : bytes[entry + 1]!
    if (w * h > bestW * bestH) {
      bestW = w
      bestH = h
    }
  }
  return bestW > 0 && bestH > 0 ? { width: bestW, height: bestH } : undefined
}

function tiffDimensions(view: DataView, len: number): { width: number, height: number } | undefined {
  const { width, height, orientation } = tiffIfdInfo(view, 0, len)
  if (width === undefined || height === undefined || width <= 0 || height <= 0)
    return undefined
  return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height }
}

function parseSvgLength(value: string | undefined): number | undefined {
  const match = value === undefined ? null : SVG_PX_RE.exec(value)
  if (match === null)
    return undefined
  const num = Number(match[1])
  return Number.isFinite(num) && num > 0 ? num : undefined
}

function svgDimensions(bytes: Uint8Array): { width: number, height: number } | undefined {
  let at = bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF ? 3 : 0
  while (at < bytes.byteLength && (bytes[at] === 0x20 || bytes[at] === 0x09 || bytes[at] === 0x0A || bytes[at] === 0x0D))
    at++
  if (at >= bytes.byteLength || bytes[at] !== 0x3C)
    return undefined
  const head = new TextDecoder().decode(bytes.subarray(at, Math.min(bytes.byteLength, at + 8192)))
  const tag = SVG_OPEN_TAG_RE.exec(head)
  if (tag === null)
    return undefined
  let width: number | undefined
  let height: number | undefined
  let viewBox: string | undefined
  SVG_ATTR_RE.lastIndex = 0
  for (const [, name, dbl, sgl] of tag[1]!.matchAll(SVG_ATTR_RE)) {
    const val = dbl ?? sgl ?? ''
    const lower = name!.toLowerCase()
    if (lower === 'width')
      width = parseSvgLength(val)
    else if (lower === 'height')
      height = parseSvgLength(val)
    else if (lower === 'viewbox')
      viewBox = val
  }
  if (width === undefined || height === undefined) {
    const parts = viewBox?.trim().split(SVG_BOX_SEP_RE).map(Number)
    if (parts !== undefined && parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) {
      const vw = parts[2]!
      const vh = parts[3]!
      if (width !== undefined)
        height = width * (vh / vw)
      else if (height !== undefined)
        width = height * (vw / vh)
      else {
        width = vw
        height = vh
      }
    }
  }
  if (width === undefined || height === undefined)
    return undefined
  const w = Math.round(width)
  const h = Math.round(height)
  return w > 0 && h > 0 ? { width: w, height: h } : undefined
}
