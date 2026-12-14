import type { Page } from 'playwright-core'
import { describe, expect, it } from 'bun:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ejectGrammar, GRAMMAR_NAMES, ui } from '../../ui/src/plugin'
import { testApp } from '../src/test/index'
import { findChrome, sharedBrowser } from './helpers/chrome'
import { useTempFixtures } from './helpers/fixtures'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const fixtures = useTempFixtures('prunelle-ui-browser-')

const isOpen = (page: Page, selector: string): Promise<boolean> => page.locator(selector).evaluate(el => (el as HTMLDialogElement).open)

describe('Dialog and Drawer on the platform (#3686)', () => {
  it('open and close with no JS: commandfor triggers, Esc, the close button and a backdrop click, under the strict CSP', async () => {
    const dir = fixtures.makeApp({
      'src/routes/index.tsx': `
      import { Dialog, Drawer } from ${JSON.stringify(UI_ENTRY)}
      export const prerender = true
      export default function Home() {
        return (
          <main>
            <Dialog id="confirm" title="Confirm" triggerLabel="Open dialog"><p>Sure?</p></Dialog>
            <Drawer id="inspector" title="Inspector" triggerLabel="Open drawer" side="left"><p>Details</p></Drawer>
          </main>
        )
      }
    `,
    }, { prefix: 'prunelle-3686-' })
    const app = await testApp({ root: dir, plugins: [ui()] })
    const html = await (await app.get('/')).text()

    expect(html.match(/<script\b[^>]*\bsrc=/g)).toBeNull()
    expect(html).toMatch(/<script type="module" data-pru-swap-import="\/_pru\/pru-fallback-[0-9a-f]{8}\.js" data-pru-swap-unless="[^"]+">/)
    expect(html).toContain('<dialog id="confirm" closedby="any"')

    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const server = app.app.serve(0)
    const browser = await sharedBrowser(chromePath)
    try {
      for (const fallback of [false, true]) {
        const page = await browser.newPage()
        const problems: string[] = []
        const fetched: string[] = []
        page.on('pageerror', err => problems.push(err.message))
        page.on('console', msg => msg.type() === 'error' && !msg.text().includes('status of 404') && problems.push(msg.text()))
        page.on('response', res => res.status() >= 400 && !res.url().endsWith('/favicon.ico') && problems.push(`${res.status()} ${res.url()}`))
        page.on('request', req => fetched.push(new URL(req.url()).pathname))
        if (fallback) {
          // What Safari before 26.2 does: no command property, and the click opens nothing by itself.
          await page.addInitScript(() => {
            delete (HTMLButtonElement.prototype as { command?: unknown }).command
            delete (HTMLDialogElement.prototype as { closedBy?: unknown }).closedBy
            addEventListener('click', e => (e.target as Element).closest?.('[commandfor]') && e.preventDefault(), true)
          })
        }
        await page.goto(`http://localhost:${server.port}/`)

        await page.click('[data-ui="dialog-root"] [data-part="trigger"]')
        expect(await isOpen(page, '#confirm')).toBe(true)
        await page.click('#confirm [data-part="close"]')
        expect(await isOpen(page, '#confirm')).toBe(false)
        await page.click('[data-ui="dialog-root"] [data-part="trigger"]')
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe('hidden')
        // A text selection pressed in the panel and released on the backdrop keeps the dialog open.
        const body = (await page.locator('#confirm [data-part="body"]').boundingBox())!
        await page.mouse.move(body.x + 2, body.y + 2)
        await page.mouse.down()
        await page.mouse.move(5, 5)
        await page.mouse.up()
        expect(await isOpen(page, '#confirm')).toBe(true)
        await page.mouse.click(5, 5)
        expect(await isOpen(page, '#confirm')).toBe(false)
        expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe('visible')
        await page.click('[data-ui="drawer-root"] [data-part="trigger"]')
        expect(await isOpen(page, '#inspector')).toBe(true)
        await page.keyboard.press('Escape')
        expect(await isOpen(page, '#inspector')).toBe(false)

        expect(problems).toEqual([])
        expect(fetched.some(path => path.includes('pru-fallback-'))).toBe(fallback)
        await page.close()
      }
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  }, 30_000)

  it('ControlledDialog follows its open signal, and the browser closing it sets the signal back', async () => {
    const dir = fixtures.makeApp({
      'src/components/Pinned.tsx': `
      import { signal } from 'prunelle'
      import { ControlledDialog } from ${JSON.stringify(UI_ENTRY)}
      export function Pinned() {
        const open = signal(false)
        return (
          <div>
            <button id="from-code" type="button" onClick={() => { open.value = true }}>Open from code</button>
            <output id="state">{open.value ? 'open' : 'closed'}</output>
            <ControlledDialog id="pin" open={open} title="Pin"><p>Pin it</p></ControlledDialog>
          </div>
        )
      }
    `,
      'src/routes/index.tsx': `
      import { Pinned } from '../components/Pinned'
      export default function Home() { return <main><Pinned /></main> }
    `,
    }, { prefix: 'prunelle-3686-' })
    const app = await testApp({ root: dir, plugins: [ui()] })
    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const server = app.app.serve(0)
    const browser = await sharedBrowser(chromePath)
    try {
      const page = await browser.newPage()
      await page.goto(`http://localhost:${server.port}/`)
      await page.click('#from-code')
      expect(await isOpen(page, '#pin')).toBe(true)
      await page.mouse.click(5, 5)
      expect(await isOpen(page, '#pin')).toBe(false)
      await page.waitForFunction(() => document.getElementById('state')!.textContent === 'closed', undefined, { timeout: 2000 })
      await page.click('#from-code')
      expect(await page.textContent('#state')).toBe('open')
      await page.click('#pin [data-part="close"]')
      await page.waitForFunction(() => document.getElementById('state')!.textContent === 'closed', undefined, { timeout: 2000 })
      expect(await isOpen(page, '#pin')).toBe(false)
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  }, 30_000)

  it('places Menu and Popover against their trigger where the browser has no anchor positioning, flipping above with no room below', async () => {
    const dir = fixtures.makeApp({
      'src/routes/index.tsx': `
      import { Menu, Popover } from ${JSON.stringify(UI_ENTRY)}
      export default function Home() {
        return (
          <main>
            <div style="block-size: 10rem" />
            <Menu label="Actions" items={[{ id: 'edit', label: 'Edit item' }, { id: 'del', label: 'Delete item' }]} />
            <Popover id="tip" triggerLabel="Tip"><p>A tip</p></Popover>
            <div style="block-size: 200vh" />
          </main>
        )
      }
    `,
    }, { prefix: 'prunelle-3686-' })
    const app = await testApp({ root: dir, plugins: [ui()] })
    const chromePath = findChrome()
    if (chromePath === undefined)
      return
    const server = app.app.serve(0)
    const browser = await sharedBrowser(chromePath)
    const below = (popup: string, trigger: string) => (page: Page) => page.evaluate(([p, t]) => {
      const box = document.querySelector(p!)!.getBoundingClientRect()
      const anchor = document.querySelector(t!)!.getBoundingClientRect()
      return { gap: Math.round(box.top - anchor.bottom), left: Math.round(box.left - anchor.left) }
    }, [popup, trigger])
    try {
      const page = await browser.newPage()
      const fetched: string[] = []
      const problems: string[] = []
      page.on('request', req => fetched.push(new URL(req.url()).pathname))
      page.on('pageerror', err => problems.push(err.message))
      page.on('console', msg => msg.type() === 'error' && !msg.text().includes('status of 404') && problems.push(msg.text()))
      // What Firefox before 147 does: no position-area, so CSS alone leaves the popup where the top layer puts it.
      await page.addInitScript(() => {
        const supports = CSS.supports.bind(CSS)
        CSS.supports = (...args: [string, string?]) => !args.join(':').includes('position-area') && supports(...(args as [string]))
      })
      await page.goto(`http://localhost:${server.port}/`)

      await page.click('[data-ui="menu"] [data-part="trigger"]')
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[role="menu"]')?.style.inset !== '', undefined, { timeout: 2000 })
      expect(await below('[role="menu"]', '[data-ui="menu"] [data-part="trigger"]')(page)).toEqual({ gap: 4, left: 0 })
      await page.keyboard.press('Escape')

      await page.click('[popovertarget="tip"]')
      await page.waitForFunction(() => document.getElementById('tip')!.style.inset !== '', undefined, { timeout: 2000 })
      expect(await below('#tip', '[popovertarget="tip"]')(page)).toEqual({ gap: 4, left: 0 })
      // Scrolling moves the trigger, and the popover follows it.
      await page.evaluate(() => scrollBy(0, 60))
      await page.waitForFunction(() => Math.round(document.getElementById('tip')!.getBoundingClientRect().top - document.querySelector('[popovertarget="tip"]')!.getBoundingClientRect().bottom) === 4, undefined, { timeout: 2000 })
      await page.evaluate(() => scrollTo(0, 0))
      await page.keyboard.press('Escape')

      const triggerBottom = await page.locator('[data-ui="menu"] [data-part="trigger"]').evaluate(el => el.getBoundingClientRect().bottom)
      await page.setViewportSize({ width: 800, height: Math.ceil(triggerBottom) + 20 })
      await page.click('[data-ui="menu"] [data-part="trigger"]')
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[role="menu"]')?.style.inset !== '', undefined, { timeout: 2000 })
      const flipped = await page.locator('[role="menu"]').evaluate(el => el.getBoundingClientRect().bottom <= document.querySelector('[data-ui="menu"] [data-part="trigger"]')!.getBoundingClientRect().top)
      expect(flipped).toBe(true)
      await page.keyboard.press('Escape')

      // With no room above either, it stays below.
      await page.evaluate(() => document.querySelector('main > div:first-child')!.remove())
      const topTriggerBottom = await page.locator('[data-ui="menu"] [data-part="trigger"]').evaluate(el => el.getBoundingClientRect().bottom)
      await page.setViewportSize({ width: 800, height: Math.ceil(topTriggerBottom) + 20 })
      await page.click('[data-ui="menu"] [data-part="trigger"]')
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[role="menu"]')?.style.inset !== '', undefined, { timeout: 2000 })
      expect(await below('[role="menu"]', '[data-ui="menu"] [data-part="trigger"]')(page)).toEqual({ gap: 4, left: 0 })
      expect(fetched.some(path => path.includes('pru-fallback-'))).toBe(true)
      expect(problems).toEqual([])
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  }, 30_000)
})

describe('@prunellejs/ui v2 — Chromium hydration & grammar switching', () => {
  it('hydrates Dialog, Tabs, Menu, Select, Toaster & switches CSS Grammars structurally in Chromium', async () => {
    const dir = fixtures.makeApp({
      'src/components/ToastDemo.tsx': `
      import { toast } from ${JSON.stringify(UI_ENTRY)}
      export function ToastDemo() {
        return (
          <button id="push-toast" data-ui="button" data-tone="accent" type="button" onClick={() => toast.success('Saved!', 'Your changes are live.', 0)}>
            Notify
          </button>
        )
      }
    `,
      'src/routes/index.tsx': `
      import { Head } from 'prunelle'
      import { Card, CardBody, CardHeader, CommandPalette, DataTable, Dialog, Drawer, Field, Grid, Menu, Popover, Select, Stack, Switch, Tabs, Toaster } from ${JSON.stringify(UI_ENTRY)}
      import { ToastDemo } from '../components/ToastDemo'

      export default async function Demo() {
        return (
          <main>
            <Head>
              <link id="grammar-link" rel="stylesheet" href="/grammars/editorial.css" />
            </Head>
            <Stack id="demo-stack" gap="lg">
              <Grid id="demo-grid" min="sm" gap="1.25rem">
                <Card id="demo-card">
                  <CardHeader>Profile</CardHeader>
                  <CardBody>Hello</CardBody>
                </Card>
              </Grid>
              <Popover id="demo-popover" triggerLabel="Open popover">
                <p>Anchored popover body</p>
              </Popover>
            </Stack>
            <Dialog title="Confirm action" triggerLabel="Open dialog">
              <p>Are you sure?</p>
            </Dialog>
            <Drawer title="Side panel" triggerLabel="Open drawer" side="right">
              <p>Drawer body</p>
            </Drawer>
            <CommandPalette
              triggerLabel="Open command"
              items={[
                { id: 'alpha', label: 'Alpha action', shortcut: 'A' },
                { id: 'beta', label: 'Beta action', shortcut: 'B' },
              ]}
            />
            <DataTable
              pageSize={2}
              selectable
              rows={[
                { id: '1', name: 'Charlie', score: 20 },
                { id: '2', name: 'Alice', score: 50 },
                { id: '3', name: 'Bob', score: 30 },
              ]}
              columns={[
                { key: 'name', label: 'Name' },
                { key: 'score', label: 'Score' },
              ]}
            />
            <Tabs
              defaultValue="one"
              items={[
                { id: 'one', label: 'Overview', content: 'Panel One' },
                { id: 'two', label: 'Settings', content: 'Panel Two' },
              ]}
            />
            <div id="clipper" style="overflow: hidden; block-size: 3rem">
              <Menu
                label="Actions"
                items={[
                  { id: 'edit', label: 'Edit item' },
                  { id: 'del', label: 'Delete item' },
                ]}
              />
            </div>
            <Field id="plan-field" label="Plan">
              <Select
                name="plan"
                ariaLabel="Plan"
                defaultValue="free"
                options={[
                  { value: 'free', label: 'Free' },
                  { value: 'pro', label: 'Pro' },
                ]}
              />
            </Field>
            <Switch id="alerts-switch" name="alerts" label="Enable alerts" />
            <ToastDemo />
            <Toaster />
          </main>
        )
      }
    `,
    }, { prefix: 'prunelle-ui-e2e-' })
    mkdirSync(join(dir, 'public/grammars'), { recursive: true })

    // Serve 3 grammars as switchable stylesheets in public/ to verify structural style swaps!
    for (const g of ['editorial', 'workshop', 'console'] as const)
      ejectGrammar(dir, g, `public/grammars/${g}.css`)

    const app = await testApp({ root: dir, plugins: [ui({ grammar: false })] })
    const server = app.app.serve(0)

    const chromePath = findChrome()
    if (chromePath === undefined) {
      server.stop(true)
      return
    }

    const browser = await sharedBrowser(chromePath)
    try {
      const page = await browser.newPage()
      const errors: string[] = []
      const cspViolations: string[] = []
      page.on('pageerror', err => errors.push(err.message))
      await page.addInitScript(() => {
        ;(window as unknown as { __csp: string[] }).__csp = []
        document.addEventListener('securitypolicyviolation', (e) => {
          ;(window as unknown as { __csp: string[] }).__csp.push(`${e.effectiveDirective}: ${e.blockedURI || e.sample}`)
        })
      })
      await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: 'load' })
      await page.waitForFunction(() => [...document.querySelectorAll('pru-island')].every(el => (el as Element & { _d?: unknown })._d !== undefined))

      // 0. Layout tokens + progressive CSS attr() + native implicit-anchor Popover under strict DEFAULT_CSP
      expect(await page.locator('#demo-stack').evaluate(el => getComputedStyle(el).gap)).toBe('24px')
      expect(await page.locator('#demo-grid').evaluate(el => getComputedStyle(el).gap)).toBe('20px')
      const popTrigger = page.locator('[popovertarget="demo-popover"]')
      await popTrigger.click()
      expect(await page.locator('#demo-popover').isVisible()).toBe(true)
      const popRects = await page.evaluate(() => {
        const trigger = document.querySelector('[popovertarget="demo-popover"]')!.getBoundingClientRect()
        const panel = document.getElementById('demo-popover')!.getBoundingClientRect()
        return { triggerBottom: trigger.bottom, panelTop: panel.top, triggerLeft: trigger.left, panelLeft: panel.left }
      })
      expect(popRects.panelTop).toBeGreaterThanOrEqual(popRects.triggerBottom - 2)
      expect(Math.abs(popRects.panelLeft - popRects.triggerLeft)).toBeLessThan(8)
      await page.keyboard.press('Escape')
      expect(await page.locator('#demo-popover').isVisible()).toBe(false)

      // 1. Dialog open + Escape close
      await page.click('[data-ui="dialog-root"] [data-part="trigger"]')
      expect(await page.locator('dialog[data-ui="dialog"]').evaluate(el => (el as HTMLDialogElement).open)).toBe(true)
      // #526: the close button draws its cross, so no fallback font draws a glyph, on a 24px target
      const closeBox = async (selector: string) => page.locator(selector).evaluate((el) => {
        const { width, height } = el.getBoundingClientRect()
        return { width, height, text: el.textContent }
      })
      expect(await closeBox('dialog[data-ui="dialog"] [data-part="close"]')).toEqual({ width: 24, height: 24, text: '' })
      await page.keyboard.press('Escape')
      expect(await page.locator('dialog[data-ui="dialog"]').evaluate(el => (el as HTMLDialogElement).open)).toBe(false)

      // 2. Tabs click + ArrowRight keyboard navigation
      expect(await page.locator('[id$="-panel-one"]').isVisible()).toBe(true)
      expect(await page.locator('[id$="-panel-two"]').isVisible()).toBe(false)
      await page.focus('[id$="-tab-one"]')
      await page.keyboard.press('ArrowRight')
      expect(await page.locator('[id$="-panel-two"]').isVisible()).toBe(true)
      expect(await page.locator('[id$="-tab-two"]').getAttribute('data-state')).toBe('active')

      // 3. Menu opens below its trigger with an opaque surface, out of the overflow box around it, and an item click closes it
      await page.click('[data-ui="menu"] [data-part="trigger"]')
      expect(await page.locator('[data-ui="menu"] [role="menu"]').isVisible()).toBe(true)
      const menuBox = await page.locator('[data-ui="menu"] [role="menu"]').evaluate((el) => {
        const menu = el.getBoundingClientRect()
        const trigger = el.parentElement!.querySelector('[data-part="trigger"]')!.getBoundingClientRect()
        const clipper = document.getElementById('clipper')!.getBoundingClientRect()
        const lastItem = el.querySelector('[role="menuitem"]:last-child')!.getBoundingClientRect()
        const hit = document.elementFromPoint(lastItem.left + lastItem.width / 2, lastItem.top + lastItem.height / 2)
        return {
          bg: getComputedStyle(el).backgroundColor,
          gap: menu.top - trigger.bottom,
          left: menu.left - trigger.left,
          pastClipper: lastItem.top > clipper.bottom,
          lastItemHit: hit?.closest('[role="menu"]') === el,
        }
      })
      expect(menuBox).toEqual({ bg: expect.not.stringMatching(/^rgba\(0, 0, 0, 0\)$/), gap: 4, left: 0, pastClipper: true, lastItemHit: true })
      await page.click('[data-ui="menu"] [role="menuitem"]:first-child')
      expect(await page.locator('[data-ui="menu"] [role="menu"]').count()).toBe(0)

      // 3a. With no room below its trigger, the menu flips above it
      const viewport = page.viewportSize()!
      const triggerBottom = await page.locator('[data-ui="menu"] [data-part="trigger"]').evaluate(el => el.getBoundingClientRect().bottom)
      await page.setViewportSize({ width: viewport.width, height: Math.ceil(triggerBottom) + 20 })
      await page.click('[data-ui="menu"] [data-part="trigger"]')
      const flipped = await page.locator('[data-ui="menu"] [role="menu"]').evaluate(el => el.getBoundingClientRect().bottom <= el.parentElement!.querySelector('[data-part="trigger"]')!.getBoundingClientRect().top)
      expect(flipped).toBe(true)
      await page.keyboard.press('Escape')
      await page.setViewportSize(viewport)

      // 3b. An outside click closes the menu, and a second click on its trigger closes it too
      await page.click('[data-ui="menu"] [data-part="trigger"]')
      await page.mouse.click(1, 1)
      await page.waitForFunction(() => document.querySelector('[data-ui="menu"] [role="menu"]') === null, undefined, { timeout: 2000 })
      await page.click('[data-ui="menu"] [data-part="trigger"]')
      await page.click('[data-ui="menu"] [data-part="trigger"]')
      expect(await page.locator('[data-ui="menu"] [role="menu"]').count()).toBe(0)

      // 4. Select inside <Field> keeps label-for id after hydration + open + pick option updates trigger & hidden form input
      expect(await page.locator('[data-ui="select"] [data-part="trigger"]').getAttribute('id')).toBe('plan-field')
      await page.click('[data-ui="select"] [data-part="trigger"]')
      expect(await page.locator('[data-ui="select"] [role="listbox"]').evaluate(el => el.matches(':popover-open'))).toBe(true)
      await page.click('[data-ui="select"] [role="option"]:nth-child(2)')
      expect(await page.locator('[data-ui="select"] [data-part="value"]').textContent()).toBe('Pro')
      expect(await page.locator('select[name="plan"]').inputValue()).toBe('pro')

      // 4a. Switch displays visible keyboard focus indicator on [data-part="track"] (RGAA 10.7)
      await page.locator('[data-ui="select"] [data-part="trigger"]').focus()
      await page.keyboard.press('Tab')
      const switchOutline = await page.locator('[data-ui="switch"] [data-part="track"]').evaluate((el) => {
        const s = getComputedStyle(el)
        return { style: s.outlineStyle, width: Number.parseFloat(s.outlineWidth) }
      })
      expect(switchOutline.style).not.toBe('none')
      expect(switchOutline.width).toBeGreaterThanOrEqual(2)

      // 4b. Once closed, Menu and Select no longer capture arrow keys on the rest of the page
      const arrowPrevented = await page.evaluate(() => {
        const e = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
        document.body.dispatchEvent(e)
        return e.defaultPrevented
      })
      expect(arrowPrevented).toBe(false)

      // 5. Toast push + dismiss
      await page.click('#push-toast')
      expect(await page.locator('[data-ui="toast"]').count()).toBe(1)
      expect(await page.locator('[data-ui="toast"] [data-part="title"]').textContent()).toBe('Saved!')
      expect(await closeBox('[data-ui="toast"] [data-part="close"]')).toEqual({ width: 24, height: 24, text: '' })
      await page.click('[data-ui="toast"] [data-part="close"]')
      expect(await page.locator('[data-ui="toast"]').count()).toBe(0)

      // 5b. Drawer open + Escape close
      await page.click('[data-ui="drawer-root"] [data-part="trigger"]')
      expect(await page.locator('dialog[data-ui="drawer"]').evaluate(el => (el as HTMLDialogElement).open)).toBe(true)
      await page.keyboard.press('Escape')
      expect(await page.locator('dialog[data-ui="drawer"]').evaluate(el => (el as HTMLDialogElement).open)).toBe(false)

      // 5c. CommandPalette open + live filter + Enter closes
      await page.click('[data-ui="command-root"] [data-part="trigger"]')
      expect(await page.locator('dialog[data-ui="command"]').evaluate(el => (el as HTMLDialogElement).open)).toBe(true)
      await page.fill('dialog[data-ui="command"] [data-part="input"]', 'beta')
      expect(await page.locator('dialog[data-ui="command"] [data-part="item"]').count()).toBe(1)
      await page.keyboard.press('Enter')
      expect(await page.locator('dialog[data-ui="command"]').evaluate(el => (el as HTMLDialogElement).open)).toBe(false)

      // 5d. DataTable sort + filter + select
      expect(await page.locator('[data-ui="datatable"] tbody tr').count()).toBe(2) // pageSize=2
      await page.click('[data-ui="datatable"] thead th button[data-part="sort"]') // sort Name asc -> Alice first
      expect(await page.locator('[data-ui="datatable"] tbody tr:first-child td:nth-child(2)').textContent()).toBe('Alice')
      await page.fill('[data-ui="datatable"] [data-part="search"]', 'bob')
      expect(await page.locator('[data-ui="datatable"] tbody tr').count()).toBe(1)
      await page.click('[data-ui="datatable"] tbody tr:first-child input[type="checkbox"]')
      expect(await page.locator('[data-ui="datatable"] [data-part="meta"]').first().textContent()).toContain('1 selected')

      // 6. Verify switching Pure CSS Grammars changes actual STRUCTURE (borders, shadows, fonts) on the exact same DOM!
      const readCardStyle = () => page.locator('#demo-card').evaluate((el) => {
        const s = getComputedStyle(el)
        return { borderLeftWidth: s.borderLeftWidth, borderTopWidth: s.borderTopWidth, boxShadow: s.boxShadow, fontFamily: s.fontFamily }
      })

      const editorial = await readCardStyle()
      expect(editorial.borderLeftWidth).toBe('0px')
      expect(editorial.borderTopWidth).toBe('1px')
      expect(editorial.boxShadow).toBe('none')

      await page.evaluate(async () => {
        const link = document.getElementById('grammar-link') as HTMLLinkElement
        await new Promise<void>((resolve) => {
          link.onload = () => resolve()
          link.href = '/grammars/workshop.css'
        })
      })
      const workshop = await readCardStyle()
      expect(workshop.borderLeftWidth).toBe('2px')
      expect(workshop.boxShadow).not.toBe('none')

      await page.evaluate(async () => {
        const link = document.getElementById('grammar-link') as HTMLLinkElement
        await new Promise<void>((resolve) => {
          link.onload = () => resolve()
          link.href = '/grammars/console.css'
        })
      })
      const consoleStyle = await readCardStyle()
      expect(consoleStyle.borderLeftWidth).toBe('1px')
      expect(consoleStyle.fontFamily.toLowerCase()).toContain('mono')

      cspViolations.push(...await page.evaluate(() => (window as unknown as { __csp: string[] }).__csp))
      expect(cspViolations).toEqual([])
      expect(errors).toEqual([])
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  }, 30_000)
})

describe('filled buttons stay readable while hovered (#325, RGAA 3.2)', () => {
  const chromePath = findChrome() ?? ''
  it.skipIf(chromePath === '')('keeps 4.5:1 between the text and the fill of a hovered accent or danger button, in every grammar, light and dark', async () => {
    const dir = fixtures.makeTemp('prunelle-325-')
    const browser = await sharedBrowser(chromePath)
    const grammarCss = GRAMMAR_NAMES.map(grammar => [grammar, readFileSync(ejectGrammar(dir, grammar, `${grammar}.css`), 'utf8')] as const)
    const failures: string[] = []
    try {
      for (const scheme of ['light', 'dark'] as const) {
        const page = await browser.newPage({ colorScheme: scheme, reducedMotion: 'reduce' })
        for (const [grammar, css] of grammarCss) {
          await page.setContent(`<style>${css}</style><main style="padding:2rem;background:var(--ui-paper)">
            <button data-ui="button" data-tone="accent">Accent</button>
            <button data-ui="button" data-tone="accent" data-variant="solid">Solid accent</button>
            <button data-ui="button" data-tone="danger" data-variant="solid">Solid danger</button>
          </main>`)
          for (const button of await page.locator('button').all()) {
            await button.hover()
            // Colours are painted on a canvas over the page background, so any CSS colour syntax and a translucent fill both come back as the sRGB the eye gets.
            const ratio = await button.evaluate(async (el) => {
              await Promise.all(el.getAnimations().map(a => a.finished))
              const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
              const page = getComputedStyle(el.closest('main')!).backgroundColor
              const lum = (...layers: string[]) => {
                ctx.fillStyle = '#fff'
                for (const layer of layers) {
                  ctx.fillStyle = layer
                  ctx.fillRect(0, 0, 1, 1)
                }
                const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map(v => v / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
                return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
              }
              const cs = getComputedStyle(el)
              const fill = ['#fff', page, cs.backgroundColor]
              const [hi, lo] = [lum(...fill, cs.color), lum(...fill)].sort((a, b) => b - a)
              return (hi! + 0.05) / (lo! + 0.05)
            })
            if (ratio < 4.5)
              failures.push(`${grammar} ${scheme} "${await button.textContent()}": ${ratio.toFixed(2)}:1`)
          }
        }
        await page.close()
      }
    }
    finally {
      await browser.close()
    }
    expect(failures).toEqual([])
  }, 30_000)
})

describe('#443 Button tone+variant cascade, Select required validation & pre-hydration styling (Chromium)', () => {
  const chromePath = findChrome() ?? ''

  it.skipIf(chromePath === '')('renders outline and ghost buttons with transparent backgrounds and tone text across every themed grammar (light & dark)', async () => {
    const dir = fixtures.makeTemp('prunelle-443-btn-')
    const browser = await sharedBrowser(chromePath)
    const themedGrammars = GRAMMAR_NAMES.filter(g => g !== 'bare')
    const grammarCss = themedGrammars.map(grammar => [grammar, readFileSync(ejectGrammar(dir, grammar, `${grammar}.css`), 'utf8')] as const)
    const failures: string[] = []
    try {
      for (const scheme of ['light', 'dark'] as const) {
        const page = await browser.newPage({ colorScheme: scheme, reducedMotion: 'reduce' })
        for (const [grammar, css] of grammarCss) {
          await page.setContent(`<style>${css}</style><main style="padding:2rem;background:var(--ui-paper)">
            ${(['accent', 'success', 'warning', 'danger'] as const).map(tone => `
              <span id="probe-${tone}" style="color:var(--ui-${tone})"></span>
              <button id="solid-${tone}" data-ui="button" data-variant="solid" data-tone="${tone}">Solid ${tone}</button>
              <button id="outline-${tone}" data-ui="button" data-variant="outline" data-tone="${tone}">Outline ${tone}</button>
              <button id="ghost-${tone}" data-ui="button" data-variant="ghost" data-tone="${tone}">Ghost ${tone}</button>
            `).join('')}
          </main>`)

          const issues = await page.evaluate(() => {
            const out: string[] = []
            for (const tone of ['accent', 'success', 'warning', 'danger']) {
              const toneColor = getComputedStyle(document.getElementById(`probe-${tone}`)!).color
              const outline = getComputedStyle(document.getElementById(`outline-${tone}`)!)
              const ghost = getComputedStyle(document.getElementById(`ghost-${tone}`)!)
              if (outline.backgroundColor !== 'rgba(0, 0, 0, 0)')
                out.push(`outline/${tone} bg=${outline.backgroundColor}`)
              if (outline.color !== toneColor)
                out.push(`outline/${tone} color=${outline.color} != ${toneColor}`)
              if (ghost.backgroundColor !== 'rgba(0, 0, 0, 0)')
                out.push(`ghost/${tone} bg=${ghost.backgroundColor}`)
              if (ghost.color !== toneColor)
                out.push(`ghost/${tone} color=${ghost.color} != ${toneColor}`)
              if (ghost.borderTopColor !== 'rgba(0, 0, 0, 0)' && ghost.borderTopWidth !== '0px')
                out.push(`ghost/${tone} borderTop=${ghost.borderTopWidth} ${ghost.borderTopColor}`)
              if (ghost.boxShadow !== 'none')
                out.push(`ghost/${tone} boxShadow=${ghost.boxShadow}`)
            }
            return out
          })
          for (const issue of issues)
            failures.push(`${grammar} ${scheme}: ${issue}`)
        }
        await page.close()
      }
    }
    finally {
      await browser.close()
    }
    expect(failures).toEqual([])
  }, 30_000)

  it.skipIf(chromePath === '')('enforces native required validation on hydrated Select without focusability errors and styles pre-hydration <select> cleanly', async () => {
    const dir = fixtures.makeApp({
      'src/routes/index.tsx': `
        import { Button, Field, Select } from ${JSON.stringify(UI_ENTRY)}
        export default function Home() {
          return (
            <main>
              <form id="req-form" action="/done" method="get">
                <Field id="plan" label="Plan" required>
                  <Select
                    name="plan"
                    options={[
                      { value: 'free', label: 'Free' },
                      { value: 'pro', label: 'Pro' },
                    ]}
                  />
                </Field>
                <Button id="submit-btn" type="submit" tone="accent">Submit</Button>
              </form>
            </main>
          )
        }
      `,
      'src/routes/done.tsx': `export default function Done() { return <main id="done">Submitted</main> }`,
    }, { prefix: 'prunelle-443-select-' })

    const app = await testApp({ root: dir, plugins: [ui({ grammar: 'prunelle' })] })
    const server = app.app.serve(0)
    const browser = await sharedBrowser(chromePath)
    try {
      // 1) Pre-hydration (JS disabled): native <select> is styled with the grammar's trigger tokens.
      const noJsCtx = await browser.newContext({ javaScriptEnabled: false })
      const noJsPage = await noJsCtx.newPage()
      await noJsPage.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: 'load' })
      const preStyle = await noJsPage.locator('[data-ui="select"] select').evaluate((el) => {
        const cs = getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        return { bg: cs.backgroundColor, width: rect.width, height: rect.height, required: (el as HTMLSelectElement).required }
      })
      expect(preStyle.required).toBe(true)
      expect(preStyle.width).toBeGreaterThanOrEqual(150)
      expect(preStyle.height).toBeGreaterThanOrEqual(30)
      await noJsCtx.close()

      // 2) Hydrated: native required validation blocks empty submit with zero console/page errors, then allows submit after picking.
      const page = await browser.newPage()
      const errors: string[] = []
      page.on('pageerror', err => errors.push(err.message))
      page.on('console', msg => msg.type() === 'error' && !msg.text().includes('status of 404') && errors.push(msg.text()))
      await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: 'load' })
      await page.waitForFunction(() => [...document.querySelectorAll('pru-island')].every(el => (el as Element & { _d?: unknown })._d !== undefined))

      const hydratedCheck = await page.evaluate(() => {
        const form = document.getElementById('req-form') as HTMLFormElement
        const sel = document.querySelector<HTMLSelectElement>('select[name="plan"]')!
        const trig = document.querySelector<HTMLButtonElement>('[data-ui="select"] [data-part="trigger"]')!
        return {
          required: sel.required,
          validBefore: form.checkValidity(),
          trigHeight: trig.getBoundingClientRect().height,
          selOpacity: getComputedStyle(sel).opacity,
        }
      })
      expect(hydratedCheck.required).toBe(true)
      expect(hydratedCheck.validBefore).toBe(false)
      expect(hydratedCheck.selOpacity).toBe('0')
      expect(Math.abs(hydratedCheck.trigHeight - preStyle.height)).toBeLessThanOrEqual(4)

      // Clicking submit with empty required Select blocks navigation and produces NO "not focusable" console error.
      await page.click('#submit-btn')
      await page.waitForTimeout(100)
      expect(new URL(page.url()).pathname).toBe('/')
      expect(errors).toEqual([])

      // Picking an option satisfies validation and lets the form submit cleanly.
      await page.click('[data-ui="select"] [data-part="trigger"]')
      await page.click('[data-ui="select"] [role="option"]:nth-child(2)')
      expect(await page.evaluate(() => (document.getElementById('req-form') as HTMLFormElement).checkValidity())).toBe(true)
      await Promise.all([
        page.waitForURL(u => u.pathname === '/done'),
        page.click('#submit-btn'),
      ])
      expect(new URL(page.url()).searchParams.get('plan')).toBe('pro')
      expect(errors).toEqual([])
      await page.close()
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  }, 30_000)
})

