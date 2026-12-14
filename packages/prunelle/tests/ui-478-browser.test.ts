import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { ui } from '../../ui/src/plugin'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const fixtures = useTempFixtures('prunelle-ui-478-browser-')

describe('the interactive components in a browser (#478)', () => {
  let browser: BrowserTest | undefined

  beforeAll(async () => {
    const dir = fixtures.makeApp({
      'src/routes/index.tsx': `
      import { Button, CopyButton, FileDrop, Tooltip } from ${JSON.stringify(UI_ENTRY)}
      export default function Home() {
        return (
          <main>
            <p>A page with room above its first control.</p><p>One line.</p><p>Two lines.</p><p>Three lines.</p>
            <Tooltip label="Removes the post for good"><Button id="remove">Remove</Button></Tooltip>
            <CopyButton value="https://prunelle.dev">Copy link</CopyButton>
            <FileDrop name="files" accept="image/*,.pdf" maxSize={1000} multiple />
          </main>
        )
      }
    `,
    }, { prefix: 'prunelle-478-browser-' })
    browser = await testBrowser({ root: dir, plugins: [ui()] })
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
  })

  it('CopyButton copies the value, says so in its text and in a live region, then goes back', async () => {
    if (browser === undefined)
      return
    const page = await browser.open('/')
    await page.evaluate(() => {
      const copied: string[] = []
      Object.defineProperty(window, 'copied', { value: copied })
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { copied.push(text) } }, configurable: true })
    })
    expect(await page.evaluate(() => document.querySelector('[role="status"].pru-sr-only')?.getAttribute('aria-live'))).toBe('polite')
    await page.click('[data-ui="button"]:has-text("Copy link")')
    await page.waitFor(() => document.querySelector('[data-copied="true"]')?.textContent === 'Copied')
    expect(await page.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual(['https://prunelle.dev'])
    expect(await page.evaluate(() => document.querySelector('[role="status"].pru-sr-only')?.textContent)).toBe('Copied')
    await page.waitFor(() => document.querySelector('[data-copied]') === null && document.querySelector('[role="status"].pru-sr-only')?.textContent === '')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('CopyButton says when the clipboard refuses', async () => {
    if (browser === undefined)
      return
    const page = await browser.open('/')
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true }))
    await page.click('[data-ui="button"]:has-text("Copy link")')
    await page.waitFor(() => document.querySelector('[role="status"].pru-sr-only')?.textContent === 'Copy failed')
    expect(await page.evaluate(() => document.querySelector('[data-copied]'))).toBeNull()
  }, 30_000)

  it('CopyButton says when there is no clipboard API (#562)', async () => {
    if (browser === undefined)
      return
    const page = await browser.open('/')
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }))
    await page.click('[data-ui="button"]:has-text("Copy link")')
    await page.waitFor(() => document.querySelector('[role="status"].pru-sr-only')?.textContent === 'Copy failed')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('Tooltip shows on hover and on keyboard focus, above its trigger, and Escape dismisses it', async () => {
    if (browser === undefined)
      return
    const page = await browser.open('/')
    const visible = () => page.evaluate(() => getComputedStyle(document.querySelector('[role="tooltip"]')!).visibility === 'visible')
    expect(await visible()).toBe(false)
    expect(await page.evaluate(() => document.getElementById('remove')!.getAttribute('aria-describedby') === document.querySelector('[role="tooltip"]')!.id)).toBe(true)

    await page.hover('#remove')
    await page.waitFor(() => getComputedStyle(document.querySelector('[role="tooltip"]')!).visibility === 'visible')
    expect(await page.evaluate(() => {
      const el = document.querySelector('[role="tooltip"]')!
      const tip = el.getBoundingClientRect()
      const trigger = document.getElementById('remove')!.getBoundingClientRect()
      // Above the trigger, over it, and kept inside the viewport although centring on it would not fit.
      return tip.bottom <= trigger.top && tip.left >= 0 && tip.left < trigger.right && tip.right > trigger.left
    })).toBe(true)
    await page.press('Escape')
    await page.waitFor(() => getComputedStyle(document.querySelector('[role="tooltip"]')!).visibility === 'hidden')

    // Away and back: a dismissed tooltip shows again, and so does one reached by Tab.
    await page.hover('main')
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.press('Tab')
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('remove')
    await page.waitFor(() => getComputedStyle(document.querySelector('[role="tooltip"]')!).visibility === 'visible')
    await page.press('Escape')
    await page.waitFor(() => getComputedStyle(document.querySelector('[role="tooltip"]')!).visibility === 'hidden')
    expect(page.errors).toEqual([])
  }, 30_000)

  it('FileDrop is reached by Tab, keeps the files that pass and names the ones that do not', async () => {
    if (browser === undefined)
      return
    const page = await browser.open('/')
    // Tab from the copy button: the input is the next stop, with a ring on its zone.
    await page.click('#remove')
    await page.press('Tab')
    await page.press('Tab')
    expect(await page.evaluate(() => (document.activeElement as HTMLInputElement | null)?.type)).toBe('file')
    expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-part="zone"]')!).outlineStyle)).toBe('solid')

    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
      const transfer = new DataTransfer()
      transfer.items.add(new File(['x'], 'ok.png', { type: 'image/png' }))
      transfer.items.add(new File(['x'], 'notes.pdf', { type: '' }))
      transfer.items.add(new File(['x'.repeat(2000)], 'big.png', { type: 'image/png' }))
      transfer.items.add(new File(['x'], 'run.exe', { type: 'application/x-msdownload' }))
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await page.waitFor(() => document.querySelector('[data-part="error"]')?.textContent !== '')
    expect(await page.text('[data-part="status"]')).toBe('Selected: ok.png, notes.pdf')
    const error = await page.text('[data-part="error"]')
    expect(error).toContain('big.png is larger than 1 kB.')
    expect(error).toContain('run.exe is not an accepted type.')
    expect(await page.evaluate(() => [...document.querySelector<HTMLInputElement>('input[type="file"]')!.files!].map(f => f.name))).toEqual(['ok.png', 'notes.pdf'])
    expect(await page.evaluate(() => document.querySelector('[data-part="error"]')?.getAttribute('role'))).toBe('alert')
    expect(page.errors).toEqual([])
  }, 30_000)
})
