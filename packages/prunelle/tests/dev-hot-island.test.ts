// An edit to an island's file swaps the island in the open page and keeps its signals; any other edit still reloads it (#350).

import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { devServer } from '../src/dev/index'

const repoRoot = join(import.meta.dir, '../../..')
const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const counter = (label: string, initial: string): string =>
  `import { signal } from 'prunelle'\nexport default function Counter({ start }: { start: number }) { const n = signal(${initial}); return <button type="button" class="count" onClick={() => n.value++}>${label} {n.value}</button> }\n`
const home = (title: string): string =>
  `import Counter from './counter'\nexport default function Home() { return <main><h1>${title}</h1><Counter start={1} /></main> }\n`

function appDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-350-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'prunelle.config.ts'), 'export default { compliance: { legalNotice: false } }\n')
  writeFileSync(join(dir, 'src/routes/index.tsx'), home('Home'))
  writeFileSync(join(dir, 'src/routes/counter.tsx'), counter('count', 'start'))
  return dir
}

const chrome = [process.env.BUN_CHROME_PATH, '/usr/bin/chromium'].find(p => p !== undefined && existsSync(p))
const marker = (): number | undefined => (window as unknown as { marker?: number }).marker

describe.skipIf(chrome === undefined)('prunelle dev hot swap of an island (#350)', () => {
  it('swaps an edited island keeping its signal, reloads when the declaration or a server-only file changes', async () => {
    const dir = appDir()
    const dev = await devServer({ root: dir, port: 0 })
    const { chromium } = await import('playwright-core')
    const browser = await chromium.launch({ headless: true, executablePath: chrome! })
    try {
      const page = await (await browser.newContext()).newPage()
      await page.goto(dev.url, { waitUntil: 'load' })
      await page.waitForFunction(() => (document.querySelector('pru-island') as unknown as { _d?: unknown })._d !== undefined)
      await page.click('.count')
      await page.click('.count')
      await page.evaluate(() => { (window as unknown as { marker: number }).marker = 1 })
      expect(await page.innerText('.count')).toBe('count 3')

      // The markup changes: the island is swapped, the page is not reloaded, the signal keeps 3.
      writeFileSync(join(dir, 'src/routes/counter.tsx'), counter('total', 'start'))
      await page.waitForFunction(() => document.querySelector('.count')?.textContent?.startsWith('total'))

      expect(await page.innerText('.count')).toBe('total 3')
      await page.click('.count')
      expect(await page.innerText('.count')).toBe('total 4')
      expect(await page.evaluate(marker)).toBe(1)

      // The signal's declaration changes: it starts over, and the swap still holds.
      writeFileSync(join(dir, 'src/routes/counter.tsx'), counter('total', 'start + 10'))
      await page.waitForFunction(() => document.querySelector('.count')?.textContent === 'total 11')
      expect(await page.evaluate(marker)).toBe(1)

      // The island and a page that is no island change in one save: the page reloads.
      writeFileSync(join(dir, 'src/routes/counter.tsx'), counter('sum', 'start + 10'))
      writeFileSync(join(dir, 'src/routes/index.tsx'), home('Hello'))
      await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Hello')
      expect(await page.evaluate(marker)).toBeUndefined()
      await page.evaluate(() => { (window as unknown as { marker: number }).marker = 1 })

      // A file that is no island: the page reloads.
      writeFileSync(join(dir, 'src/routes/index.tsx'), home('Welcome'))
      await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Welcome')
      expect(await page.evaluate(marker)).toBeUndefined()
    }
    finally {
      await browser.close()
      await dev.stop()
    }
  }, 60_000)

  it('keeps one module signal for two islands after one of them is swapped', async () => {
    const dir = appDir()
    writeFileSync(join(dir, 'src/routes/_shared.ts'), `import { signal } from 'prunelle'\nexport const shared = signal(0)\n`)
    const island = (cls: string, label: string): string =>
      `import { shared } from './_shared'\nexport default function Island() { return <button type="button" class="${cls}" onClick={() => shared.value++}>${label} {shared.value}</button> }\n`
    writeFileSync(join(dir, 'src/routes/a.tsx'), island('a', 'a'))
    writeFileSync(join(dir, 'src/routes/b.tsx'), island('b', 'b'))
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import A from './a'\nimport B from './b'\nexport default function Home() { return <main><A /><B /></main> }\n`)
    const dev = await devServer({ root: dir, port: 0 })
    const { chromium } = await import('playwright-core')
    const browser = await chromium.launch({ headless: true, executablePath: chrome! })
    try {
      const page = await (await browser.newContext()).newPage()
      await page.goto(dev.url, { waitUntil: 'load' })
      await page.waitForFunction(() => [...document.querySelectorAll('pru-island')].every(el => (el as unknown as { _d?: unknown })._d !== undefined))
      await page.click('.a')
      await page.evaluate(() => { (window as unknown as { marker: number }).marker = 1 })
      writeFileSync(join(dir, 'src/routes/a.tsx'), island('a', 'alpha'))
      await page.waitForFunction(() => document.querySelector('.a')?.textContent?.startsWith('alpha'))
      expect(await page.evaluate(marker)).toBe(1)
      expect(await page.innerText('.a')).toBe('alpha 1')
      await page.click('.a')
      expect(await page.innerText('.b')).toBe('b 2')
      await page.click('.b')
      expect(await page.innerText('.a')).toBe('alpha 3')
    }
    finally {
      await browser.close()
      await dev.stop()
    }
  }, 60_000)

  it('reloads when a file edited with its island also exports static markup', async () => {
    const dir = appDir()
    const file = (badge: string, label: string): string =>
      `import { signal } from 'prunelle'\nexport function Badge() { return <p class="badge">${badge}</p> }\nexport default function Counter() { const n = signal(0); return <button type="button" class="count" onClick={() => n.value++}>${label} {n.value}</button> }\n`
    writeFileSync(join(dir, 'src/routes/counter.tsx'), file('one', 'count'))
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import Counter, { Badge } from './counter'\nexport default function Home() { return <main><Badge /><Counter /></main> }\n`)
    const dev = await devServer({ root: dir, port: 0 })
    const { chromium } = await import('playwright-core')
    const browser = await chromium.launch({ headless: true, executablePath: chrome! })
    try {
      const page = await (await browser.newContext()).newPage()
      await page.goto(dev.url, { waitUntil: 'load' })
      await page.waitForFunction(() => (document.querySelector('pru-island') as unknown as { _d?: unknown })._d !== undefined)
      await page.evaluate(() => { (window as unknown as { marker: number }).marker = 1 })
      writeFileSync(join(dir, 'src/routes/counter.tsx'), file('two', 'total'))
      await page.waitForFunction(() => document.querySelector('.count')?.textContent?.startsWith('total'))
      expect(await page.innerText('.badge')).toBe('two')
      expect(await page.evaluate(marker)).toBeUndefined()
    }
    finally {
      await browser.close()
      await dev.stop()
    }
  }, 60_000)
})
