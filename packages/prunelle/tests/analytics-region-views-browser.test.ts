// A <Region> swap that keeps the page's path is not a page view; one that moves to another path, and a spa navigation, count once (#443).

import type { BrowserPage, BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testBrowser } from '../src/test/index'
import { until } from './helpers/until'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-analytics-region-'))
const ANALYTICS = join(import.meta.dir, '../../plugin-analytics/src/index.ts')
const SPA = join(import.meta.dir, '../../plugin-spa/src/index.ts')
let browser: BrowserTest

beforeAll(async () => {
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  writeFileSync(join(dir, 'prunelle.config.ts'), `
    import { defineConfig } from 'prunelle/config'
    import { analytics, custom } from ${JSON.stringify(ANALYTICS)}
    import { spa } from ${JSON.stringify(SPA)}
    const seen = []
    const probe = { name: 'probe', server(api) { api.route('GET', '/_seen', ctx => ctx.json(seen)) } }
    const provider = custom({ requiresConsent: false, sendPageview: pv => { seen.push(pv.path) } })
    export default defineConfig({ plugins: [spa(), analytics({ provider, ignoreBots: false }), probe] })
  `)
  const page = (name: string, other: string) => `
    import { Region } from 'prunelle'
    import type { RequestContext } from 'prunelle/server'
    export function load(ctx: RequestContext) { return { n: ctx.url.searchParams.get('n') ?? '1' } }
    export default function Page({ data }: { data: { n: string } }) {
      return <main><h1>${name}</h1><a id="filter" href="/${name}?n=2" data-pru-target="pane">Filter</a><a id="move" href="/${other}" data-pru-target="pane">Move</a><a id="nav" href="/t">T</a><Region name="pane"><p id="n">${name} n={data.n}</p></Region></main>
    }
  `
  writeFileSync(join(dir, 'src/routes/r.tsx'), page('r', 's'))
  writeFileSync(join(dir, 'src/routes/s.tsx'), page('s', 'r'))
  writeFileSync(join(dir, 'src/routes/t.tsx'), 'export default function T() { return <main><h1>t</h1></main> }')
  browser = await testBrowser({ root: dir })
}, 90_000)

afterAll(async () => {
  await browser?.close()
  rmSync(dir, { recursive: true, force: true })
})

const click = (page: BrowserPage, id: string) => page.evaluate(`document.getElementById(${JSON.stringify(id)}).click()`)
const seen = async (): Promise<string[]> => await (await fetch(`${browser.origin}/_seen`)).json() as string[]

describe('page views and <Region> swaps (#443)', () => {
  it('counts a swap that changes the path once, a swap that keeps it never, and a spa navigation once', async () => {
    const page = await browser.open('/r')
    await until(async () => (await seen()).length >= 1)
    expect(await seen()).toEqual(['/r'])

    await click(page, 'filter')
    await page.waitFor(() => document.getElementById('n')?.textContent === 'r n=2')
    await Bun.sleep(300)
    expect(await seen()).toEqual(['/r'])

    await click(page, 'move')
    await page.waitFor(() => document.getElementById('n')?.textContent === 's n=1')
    await until(async () => (await seen()).length >= 2)
    await Bun.sleep(300)
    expect(await seen()).toEqual(['/r', '/s'])

    await click(page, 'nav')
    await page.waitFor(() => document.querySelector('h1')?.textContent === 't')
    await until(async () => (await seen()).length >= 3)
    await Bun.sleep(300)
    expect(await seen()).toEqual(['/r', '/s', '/t'])
  }, 30_000)

  it('counts a back and a forward step that move a region to another path, once each', async () => {
    const before = (await seen()).length
    const page = await browser.open('/r')
    await until(async () => (await seen()).length >= before + 1)
    await click(page, 'move')
    await page.waitFor(() => document.getElementById('n')?.textContent === 's n=1')
    await until(async () => (await seen()).length >= before + 2)

    await page.evaluate('history.back()')
    await page.waitFor(() => document.getElementById('n')?.textContent === 'r n=1')
    await until(async () => (await seen()).length >= before + 3)
    await Bun.sleep(300)
    expect((await seen()).slice(before)).toEqual(['/r', '/s', '/r'])

    await page.evaluate('history.forward()')
    await page.waitFor(() => document.getElementById('n')?.textContent === 's n=1')
    await until(async () => (await seen()).length >= before + 4)
    await Bun.sleep(300)
    expect((await seen()).slice(before)).toEqual(['/r', '/s', '/r', '/s'])
  }, 30_000)
})
