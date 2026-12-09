// Property tests for @prunellejs/images: each property states an invariant a past fix restored (#460).
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { knownImages, MIN_IMG_ENTRIES, MIN_OG_ENTRIES, runtimeStoreLimits, unusedOgAndMdCacheFiles } from '../../plugin-images/src/cache'
import { shareCard } from '../../plugin-images/src/card'
import { readImageDimensions } from '../../plugin-images/src/dimensions'
import { MAX_FALLBACK_WIDTH, pickFallbackWidth } from '../../plugin-images/src/helpers'
import { imageMetadataKinds, stripImageMetadata } from '../../plugin-images/src/metadata'
import { createMarkdownImageResolver } from '../../plugin-images/src/plugin'
import { isAllowedRemote, sniffCoder } from '../../plugin-images/src/remote'

const segArb = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,8}$/)
const dimArb = fc.integer({ min: 1, max: 4000 })
const orientArb = fc.integer({ min: 1, max: 8 })

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function asciiBytes(s: string): Uint8Array {
  return Uint8Array.from(s, c => c.charCodeAt(0))
}

function u16be(n: number): Uint8Array {
  return new Uint8Array([(n >> 8) & 0xFF, n & 0xFF])
}

function u16le(n: number): Uint8Array {
  return new Uint8Array([n & 0xFF, (n >> 8) & 0xFF])
}

function u32be(n: number): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n, false)
  return b
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, n, true)
  return b
}

function i32le(n: number): Uint8Array {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setInt32(0, n, true)
  return b
}

function makeTiff(width: number, height: number, orientation: number, little: boolean, useLong: boolean): Uint8Array {
  const entries = [
    [0x0100, useLong ? 4 : 3, width],
    [0x0101, useLong ? 4 : 3, height],
    [0x0112, 3, orientation],
  ] as const
  const out = new Uint8Array(8 + 2 + entries.length * 12 + 4)
  const view = new DataView(out.buffer)
  out[0] = little ? 0x49 : 0x4D
  out[1] = little ? 0x49 : 0x4D
  view.setUint16(2, 42, little)
  view.setUint32(4, 8, little)
  view.setUint16(8, entries.length, little)
  entries.forEach(([tag, type, value], i) => {
    const off = 10 + i * 12
    view.setUint16(off, tag, little)
    view.setUint16(off + 2, type, little)
    view.setUint32(off + 4, 1, little)
    if (type === 3)
      view.setUint16(off + 8, value, little)
    else
      view.setUint32(off + 8, value, little)
  })
  return out
}

function makeExifPayload(orientation: number, little: boolean, secret: string, withExifPrefix: boolean): Uint8Array {
  const tiff = makeTiff(10, 20, orientation, little, false)
  const extra = asciiBytes(secret)
  return concatBytes([...(withExifPrefix ? [asciiBytes('Exif\0\0')] : []), tiff, extra])
}

function makeJpeg(width: number, height: number, orientation: number, fillCount: number, standaloneMarker: number, secret: string): Uint8Array<ArrayBuffer> {
  const exif = makeExifPayload(orientation, false, secret, true)
  const fill = new Uint8Array(fillCount).fill(0xFF)
  const app1 = concatBytes([fill, new Uint8Array([0xFF, 0xE1]), u16be(exif.length + 2), exif])
  const comPayload = asciiBytes(secret)
  const com = concatBytes([new Uint8Array([0xFF, 0xFE]), u16be(comPayload.length + 2), comPayload])
  const standalone = concatBytes([fill, new Uint8Array([0xFF, standaloneMarker])])
  const sof0 = concatBytes([new Uint8Array([0xFF, 0xC0, 0x00, 0x0B, 0x08]), u16be(height), u16be(width), new Uint8Array([0x01, 0x01, 0x11, 0x00])])
  const sos = new Uint8Array([0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00, 0xAA, 0xBB, 0xFF, 0xD9])
  return concatBytes([new Uint8Array([0xFF, 0xD8]), app1, standalone, com, sof0, sos])
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  return concatBytes([u32be(data.length), asciiBytes(type), data, new Uint8Array(4)])
}

