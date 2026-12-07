import type { ServerErrorInfo } from '../src/plugins/index'
import { beforeAll, describe, expect, it } from 'bun:test'
import { chromium } from 'playwright-core'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'
import { findChrome } from './helpers/chrome'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('pru-csp-report-browser-')

describe('security.cspReports sends CSP violations to onError in Chromium (#353)', () => {
  let dir: string

  beforeAll(async () => {
    dir = fixtures.makeApp({
      'src/routes/index.tsx': `export default function Home() { return <main><img src="https://images.example.com/cat.png" alt="" /></main> }`,
    }, { prefix: 'pru-csp-report-' })
    await build({ root: dir, prerender: false })
  })

  it('receives what Chromium sends for a blocked image', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const errors: ServerErrorInfo[] = []
    const server = await createServer({ root: dir, security: { cspReports: true }, onError: info => void errors.push(info) })
    const listening = server.serve(0)
    const browser = await chromium.launch({ headless: true, executablePath: chromePath, args: ['--short-reporting-delay'], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
    try {
      const page = await browser.newPage()
      await page.goto(`http://localhost:${listening.port}/`)
      for (let tries = 0; tries < 100 && errors.length === 0; tries++)
        await Bun.sleep(50)
      expect(errors.map(e => [e.source, (e.error as Error).message])).toEqual([['csp', `CSP violation: img-src blocked https://images.example.com/cat.png on http://localhost:${listening.port}/`]])
    }
    finally {
      await browser.close()
      listening.stop(true)
    }
  }, 30_000)
})
