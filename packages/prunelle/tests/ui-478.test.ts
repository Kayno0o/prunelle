import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { initialsOf } from '../../ui/src/Avatar'
import { pageWindow } from '../../ui/src/Pagination'
import { ui, UI_COMPONENT_PARTS, UI_EXPORT_TO_PARTS } from '../../ui/src/plugin'
import { encodeQr } from '../../ui/src/qr'
import { testApp, testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')

// Matrices of the reference encoder (qrcode-generator, byte mode, level M): one hex number per row, or a hash of the rows joined by newlines for the larger ones.
const HEX_VECTORS: Array<{ value: string, mask?: number, rows: string[] }> = [
  { value: 'A', mask: 4, rows: ['1fda7f', '104c41', '174f5d', '175c5d', '175d5d', '105e41', '1fd57f', '001700', '1172f9', '05132b', '1ec67c', '1c28d6', '1df1c7', '0015c7', '1fd982', '104f2a', '175e7f', '174b2b', '17427c', '1048d4', '1fd5c5'] },
  { value: 'HELLO WORLD', mask: 3, rows: ['1fd17f', '105141', '17405d', '17555d', '174e5d', '104741', '1fd57f', '001f00', '16eb4b', '0c2fec', '00faa3', '15b22a', '116d85', '001665', '1fd7f0', '105caf', '174948', '175c4e', '175924', '104ef1', '1fdaa0'] },
  { value: 'https://prunelle.dev', rows: ['1fdbc7f', '1048441', '1756c5d', '174de5d', '1749d5d', '105f541', '1fd557f', '0000500', '1468325', '173d7eb', '14f93fd', '0a2f148', '0a7ed41', '0480be3', '1cfe34d', '07089b8', '19539f2', '0019111', '1fd1d51', '1043710', '1748ff1', '1748e96', '17521bb', '104c9f0', '1fdf989'] },
]
const HASH_VECTORS: Array<{ value: string, mask?: number, version: number, hash: string }> = [
  { value: 'https://kaynooo.fr/a/very/long/path?with=query&and=more#hash-'.repeat(2), mask: 1, version: 7, hash: 'ab5ca427cd511346' },
  { value: 'x'.repeat(200), version: 10, hash: '64e9db0f7dcfa486' },
  { value: 'y'.repeat(400), mask: 3, version: 15, hash: '9a926e31750a87db' },
  { value: 'z'.repeat(1200), mask: 3, version: 29, hash: 'ea94d9ec18f5a206' },
]

const rowsOf = (matrix: boolean[][]): string[] => matrix.map(row => row.map(dark => dark ? '1' : '0').join(''))
const hexOf = (matrix: boolean[][]): string[] => rowsOf(matrix).map(row => BigInt(`0b${row}`).toString(16).padStart(Math.ceil(row.length / 4), '0'))
const hashOf = (matrix: boolean[][]): string => new Bun.CryptoHasher('sha256').update(rowsOf(matrix).join('\n')).digest('hex').slice(0, 16)

describe('QR encoder (#478)', () => {
  it('matches the matrices of a reference encoder for short values', () => {
    for (const { value, mask, rows } of HEX_VECTORS)
      expect(hexOf(encodeQr(value, mask))).toEqual(rows)
  })

  it('matches the reference through every block layout up to version 29, version info included', () => {
    for (const { value, mask, version, hash } of HASH_VECTORS) {
      const matrix = encodeQr(value, mask)
      expect(matrix.length).toBe(version * 4 + 17)
      expect(hashOf(matrix)).toBe(hash)
    }
  })

  it('refuses a value past the largest code', () => {
    expect(() => encodeQr('a'.repeat(2400))).toThrow('prunelle: QrCode value of 2400 bytes does not fit')
  })
})

describe('Pagination window and Avatar initials (#478)', () => {
  it('keeps the first, the last and the neighbours of the page, and fills a gap of one', () => {
    expect(pageWindow(1, 4, 1)).toEqual([1, 2, 3, 4])
    expect(pageWindow(1, 5, 1)).toEqual([1, 2, null, 5])
    expect(pageWindow(1, 10, 1)).toEqual([1, 2, null, 10])
    expect(pageWindow(5, 10, 1)).toEqual([1, null, 4, 5, 6, null, 10])
    expect(pageWindow(3, 10, 1)).toEqual([1, 2, 3, 4, null, 10])
    expect(pageWindow(10, 10, 2)).toEqual([1, null, 8, 9, 10])
  })

  it('takes the first and last initials, whatever the script', () => {
    expect(initialsOf('Ada Lovelace')).toBe('AL')
    expect(initialsOf('  jean  de la fontaine ')).toBe('JF')
    expect(initialsOf('Plato')).toBe('P')
    expect(initialsOf('émile zola')).toBe('ÉZ')
    expect(initialsOf('')).toBe('?')
  })
})

describe('components are mapped to their styles', () => {
  it('lists the new parts and exports', () => {
    for (const part of ['tooltip', 'pagination', 'avatar', 'qr', 'filedrop', 'empty'] as const)
      expect(UI_COMPONENT_PARTS).toContain(part)
    for (const name of ['CopyButton', 'Tooltip', 'Pagination', 'Avatar', 'QrCode', 'FileDrop', 'EmptyState'])
      expect(UI_EXPORT_TO_PARTS[name]).toBeDefined()
  })
})

const fixtures = useTempFixtures('prunelle-ui-478-')

describe('static components ship no JS (#478)', () => {
  it('renders a pagination, an avatar, a QR code and an empty state with no script', async () => {
    const dir = fixtures.makeApp({
      'src/routes/index.tsx': `
      import { Avatar, Button, EmptyState, Pagination, QrCode } from ${JSON.stringify(UI_ENTRY)}
      export const prerender = true
      export default function Home() {
        return (
          <main>
            <Pagination page={5} pageCount={10} href={p => \`/posts?page=\${p}\`} />
            <Pagination page={99} pageCount={3} href={p => \`/posts?page=\${p}\`} label="Posts" />
            <Pagination page={1} pageCount={1} href={p => \`/posts?page=\${p}\`} />
            <Avatar name="Ada Lovelace" src="/ada.png" />
            <Avatar name="Plato" size="lg" />
            <QrCode value="https://prunelle.dev" label="Open prunelle.dev" />
            <EmptyState title="No posts yet" description="Write the first one." level={3}><Button href="/new">New post</Button></EmptyState>
          </main>
        )
      }
    `,
    }, { prefix: 'prunelle-478-' })
    const app = await testApp({ root: dir, plugins: [ui()] })
    const html = await (await app.get('/')).text()

    expect(html.match(/<script\b[^>]*\bsrc=/g)).toBeNull()
    expect(html).toContain('<nav data-ui="pagination" aria-label="Pagination">')
    expect(html).toContain('<a href="/posts?page=4" aria-label="Page 4">4</a>')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('<a data-part="step" href="/posts?page=6" rel="next">')
    expect(html).toContain('aria-label="Posts"')
    // A page past the end is clamped, and a single page shows no navigation.
    expect(html).toContain('<a href="/posts?page=3" aria-label="Page 3" aria-current="page">3</a>')
    expect(html.match(/data-ui="pagination"/g)?.length).toBe(2)
    expect(html).toContain('<span data-ui="avatar" role="img" aria-label="Ada Lovelace">')
    expect(html).toContain('<span data-part="initials" aria-hidden="true">AL</span>')
    expect(html).toContain('<img data-part="image" src="/ada.png" alt=""')
    expect(html).toContain('<svg data-ui="qr" viewBox="-4 -4 33 33" role="img" aria-label="Open prunelle.dev"')
    expect(html).toContain('<h3 data-part="title">No posts yet</h3>')
    expect(html).toContain('<div data-part="action"><a ')
  })
})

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