function makePng(width: number, height: number, orientation: number, mode: 'eXIf' | 'orNT', little: boolean, secret: string): Uint8Array<ArrayBuffer> {
  const sig = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
  const ihdr = concatBytes([u32be(width), u32be(height), new Uint8Array([8, 2, 0, 0, 0])])
  const meta = mode === 'eXIf'
    ? makePngChunk('eXIf', makeExifPayload(orientation, little, secret, false))
    : makePngChunk('orNT', new Uint8Array([orientation]))
  const text = makePngChunk('tEXt', asciiBytes(`Comment\0${secret}`))
  const iend = makePngChunk('IEND', new Uint8Array(0))
  return concatBytes([sig, makePngChunk('IHDR', ihdr), meta, text, iend])
}

function makeWebpChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = (data.length & 1) === 1 ? new Uint8Array([0]) : new Uint8Array(0)
  return concatBytes([asciiBytes(fourcc), u32le(data.length), data, pad])
}

function makeWebp(width: number, height: number, orientation: number, secret: string): Uint8Array<ArrayBuffer> {
  const vp8x = new Uint8Array(10)
  vp8x[0] = 0x0C // EXIF + XMP flags
  const wMinus = width - 1
  const hMinus = height - 1
  vp8x[4] = wMinus & 0xFF
  vp8x[5] = (wMinus >> 8) & 0xFF
  vp8x[6] = (wMinus >> 16) & 0xFF
  vp8x[7] = hMinus & 0xFF
  vp8x[8] = (hMinus >> 8) & 0xFF
  vp8x[9] = (hMinus >> 16) & 0xFF
  // Make EXIF payload odd-sized when secret has odd length to exercise RIFF 1-byte padding.
  const exif = makeExifPayload(orientation, false, secret, false)
  const xmp = asciiBytes(`<xmp>${secret}</xmp>`)
  const body = concatBytes([
    asciiBytes('WEBP'),
    makeWebpChunk('VP8X', vp8x),
    makeWebpChunk('EXIF', exif),
    makeWebpChunk('XMP ', xmp),
  ])
  return concatBytes([asciiBytes('RIFF'), u32le(body.length), body])
}

function makeBox(type: string, body: Uint8Array): Uint8Array {
  return concatBytes([u32be(8 + body.length), asciiBytes(type), body])
}

function makeFullBox(type: string, version: number, flags: number, body: Uint8Array): Uint8Array {
  const vf = new Uint8Array([version, (flags >> 16) & 0xFF, (flags >> 8) & 0xFF, flags & 0xFF])
  return makeBox(type, concatBytes([vf, body]))
}

function makeAvif(width: number, height: number, rotations: readonly number[]): Uint8Array<ArrayBuffer> {
  const ftyp = makeBox('ftyp', concatBytes([asciiBytes('avif'), u32be(0), asciiBytes('mif1'), asciiBytes('avif')]))
  const pitm = makeFullBox('pitm', 0, 0, u16be(1))
  const ispe = makeFullBox('ispe', 0, 0, concatBytes([u32be(width), u32be(height)]))
  const irotBoxes = rotations.map(angle => makeBox('irot', new Uint8Array([angle & 3])))
  const ipco = makeBox('ipco', concatBytes([ispe, ...irotBoxes]))
  const propCount = 1 + rotations.length
  const propIndices = Uint8Array.from({ length: propCount }, (_, i) => i + 1)
  const ipma = makeFullBox('ipma', 0, 0, concatBytes([u32be(1), u16be(1), new Uint8Array([propCount]), propIndices]))
  const iprp = makeBox('iprp', concatBytes([ipco, ipma]))
  const meta = makeFullBox('meta', 0, 0, concatBytes([pitm, iprp]))
  return concatBytes([ftyp, meta])
}

