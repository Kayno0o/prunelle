// Native in-process image operations via Bun 1.5's `Bun.Image` (JPEG/PNG/WebP/GIF/BMP without ImageMagick).

import { readNonJpegOrientation } from './dimensions'

export type NativeOutputFormat = 'webp' | 'avif' | 'jpeg' | 'png'

export interface NativeEncodeOptions {
  width?: number | undefined
  height?: number | undefined
  format: NativeOutputFormat
  quality?: number | undefined
  maxPixels?: number | undefined
  /** Known displayed width of the source when only `height` is given, since `Bun.Image#resize` requires a width. */
  sourceWidth?: number | undefined
  /** Target byte ceiling for JPEG encoding: Bun steps quality down without re-decoding until it fits or reaches its lowest try. */
  maxBytes?: number | undefined
  /** Emit a progressive (multi-scan) JPEG. */
  progressive?: boolean | undefined
  /** Quantize PNG output to an indexed palette (`colour-type 3`). */
  palette?: boolean | undefined
  /** Max palette entries when `palette: true` (2–256, default 256). */
  colors?: number | undefined
  /** Floyd–Steinberg dithering when `palette: true`. */
  dither?: boolean | undefined
}

export type NativeEncodeResult
  = | { ok: true, bytes: Uint8Array<ArrayBuffer> }
    | { ok: false, unsupported: boolean, error: string }

const NATIVE_DECODE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'])
const OS_DECODE_EXTS = new Set(['.avif', '.heic', '.tif', '.tiff'])

/** Formats `Bun.Image` encodes natively on every platform (WebP/JPEG/PNG use statically linked codecs; AVIF needs an OS encoder unavailable on Linux). */
export function canNativeEncodeFormat(format: NativeOutputFormat): boolean {
  return format !== 'avif'
}

/** Whether `Bun.Image` can decode a file with this extension on the current platform without ImageMagick. */
export function canNativeDecodeExt(ext: string): boolean {
  const lower = ext.toLowerCase()
  if (NATIVE_DECODE_EXTS.has(lower))
    return true
  return process.platform !== 'linux' && OS_DECODE_EXTS.has(lower)
}

export function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes)
}

function applyOrientationTransform(img: Bun.Image, orientation: number): Bun.Image {
  switch (orientation) {
    case 2: return img.flop()
    case 3: return img.rotate(180)
    case 4: return img.flip()
    case 5: return img.rotate(90).flop()
    case 6: return img.rotate(90)
    case 7: return img.rotate(270).flop()
    case 8: return img.rotate(270)
    default: return img
  }
}

function applyOutputFormat(img: Bun.Image, options: NativeEncodeOptions): Bun.Image {
  const { format, quality, maxBytes, progressive, palette, colors, dither } = options
  const qOpts = quality !== undefined ? { quality } : undefined
  switch (format) {
    case 'webp': return img.webp(qOpts)
    case 'avif': return img.avif(qOpts)
    case 'jpeg': {
      const jpegOpts = {
        ...(quality !== undefined ? { quality } : {}),
        ...(progressive !== undefined ? { progressive } : {}),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
      }
      return img.jpeg(Object.keys(jpegOpts).length > 0 ? jpegOpts : undefined)
    }
    case 'png': {
      const pngOpts = {
        ...(palette !== undefined ? { palette } : {}),
        ...(colors !== undefined ? { colors } : {}),
        ...(dither !== undefined ? { dither } : {}),
      }
      return img.png(Object.keys(pngOpts).length > 0 ? pngOpts : undefined)
    }
  }
}

