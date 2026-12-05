import { describe, expect, it } from 'bun:test'
import { testApp, testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-dev-hydrate-src-')

describe('devServer & hydration end-to-end in Chromium (#22)', () => {
  it('production testApp emits zero data-pru-src; dev testBrowser hydrates islands cleanly with data-pru-src on SSR and dynamic DOM nodes', async () => {
    const dir = fixtures.makeApp({
      'src/components/Counter.tsx': [
        'import { signal } from \'prunelle\'',
        'export function Counter() {',
        '  const items = signal([\'a\'])',
        '  return (',
        '    <section class="counter">',
        '      <button type="button" onClick={() => { items.value = [...items.value, `item-${items.value.length}`] }}>Add ({items.value.length})</button>',
        '      <ul>{items.value.map(item => <li key={item}>{item}</li>)}</ul>',
        '    </section>',
        '  )',
        '}',
      ].join('\n'),
      'src/routes/index.tsx': [
        'import { signal } from \'prunelle\'',
        'import { Counter } from \'../components/Counter\'',
        '',
        'export async function load() {',
        '  return { heading: \'Hydrate Dev\' }',
        '}',
        '',
        'export function LocalToggle() {',
        '  const open = signal(false)',
        '  return (',
        '    <div>',
        '      <button id="toggle" type="button" onClick={() => { open.value = !open.value }}>Toggle</button>',
        '      {open.value && <p id="revealed">Shown</p>}',
        '    </div>',
        '  )',
        '}',
        '',
        'export default function Home({ data }: { data: { heading: string } }) {',
        '  return <main><h1>{data.heading}</h1><Counter /><LocalToggle /></main>',
        '}',
      ].join('\n'),
    }, { prefix: 'prunelle-dev-hydrate-src-', linkWorkspace: true })

    // Production build has zero data-pru-src anywhere
    const prod = await testApp({ root: dir })
    const prodHtml = await (await prod.get('/')).text()
    expect(prodHtml).not.toContain('data-pru-src')
    for (const file of prod.manifest?.assets ?? []) {
      if (file.endsWith('.js')) {
        const jsRes = await prod.get(`/_pru/${file}`)
        expect(jsRes.status).toBe(200)
        expect(await jsRes.text()).not.toContain('data-pru-src')
      }
    }

    // Dev browser test: hydrates islands with zero errors and keeps exact data-pru-src on SSR + dynamic nodes
    const browser = await testBrowser({ root: dir, dev: true })
    try {
      const page = await browser.open('/')
      try {
        expect(page.errors).toEqual([])
        const initial = await page.evaluate(() => ({
          h1: document.querySelector('h1')?.getAttribute('data-pru-src'),
          section: document.querySelector('section.counter')?.getAttribute('data-pru-src'),
          li: document.querySelector('li')?.getAttribute('data-pru-src'),
          toggleBtn: document.querySelector('#toggle')?.getAttribute('data-pru-src'),
        }))
        expect(initial.h1).toBe('src/routes/index.tsx:19:16')
        expect(initial.section).toBe('src/components/Counter.tsx:5:5')
        expect(initial.li).toBe('src/components/Counter.tsx:7:36')
        expect(initial.toggleBtn).toBe('src/routes/index.tsx:12:7')

        // Interactive island update creates new <li> with exact data-pru-src from compiled DOM template
        await page.click('section.counter button')
        expect(await page.text('section.counter button')).toBe('Add (2)')
        const liSrcs = await page.evaluate(() => [...document.querySelectorAll('li')].map(el => el.getAttribute('data-pru-src')))
        expect(liSrcs).toEqual([
          'src/components/Counter.tsx:7:36',
          'src/components/Counter.tsx:7:36',
        ])

        // Same-file island conditional render keeps exact line number despite pruned load() above it!
        await page.click('#toggle')
        await page.waitFor('#revealed')
        const revealedSrc = await page.evaluate(() => document.querySelector('#revealed')?.getAttribute('data-pru-src'))
        expect(revealedSrc).toBe('src/routes/index.tsx:13:22')
        expect(page.errors).toEqual([])
      }
      finally {
        await page.close()
      }
    }
    finally {
      await browser.close()
    }
  })
})
