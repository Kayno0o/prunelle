import { renderSearchPage } from '@prunellejs/search'
import { describe, expect, it } from 'bun:test'
import { chromium } from 'playwright-core'
import { findChrome } from './helpers/chrome'

describe('#112 the standalone /search page is readable and labelled', () => {
  const chromePath = findChrome() ?? ''
  const html = renderSearchPage({
    action: '/search',
    query: 'bun',
    locale: 'en',
    hits: [{ url: '/a', title: 'Bun guide', excerpt: 'Run bun.', score: 1, headings: [], locale: 'en', matchedTerms: ['bun'] }],
  })

  it.skipIf(chromePath === '')('reaches 4.5:1 on the button, 3:1 on the field edge, shows the label and keeps the list in both schemes', async () => {
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.setContent(html)
        const seen = await page.evaluate(() => {
          const rgb = (c: string) => (c.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number)
          const lum = (c: string) => {
            const [r, g, b] = rgb(c).map((v) => {
              const s = v / 255
              return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
            })
            return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
          }
          const ratio = (a: string, b: string) => {
            const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
            return Math.round(((hi! + 0.05) / (lo! + 0.05)) * 100) / 100
          }
          const style = (sel: string) => getComputedStyle(document.querySelector(sel)!)
          const page = style('body').backgroundColor
          return {
            button: ratio(style('button[type=submit]').color, style('button[type=submit]').backgroundColor) >= 4.5,
            edge: ratio(style('input[type=search]').borderTopColor, page) >= 3,
            label: document.querySelector('label[for="pru-search-q"]')!.getBoundingClientRect().height > 1,
            list: document.querySelector('ol')!.getAttribute('role'),
          }
        })
        expect(seen, colorScheme).toEqual({ button: true, edge: true, label: true, list: 'list' })
      }
    }
    finally {
      await browser.close()
    }
  })
})