describe('isAllowedRemote enforces scheme, credential, query/hash, origin, and slash segment boundaries (dc489b8, 3db55ee)', () => {
  test('accepts same-origin URLs on a slash boundary and refuses sibling prefix extensions, traversal, queries, hashes, credentials, and foreign origins', () => {
    const scheme = fc.constantFrom('http:', 'https:')
    const host = fc.stringMatching(/^[a-z]{2,8}\.[a-z]{2,4}$/)
    const suffix = fc.stringMatching(/^[-_.a-z0-9]{1,6}$/)

    fc.assert(fc.property(scheme, host, segArb, segArb, suffix, (proto, h, prefixSeg, childSeg, ext) => {
      const origin = `${proto}//${h}`
      const allowNoSlash = [`${origin}/${prefixSeg}`]
      const allowWithSlash = [`${origin}/${prefixSeg}/`]

      // Exact prefix and child segment match; sibling prefix without slash boundary is rejected.
      expect(isAllowedRemote(`${origin}/${prefixSeg}`, allowNoSlash)).toBe(true)
      expect(isAllowedRemote(`${origin}/${prefixSeg}/${childSeg}`, allowNoSlash)).toBe(true)
      expect(isAllowedRemote(`${origin}/${prefixSeg}/${childSeg}`, allowWithSlash)).toBe(true)
      expect(isAllowedRemote(`${origin}/${prefixSeg}${ext}`, allowNoSlash)).toBe(false)
      expect(isAllowedRemote(`${origin}/${prefixSeg}${ext}/${childSeg}`, allowNoSlash)).toBe(false)

      // Path traversal escaping prefix is rejected after URL normalization.
      expect(isAllowedRemote(`${origin}/${prefixSeg}/../other/${childSeg}`, allowNoSlash)).toBe(false)
      expect(isAllowedRemote(`${origin}/${prefixSeg}/../other/${childSeg}`, allowWithSlash)).toBe(false)

      // Query string, fragment, credentials, non-http scheme, and different port/host are rejected.
      expect(isAllowedRemote(`${origin}/${prefixSeg}/${childSeg}?w=100`, allowNoSlash)).toBe(false)
      expect(isAllowedRemote(`${origin}/${prefixSeg}/${childSeg}#top`, allowNoSlash)).toBe(false)
      expect(isAllowedRemote(`${proto}//user:pass@${h}/${prefixSeg}/${childSeg}`, allowNoSlash)).toBe(false)
      expect(isAllowedRemote(`file:///${prefixSeg}/${childSeg}`, allowNoSlash)).toBe(false)
      expect(isAllowedRemote(`${origin}:8443/${prefixSeg}/${childSeg}`, allowNoSlash)).toBe(false)
    }), { numRuns: 120 })
  })
})