function isUnsupportedFormatError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ERR_IMAGE_FORMAT_UNSUPPORTED'
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Reads displayed dimensions via `Bun.Image#metadata()` (JPEG EXIF orientation is applied by Bun; PNG/WebP orientation is adjusted from header bytes). */
export async function nativeImageDimensions(input: string | Uint8Array<ArrayBuffer>): Promise<{ width: number, height: number } | undefined> {
  try {
    const meta = await new Bun.Image(input, { autoOrient: true }).metadata()
    if (!Number.isFinite(meta.width) || !Number.isFinite(meta.height) || meta.width <= 0 || meta.height <= 0)
      return undefined
    let orientation = 1
    if (meta.format === 'png' || meta.format === 'webp') {
      const bytes = typeof input === 'string' ? toArrayBufferView(await Bun.file(input).bytes()) : input
      orientation = readNonJpegOrientation(bytes)
    }
    return orientation >= 5 && orientation <= 8
      ? { width: meta.height, height: meta.width }
      : { width: meta.width, height: meta.height }
  }
  catch {
    return undefined
  }
}

/** Generates a ≤32px ThumbHash blur `data:image/png;base64,...` placeholder (~400–700 B, zero client JS) via `Bun.Image#placeholder()`. */
export async function nativeImagePlaceholder(input: string | Uint8Array<ArrayBuffer>, maxPixels?: number): Promise<string | undefined> {
  try {
    const ctorOpts: Bun.Image.ConstructorOptions = {
      autoOrient: true,
      ...(maxPixels !== undefined
        ? { maxPixels: Number.isFinite(maxPixels) ? maxPixels : Number.MAX_SAFE_INTEGER }
        : {}),
    }
    let img = new Bun.Image(input, ctorOpts)
    if (typeof input !== 'string') {
      const orientation = readNonJpegOrientation(input)
      if (orientation > 1)
        img = applyOrientationTransform(img, orientation)
    }
    const dataUrl = await img.placeholder('dataurl')
    return dataUrl.startsWith('data:image/') ? dataUrl : undefined
  }
  catch {
    return undefined
  }
}

/** Resizes and re-encodes image bytes in-process via `Bun.Image`, preserving ICC profiles and dropping EXIF/XMP/IPTC metadata. */
export async function nativeEncodeBytes(bytes: Uint8Array<ArrayBuffer>, options: NativeEncodeOptions): Promise<NativeEncodeResult> {
  if (options.format === 'avif' && process.platform === 'linux')
    return { ok: false, unsupported: true, error: 'AVIF encoding is not natively supported on Linux' }
  try {
    const ctorOpts: Bun.Image.ConstructorOptions = {
      autoOrient: true,
      ...(options.maxPixels !== undefined
        ? { maxPixels: Number.isFinite(options.maxPixels) ? options.maxPixels : Number.MAX_SAFE_INTEGER }
        : {}),
    }
    let img = new Bun.Image(bytes, ctorOpts)
    const orientation = readNonJpegOrientation(bytes)
    if (orientation > 1)
      img = applyOrientationTransform(img, orientation)
    if (options.width !== undefined && options.height !== undefined)
      img = img.resize(options.width, options.height, { fit: 'inside', withoutEnlargement: true })
    else if (options.width !== undefined)
      img = img.resize(options.width, undefined, { withoutEnlargement: true })
    else if (options.height !== undefined)
      img = img.resize(options.sourceWidth ?? 65_535, options.height, { fit: 'inside', withoutEnlargement: true })
    img = applyOutputFormat(img, options)
    const out = toArrayBufferView(await img.bytes())
    if (out.byteLength === 0)
      return { ok: false, unsupported: false, error: 'empty output' }
    return { ok: true, bytes: out }
  }
  catch (err) {
    return { ok: false, unsupported: isUnsupportedFormatError(err), error: errorMessage(err) }
  }
}

/** Resizes and re-encodes an image file in-process via `Bun.Image`. */
export async function nativeEncodeFile(filePath: string, options: NativeEncodeOptions): Promise<NativeEncodeResult> {
  if (options.format === 'avif' && process.platform === 'linux')
    return { ok: false, unsupported: true, error: 'AVIF encoding is not natively supported on Linux' }
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = toArrayBufferView(await Bun.file(filePath).bytes())
  }
  catch (err) {
    return { ok: false, unsupported: false, error: errorMessage(err) }
  }
  return nativeEncodeBytes(bytes, options)
}
