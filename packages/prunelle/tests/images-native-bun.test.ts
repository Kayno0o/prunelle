// Native Bun.Image backend for @prunellejs/images: JPEG/PNG/WebP/GIF resize, format conversion, EXIF auto-orient, ICC preservation, and metadata without invoking ImageMagick.

import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFiles } from '../../plugin-files/src/index'
import { readImageDimensions } from '../../plugin-images/src/dimensions'
import { nativeImageDimensions } from '../../plugin-images/src/native'
import { identifyImageAsync } from '../../plugin-images/src/pipeline'
import { images, processImage } from '../../plugin-images/src/plugin'
import { encodeVariantToBytesAsync } from '../../plugin-images/src/runtime'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { testApp } from '../src/test/index'

const IMAGES_PKG = join(import.meta.dir, '../../plugin-images/src/index.ts')
const IMAGES_PLUGIN = join(import.meta.dir, '../../plugin-images/src/plugin.ts')

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

// 16x12 JPEG with Display P3 ICC profile and EXIF GPS IFD.
const PHOTO_ICC_EXIF = Buffer.from('/9j/4QBkRXhpZgAASUkqAAgAAAACABIBAwABAAAAAQAAACWIBAABAAAAJgAAAAAAAAACAAEAAgACAAAATgAAAAIABQADAAAARAAAAAAAAAAwAAAAAQAAADMAAAABAAAAGAAAAAEAAAD/4AAQSkZJRgABAQAAAQABAAD/4gH0SUNDX1BST0ZJTEUAAQEAAAHkbm9uZQJAAABtbnRyUkdCIFhZWiAAAAAAAAAAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAAGJjcHJ0AAABVAAAAA13dHB0AAABZAAAABRyWFlaAAABeAAAABRnWFlaAAABjAAAABRiWFlaAAABoAAAABRyVFJDAAABtAAAABBnVFJDAAABxAAAABBiVFJDAAAB1AAAABBkZXNjAAAAAAAAAAhUZXN0IFAzAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAdGV4dAAAAABub25lAAAAAFhZWiAAAAAAAAD21gABAAAAANMtWFlaIAAAAAAAAIPeAAA9v////7hYWVogAAAAAAAASsEAALE0AAAKulhZWiAAAAAAAAAoOAAAEQ0AAMi7Y3VydgAAAAAAAAABAjMAAGN1cnYAAAAAAAAAAQIzAABjdXJ2AAAAAAAAAAECMwAA/9sAQwAQCwwODAoQDg0OEhEQExgoGhgWFhgxIyUdKDozPTw5Mzg3QEhcTkBEV0U3OFBtUVdfYmdoZz5NcXlwZHhcZWdj/9sAQwEREhIYFRgvGhovY0I4QmNjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2Nj/8AAEQgADAAQAwEiAAIRAQMRAf/EABYAAQEBAAAAAAAAAAAAAAAAAAAEBv/EABkQAAEFAAAAAAAAAAAAAAAAAAABEhNRYf/EABQBAQAAAAAAAAAAAAAAAAAAAAX/xAAWEQADAAAAAAAAAAAAAAAAAAAAAxX/2gAMAwEAAhEDEQA/AM9Nom0geth62Ox1iNVh/9k=', 'base64')

// Build fixture images once before any test clears PATH.
function makeFixture(format: 'png' | 'jpg' | 'webp' | 'gif', width: number, height: number, extra: string[] = []): Uint8Array<ArrayBuffer> {
  const proc = Bun.spawnSync(['magick', '-size', `${width}x${height}`, 'gradient:#c2593f-#2b5876', ...extra, `${format}:-`])
  if (proc.exitCode !== 0)
    throw new Error(`fixture generation failed for ${format}`)
  return new Uint8Array(proc.stdout)
}

const PNG_400X300 = makeFixture('png', 400, 300)
const JPG_400X300 = makeFixture('jpg', 400, 300)
const WEBP_400X300 = makeFixture('webp', 400, 300)
const GIF_200X100 = makeFixture('gif', 200, 100)
const PNG_ROTATED_20X10 = makeFixture('png', 20, 10, ['-orient', 'RightTop'])