describe('sniffCoder classifies exact raster magic bytes and rejects everything else (3db55ee)', () => {
  test('recognizes JPEG, PNG, GIF, WebP, and AVIF magic headers with arbitrary trailing bytes and returns undefined for non-raster payloads', () => {
    const tail = fc.uint8Array({ minLength: 0, maxLength: 32 })

    fc.assert(fc.property(tail, fc.constantFrom('avif', 'avis'), (rest, avifBrand) => {
      expect(sniffCoder(concatBytes([new Uint8Array([0xFF, 0xD8, 0xFF]), rest]))).toBe('jpeg')
      expect(sniffCoder(concatBytes([new Uint8Array([0x89, 0x50, 0x4E, 0x47]), rest]))).toBe('png')
      expect(sniffCoder(concatBytes([asciiBytes('GIF89a'), rest]))).toBe('gif')
      expect(sniffCoder(concatBytes([asciiBytes('RIFF'), u32le(12), asciiBytes('WEBP'), rest]))).toBe('webp')
      expect(sniffCoder(concatBytes([u32be(16), asciiBytes('ftyp'), asciiBytes(avifBrand), rest]))).toBe('avif')
    }), { numRuns: 100 })

    const nonRaster = fc.constantFrom(
      asciiBytes('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      asciiBytes('<html><body>x</body></html>'),
      asciiBytes('%PDF-1.7'),
      asciiBytes('BM\x00\x00\x00\x00'),
      asciiBytes('RIFF\x00\x00\x00\x00WAVE'),
      concatBytes([u32be(16), asciiBytes('ftypmp42')]),
      new Uint8Array([0xFF, 0xD8]),
      new Uint8Array(0),
    )
    fc.assert(fc.property(nonRaster, tail, (head, rest) => {
      // Short/partial heads tested standalone; non-raster heads with arbitrary trailing bytes remain undefined.
      if (head.length >= 4)
        expect(sniffCoder(concatBytes([head, rest]))).toBeUndefined()
      expect(sniffCoder(head)).toBeUndefined()
    }), { numRuns: 60 })
  })
})

describe('readImageDimensions handles arbitrary bytes safely and applies orientation across formats (c4cfddf, 53835e1, 90014b7)', () => {
  test('never throws on arbitrary bytes and always returns positive dimensions when defined', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 0, maxLength: 96 }), (bytes) => {
      const dims = readImageDimensions(bytes)
      if (dims !== undefined) {
        expect(dims.width).toBeGreaterThan(0)
        expect(dims.height).toBeGreaterThan(0)
      }
    }), { numRuns: 200 })
  })

  test('swaps width and height iff orientation is 5..8 across JPEG, PNG (eXIf/orNT), WebP, TIFF, and odd AVIF irot sums', () => {
    fc.assert(fc.property(
      dimArb,
      dimArb,
      orientArb,
      fc.boolean(),
      fc.boolean(),
      fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 0, maxLength: 5 }),
      (w, h, orient, little, useLong, irots) => {
        const expected = orient >= 5 && orient <= 8 ? { width: h, height: w } : { width: w, height: h }

        expect(readImageDimensions(makeJpeg(w, h, orient, 2, 0xD2, 'sec'))).toEqual(expected)
        expect(readImageDimensions(makePng(w, h, orient, 'eXIf', little, 'sec'))).toEqual(expected)
        expect(readImageDimensions(makePng(w, h, orient, 'orNT', little, 'sec'))).toEqual(expected)
        expect(readImageDimensions(makeWebp(w, h, orient, 'odd'))).toEqual(expected)
        expect(readImageDimensions(makeTiff(w, h, orient, little, useLong))).toEqual(expected)

        const totalRot = irots.reduce((a, b) => (a + b) & 3, 0)
        const avifExpected = (totalRot & 1) === 1 ? { width: h, height: w } : { width: w, height: h }
        expect(readImageDimensions(makeAvif(w, h, irots))).toEqual(avifExpected)
      },
    ), { numRuns: 100 })
  })

  test('reads BMP negative top-down heights, ICO max-area entries with 0 -> 256, and SVG viewBox aspect ratios', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 2000 }),
      fc.integer({ min: 1, max: 2000 }),
      fc.boolean(),
      fc.array(
        fc.record({
          w: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 255 })),
          h: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 255 })),
        }),
        { minLength: 1, maxLength: 5 },
      ),
      fc.boolean(),
      (w, h, topDown, icoEntries, withBom) => {
        // BMP BITMAPINFOHEADER
        const bmp = concatBytes([asciiBytes('BM'), u32le(54), u32le(0), u32le(54), u32le(40), i32le(w), i32le(topDown ? -h : h), new Uint8Array(28)])
        expect(readImageDimensions(bmp)).toEqual({ width: w, height: h })

        // ICO
        const icoHeader = concatBytes([u16le(0), u16le(1), u16le(icoEntries.length)])
        const icoDirs = icoEntries.map(e => concatBytes([new Uint8Array([e.w, e.h]), new Uint8Array(14)]))
        const best = icoEntries
          .map(e => ({ width: e.w === 0 ? 256 : e.w, height: e.h === 0 ? 256 : e.h }))
          .reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a))
        expect(readImageDimensions(concatBytes([icoHeader, ...icoDirs]))).toEqual(best)

        // SVG with only width + viewBox derives height from aspect ratio (and strips optional UTF-8 BOM).
        const svg = `${withBom ? '\uFEFF' : ''}<svg width="${w}" viewBox="0 0 ${w * 2} ${h * 2}"></svg>`
        expect(readImageDimensions(new TextEncoder().encode(svg))).toEqual({ width: w, height: Math.max(1, Math.round(h)) })
      },
    ), { numRuns: 100 })
  })
})

