// Resizes and re-encodes an image the app receives at runtime, such as an upload, via `Bun.Image` with `magick` fallback for formats Bun does not decode natively.

import { readImageDimensions } from './dimensions'
import { nativeEncodeBytes } from './native'
import { DROP_METADATA_KEEP_ICC, runMagick } from './pipeline'
import { sniffCoder } from './remote'
import { hasMagick } from './runtime'

export interface ProcessImageOptions {
  /** Widest the result may be, in px; a wider image is shrunk to it, a narrower one is kept. */
  width?: number | undefined
  /** Tallest the result may be, in px, with the same rule. */
  height?: number | undefined
  /** WebP quality, 1 to 100 (default 80). */
  quality?: number | undefined
  /** Most pixels (width x height) the source may claim, read from its header before it is decoded (default 50 million, `Infinity` turns the guard off). */
  maxPixels?: number | undefined
}

const DEFAULT_QUALITY = 80
const DEFAULT_MAX_PIXELS = 50_000_000

function checkOption(name: string, value: number | undefined, min: number, max: number, integer: boolean): void {
  if (value === undefined)
    return
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value)))
    throw new Error(`prunelle: processImage option ${name} is ${value}: pass ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}.`)
}

/** Resizes `source` to fit `width` x `height` (never enlarging it), re-encodes it to WebP and drops its EXIF, XMP and IPTC. Throws `prunelle: ...` for bytes that are not a JPEG, PNG, GIF, WebP or AVIF, for a header claiming more than `maxPixels`, for a `width`, `height`, `quality` or `maxPixels` that is not a whole number in range, and when ImageMagick cannot read the image. */
export async function processImage(source: Blob | Uint8Array<ArrayBuffer>, options: ProcessImageOptions = {}): Promise<Blob> {
  checkOption('width', options.width, 1, 65_535, true)
  checkOption('height', options.height, 1, 65_535, true)
  checkOption('quality', options.quality, 1, 100, true)
  checkOption('maxPixels', options.maxPixels === Number.POSITIVE_INFINITY ? undefined : options.maxPixels, 1, Number.MAX_SAFE_INTEGER, false)
  const bytes = source instanceof Blob ? new Uint8Array(await source.arrayBuffer()) : source
  const coder = sniffCoder(bytes)
  const size = coder === undefined ? undefined : readImageDimensions(bytes)
  if (coder === undefined || size === undefined)
    throw new Error('prunelle: processImage reads JPEG, PNG, GIF, WebP and AVIF images only: refuse the upload, or convert it first.')
  const maxPixels = options.maxPixels ?? DEFAULT_MAX_PIXELS
  if (size.width * size.height > maxPixels)
    throw new Error(`prunelle: processImage refuses a ${size.width}x${size.height} image, over the ${maxPixels} pixels it may hold: refuse the upload, or raise maxPixels.`)
  const native = await nativeEncodeBytes(bytes, {
    width: options.width,
    height: options.height,
    format: 'webp',
    quality: options.quality ?? DEFAULT_QUALITY,
    maxPixels,
    sourceWidth: size.width,
  })
  if (native.ok)
    return new Blob([native.bytes], { type: 'image/webp' })
  if (!hasMagick()) {
    if (native.unsupported)
      throw new Error('prunelle: processImage needs ImageMagick for this image format: install it so `magick` is on PATH.')
    throw new Error(`prunelle: processImage could not read the image${native.error === '' ? '' : `: ${native.error}`}.`)
  }
  const box = `${options.width ?? ''}x${options.height ?? ''}>`
  const result = await runMagick([
    ...(Number.isFinite(maxPixels) ? ['-limit', 'area', `${Math.ceil(maxPixels / 1e6)}MP`] : []),
    '-limit',
    'disk',
    '1GiB',
    `${coder}:-[0]`,
    '-auto-orient',
    ...DROP_METADATA_KEEP_ICC,
    ...(box === 'x>' ? [] : ['-resize', box]),
    '-quality',
    String(options.quality ?? DEFAULT_QUALITY),
    'webp:-',
  ], new Response(bytes))
  if (!result.ok || result.stdout.byteLength === 0)
    throw new Error(`prunelle: processImage could not read the image${result.error === '' ? '' : `: ${result.error}`}.`)
  return new Blob([result.stdout], { type: 'image/webp' })
}