// 200x300 stored JPEG with EXIF Orientation 6 -> 300x200 displayed.
const JPG_ROTATED_200X300 = (() => {
  const stored = makeFixture('jpg', 200, 300)
  const tiff6 = [0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]
  const app1 = [0xFF, 0xE1, 0x00, 2 + 6 + tiff6.length, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff6]
  return new Uint8Array([...stored.subarray(0, 2), ...app1, ...stored.subarray(2)])
})()

// 20x10 stored WebP with VP8X + EXIF Orientation 6 -> 10x20 displayed.
const WEBP_ROTATED_20X10 = (() => {
  const base = makeFixture('webp', 20, 10)
  const vp8 = base.subarray(12)
  const vp8x = new Uint8Array([0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0x08, 0, 0, 0, 19, 0, 0, 9, 0, 0])
  const tiff6 = new Uint8Array([0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
  const exif = new Uint8Array(8 + tiff6.length)
  exif.set([0x45, 0x58, 0x49, 0x46])
  new DataView(exif.buffer).setUint32(4, tiff6.length, true)
  exif.set(tiff6, 8)
  const bodyLen = vp8x.length + vp8.length + exif.length
  const out = new Uint8Array(12 + bodyLen)
  out.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
  new DataView(out.buffer).setUint32(4, bodyLen + 4, true)
  out.set(vp8x, 12)
  out.set(vp8, 12 + vp8x.length)
  out.set(exif, 12 + vp8x.length + vp8.length)
  return out
})()

async function withNoMagick<T>(fn: () => Promise<T>): Promise<T> {
  const prevPath = process.env.PATH
  process.env.PATH = ''
  try {
    return await fn()
  }
  finally {
    process.env.PATH = prevPath
  }
}

async function withTrapMagick<T>(fn: (logPath: string) => Promise<T>): Promise<T> {
  const dir = makeTemp('prunelle-trap-magick-')
  const bin = join(dir, 'bin')
  const logPath = join(dir, 'magick-calls.log')
  mkdirSync(bin)
  writeFileSync(join(bin, 'magick'), `#!/bin/sh\necho "$*" >> "${logPath}"\nexit 1\n`)
  chmodSync(join(bin, 'magick'), 0o755)
  const prevPath = process.env.PATH
  process.env.PATH = bin
  try {
    return await fn(logPath)
  }
  finally {
    process.env.PATH = prevPath
  }
}

describe('Bun.Image native backend (zero ImageMagick for JPEG/PNG/WebP)', () => {
  it('processImage() resizes JPEG, PNG, WebP, and GIF to WebP with EXIF orient and ICC preservation without invoking magick', async () => {
    await withTrapMagick(async (logPath) => {
      const pngOut = await processImage(PNG_400X300, { width: 100, quality: 75 })
      expect(pngOut.type).toBe('image/webp')
      expect(readImageDimensions(new Uint8Array(await pngOut.arrayBuffer()))).toEqual({ width: 100, height: 75 })

      // Height-only resize fits within height without enlarging.
      const heightOnly = await processImage(JPG_400X300, { height: 150 })
      expect(heightOnly.type).toBe('image/webp')
      expect(readImageDimensions(new Uint8Array(await heightOnly.arrayBuffer()))).toEqual({ width: 200, height: 150 })

      const webpOut = await processImage(WEBP_400X300, { width: 200, height: 50 })
      expect(readImageDimensions(new Uint8Array(await webpOut.arrayBuffer()))).toEqual({ width: 67, height: 50 })

      const gifOut = await processImage(GIF_200X100, { width: 80 })
      expect(readImageDimensions(new Uint8Array(await gifOut.arrayBuffer()))).toEqual({ width: 80, height: 40 })

      // EXIF Orientation 6 on JPEG, PNG (orNT), and WebP (EXIF) all auto-orient natively.
      const rotJpg = await processImage(JPG_ROTATED_200X300, { width: 150 })
      expect(readImageDimensions(new Uint8Array(await rotJpg.arrayBuffer()))).toEqual({ width: 150, height: 100 })

      const rotPng = await processImage(PNG_ROTATED_20X10)
      expect(readImageDimensions(new Uint8Array(await rotPng.arrayBuffer()))).toEqual({ width: 10, height: 20 })

      const rotWebp = await processImage(WEBP_ROTATED_20X10)
      expect(readImageDimensions(new Uint8Array(await rotWebp.arrayBuffer()))).toEqual({ width: 10, height: 20 })

      // ICC profile kept, EXIF & GPS dropped.
      const iccBytes = new Uint8Array(await (await processImage(new Uint8Array(PHOTO_ICC_EXIF))).arrayBuffer())
      expect(Buffer.from(iccBytes).includes('ICCP')).toBe(true)
      expect(Buffer.from(iccBytes).includes('EXIF')).toBe(false)
      expect(Buffer.from(iccBytes).includes('GPS')).toBe(false)

      // Trap magick was never called.
      expect(existsSync(logPath)).toBe(false)
    })
  })

  it('reads displayed dimensions via Bun.Image metadata without magick', async () => {
    const dir = makeTemp('prunelle-native-meta-')
    const jpgPath = join(dir, 'rot.jpg')
    const pngPath = join(dir, 'rot.png')
    const webpPath = join(dir, 'rot.webp')
    writeFileSync(jpgPath, JPG_ROTATED_200X300)
    writeFileSync(pngPath, PNG_ROTATED_20X10)
    writeFileSync(webpPath, WEBP_ROTATED_20X10)

    await withTrapMagick(async (logPath) => {
      expect(await nativeImageDimensions(JPG_ROTATED_200X300)).toEqual({ width: 300, height: 200 })
      expect(await nativeImageDimensions(PNG_ROTATED_20X10)).toEqual({ width: 10, height: 20 })
      expect(await nativeImageDimensions(WEBP_ROTATED_20X10)).toEqual({ width: 10, height: 20 })
      expect(await identifyImageAsync(jpgPath)).toEqual({ width: 300, height: 200 })
      expect(await identifyImageAsync(pngPath)).toEqual({ width: 10, height: 20 })
      expect(await identifyImageAsync(webpPath)).toEqual({ width: 10, height: 20 })
      expect(existsSync(logPath)).toBe(false)
    })
  })

  it('builds imported JPEG/PNG/WebP into WebP variants and passes prunelle check with zero magick when formats is ["webp"]', async () => {
    const dir = makeTemp('prunelle-native-build-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/assets'), { recursive: true })
    writeFileSync(join(dir, 'src/assets/a.png'), PNG_400X300)
    writeFileSync(join(dir, 'src/assets/b.jpg'), JPG_ROTATED_200X300)
    writeFileSync(join(dir, 'src/assets/c.webp'), WEBP_400X300)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { images } from ${JSON.stringify(IMAGES_PLUGIN)}
      export default { compliance: { legalNotice: false }, plugins: [images({ widths: [160], formats: ['webp'] })] }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Picture } from ${JSON.stringify(IMAGES_PKG)}
      import a from '../assets/a.png'
      import b from '../assets/b.jpg'
      import c from '../assets/c.webp'
      export const prerender = true
      export default function Home() {
        return <main><Picture src={a} alt="a" /><Picture src={b} alt="b" /><Picture src={c} alt="c" /></main>
      }
    `)

    await withNoMagick(async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const check = await checkProject(dir, { skipTypecheck: true })
        expect(check.ok).toBe(true)
        expect(check.errors).toEqual([])

        const manifest = await build({ root: dir, plugins: [images({ widths: [160], formats: ['webp'] })] })
        expect(warn.mock.calls.flat().join('\n')).not.toContain('ImageMagick')

        const webpAssets = manifest.assets.filter(f => f.startsWith('img/') && f.endsWith('.webp')).sort()
        // Each image produces 160w + original width (a: 400w, b: 300w after EXIF orient, c: 400w).
        expect(webpAssets).toHaveLength(6)
        const b300 = webpAssets.find(f => f.includes('b-') && f.endsWith('-300w.webp'))!
        expect(b300).toBeDefined()
        expect(readImageDimensions(new Uint8Array(readFileSync(join(dir, 'dist/client', b300))))).toEqual({ width: 300, height: 200 })
      }
      finally {
        warn.mockRestore()
      }
    })
  })

  it('serves /_img WebP variants and encodeVariantToBytesAsync() natively without magick', async () => {
    const dir = makeTemp('prunelle-native-runtime-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Picture } from ${JSON.stringify(IMAGES_PKG)}
      export default function Home() { return <Picture src="/files/hero.jpg" alt="Hero" sizes="50vw" /> }
    `)
    const samplePath = join(dir, 'sample.png')
    writeFileSync(samplePath, PNG_400X300)

    await withNoMagick(async () => {
      const files = createFiles()
      const app = await testApp({ root: dir, plugins: [files, images({ widths: [150, 320], formats: ['avif', 'webp'] })] })
      await files.put(JPG_ROTATED_200X300, { key: 'hero.jpg', public: true })

      // WebP request succeeds natively with 200 image/webp (no redirect).
      const webpRes = await app.get('/_img?src=%2Ffiles%2Fhero.jpg&w=150&f=webp')
      expect(webpRes.status).toBe(200)
      expect(webpRes.headers.get('content-type')).toBe('image/webp')
      expect(readImageDimensions(new Uint8Array(await webpRes.arrayBuffer()))).toEqual({ width: 150, height: 100 })

      // AVIF on Linux without magick falls back to redirecting to the original source.
      if (process.platform === 'linux') {
        const avifRes = await app.get('/_img?src=%2Ffiles%2Fhero.jpg&w=150&f=avif')
        expect(avifRes.status).toBe(302)
        expect(avifRes.headers.get('location')).toBe('/files/hero.jpg')
      }

      // Runtime encodeVariantToBytesAsync encodes WebP natively without magick.
      const encoded = await encodeVariantToBytesAsync(samplePath, 120, 'webp', 80)
      expect(encoded).toBeDefined()
      expect(readImageDimensions(encoded!)).toEqual({ width: 120, height: 90 })

      // Prerender optimizeImageFile encodes WebP natively without magick.
      const mdDir = makeTemp('prunelle-native-md-')
      mkdirSync(join(mdDir, 'src/routes'), { recursive: true })
      const mdImg = join(mdDir, 'photo.png')
      writeFileSync(mdImg, PNG_400X300)
      writeFileSync(join(mdDir, 'src/routes/index.tsx'), `
        import { optimizeImageFile } from ${JSON.stringify(IMAGES_PLUGIN)}
        export const prerender = true
        export default function Home() {
          const hero = optimizeImageFile(${JSON.stringify(mdImg)}, { widths: [160], formats: ['webp'] })
          return <main><img src={hero.src} srcset={hero.webpSrcset} width={hero.width} height={hero.height} alt="" /></main>
        }
      `)
      const manifest = await build({ root: mdDir, plugins: [images({ widths: [160], formats: ['webp'] })] })
      const mdWebps = manifest.publicFiles.filter(f => f.startsWith('img/') && f.endsWith('.webp'))
      expect(mdWebps).toHaveLength(2)
      const w160 = mdWebps.find(f => f.endsWith('-160w.webp'))!
      expect(readImageDimensions(new Uint8Array(readFileSync(join(mdDir, 'dist/public', w160))))).toEqual({ width: 160, height: 120 })
    })
  })

  it('embeds zero-JS ThumbHash placeholders on build when images({ placeholder: "blur" }) is set and renders safe inline blur styles', async () => {
    const dir = makeTemp('prunelle-native-placeholder-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/assets'), { recursive: true })
    writeFileSync(join(dir, 'src/assets/hero.png'), PNG_400X300)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { images } from ${JSON.stringify(IMAGES_PLUGIN)}
      export default { compliance: { legalNotice: false }, plugins: [images({ widths: [160], formats: ['webp'], placeholder: 'blur' })] }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Picture } from ${JSON.stringify(IMAGES_PKG)}
      import hero from '../assets/hero.png'
      export const prerender = true
      export default function Home() {
        return (
          <main>
            <Picture src={hero} alt="blurred" placeholder="blur" style={{ borderRadius: '8px' }} />
            <Picture src={hero} alt="plain" placeholder="none" />
            <Picture src={hero} alt="unsafe" placeholder="https://evil.example/track.png" />
          </main>
        )
      }
    `)

    await withNoMagick(async () => {
      const app = await testApp({ root: dir, plugins: [images({ widths: [160], formats: ['webp'], placeholder: 'blur' })] })
      try {
        const html = await (await app.get('/')).text()
        const imgs = [...html.matchAll(/<img\b[^>]*>/g)].map(m => m[0])
        expect(imgs).toHaveLength(3)
        expect(imgs[0]).toContain('background-image:url(data:image/png;base64,')
        expect(imgs[0]).toContain('background-size:cover')
        expect(imgs[0]).toContain('border-radius:8px')
        expect(imgs[1]).not.toContain('background-image')
        expect(imgs[2]).not.toContain('evil.example')
        expect(imgs[2]).not.toContain('background-image')
      }
      finally {
        await app.dispose()
      }
    })
  })
})
