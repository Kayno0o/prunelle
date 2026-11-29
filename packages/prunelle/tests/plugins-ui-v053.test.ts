import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { i18n } from '../../plugin-i18n/src/index'
import { createRooms } from '../../plugin-live/src/index'
import { compactSchema, mcp } from '../../plugin-mcp/src/index'
import { seo } from '../../plugin-seo/src/index'
import { spa } from '../../plugin-spa/src/index'
import { ui } from '../../ui/src/plugin'
import { build } from '../src/build/index'
import { root as createRoot, signal } from '../src/reactivity/index'
import { action } from '../src/server/action'
import { testApp } from '../src/test/index'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const tempDirs: string[] = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function appWith(prefix: string, files: Record<string, string>): string {
  const dir = makeTemp(prefix)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

function makeCtx(urlStr: string, init?: RequestInit, ip?: string) {
  const url = new URL(urlStr)
  const request = new Request(urlStr, init)
  return {
    request,
    url,
    params: {},
    query: url.searchParams,
    locals: {},
    ip,
    cookies: { get: () => undefined, set: () => {}, delete: () => {} },
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }),
    text: (body: string, status = 200) => new Response(body, { status }),
    html: (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html' } }),
    redirect: (to: string, status = 302) => Response.redirect(to, status),
  } as unknown as import('../src/server/index').RequestContext
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('Issue #70 — @prunellejs/spa navigation safety, fallback loading & skip paths', () => {
  it('falls back to location.assign on cross-origin redirects before mutating DOM, respects data-no-spa & custom skipPaths, and loads data-kui-fallback when needed', async () => {
    const dir = appWith('prunelle-70-spa-meta-', {
      'src/routes/index.tsx': `export default function Home() { return <main><a href="/sso/login">SSO</a></main> }`,
    })
    const app = await testApp({
      root: dir,
      plugins: [spa({ skipPaths: ['/sso', '/custom-auth/'] })],
    })
    const html = await (await app.get('/')).text()
    expect(html).toContain('<meta name="pru-spa-skip" content="/sso,/custom-auth">')

    GlobalRegistrator.register({ url: 'http://localhost/', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch
    const origAssign = location.assign.bind(location)
    const assigned: string[] = []
    try {
      Object.defineProperty(location, 'assign', {
        configurable: true,
        value: (u: string) => assigned.push(u),
      })

      document.head.innerHTML = '<title>Start</title><meta name="pru-spa-skip" content="/sso,/custom-auth">'
      document.body.innerHTML = [
        '<main id="orig-main">Original Body</main>',
        '<nav data-no-spa><a id="nested-no-spa" href="/page">Nested</a></nav>',
        '<a id="custom-oauth" href="/account/oauth/github">OAuth</a>',
        '<a id="custom-verify" href="/session/verify-email?t=1">Verify</a>',
        '<a id="custom-magic" href="/u/magic-link/verify?t=1">Magic</a>',
        '<a id="custom-skip" href="/sso/login">SSO</a>',
        '<a id="normal" href="/ok">OK</a>',
      ].join('')

      let fetchedUrls: string[] = []
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        fetchedUrls.push(url)
        if (url === 'http://localhost/redirect-out') {
          const res = new Response('<html><head><title>Evil</title></head><body>Corrupted</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })
          Object.defineProperty(res, 'url', { value: 'https://external.example/login' })
          return res
        }
        const res = new Response(
          '<!DOCTYPE html><html><head><title>OK</title></head><body><main>OK Body</main></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        )
        Object.defineProperty(res, 'url', { value: url })
        return res
      }) as typeof fetch

      const spaClient = await import('../../plugin-spa/src/client')

      // 1. Cross-origin redirect must fall back via location.assign WITHOUT mutating document.body or throwing SecurityError
      await spaClient.navigate('http://localhost/redirect-out', true)
      expect(assigned).toEqual(['https://external.example/login'])
      expect(document.getElementById('orig-main')?.textContent).toBe('Original Body')
      expect(document.title).toBe('Start')

      // 2. Links inside [data-no-spa], custom auth basePaths (oauth/verify-email/magic-link/verify), and skipPaths are NOT intercepted
      fetchedUrls = []
      for (const id of ['nested-no-spa', 'custom-oauth', 'custom-verify', 'custom-magic', 'custom-skip']) {
        const a = document.getElementById(id)!
        const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
        a.dispatchEvent(ev)
        expect(ev.defaultPrevented).toBe(false)
      }
      expect(fetchedUrls).toEqual([])

      // 3. Normal link IS intercepted by SPA
      const normalLink = document.getElementById('normal')!
      const evNormal = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      normalLink.dispatchEvent(evNormal)
      expect(evNormal.defaultPrevented).toBe(true)
      // Let the async SPA navigation finish before tearing down Happy-DOM globals
      await Bun.sleep(15)
      expect(document.title).toBe('OK')
    }
    finally {
      Object.defineProperty(location, 'assign', { configurable: true, value: origAssign })
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })

  it('loads data-kui-fallback module lazily when SPA navigates onto a page with Dialog/Menu on browsers lacking command/closedBy', async () => {
    const dir = appWith('prunelle-70-spa-kui-', {
      'src/routes/index.tsx': `export default function Home() { return <main><h1>Home</h1><a href="/modal">Modal</a></main> }`,
      'src/routes/modal.tsx': `
        import { Dialog } from ${JSON.stringify(UI_ENTRY)}
        export default function ModalPage() {
          return <main><h1>Modal</h1><Dialog id="m1" title="Hi" triggerLabel="Open"><p>Body</p></Dialog></main>
        }
      `,
    })
    const app = await testApp({ root: dir, plugins: [ui({ grammar: false }), spa()] })
    const homeHtml = await (await app.get('/')).text()
    const modalHtml = await (await app.get('/modal')).text()

    expect(homeHtml).not.toContain('data-kui-fallback')
    expect(modalHtml).toMatch(/data-kui-fallback="\/_pru\/kui-fallback-[0-9a-f]{8}\.js"/)

    // Verify the compiled spa client bundle contains the data-kui-fallback loader logic
    const jsAssets = await Promise.all(
      app.manifest!.assets
        .filter(f => f.endsWith('.js'))
        .map(async f => await (await app.get(`/_pru/${f}`)).text()),
    )
    const allJs = jsAssets.join('\n')
    expect(allJs).toContain('data-kui-fallback')
    expect(allJs).toContain('kuiFallback')

    // End-to-end Chromium verification: navigate from / (no Dialog) -> /modal (Dialog) with simulated missing command/closedBy under strict CSP
    const chromePath = [process.env.BUN_CHROME_PATH, chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/google-chrome']
      .find((p): p is string => typeof p === 'string' && p.length > 0 && existsSync(p))
    if (chromePath === undefined)
      return
    const server = app.app.serve(0)
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      const problems: string[] = []
      const fetched: string[] = []
      page.on('pageerror', err => problems.push(err.message))
      page.on('console', msg => msg.type() === 'error' && !msg.text().includes('status of 404') && problems.push(msg.text()))
      page.on('request', req => fetched.push(new URL(req.url()).pathname))
      await page.addInitScript(() => {
        delete (HTMLButtonElement.prototype as { command?: unknown }).command
        delete (HTMLDialogElement.prototype as { closedBy?: unknown }).closedBy
        addEventListener('click', e => (e.target as Element).closest?.('[commandfor]') && e.preventDefault(), true)
      })
      await page.goto(`http://localhost:${server.port}/`)
      expect(fetched.some(p => p.includes('kui-fallback-'))).toBe(false)

      await page.click('a[href="/modal"]')
      await page.waitForSelector('[data-ui="dialog-root"] [data-part="trigger"]')
      await page.waitForFunction(() => performance.getEntriesByType('resource').some(e => e.name.includes('kui-fallback-')), undefined, { timeout: 3000 })

      await page.click('[data-ui="dialog-root"] [data-part="trigger"]')
      expect(await page.locator('#m1').evaluate(el => (el as HTMLDialogElement).open)).toBe(true)
      await page.click('#m1 [data-part="close"]')
      expect(await page.locator('#m1').evaluate(el => (el as HTMLDialogElement).open)).toBe(false)
      expect(problems).toEqual([])
    }
    finally {
      await browser.close()
      server.stop(true)
    }
  })
})

describe('Issue #70 — @prunellejs/ui RGAA & cross-browser regressions', () => {
  it('fixes trigger-click reopen loop, Select triggerId reactivity, Toaster live regions/hover-pause/Escape, DataTable empty state, CommandPalette/Menu safe href & empty listbox, and ControlledDialog close fallback', async () => {
    const dir = appWith('prunelle-70-ui-', {
      'src/components/Harness.tsx': `
        import { signal } from 'prunelle'
        import { mount } from 'prunelle/internal/dom'
        import {
          CommandPalette,
          ControlledDialog,
          DataTable,
          Menu,
          Select,
          toast,
          Toaster,
        } from ${JSON.stringify(UI_ENTRY)}

        ;(globalThis as Record<string, unknown>).__pruV053Ui = {
          mount,
          signal,
          toast,
          CommandPalette,
          ControlledDialog,
          DataTable,
          Menu,
          Select,
          Toaster,
        }

        export function Harness() {
          const s = signal(0)
          return <span>{s.value}</span>
        }
      `,
      'src/routes/index.tsx': `
        import { Dialog } from ${JSON.stringify(UI_ENTRY)}
        import { Harness } from '../components/Harness'
        export default function Home() {
          return (
            <main>
              <Harness />
              <Dialog id="static-dlg" title="Static" triggerLabel="Open"><p>Body</p></Dialog>
            </main>
          )
        }
      `,
    })

    const manifest = await build({ root: dir, plugins: [ui({ grammar: false })] })
    // Verify static Dialog alone still stays 0 KB JS
    const staticDir = appWith('prunelle-70-static-dlg-', {
      'src/routes/index.tsx': `
        import { Dialog } from ${JSON.stringify(UI_ENTRY)}
        export default function Home() {
          return <main><Dialog id="s1" title="Static" triggerLabel="Open"><p>Ok</p></Dialog></main>
        }
      `,
    })
    const staticManifest = await build({ root: staticDir, plugins: [ui({ grammar: false })] })
    expect(staticManifest.runtimeScript).toBeUndefined()

    GlobalRegistrator.register({ url: 'http://localhost/' })
    HTMLElement.prototype.showPopover ??= function showPopover() {}
    const origAssign = location.assign.bind(location)
    const assignedUrls: string[] = []

    try {
      Object.defineProperty(location, 'assign', {
        configurable: true,
        value: (u: string) => assignedUrls.push(u),
      })

      const harnessEntry = Object.entries(manifest.islands).find(([k]) => k.endsWith('#Harness'))!
      await import(join(dir, 'dist/client', harnessEntry[1].replace('/_pru/', '')))
      const h = (globalThis as Record<string, unknown>).__pruV053Ui as {
        mount: (el: Element, fn: () => Node | DocumentFragment | null) => () => void
        signal: typeof signal
        toast: typeof import('../../ui/src/toast').toast
        CommandPalette: (...args: unknown[]) => Node
        ControlledDialog: (...args: unknown[]) => Node
        DataTable: (...args: unknown[]) => Node
        Menu: (...args: unknown[]) => Node
        Select: (...args: unknown[]) => Node
        Toaster: (...args: unknown[]) => Node
      }

      const mountBox = (render: () => Node) => {
        const host = document.createElement('div')
        document.body.appendChild(host)
        const dispose = h.mount(host, render)
        return {
          host,
          dispose: () => {
            dispose()
            host.remove()
          },
        }
      }

      // 1. Trigger-click re-open loop on browsers without showPopover({ source })
      const menuBox = mountBox(() => h.Menu({
        label: 'Actions',
        items: [
          { id: 'safe', label: 'Docs', href: '/docs' },
          { id: 'xss1', label: 'Bad JS', href: 'javascript:alert(1)' },
          { id: 'xss2', label: 'Bad Obf', href: ' \tJaVa\nScRiPt:alert(2)' },
          { id: 'xss3', label: 'Bad Data', href: 'data:text/html,<script>1</script>' },
          { id: 'xss4', label: 'Bad VBS', href: 'vbscript:msgbox(1)' },
        ],
      }))
      try {
        const trig = menuBox.host.querySelector<HTMLButtonElement>('[data-part="trigger"]')!
        // Open menu
        trig.click()
        const popupEl = menuBox.host.querySelector<HTMLElement>('[role="menu"]')!
        expect(popupEl).toBeTruthy()

        // Unsafe hrefs must NOT render as <a href>
        const anchors = [...popupEl.querySelectorAll('a[role="menuitem"]')]
        expect(anchors.length).toBe(1)
        expect(anchors[0]!.getAttribute('href')).toBe('/docs')

        // Simulate browser light-dismiss on trigger click (pointerdown -> toggle closed -> pointerup -> click)
        trig.dispatchEvent(new Event('pointerdown', { bubbles: true }))
        const toggleEv = new Event('toggle')
        Object.defineProperty(toggleEv, 'newState', { value: 'closed' })
        popupEl.dispatchEvent(toggleEv)
        document.dispatchEvent(new Event('pointerup', { bubbles: true }))
        trig.click()

        // Must stay CLOSED (not immediately re-open!)
        expect(menuBox.host.querySelector('[role="menu"]')).toBeNull()

        // Clicking trigger again opens cleanly
        trig.click()
        expect(menuBox.host.querySelector('[role="menu"]')).toBeTruthy()

        // Keyboard Enter on safe href item dispatches anchor click so SPA can intercept it
        const intercepted: string[] = []
        const spaListener = (e: Event) => {
          const a = (e.target as Element | null)?.closest?.('a[href]')
          if (a) {
            e.preventDefault()
            intercepted.push(a.getAttribute('href') ?? '')
          }
        }
        document.addEventListener('click', spaListener)
        try {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          expect(intercepted).toEqual(['/docs'])
          expect(assignedUrls).toEqual([])
        }
        finally {
          document.removeEventListener('click', spaListener)
        }

        // Unsafe href item activated via keyboard never navigates
        trig.click()
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        expect(assignedUrls).toEqual([])
      }
      finally {
        menuBox.dispose()
      }

      // 2. Select inside static Field markup (no FieldContext) updates triggerId reactively
      const fieldWrapper = document.createElement('div')
      fieldWrapper.setAttribute('data-ui', 'field')
      fieldWrapper.innerHTML = '<label for="billing-plan">Billing Plan</label><div id="select-mount"></div>'
      document.body.appendChild(fieldWrapper)
      const selectMount = fieldWrapper.querySelector('#select-mount')!
      const disposeSelect = h.mount(selectMount, () => h.Select({
        options: [{ value: 'free', label: 'Free' }, { value: 'pro', label: 'Pro' }],
      }))
      try {
        await Promise.resolve()
        const trig = selectMount.querySelector<HTMLButtonElement>('[data-part="trigger"]')!
        expect(trig.id).toBe('billing-plan')
        trig.click()
        const listbox = selectMount.querySelector<HTMLElement>('[role="listbox"]')!
        expect(listbox.getAttribute('aria-labelledby')).toBe('billing-plan')
      }
      finally {
        disposeSelect()
        fieldWrapper.remove()
      }

      // 3. Toaster: no nested live regions, role="alert" for error/danger, hover/focus pauses auto-dismiss, Escape dismisses
      const toasterBox = mountBox(() => h.Toaster({}))
      try {
        const wrapper = toasterBox.host.querySelector<HTMLElement>('[data-ui="toaster"]')!
        expect(wrapper.getAttribute('aria-live')).toBeNull()

        h.toast.show('Saved', undefined, 60)
        h.toast.error('Failed', 'Disk full', 0)
        const toasts = [...toasterBox.host.querySelectorAll<HTMLElement>('[data-ui="toast"]')]
        expect(toasts.length).toBe(2)
        expect(toasts[0]!.getAttribute('role')).toBe('status')
        expect(toasts[1]!.getAttribute('role')).toBe('alert')

        // Hover pauses auto-dismiss timer on the 60ms toast
        toasts[0]!.dispatchEvent(new MouseEvent('mouseenter'))
        await Bun.sleep(90)
        expect(h.toast.items.value.length).toBe(2)

        // Focus also keeps timer paused after mouse leaves
        wrapper.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
        toasts[0]!.dispatchEvent(new MouseEvent('mouseleave'))
        await Bun.sleep(90)
        expect(h.toast.items.value.length).toBe(2)

        // Escape dismisses toast
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        expect(h.toast.items.value.length).toBe(1)
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        expect(h.toast.items.value.length).toBe(0)
      }
      finally {
        h.toast.clear()
        toasterBox.dispose()
      }

      // 4. DataTable: role="status" aria-live="polite" on count + empty-state row when 0 rows match
      const tableBox = mountBox(() => h.DataTable({
        rows: [{ id: '1', name: 'Alice' }, { id: '2', name: 'Bob' }],
        columns: [{ key: 'name', label: 'Name' }],
        selectable: true,
        emptyLabel: 'Nothing found.',
      }))
      try {
        const meta = tableBox.host.querySelector<HTMLElement>('[data-part="toolbar"] [data-part="meta"]')!
        expect(meta.getAttribute('role')).toBe('status')
        expect(meta.getAttribute('aria-live')).toBe('polite')

        const search = tableBox.host.querySelector<HTMLInputElement>('[data-part="search"]')!
        search.value = 'zzzzzz'
        search.dispatchEvent(new Event('input', { bubbles: true }))
        const emptyRow = tableBox.host.querySelector<HTMLTableRowElement>('tbody tr[data-part="empty"]')!
        expect(emptyRow).toBeTruthy()
        expect(emptyRow.textContent?.trim()).toBe('Nothing found.')
        expect(emptyRow.querySelector('td')?.getAttribute('colspan')).toBe('2')
      }
      finally {
        tableBox.dispose()
      }

      // 5. CommandPalette: no empty role="listbox" when 0 results match, unsafe href rejected, safe href SPA-interceptable
      const openCmd = h.signal(true)
      const cmdBox = mountBox(() => h.CommandPalette({
        open: openCmd,
        items: [
          { id: 'bad', label: 'Evil', href: 'javascript:alert(1)' },
          { id: 'go', label: 'Go Docs', href: '/docs' },
        ],
      }))
      try {
        const input = cmdBox.host.querySelector<HTMLInputElement>('[data-part="input"]')!
        expect(cmdBox.host.querySelector('[role="listbox"]')).toBeTruthy()

        // Filter to 0 results -> no empty role="listbox" and no dangling aria-controls
        input.value = 'no-such-command'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        expect(cmdBox.host.querySelector('[role="listbox"]')).toBeNull()
        expect(input.getAttribute('aria-controls')).toBeNull()
        expect(cmdBox.host.querySelector('[data-part="empty"]')).toBeTruthy()

        // Reset filter and click Evil (javascript:) -> must NOT call location.assign
        input.value = ''
        input.dispatchEvent(new Event('input', { bubbles: true }))
        const opts = [...cmdBox.host.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        opts[0]!.click()
        expect(assignedUrls).toEqual([])

        // Click Go Docs -> dispatches synthetic anchor click (SPA-interceptable), falls back to location.assign if not intercepted
        openCmd.value = true
        const opts2 = [...cmdBox.host.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        opts2[1]!.click()
        expect(assignedUrls).toEqual(['/docs'])
      }
      finally {
        cmdBox.dispose()
      }

      // 6. ControlledDialog close button works via onClick fallback even without commandfor / ui() plugin
      const dlgOpen = h.signal(true)
      const dlgBox = mountBox(() => h.ControlledDialog({
        open: dlgOpen,
        title: 'Confirm',
      }))
      try {
        expect(dlgOpen.value).toBe(true)
        const closeBtn = dlgBox.host.querySelector<HTMLButtonElement>('[data-part="close"]')!
        expect(closeBtn.getAttribute('commandfor')).toBeTruthy()
        expect(closeBtn.getAttribute('command')).toBe('close')
        closeBtn.click()
        expect(dlgOpen.value).toBe(false)
      }
      finally {
        dlgBox.dispose()
      }
    }
    finally {
      Object.defineProperty(location, 'assign', { configurable: true, value: origAssign })
      await GlobalRegistrator.unregister()
    }
  })
})

describe('Issue #70 — @prunellejs/i18n prefixDefault & transformHtml exclusions', () => {
  it('does not redirect /auth/*, /rss.xml, or static file-extension paths under prefixDefault: true, and preserves code/pre/textarea, /api/*, /auth/*, and asset links in transformHtml', async () => {
    const dir = appWith('prunelle-70-i18n-', {
      'src/routes/index.tsx': `
        export default function Home() {
          return (
            <main>
              <a href="/about">About</a>
              <a href="/docs/guide.html">Guide HTML</a>
              <a href="/api/items">API</a>
              <a href="/auth/signin">Sign in</a>
              <a href="/files/brochure.pdf">Brochure</a>
              <a href="/rss.xml">RSS</a>
              <a href="/feed.json">JSON</a>
              <a href="/bundle.zip">Zip</a>
              <a href="/logo.png">PNG</a>
              <a href="/icon.svg">SVG</a>
              <pre><code><a href="/inside-code">In Code</a></code></pre>
              <code><a href="/inline-code">Inline Code</a></code>
              <textarea><a href="/inside-textarea">In Textarea</a></textarea>
            </main>
          )
        }
      `,
      'src/routes/about.tsx': `export default function About() { return <p>About</p> }`,
      'src/routes/rss.xml.ts': `export function GET() { return new Response('<rss/>', { headers: { 'content-type': 'application/xml' } }) }`,
      'src/routes/auth/signin.tsx': `export default function SignIn() { return <p>Sign In</p> }`,
    })

    const app = await testApp({
      root: dir,
      plugins: [
        i18n({
          locales: ['en', 'fr'],
          defaultLocale: 'en',
          prefixDefault: true,
        }),
      ],
    })

    // Normal page redirects under prefixDefault: true
    const aboutRedir = await app.get('/about')
    expect(aboutRedir.status).toBe(302)
    expect(aboutRedir.headers.get('location')).toBe('/en/about')

    // /auth/*, /rss.xml, and file-extension paths must NOT redirect to /en/...
    const authRes = await app.get('/auth/signin')
    expect(authRes.status).toBe(200)
    expect(await authRes.text()).toContain('Sign In')

    const rssRes = await app.get('/rss.xml')
    expect(rssRes.status).toBe(200)
    expect(await rssRes.text()).toBe('<rss/>')

    for (const extPath of ['/sitemap.xml', '/data.json', '/robots.txt', '/doc.pdf', '/favicon.ico', '/logo.png', '/icon.svg', '/manifest.webmanifest']) {
      const res = await app.get(extPath)
      expect(res.status).not.toBe(302)
    }

    // transformHtml on /fr rewrites HTML routes but skips code/pre/textarea, /api/*, /auth/*, and non-HTML extensions
    const frHtml = await (await app.get('/fr')).text()
    expect(frHtml).toContain('href="/fr/about"')
    expect(frHtml).toContain('href="/fr/docs/guide.html"')
    expect(frHtml).toContain('href="/api/items"')
    expect(frHtml).toContain('href="/auth/signin"')
    expect(frHtml).toContain('href="/files/brochure.pdf"')
    expect(frHtml).toContain('href="/rss.xml"')
    expect(frHtml).toContain('href="/feed.json"')
    expect(frHtml).toContain('href="/bundle.zip"')
    expect(frHtml).toContain('href="/logo.png"')
    expect(frHtml).toContain('href="/icon.svg"')
    expect(frHtml).toContain('<pre><code><a href="/inside-code">In Code</a></code></pre>')
    expect(frHtml).toContain('<code><a href="/inline-code">Inline Code</a></code>')
    expect(frHtml).toContain('<textarea><a href="/inside-textarea">In Textarea</a></textarea>')
  })
})

describe('Issue #70 — @prunellejs/seo noindex sitemap exclusion, canonical trailing-slash normalization & entity-aware brand check', () => {
  it('excludes noindex prerendered pages from sitemap, normalizes trailing slashes on canonical, and avoids doubling entity-escaped brand names', async () => {
    const dir = appWith('prunelle-70-seo-', {
      'src/routes/index.tsx': `
        import { Head } from 'prunelle'
        export const prerender = true
        export default function Home() {
          return (
            <>
              <Head><title>Home — A &amp; B</title></Head>
              <h1>Home</h1>
            </>
          )
        }
      `,
      'src/routes/about.tsx': `
        import { Head } from 'prunelle'
        export default function About() {
          return (
            <>
              <Head><title>About</title></Head>
              <h1>About</h1>
            </>
          )
        }
      `,
      'src/routes/secret.tsx': `
        import { Head } from 'prunelle'
        export const prerender = true
        export default function Secret() {
          return (
            <>
              <Head>
                <title>Secret</title>
                <meta name="robots" content="noindex, nofollow" />
              </Head>
              <h1>Secret</h1>
            </>
          )
        }
      `,
    })

    const plugins = [
      seo({
        site: 'https://example.com',
        name: 'A & B',
        titleTemplate: '%s — A & B',
      }),
    ]
    const app = await testApp({ root: dir, plugins })

    // 1. Sitemap excludes /secret (noindex) while keeping / and /about
    const sitemapRes = await app.get('/sitemap.xml')
    expect(sitemapRes.status).toBe(200)
    const sitemap = await sitemapRes.text()
    expect(sitemap).toContain('<loc>https://example.com/</loc>')
    expect(sitemap).toContain('<loc>https://example.com/about</loc>')
    expect(sitemap).not.toContain('/secret')

    // 2. Canonical URL normalizes trailing slashes to match sitemap.xml
    const aboutSlashHtml = await (await app.get('/about/')).text()
    expect(aboutSlashHtml).toContain('<link rel="canonical" href="https://example.com/about">')
    expect(aboutSlashHtml).not.toContain('href="https://example.com/about/"')
    expect(aboutSlashHtml).toContain('<title>About — A &amp; B</title>')

    // 3. Entity-escaped brand name in <title> ("A &amp; B") is NOT doubled when options.name is "A & B"
    const homeHtml = await (await app.get('/')).text()
    expect(homeHtml).toContain('<title>Home — A &amp; B</title>')
    expect(homeHtml).not.toContain('A &amp; B — A &amp; B')
  })
})

describe('Issue #70 — @prunellejs/live & @prunellejs/mcp fixes', () => {
  it('fires onLeave when a synchronous disconnect occurs inside onJoin without leaking timers', () => {
    const rooms = createRooms<{ pad: string }, string>()
    let joinedCalls = 0
    let leftCalls = 0

    const res = rooms.stream(makeCtx('http://localhost/live', undefined, '10.0.0.10'), {
      room: 'sync-drop',
      member: 'bob',
      pingMs: 50,
      highWaterMark: 32,
      onJoin(room) {
        joinedCalls++
        // Synchronously overflow highWaterMark so backpressure drops the subscriber right inside onJoin!
        rooms.publish(room, { pad: 'x'.repeat(128) })
        rooms.publish(room, { pad: 'y'.repeat(128) })
      },
      onLeave() {
        leftCalls++
      },
    })

    expect(res.status).toBe(200)
    expect(joinedCalls).toBe(1)
    expect(leftCalls).toBe(1)
    expect(rooms.size('sync-drop')).toBe(0)
  })

  it('caps initial CLOSED retries on permanent browser HTTP errors and stops immediately on permanent 4xx statuses', async () => {
    const origEventSource = globalThis.EventSource
    const instances: MockES[] = []

    class MockES {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSED = 2
      readyState = 0
      onopen: (() => void) | null = null
      onerror: ((ev?: Event) => void) | null = null
      onmessage: ((ev: Event) => void) | null = null
      closed = false
      constructor(public url: string) {
        instances.push(this)
      }
      addEventListener() {}
      close() {
        this.closed = true
        this.readyState = MockES.CLOSED
      }
    }

    globalThis.EventSource = MockES as unknown as typeof EventSource
    GlobalRegistrator.register({ url: 'http://localhost/' })
    try {
      const { useLive } = await import('../../plugin-live/src/client')

      // 1. Permanent 410 Gone stops immediately with 0 retries
      const before410 = instances.length
      let dispose410!: () => void
      let conn410!: ReturnType<typeof useLive<unknown>>
      createRoot((d) => {
        dispose410 = d
        conn410 = useLive('/live/gone', undefined, { baseDelayMs: 5, maxDelayMs: 10, jitterMs: 0 })
      })
      await Promise.resolve()
      instances[before410]!.readyState = MockES.CLOSED
      instances[before410]!.onerror?.({ status: 410 } as unknown as Event)
      expect(conn410.status.value).toBe('closed')
      await Bun.sleep(25)
      expect(instances.length).toBe(before410 + 1)
      dispose410()

      // 2. Standard browser EventSource (no status) failing before ever opening caps default retries at 2 (3 total attempts)
      const beforeInit = instances.length
      let disposeInit!: () => void
      let connInit!: ReturnType<typeof useLive<unknown>>
      createRoot((d) => {
        disposeInit = d
        connInit = useLive('/live/unauthorized', undefined, { baseDelayMs: 5, maxDelayMs: 10, jitterMs: 0 })
      })
      await Promise.resolve()
      for (let i = 0; i < 6; i++) {
        const cur = instances[instances.length - 1]!
        cur.readyState = MockES.CLOSED
        cur.onerror?.(new Event('error'))
        await Bun.sleep(20)
      }
      expect(instances.length - beforeInit).toBe(3)
      expect(connInit.status.value).toBe('closed')
      disposeInit()
    }
    finally {
      await GlobalRegistrator.unregister()
      globalThis.EventSource = origEventSource
    }
  })

  it('enforces per-call rate limits in MCP batches, validates Origin header, and preserves sub-path JSON pointer $defs', async () => {
    // 1. Sub-path JSON pointer $defs preservation in compactSchema / pruneUnusedDefs
    const schema = compactSchema({
      type: 'object',
      properties: {
        bar: { $ref: '#/$defs/Foo/properties/bar' },
        item: { $ref: '#/definitions/Order/items' },
      },
      $defs: {
        Foo: { type: 'object', properties: { bar: { type: 'string' } } },
        Dead: { type: 'number' },
      },
      definitions: {
        Order: { type: 'array', items: { type: 'string' } },
        UnusedDef: { type: 'boolean' },
      },
    })
    expect(Object.keys((schema.$defs as Record<string, unknown>) ?? {})).toEqual(['Foo'])
    expect(Object.keys((schema.definitions as Record<string, unknown>) ?? {})).toEqual(['Order'])

    // 2. MCP batch rate limiting + Origin header validation
    const dir = appWith('prunelle-70-mcp-', {
      'src/routes/index.tsx': `export default function Home() { return <p>ok</p> }`,
    })
    const key = 'mcp-v053-secret'
    let calls = 0
    const pingAction = action(async () => ({ n: ++calls }))
    const app = await testApp({
      root: dir,
      trustedOrigins: ['https://trusted.example'],
      plugins: [
        mcp({
          token: key,
          rateLimit: { max: 5, windowMs: 60_000 },
          tools: {
            bump: { action: pingAction, description: 'Bump counter' },
          },
        }),
      ],
    })

    const postMcp = (body: unknown, extraHeaders: Record<string, string> = {}) => app.fetch('/mcp/tools', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${key}`,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    })

    // Foreign Origin refused with 403 on POST, GET, DELETE
    const evilPost = await postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://evil.example' })
    expect(evilPost.status).toBe(403)
    const nullOriginPost = await postMcp({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'null' })
    expect(nullOriginPost.status).toBe(403)
    const evilGet = await app.fetch('/mcp/tools', {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, origin: 'https://evil.example' },
    })
    expect(evilGet.status).toBe(403)

    // Same-origin & configured trustedOrigins & no-Origin clients all allowed (use a fresh app for clean quota)
    const app2 = await testApp({
      root: dir,
      outDir: 'dist-2',
      trustedOrigins: ['https://trusted.example'],
      plugins: [
        mcp({
          token: key,
          rateLimit: { max: 5, windowMs: 60_000 },
          tools: {
            bump: { action: pingAction, description: 'Bump counter' },
          },
        }),
      ],
    })
    const post2 = (body: unknown, extraHeaders: Record<string, string> = {}) => app2.fetch('/mcp/tools', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': `Bearer ${key}`,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    })

    // 1 token: trusted origin
    expect((await post2({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://trusted.example' })).status).toBe(200)
    // 1 token: same origin
    expect((await post2({ jsonrpc: '2.0', id: 2, method: 'ping' }, { origin: 'http://localhost' })).status).toBe(200)
    // 3 tokens: batch of 3 tool calls -> total 5/5 tokens used!
    calls = 0
    const batchOk = await post2([
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bump', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'bump', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'bump', arguments: {} } },
    ])
    expect(batchOk.status).toBe(200)
    expect(calls).toBe(3)

    // Quota exhausted (5/5): next call returns 429!
    const exhausted = await post2({ jsonrpc: '2.0', id: 6, method: 'ping' })
    expect(exhausted.status).toBe(429)
    expect(exhausted.headers.get('retry-after')).toBeTruthy()

    // A single oversized batch (10 items > max 5) is rejected with 429 without running tool calls
    const app3 = await testApp({
      root: dir,
      outDir: 'dist-3',
      plugins: [
        mcp({
          token: key,
          rateLimit: { max: 5, windowMs: 60_000 },
          tools: {
            bump: { action: pingAction, description: 'Bump counter' },
          },
        }),
      ],
    })
    calls = 0
    const bigBatch = Array.from({ length: 10 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'tools/call',
      params: { name: 'bump', arguments: {} },
    }))
    const bigRes = await app3.fetch('/mcp/tools', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${key}` },
      body: JSON.stringify(bigBatch),
    })
    expect(bigRes.status).toBe(429)
    expect(calls).toBe(0)
  })
})
