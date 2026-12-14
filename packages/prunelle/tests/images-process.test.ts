// `processImage` resizes and re-encodes an uploaded image to WebP, and refuses a decompression bomb before decoding it (#483).

import { describe, expect, it } from 'bun:test'
import { readImageDimensions } from '../../plugin-images/src/dimensions'
import { processImage } from '../../plugin-images/src/plugin'

async function sourcePng(width: number, height: number): Promise<Uint8Array<ArrayBuffer>> {
  const proc = Bun.spawn(['magick', '-size', `${width}x${height}`, 'gradient:red-blue', 'png:-'], { stdout: 'pipe' })
  return new Uint8Array(await new Response(proc.stdout).arrayBuffer())
}

/** A PNG signature and an IHDR claiming `width` x `height`, with no pixel data behind it. */
function bombPng(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(33)
  const view = new DataView(bytes.buffer)
  bytes.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
  view.setUint32(8, 13)
  bytes.set([0x49, 0x48, 0x44, 0x52], 12)
  view.setUint32(16, width)
  view.setUint32(20, height)
  bytes.set([8, 2, 0, 0, 0], 24)
  return bytes
}

async function dimensionsOf(blob: Blob): Promise<{ width: number, height: number } | undefined> {
  return readImageDimensions(new Uint8Array(await blob.arrayBuffer()))
}

describe('processImage (#483)', () => {
  it('resizes to a width and re-encodes to WebP', async () => {
    const out = await processImage(new Blob([await sourcePng(400, 300)], { type: 'image/png' }), { width: 100 })
    expect(out.type).toBe('image/webp')
    expect(await dimensionsOf(out)).toEqual({ width: 100, height: 75 })
  })

  it('fits the image in a width and a height, and never enlarges it', async () => {
    const source = new Blob([await sourcePng(400, 300)])
    expect(await dimensionsOf(await processImage(source, { width: 200, height: 50 }))).toEqual({ width: 67, height: 50 })
    expect(await dimensionsOf(await processImage(source, { width: 1000 }))).toEqual({ width: 400, height: 300 })
  })

  it('refuses a header claiming more pixels than the cap before decoding anything', async () => {
    await expect(processImage(new Blob([bombPng(60_000, 60_000)]))).rejects.toThrow(/^prunelle: processImage refuses a 60000x60000 image/)
    await expect(processImage(new Blob([await sourcePng(400, 300)]), { maxPixels: 100_000 })).rejects.toThrow(/over the 100000 pixels/)
  })

  it('turns the pixel guard off for maxPixels: Infinity, and still refuses zero and negatives', async () => {
    const source = new Blob([await sourcePng(40, 30)])
    expect(await dimensionsOf(await processImage(source, { maxPixels: Number.POSITIVE_INFINITY }))).toEqual({ width: 40, height: 30 })
    await expect(processImage(source, { maxPixels: 0 })).rejects.toThrow(/^prunelle: processImage option maxPixels/)
    await expect(processImage(source, { maxPixels: -1 })).rejects.toThrow(/^prunelle: processImage option maxPixels/)
    await expect(processImage(source, { maxPixels: Number.NEGATIVE_INFINITY })).rejects.toThrow(/^prunelle: processImage option maxPixels/)
  })

  it('refuses bytes that are not a raster image', async () => {
    await expect(processImage(new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>']))).rejects.toThrow(/^prunelle: processImage reads JPEG, PNG, GIF, WebP and AVIF/)
    await expect(processImage(new Blob(['not an image at all']))).rejects.toThrow(/^prunelle: processImage reads JPEG/)
  })

  it('refuses an option that is not a usable number, naming it', async () => {
    const source = new Blob([await sourcePng(40, 30)])
    await expect(processImage(source, { maxPixels: Number.NaN })).rejects.toThrow(/^prunelle: processImage option maxPixels/)
    await expect(processImage(source, { quality: Number.NaN })).rejects.toThrow(/^prunelle: processImage option quality/)
    await expect(processImage(source, { quality: 101 })).rejects.toThrow(/^prunelle: processImage option quality/)
    await expect(processImage(source, { width: Number.NaN })).rejects.toThrow(/^prunelle: processImage option width/)
    await expect(processImage(source, { width: 0 })).rejects.toThrow(/^prunelle: processImage option width/)
    await expect(processImage(source, { height: -5 })).rejects.toThrow(/^prunelle: processImage option height/)
  })
})