describe('#443 Toaster live regions exist before the first toast (Chromium)', () => {
  const chromePath = findChrome() ?? ''

  it.skipIf(chromePath === '')('serves both live regions in the page, then announces a toast in the same nodes', async () => {
    const dir = fixtures.makeApp({
      'src/routes/index.tsx': `
        import { Toaster, toast } from ${JSON.stringify(UI_ENTRY)}
        export default function Home() {
          return (
            <main>
              <Toaster />
              <button id="go" type="button" onClick={() => toast.success('Saved', 'Changes are live.', 0)}>Go</button>
            </main>
          )
        }
      `,
    }, { prefix: 'prunelle-443-toast-' })
    const app = await testApp({ root: dir, plugins: [ui({ grammar: false })] })
    const html = await (await app.get('/')).text()
    expect(html).toContain('role="status"')
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('data-ui="toast"')

    const server = app.app.serve(0)
    const browser = await sharedBrowser(chromePath)
    try {
      const page = await browser.newPage()
      await page.goto(`http://127.0.0.1:${server.port}/`, { waitUntil: 'load' })
      await page.waitForFunction(() => [...document.querySelectorAll('pru-island')].every(el => (el as Element & { _d?: unknown })._d !== undefined))
      const region = await page.locator('[data-ui="toaster"] [role="status"]').elementHandle()
      expect(region).not.toBeNull()
      expect(await page.locator('[data-ui="toaster"] [role="alert"]').count()).toBe(1)
      await page.click('#go')
      await page.waitForSelector('[data-ui="toast"]')
      const same = await page.evaluate(el => el === document.querySelector('[data-ui="toaster"] [role="status"]'), region)
      expect(same).toBe(true)
      expect(await region!.textContent()).toContain('Saved')
      expect(await page.locator('[data-ui="toast"][role]').count()).toBe(0)
      await page.close()
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  }, 30_000)
})
