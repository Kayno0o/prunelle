// Browser test for the runtime feature flags (#536): an island rendering SVG through a barrel keeps its SVG path.

import { describe, expect, it } from 'bun:test'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-536-')

describe('an island that renders SVG reached through a barrel (#536 - browser)', () => {
  it('draws the svg in the SVG namespace once the island adds it', async () => {
    const dir = fixtures.makeApp({
      'prunelle.config.ts': 'export default { compliance: { legalNotice: false } }\n',
      'src/ui/Icon.tsx': 'export function Icon() { return <svg id="icon" viewBox="0 0 1 1"><path d="M0 0h1v1z" /></svg> }\n',
      'src/ui/Other.tsx': 'export function Other() { return <svg viewBox="0 0 1 1"><circle r="1" /></svg> }\n',
      'src/ui/index.ts': 'export { Icon } from \'./Icon\'\nexport { Other } from \'./Other\'\n',
      'src/components/Toggle.tsx': [
        'import { signal } from \'prunelle\'',
        'import { Icon } from \'../ui\'',
        'export default function Toggle() {',
        '  const on = signal(false)',
        '  return <div><button type="button" id="go" onClick={() => { on.value = true }}>show</button>{on.value ? <Icon /> : null}</div>',
        '}',
      ].join('\n'),
      'src/routes/index.tsx': 'import Toggle from \'../components/Toggle\'\nexport default function Home() { return <main><Toggle /></main> }\n',
    }, { linkWorkspace: true })
    const browser = await testBrowser({ root: dir })
    try {
      const page = await browser.open('/')
      await page.click('#go')
      await page.waitFor(() => document.querySelector('#icon path') !== null)
      expect(await page.evaluate(() => document.querySelector('#icon path')!.namespaceURI)).toBe('http://www.w3.org/2000/svg')
      expect(page.errors).toEqual([])
    }
    finally {
      await browser.close()
    }
  }, 60_000)
})