describe('stripImageMetadata removes sensitive chunks, preserves orientation, and survives malformed JPEGs (10cfac6, a798bb7, 53835e1)', () => {
  test('never throws on arbitrary or malformed JPEG bytes and leaves malformed JPEGs untouched', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 0, maxLength: 64 }), (raw) => {
      const copy = new Uint8Array(raw)
      const res = stripImageMetadata(copy)
      expect(res.bytes).toBeInstanceOf(Uint8Array)
    }), { numRuns: 150 })

    // Malformed JPEGs: marker 0x00 (even with a valid COM segment and length-like bytes after it), segment length < 2, or length past EOF return input unchanged.
    const malformed = fc.constantFrom(
      new Uint8Array([0xFF, 0xD8, 0xFF, 0xFE, 0x00, 0x04, 0x41, 0x42, 0xFF, 0x00, 0x00, 0x02, 0xFF, 0xD9]),
      new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x01, 0xFF, 0xD9]),
      new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x00, 0xFF, 0xD9]),
      new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x50, 0x01, 0x02]),
    )
    fc.assert(fc.property(malformed, (bad) => {
      const res = stripImageMetadata(bad)
      expect(res.removed).toEqual([])
      expect(res.bytes).toBe(bad)
    }), { numRuns: 20 })
  })

  test('strips secrets from JPEG (with 0xFF fill & standalone markers), PNG, and WebP while preserving displayed dimensions and WebP RIFF/VP8X framing', () => {
    const standaloneArb = fc.constantFrom(0x01, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7)
    const secretArb = fc.stringMatching(/^GPS-[A-Z0-9]{6,11}$/)

    fc.assert(fc.property(dimArb, dimArb, orientArb, fc.integer({ min: 0, max: 4 }), standaloneArb, secretArb, (w, h, orient, fillCount, standalone, secret) => {
      const expectedDims = orient >= 5 && orient <= 8 ? { width: h, height: w } : { width: w, height: h }

      for (const [kind, bytes] of [
        ['jpeg', makeJpeg(w, h, orient, fillCount, standalone, secret)] as const,
        ['png', makePng(w, h, orient, 'eXIf', false, secret)] as const,
        ['webp', makeWebp(w, h, orient, secret)] as const,
      ]) {
        const stripped = stripImageMetadata(bytes)
        expect(stripped.removed.length).toBeGreaterThan(0)
        // #439: the check-only mode finds the same kinds without building the stripped copy.
        expect(imageMetadataKinds(bytes)).toEqual(stripped.removed)
        // Secret text is completely gone from output bytes.
        const decoded = new TextDecoder('latin1').decode(stripped.bytes)
        expect(decoded.includes(secret)).toBe(false)
        // Displayed dimensions (including orientation swap for 5..8) are preserved.
        expect(readImageDimensions(stripped.bytes)).toEqual(expectedDims)

        if (kind === 'webp') {
          const riffSize = new DataView(stripped.bytes.buffer, stripped.bytes.byteOffset, stripped.bytes.byteLength).getUint32(4, true)
          expect(riffSize).toBe(stripped.bytes.length - 8)
          // VP8X flags at offset 20: XMP bit 0x04 always cleared, EXIF bit 0x08 set iff orientation in 2..8.
          const flags = stripped.bytes[20]!
          expect((flags & 0x04) === 0).toBe(true)
          expect((flags & 0x08) !== 0).toBe(orient > 1)
        }
      }
    }), { numRuns: 80 })
  })
})

