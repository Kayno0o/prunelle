// An island renders an optimised image: `<Picture>` and `image()` live in the browser-safe entry of @prunellejs/images (#439).

import { describe, expect, it } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-images-island-')

// A 2x3 GIF: kept as is by the pipeline, so the test needs no `magick`.
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x03, 0x00, 0x80, 0x00, 0x00, 0xFF, 0xFF, 0xFF, 0x00, 0x00, 0x00, 0x2C, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x02, 0x02, 0x4C, 0x01, 0x00, 0x3B])

const files = {
  'prunelle.config.ts': [
    'import { images } from \'@prunellejs/images/plugin\'',
    'export default { compliance: { legalNotice: false }, plugins: [images()] }',
    '',
  ].join('\n'),
  'src/components/Gallery.tsx': [
    'import { image, Picture } from \'@prunellejs/images\'',
    'import { signal } from \'prunelle\'',
    'import dot from \'../assets/dot.gif\'',
    'export function Gallery() {',
    '  const n = signal(0)',
    '  return (',
    '    <section>',
    '      <Picture src={dot} alt="A dot" class="pic" />',
    '      <img {...image(dot)} alt="Plain" class="plain" />',
    '      <button type="button" class="more" onClick={() => n.value++}>{n.value} clicks</button>',
    '    </section>',
    '  )',
    '}',
    '',
  ].join('\n'),
  'src/routes/index.tsx': [
    'import { Gallery } from \'../components/Gallery\'',
    'export default function Home() { return <main><Gallery /></main> }',
    '',
  ].join('\n'),
}

function makeApp(): string {
  const dir = fixtures.makeApp(files, { linkWorkspace: true })
  mkdirSync(join(dir, 'src/assets'), { recursive: true })
  writeFileSync(join(dir, 'src/assets/dot.gif'), GIF)
  return dir
}

describe('an island rendering @prunellejs/images (#439)', () => {
  it('hydrates in a real browser', async () => {
    const browser = await testBrowser({ root: makeApp() })
    try {
      const page = await browser.open('/')
      await page.click('.more')
      await page.waitFor(() => document.querySelector('.more')?.textContent === '1 clicks')
      expect(await page.evaluate(() => document.querySelector('picture img')?.getAttribute('alt'))).toBe('A dot')
      expect(page.errors).toEqual([])
    }
    finally {
      await browser.close()
    }
  }, 90_000)

  it('keeps the image tooling out of the island bundle', async () => {
    const dir = makeApp()
    const manifest = await build({ root: dir })
    const scripts = manifest.assets.filter(name => name.endsWith('.js'))
    expect(scripts.length).toBeGreaterThan(0)
    for (const name of scripts)
      expect(readFileSync(join(dir, 'dist/client', name), 'utf8')).not.toMatch(/magick|node:fs|rsvg-convert/)
  }, 90_000)
})
