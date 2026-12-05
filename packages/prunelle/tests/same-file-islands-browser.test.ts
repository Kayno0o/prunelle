// Browser test for same-file islands (#3661).

import { describe, expect, it } from 'bun:test'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-3661-')

// Unit is static and rendered both by the static sections and inside the widget, so its HTML must carry markers for the widget to claim.
const repro = {
  'src/routes/index.tsx': [
    'import { signal } from \'prunelle\'',
    'function Unit({ n }: { n: number }) { return <small>{n} {n === 1 ? \'click\' : \'clicks\'}</small> }',
    'function Counter({ start }: { start: number }) { const n = signal(start); return <button type="button" class="count" aria-label="Count" onClick={() => n.value++}><Unit n={n.value} /></button> }',
    'function Section({ n }: { n: number }) { return <section><h2>Static section heading {n}</h2><p>Plain prose, <Unit n={n} /> so far.</p><Counter start={n} /></section> }',
    'export default function Home() { return <main>{[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(n => <Section n={n} />)}</main> }',
  ].join('\n'),
}

describe('a same-file widget is its own island (#3661 — browser)', () => {
  it('clicks a same-file widget in the browser, the page calling server code at its top level', async () => {
    const dir = fixtures.makeApp({
      'prunelle.config.ts': 'export default { compliance: { legalNotice: false } }\n',
      'src/lib/host.ts': 'import { hostname } from \'node:os\'\nexport const host = (): string => hostname()\n',
      'src/routes/index.tsx': `import { host } from '../lib/host'\nconst where = host()\n${repro['src/routes/index.tsx'].replace('<main>', '<main data-host={where}>')}`,
    }, { linkWorkspace: true })
    const browser = await testBrowser({ root: dir })
    try {
      const page = await browser.open('/')
      await page.click('section:nth-of-type(3) .count')
      await page.waitFor(() => document.querySelectorAll('.count')[2]?.textContent === '4 clicks')
      expect(await page.evaluate(() => [...document.querySelectorAll('.count')].slice(0, 4).map(b => b.textContent).join(','))).toBe('1 click,2 clicks,4 clicks,4 clicks')
      expect(page.errors).toEqual([])
    }
    finally {
      await browser.close()
    }
  }, 60_000)
})
