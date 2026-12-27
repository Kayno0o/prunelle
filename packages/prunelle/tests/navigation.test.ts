import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testApp } from '../src/test/index'
import { createNavigation, KEEP_SCROLL_SCRIPT, KEEP_SCROLL_TAG, withKeepScroll } from '../src/ssr/navigation'

const tempDirs: string[] = []
function appWith(files: Record<string, string>, navigation = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-navigation-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  const all: Record<string, string> = {
    'prunelle.config.ts': `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ ${navigation} })`,
    ...files,
  }
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const hash = (text: string): string => `'sha256-${new Bun.CryptoHasher('sha256').update(text).digest('base64')}'`
const PAGE = { 'src/routes/index.tsx': 'export default function Home() { return <main><a href="/about">About</a></main> }' }

describe('plain page changes: view transitions and speculation rules, with 0 B of JS (#3641)', () => {
  it('gives every page a view transition off under reduced motion, and a prefetch of same-origin links on press (#130)', async () => {
    const app = await testApp({ root: appWith(PAGE) })
    const res = await app.get('/')
    const html = await res.text()
    expect(html).toContain('<style>@media (prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}</style>')
    const rules = JSON.parse(/<script type="speculationrules">([\s\S]*?)<\/script>/.exec(html)![1]!)
    expect(rules.prefetch).toHaveLength(1)
    expect(rules.prefetch[0].source).toBeUndefined()
    expect(rules.prefetch[0].eagerness).toBe('conservative')
    expect(rules.prerender).toBeUndefined()
    expect(rules.prefetch[0].where.and).toContainEqual({ href_matches: '/*' })
    expect(JSON.stringify(rules)).toContain('data-pru-no-prefetch')
    // 0 B of JS: only the rules, which are data
    expect(html).not.toContain('<script src')
    expect(html).not.toContain('type="module"')
  })

  it('hashes the style and the rules in the CSP, so a strict policy lets them through', async () => {
    const app = await testApp({ root: appWith(PAGE) })
    const res = await app.get('/')
    const html = await res.text()
    const csp = res.headers.get('content-security-policy')!
    const style = /<style>(@media[^<]*)<\/style>/.exec(html)![1]!
    const rules = /<script type="speculationrules">([\s\S]*?)<\/script>/.exec(html)![1]!
    expect(csp).toContain(hash(style))
    expect(csp).toContain(hash(rules))
    expect(/style-src ([^;]*)/.exec(csp)![1]).not.toContain('unsafe-inline')
  })

  it('never prefetches a prunelle route (an action among them), a marked link, a download or a nofollow link, nor another origin', async () => {
    const app = await testApp({ root: appWith(PAGE) })
    const rules = JSON.parse(/<script type="speculationrules">([\s\S]*?)<\/script>/.exec(await (await app.get('/')).text())![1]!)
    const { and } = rules.prefetch[0].where
    expect(and[0]).toEqual({ href_matches: '/*' })
    expect(and).toContainEqual({ not: { href_matches: '/_pru/*' } })
    expect(and).toContainEqual({ not: { selector_matches: '[data-pru-no-prefetch], [data-pru-no-prefetch] a, [download], [rel~=nofollow]' } })
  })

  it('turns each part off in prunelle.config.ts', async () => {
    const off = await testApp({ root: appWith(PAGE, 'navigation: { viewTransitions: false, prefetch: false }') })
    const res = await off.get('/')
    const html = await res.text()
    expect(html).not.toContain('view-transition')
    expect(html).not.toContain('speculationrules')
    expect(res.headers.get('content-security-policy')).not.toContain(hash('@media (prefers-reduced-motion:no-preference){@view-transition{navigation:auto}}'))

    const vtOnly = await testApp({ root: appWith(PAGE, 'navigation: { prefetch: false }') })
    const vtHtml = await (await vtOnly.get('/')).text()
    expect(vtHtml).toContain('@view-transition')
    expect(vtHtml).not.toContain('speculationrules')

    const prefetchOnly = await testApp({ root: appWith(PAGE, 'navigation: { viewTransitions: false }') })
    const prefetchHtml = await (await prefetchOnly.get('/')).text()
    expect(prefetchHtml).not.toContain('@view-transition')
    expect(prefetchHtml).toContain('speculationrules')
  })

  it('prerenders only when the app asks, at the level it names', () => {
    expect(createNavigation(undefined).html).not.toContain('"prerender"')
    expect(createNavigation({ prerender: false }).html).not.toContain('"prerender"')
    const on = JSON.parse(/>([^<]*)<\/script>/.exec(createNavigation({ prerender: true }).html)![1]!)
    expect(on.prerender[0].eagerness).toBe('moderate')
    expect(on.prefetch[0].eagerness).toBe('conservative')
    const hover = JSON.parse(/>([^<]*)<\/script>/.exec(createNavigation({ prefetch: 'moderate' }).html)![1]!)
    expect(hover.prefetch[0].eagerness).toBe('moderate')
    const eager = JSON.parse(/>([^<]*)<\/script>/.exec(createNavigation({ prefetch: 'conservative', prerender: 'eager' }).html)![1]!)
    expect(eager.prerender[0].eagerness).toBe('eager')
    expect(eager.prefetch[0].eagerness).toBe('conservative')
    expect(JSON.parse(/>([^<]*)<\/script>/.exec(createNavigation({ prefetch: false, prerender: true }).html)![1]!).prefetch).toBeUndefined()
  })

  it('uses custom assetPrefix in speculation rules exclusion instead of hardcoding /_pru/* (#384)', async () => {
    const custom = createNavigation(undefined, '/_assets')
    const parsed = JSON.parse(/>([^<]*)<\/script>/.exec(custom.html)![1]!)
    expect(parsed.prefetch[0].where.and).toContainEqual({ not: { href_matches: '/_assets/*' } })
    expect(parsed.prefetch[0].where.and).not.toContainEqual({ not: { href_matches: '/_pru/*' } })

    const app = await testApp({ root: appWith(PAGE, 'assetPrefix: \'/_static\'') })
    try {
      const html = await (await app.get('/')).text()
      const rules = JSON.parse(/<script type="speculationrules">([\s\S]*?)<\/script>/.exec(html)![1]!)
      expect(rules.prefetch[0].where.and).toContainEqual({ not: { href_matches: '/_static/*' } })
    }
    finally {
      await app.dispose()
    }
  })

  it('refuses a setting the browser would ignore', () => {
    expect(() => createNavigation({ prefetch: 'hover' as never })).toThrow(/^prunelle: navigation\.prefetch is "hover" in prunelle\.config\.ts: use/)
    expect(() => createNavigation({ prefetch: true as never })).toThrow(/navigation\.prefetch is true/)
    expect(() => createNavigation({ prerender: 'sometimes' as never })).toThrow(/navigation\.prerender/)
  })
})

describe('a marked panel keeps its scroll across page loads: the script, its CSP and its checks (#3639)', () => {
  const marked = 'export default function Home() { return <main><ul data-pru-keep-scroll="side"><li>one</li></ul></main> }'

  it('inlines the script only on a page using the attribute, and its hash is in the CSP', async () => {
    const app = await testApp({ root: appWith({ 'src/routes/index.tsx': marked, 'src/routes/plain.tsx': 'export default function P() { return <p>plain</p> }' }) })
    const res = await app.get('/')
    const html = await res.text()
    expect(html).toContain(`<script>${KEEP_SCROLL_SCRIPT}</script></body>`)
    expect(res.headers.get('content-security-policy')).toContain(hash(KEEP_SCROLL_SCRIPT))
    expect(await (await app.get('/plain')).text()).not.toContain('pru-scroll')
  })

  it('answers from the zero-overhead path of a static page too', async () => {
    const app = await testApp({ root: appWith({ 'src/routes/index.tsx': marked }) })
    expect(await (await app.get('/')).text()).toContain(KEEP_SCROLL_SCRIPT)
  })

  it('throws when two elements of a page share a key, as a layout and a page may', () => {
    expect(() => withKeepScroll('<body>', '<ul data-pru-keep-scroll="side"></ul><div data-pru-keep-scroll="side"></div>', '</body>')).toThrow(/^prunelle: data-pru-keep-scroll="side" is on two elements of one page: give each panel its own key\.$/)
  })

  it('adds the script before the end of the body only for panels the body marks, or when asked to', () => {
    const marked = '<ul data-pru-keep-scroll="side"></ul><div data-pru-keep-scroll="main"></div>'
    expect(withKeepScroll('<body>', marked, '</body>')).toBe(`<body>${marked}${KEEP_SCROLL_TAG}</body>`)
    expect(withKeepScroll('<body>', '<p>none</p>', '</body>')).toBe('<body><p>none</p></body>')
    expect(withKeepScroll('<body>', '<p>none</p>', '</body>', true)).toBe(`<body><p>none</p>${KEEP_SCROLL_TAG}</body>`)
    expect(withKeepScroll('<body>', marked, '</body>', true)).toBe(`<body>${marked}${KEEP_SCROLL_TAG}</body>`)
  })

  it('reads the marks of the body only, not those of the markup around it', () => {
    const head = '<head><template data-pru-keep-scroll="side"></template></head><body>'
    expect(withKeepScroll(head, '<p>none</p>', '<i data-pru-keep-scroll="x"></i></body>')).toBe(`${head}<p>none</p><i data-pru-keep-scroll="x"></i></body>`)
    expect(withKeepScroll(head, '<ul data-pru-keep-scroll="side"></ul>', '<i data-pru-keep-scroll="side"></i></body>')).toBe(`${head}<ul data-pru-keep-scroll="side"></ul>${KEEP_SCROLL_TAG}<i data-pru-keep-scroll="side"></i></body>`)
  })

  it('ignores literal data-pru-keep-scroll mentions in text, code blocks, scripts, comments and other attributes (#384)', () => {
    const docsHtml = [
      '<p>Use data-pru-keep-scroll="nav" on a sidebar, never put data-pru-keep-scroll="nav" twice.</p>',
      '<pre><code>&lt;ul data-pru-keep-scroll="nav"&gt;&lt;/ul&gt;\n&lt;div data-pru-keep-scroll="nav"&gt;&lt;/div&gt;</code></pre>',
      '<code><div data-pru-keep-scroll="raw"></div><div data-pru-keep-scroll="raw"></div></code>',
      '<script>const ex = \'<div data-pru-keep-scroll="nav"></div><div data-pru-keep-scroll="nav"></div>\'</script>',
      '<!-- <div data-pru-keep-scroll="nav"></div><div data-pru-keep-scroll="nav"></div> -->',
      '<div title=\'data-pru-keep-scroll="nav" data-pru-keep-scroll="nav"\'></div>',
    ].join('')
    // Never throws a false-positive duplicate 500 and never injects KEEP_SCROLL_TAG when no real element carries the attribute.
    expect(withKeepScroll('<body>', docsHtml, '</body>')).toBe(`<body>${docsHtml}</body>`)
    // A real `<pre data-pru-keep-scroll="log">` still works.
    const realPre = '<pre data-pru-keep-scroll="log"><code>data-pru-keep-scroll="log"</code></pre>'
    expect(withKeepScroll('<body>', realPre, '</body>')).toBe(`<body>${realPre}${KEEP_SCROLL_TAG}</body>`)
  })
})

describe('spa same-page #hash scroll saving and popstate fallback (#299)', () => {
  it('saves scroll before same-page #hash clicks and falls back to hash target or (0, 0) on same-page popstate', async () => {
    GlobalRegistrator.register({ url: 'http://localhost/a' })
    try {
      document.body.innerHTML = '<main><a id="to-bottom" href="#bottom">Bottom</a><h2 id="bottom">Bottom</h2></main>'
      let currentY = 0
      const scrollCalls: Array<[number, number]> = []
      const replaced: Array<{ href: string, y: number | undefined }> = []
      let scrolledIntoView = 0
      Object.defineProperty(window, 'scrollY', {
        configurable: true,
        get: () => currentY,
      })
      window.scrollTo = ((x: number | ScrollToOptions, y?: number) => {
        const nextY = typeof x === 'number' ? (y ?? 0) : (x.top ?? 0)
        const nextX = typeof x === 'number' ? x : (x.left ?? 0)
        currentY = nextY
        scrollCalls.push([nextX, nextY])
      }) as typeof window.scrollTo
      const origReplaceState = history.replaceState.bind(history)
      history.replaceState = ((state: unknown, unused: string, url?: string | URL | null) => {
        const scroll = typeof state === 'object' && state !== null ? (state as { __pruScroll?: { y?: number } }).__pruScroll : undefined
        replaced.push({ href: location.href, y: scroll?.y })
        return origReplaceState(state, unused, url)
      }) as typeof history.replaceState
      const bottom = document.getElementById('bottom')!
      bottom.scrollIntoView = () => {
        scrolledIntoView++
        currentY = 900
      }

      // Use a distinct query string so client.ts registers its listeners on this test's fresh Happy-DOM window even when other test files already imported it.
      await import(`../../plugin-spa/src/client.ts?spa299=${Date.now()}`)
      expect(history.scrollRestoration).toBe('manual')

      const link = document.getElementById('to-bottom')!
      // Clicking a same-page #hash link at y=0 (without scrolling first) saves y=0 on /a before default hash nav pushes /a#bottom.
      const clickAtZero = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      link.dispatchEvent(clickAtZero)
      expect(clickAtZero.defaultPrevented).toBe(false)
      expect(replaced).toEqual([{ href: 'http://localhost/a', y: 0 }])
      expect(location.hash).toBe('#bottom')

      // Scrolling and immediately clicking #bottom (< 150ms debounce) saves the current scroll offset synchronously.
      origReplaceState(null, '', '/a')
      replaced.length = 0
      currentY = 350
      document.dispatchEvent(new Event('scroll'))
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      expect(replaced).toEqual([{ href: 'http://localhost/a', y: 350 }])

      // Same-page popstate with no saved scroll (e.g. initial entry / programmatic hash) falls back to (0, 0) when hash is empty.
      currentY = 900
      scrollCalls.length = 0
      origReplaceState(null, '', '/a')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
      expect(scrollCalls).toEqual([[0, 0]])
      expect(currentY).toBe(0)

      // Same-page popstate with no saved scroll and a #hash falls back to scrolling the target element into view.
      origReplaceState(null, '', '/a#bottom')
      window.dispatchEvent(new PopStateEvent('popstate', { state: null }))
      expect(scrolledIntoView).toBe(1)
      expect(currentY).toBe(900)

      // Same-page popstate with saved scroll restores the saved offset.
      scrollCalls.length = 0
      origReplaceState({ __pruScroll: { y: 350, k: {} } }, '', '/a')
      window.dispatchEvent(new PopStateEvent('popstate', { state: { __pruScroll: { y: 350, k: {} } } }))
      expect(scrollCalls).toEqual([[0, 350]])
      expect(currentY).toBe(350)
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })

  it('sends Accept: text/html on region prefetch and region swaps, and cancels unread non-HTML bodies (#304)', async () => {
    GlobalRegistrator.register({ url: 'http://localhost/' })
    const origFetch = globalThis.fetch
    try {
      document.body.innerHTML = '<main><div data-pru-region="results">old</div><a id="go" href="/items" data-pru-target="results">Items</a></main>'
      const seenHeaders: Array<Record<string, string>> = []
      let cancelCount = 0
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const h: Record<string, string> = {}
        new Headers(init?.headers).forEach((v, k) => { h[k.toLowerCase()] = v })
        seenHeaders.push(h)
        // Return non-HTML JSON response with a mock cancellable body.
        const res = new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
        const origCancel = res.body!.cancel.bind(res.body)
        Object.defineProperty(res, 'body', {
          value: { cancel: () => { cancelCount++; return origCancel() } },
        })
        return res
      }) as typeof globalThis.fetch

      const { prefetch, prefetchCache } = await import(`../src/dom/prefetch.ts?spa304=${Date.now()}`)
      prefetchCache.clear()
      await prefetch('/prefetched', 'results')
      expect(seenHeaders[0]).toEqual({
        'accept': 'text/html',
        'purpose': 'prefetch',
        'x-pru-region': 'results',
      })
      expect(cancelCount).toBe(1)

      const { initRegions } = await import(`../src/dom/regions.ts?spa304=${Date.now()}`)
      initRegions()
      const link = document.getElementById('go')!
      // Intercept navigation fallback so happy-dom does not attempt real navigation when load() returns undefined.
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      await Bun.sleep(20)
      expect(seenHeaders[1]).toEqual({
        'accept': 'text/html',
        'x-pru-region': 'results',
      })
      expect(cancelCount).toBe(2)
    }
    finally {
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })
})
