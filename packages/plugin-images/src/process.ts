// Resizes and re-encodes an image the app receives at runtime, such as an upload, via `Bun.Image` with `magick` fallback for formats Bun does not decode natively.

import type { NativeOutputFormat } from './native'
import { readImageDimensions } from './dimensions'
import { nativeEncodeBytes, nativeImagePlaceholder } from './native'
import { DROP_METADATA_KEEP_ICC, runMagick } from './pipeline'
import { sniffCoder } from './remote'
import { hasMagick } from './runtime'

export interface ProcessImageOptions {
  /** Widest the result may be, in px; a wider image is shrunk to it, a narrower one is kept. */
  width?: number | undefined
  /** Tallest the result may be, in px, with the same rule. */
  height?: number | undefined
  /** Output format (`'webp'` default, `'jpeg'`, `'png'`, or `'avif'`). */
  format?: NativeOutputFormat | undefined
  /** Output quality, 1 to 100 (default 80 for lossy formats). */
  quality?: number | undefined
  /** Target byte ceiling for `format: 'jpeg'`: Bun steps quality down without re-decoding until it fits. */
  maxBytes?: number | undefined
  /** Emit a progressive (multi-scan) JPEG when `format: 'jpeg'`. */
  progressive?: boolean | undefined
  /** Quantize `format: 'png'` output to an indexed palette (`colour-type 3`). */
  palette?: boolean | undefined
  /** Max palette entries when `palette: true` (2–256, default 256). */
  colors?: number | undefined
  /** Floyd–Steinberg dithering when `palette: true`. */
  dither?: boolean | undefined
  /** Most pixels (width x height) the source may claim, read from its header before it is decoded (default 50 million, `Infinity` turns the guard off). */
  maxPixels?: number | undefined
}

const DEFAULT_QUALITY = 80
const DEFAULT_MAX_PIXELS = 50_000_000
const FORMAT_MIME: Record<NativeOutputFormat, string> = {
  webp: 'image/webp',
  jpeg: 'image/jpeg',
  png: 'image/png',
  avif: 'image/avif',
}

function checkOption(name: string, value: number | undefined, min: number, max: number, integer: boolean, caller = 'processImage'): void {
  if (value === undefined)
    return
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
    throw new Error(`prunelle: ${caller} option ${name} is ${value}: pass ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}.`)
}

async function readCheckedImage(source: Blob | Uint8Array<ArrayBuffer>, maxPixelsOpt: number | undefined, caller: string): Promise<{ bytes: Uint8Array<ArrayBuffer>, coder: string, size: { width: number, height: number }, maxPixels: number }> {
  checkOption('maxPixels', maxPixelsOpt === Number.POSITIVE_INFINITY ? undefined : maxPixelsOpt, 1, Number.MAX_SAFE_INTEGER, false, caller)
  const bytes = source instanceof Blob ? new Uint8Array(await source.arrayBuffer()) : source
  const coder = sniffCoder(bytes)
  const size = coder === undefined ? undefined : readImageDimensions(bytes)
  if (coder === undefined || size === undefined)
    throw new Error(`prunelle: ${caller} reads JPEG, PNG, GIF, WebP and AVIF images only: refuse the upload, or convert it first.`)
  const maxPixels = maxPixelsOpt ?? DEFAULT_MAX_PIXELS
  if (size.width * size.height > maxPixels)
    throw new Error(`prunelle: ${caller} refuses a ${size.width}x${size.height} image, over the ${maxPixels} pixels it may hold: refuse the upload, or raise maxPixels.`)
  return { bytes, coder, size, maxPixels }
}

/** Generates a zero-JS ThumbHash `data:image/png;base64,...` blur placeholder (~400–700 B) for an uploaded or dynamic image via `Bun.Image#placeholder()`. */
export async function createPlaceholder(source: Blob | Uint8Array<ArrayBuffer>, options: { maxPixels?: number | undefined } = {}): Promise<string> {
  const { bytes, maxPixels } = await readCheckedImage(source, options.maxPixels, 'createPlaceholder')
  const placeholder = await nativeImagePlaceholder(bytes, maxPixels)
  if (placeholder === undefined)
    throw new Error('prunelle: createPlaceholder could not decode the image: pass a valid JPEG, PNG, GIF, or WebP image.')
  return placeholder
}

/** Resizes `source` to fit `width` x `height` (never enlarging it), re-encodes it (`webp` by default, or `jpeg`/`png`/`avif`) and drops its EXIF, XMP and IPTC. Throws `prunelle: ...` for unsupported bytes, oversized dimensions, invalid options, or decode failures. */
export async function processImage(source: Blob | Uint8Array<ArrayBuffer>, options: ProcessImageOptions = {}): Promise<Blob> {
  const format = options.format ?? 'webp'
  if (!(format in FORMAT_MIME))
    throw new Error(`prunelle: processImage option format is ${JSON.stringify(format)}: pass 'webp', 'jpeg', 'png', or 'avif'.`)
  checkOption('width', options.width, 1, 65_535, true)
  checkOption('height', options.height, 1, 65_535, true)
  checkOption('quality', options.quality, 1, 100, true)
  checkOption('maxBytes', options.maxBytes, 1, Number.MAX_SAFE_INTEGER, true)
  checkOption('colors', options.colors, 2, 256, true)
  const { bytes, coder, size, maxPixels } = await readCheckedImage(source, options.maxPixels, 'processImage')
  const mime = FORMAT_MIME[format]
  const quality = options.quality ?? DEFAULT_QUALITY
  const native = await nativeEncodeBytes(bytes, {
    width: options.width,
    height: options.height,
    format,
    quality: format === 'png' ? undefined : quality,
    maxPixels,
    sourceWidth: size.width,
    maxBytes: options.maxBytes,
    progressive: options.progressive,
    palette: options.palette,
    colors: options.colors,
    dither: options.dither,
  })
  if (native.ok)
    return new Blob([native.bytes], { type: mime })
  if (!hasMagick()) {
    if (native.unsupported)
      throw new Error('prunelle: processImage needs ImageMagick for this image format: install it so `magick` is on PATH.')
    throw new Error(`prunelle: processImage could not read the image${native.error === '' ? '' : `: ${native.error}`}.`)
  }
  const box = `${options.width ?? ''}x${options.height ?? ''}>`
  const magickFmt = format === 'jpeg' ? 'jpg' : format
  const result = await runMagick([
    ...(Number.isFinite(maxPixels) ? ['-limit', 'area', `${Math.ceil(maxPixels / 1e6)}MP`] : []),
    '-limit',
    'disk',
    '1GiB',
    `${coder}:-[0]`,
    '-auto-orient',
    ...DROP_METADATA_KEEP_ICC,
    ...(box === 'x>' ? [] : ['-resize', box]),
    ...(format === 'png' ? [] : ['-quality', String(quality)]),
    `${magickFmt}:-`,
  ], new Response(bytes))
  if (!result.ok || result.stdout.byteLength === 0)
    throw new Error(`prunelle: processImage could not read the image${result.error === '' ? '' : `: ${result.error}`}.`)
  return new Blob([result.stdout], { type: mime })
}