describe('shareCard wraps lines within budgets, adds ellipsis iff truncated, and escapes XML (3f8d242)', () => {
  const cardDir = mkdtempSync(join(tmpdir(), 'pru-img-card-prop-'))
  const originalPath = process.env.PATH

  afterAll(() => {
    process.env.PATH = originalPath
    rmSync(cardDir, { recursive: true, force: true })
  })

  function decodeXml(s: string): string {
    return s
      .replaceAll('&quot;', '"')
      .replaceAll('&gt;', '>')
      .replaceAll('&lt;', '<')
      .replaceAll('&amp;', '&')
  }

  test('keeps wrapped title/subtitle lines within char and line limits, appends ellipsis iff truncated, and XML-escapes special chars', () => {
    process.env.PATH = ''
    const word = fc.oneof(
      fc.stringMatching(/^[A-Za-z0-9éèà<&"]{1,10}$/),
      // Overlong single words force mid-word splitting.
      fc.stringMatching(/^[a-z]{22,40}$/),
    )
    const sentence = fc.array(word, { minLength: 1, maxLength: 16 }).map(ws => ws.join(' '))

    fc.assert(fc.property(sentence, fc.option(sentence, { nil: undefined }), (title, subtitle) => {
      const url = shareCard({ title, subtitle }, { publicDir: cardDir })
      expect(url.endsWith('.svg')).toBe(true)
      const svg = readFileSync(join(cardDir, url.slice(1)), 'utf8')

      // Title lines have font-size="62", subtitle lines have font-size="28".
      const titleRaw = [...svg.matchAll(/font-size="62"[^>]*>([^<]*)<\/text>/g)].map(m => m[1]!)
      const subRaw = [...svg.matchAll(/font-size="28"[^>]*>([^<]*)<\/text>/g)].map(m => m[1]!)

      expect(titleRaw.length).toBeGreaterThanOrEqual(1)
      expect(titleRaw.length).toBeLessThanOrEqual(3)
      for (const raw of titleRaw) {
        // Raw XML text inside <text> never holds unescaped `<`, `>`, or `"`.
        expect(raw).not.toMatch(/[<>"]/)
        expect(Array.from(decodeXml(raw)).length).toBeLessThanOrEqual(26)
      }

      if (subtitle !== undefined) {
        expect(subRaw.length).toBeGreaterThanOrEqual(1)
        expect(subRaw.length).toBeLessThanOrEqual(2)
        for (const raw of subRaw) {
          expect(raw).not.toMatch(/[<>"]/)
          expect(Array.from(decodeXml(raw)).length).toBeLessThanOrEqual(56)
        }
      }

      // If all decoded title chars have length <= 26 and single line, it must not be truncated with ellipsis.
      const collapsedTitle = title.trim().replace(/\s+/g, ' ')
      if (Array.from(collapsedTitle).length <= 26 && !collapsedTitle.endsWith('…')) {
        expect(titleRaw.length).toBe(1)
        expect(decodeXml(titleRaw[0]!)).toBe(collapsedTitle)
      }
      // If total non-space characters exceed 3 * 26 = 78, title must be truncated with `…`.
      if (Array.from(collapsedTitle.replace(/\s+/g, '')).length > 78) {
        expect(titleRaw.length).toBe(3)
        expect(decodeXml(titleRaw[2]!).endsWith('…')).toBe(true)
      }
      // A single overlong word of 27..52 chars splits across 2 lines preserving every character.
      if (!collapsedTitle.includes(' ') && Array.from(collapsedTitle).length > 26 && Array.from(collapsedTitle).length <= 52) {
        expect(titleRaw.length).toBe(2)
        expect(decodeXml(titleRaw.join(''))).toBe(collapsedTitle)
      }
    }), { numRuns: 50 })
  })
})

describe('cache pruning, store limits, fallback width, and markdown image resolver invariants (28ea2a4, 41eea1f, 0488eda)', () => {
  const mdDir = mkdtempSync(join(tmpdir(), 'pru-img-md-prop-'))
  const originalPath = process.env.PATH

  afterAll(() => {
    process.env.PATH = originalPath
    rmSync(mdDir, { recursive: true, force: true })
  })

  test('unusedOgAndMdCacheFiles prunes only unreferenced og-*/md-* files and keeps companion .json and ogsrc-* files', () => {
    const stem = fc.stringMatching(/^[a-z]{2,6}$/)
    const hash = fc.stringMatching(/^[0-9a-f]{6}$/)
    const width = fc.constantFrom(320, 640, 1280)
    const ext = fc.constantFrom('webp', 'avif', 'png')

    fc.assert(fc.property(
      fc.array(fc.record({ stem, hash, width, ext }), { maxLength: 6 }),
      fc.array(fc.record({ stem, hash }), { maxLength: 6 }),
      fc.array(segArb, { maxLength: 4 }),
      (imgs, ogs, others) => {
        const publicFiles = [
          ...ogs.map(o => `og/${o.stem}-${o.hash}.png`),
          ...imgs.map(i => `img/${i.stem}-${i.hash}-${i.width}w.${i.ext}`),
        ]
        const liveCache = [
          ...ogs.map(o => `og-${o.stem}-${o.hash}.png`),
          ...imgs.flatMap(i => [`md-${i.stem}-${i.hash}-${i.width}w.${i.ext}`, `md-${i.stem}-${i.hash}.json`]),
        ]
        const staleCache = ['og-stale-000000.png', 'md-stale-000000-640w.webp', 'md-stale-000000.json']
        const protectedEntries = [...others.map(s => `ogsrc-${s}.svg`), ...others.map(s => `imp-${s}.webp`)]
        const allEntries = [...new Set([...liveCache, ...staleCache, ...protectedEntries])]

        const unused = new Set(unusedOgAndMdCacheFiles(allEntries, publicFiles))
        for (const keep of liveCache)
          expect(unused.has(keep)).toBe(false)
        for (const keep of protectedEntries)
          expect(unused.has(keep)).toBe(false)
        for (const entry of unused)
          expect(entry.startsWith('og-') || entry.startsWith('md-')).toBe(true)
        for (const stale of staleCache) {
          if (!liveCache.includes(stale))
            expect(unused.has(stale)).toBe(true)
        }

        const counts = knownImages(publicFiles)
        const [maxOg, maxImg] = runtimeStoreLimits(counts)
        expect(maxOg).toBeGreaterThanOrEqual(Math.max(MIN_OG_ENTRIES, (counts.knownOg ?? 0) * 2))
        expect(maxImg).toBeGreaterThanOrEqual(Math.max(MIN_IMG_ENTRIES, (counts.knownImg ?? 0) * 2))
      },
    ), { numRuns: 80 })

    // Large counts exceed the minimum floors and scale linearly at 2x.
    fc.assert(fc.property(fc.integer({ min: 0, max: 5000 }), fc.integer({ min: 0, max: 5000 }), (knownOg, knownImg) => {
      const [maxOg, maxImg] = runtimeStoreLimits({ knownOg, knownImg })
      expect(maxOg).toBe(Math.max(MIN_OG_ENTRIES, knownOg * 2))
      expect(maxImg).toBe(Math.max(MIN_IMG_ENTRIES, knownImg * 2))
    }), { numRuns: 80 })
  })

  test('pickFallbackWidth returns max width <= 1280 or else min width, independent of array order', () => {
    fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 4000 }), { minLength: 0, maxLength: 15 }), (widths) => {
      const picked = pickFallbackWidth(widths)
      const reversed = pickFallbackWidth([...widths].reverse())
      expect(picked).toBe(reversed)
      if (widths.length === 0) {
        expect(picked).toBeUndefined()
      }
      else {
        const under = widths.filter(w => w <= MAX_FALLBACK_WIDTH)
        const expected = under.length > 0 ? Math.max(...under) : Math.min(...widths)
        expect(picked).toBe(expected)
      }
    }), { numRuns: 150 })
  })

  test('createMarkdownImageResolver resolves percent-encoded spaces, accents, and literal % while refusing .. escapes', () => {
    process.env.PATH = ''
    const appDir = join(mdDir, 'app')
    const postsDir = join(appDir, 'posts')
    mkdirSync(postsDir, { recursive: true })
    const svg = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'
    // Secret file outside appDir (both direct traversal and symlink escape).
    writeFileSync(join(mdDir, 'secret.svg'), svg)
    symlinkSync(join(mdDir, 'secret.svg'), join(postsDir, 'escape-link.svg'))
    const resolver = createMarkdownImageResolver({ root: appDir, outPublicDir: join(appDir, 'public') })
    const postFile = join(postsDir, 'post.md')

    const specialNames = fc.constantFrom(
      'hero image.svg',
      'café été.svg',
      '100% real.svg',
      'photo%20literal.svg',
    )
    fc.assert(fc.property(specialNames, fc.boolean(), (name, encode) => {
      writeFileSync(join(postsDir, name), svg)
      const ref = encode ? `./${encodeURIComponent(name)}` : `./${name}`
      const resolved = resolver(ref, postFile)
      expect(resolved).toBeDefined()
      expect(resolved!.width).toBe(10)
      expect(resolved!.height).toBe(10)
    }), { numRuns: 20 })

    const escapes = fc.constantFrom(
      '../../secret.svg',
      './%2e%2e/%2e%2e/secret.svg',
      './..%2f..%2fsecret.svg',
      './escape-link.svg',
      './hero.txt',
    )
    fc.assert(fc.property(escapes, (ref) => {
      expect(resolver(ref, postFile)).toBeUndefined()
    }), { numRuns: 20 })
  })
})
