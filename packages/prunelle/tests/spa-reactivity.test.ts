import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { describe, expect, it } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spa } from '../../plugin-spa/src/index'
import { build } from '../src/build/index'
import { effect, root } from '../src/reactivity/index'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeTemp } = useTempFixtures()

describe('@prunellejs/spa reactive navigation & re-seeding', () => {
  it('useNavigation() returns safe defaults during SSR when window is undefined', async () => {
    const { useNavigation } = await import('../../plugin-spa/src/navigation')
    const nav = useNavigation()
    expect(nav.url.value).toBe('')
    expect(nav.pathname.value).toBe('')
    expect(nav.search.value).toBe('')
    expect(nav.hash.value).toBe('')
    expect(nav.params.value).toEqual({})
    expect(nav.navigating.value).toBe(false)
    expect(nav.to.value).toBeNull()
  })

  it('useNavigation() tracks url, pathname, navigating across SPA navigations, shares signals across islands, and cleans up on dispose', async () => {
    GlobalRegistrator.register({ url: 'http://localhost/', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch
    const reseedSymbol = Symbol.for('pru.reseed')
    const hooks = globalThis as unknown as Record<symbol, ((root?: ParentNode) => void) | undefined>
    const origReseed = hooks[reseedSymbol]

    try {
      document.head.innerHTML = '<title>Home</title>'
      document.body.innerHTML = '<main>Home</main>'

      const pages: Record<string, string> = {
        'http://localhost/about': '<!DOCTYPE html><html><head><title>About</title></head><body><main>About</main></body></html>',
        'http://localhost/fast': '<!DOCTYPE html><html><head><title>Fast</title></head><body><main>Fast</main></body></html>',
      }

      const resolvers = new Map<string, () => void>()
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url === 'http://localhost/slow') {
          return await new Promise<Response>((resolve, reject) => {
            resolvers.set(url, () => {
              const res = new Response('<!DOCTYPE html><html><head><title>Slow</title></head><body><main>Slow</main></body></html>', {
                status: 200,
                headers: { 'content-type': 'text/html' },
              })
              Object.defineProperty(res, 'url', { value: url })
              resolve(res)
            })
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            }, { once: true })
          })
        }
        const html = pages[url] ?? '<html><body>404</body></html>'
        const res = new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
        Object.defineProperty(res, 'url', { value: url })
        return res
      }) as typeof fetch

      // Track re-seed hook ordering relative to pru:navigate
      const order: string[] = []
      const reseedRoots: Array<ParentNode | undefined> = []
      hooks[reseedSymbol] = (doc) => {
        order.push(`reseed:${document.title}`)
        reseedRoots.push(doc)
      }
      window.addEventListener('pru:navigate', () => {
        order.push(`navigate:${document.title}`)
      })

      const { navigate, useNavigation } = await import(`../../plugin-spa/src/client.ts?spaReactivity=${Date.now()}`)

      let disposeA!: () => void
      let disposeB!: () => void
      let navA!: ReturnType<typeof useNavigation>
      let navB!: ReturnType<typeof useNavigation>
      const seenPaths: string[] = []
      const seenBusy: boolean[] = []

      root((d) => {
        disposeA = d
        navA = useNavigation()
        effect(() => { seenPaths.push(navA.pathname.value) })
        effect(() => { seenBusy.push(navA.navigating.value) })
      })
      root((d) => {
        disposeB = d
        navB = useNavigation()
      })

      // Multiple islands share the exact same underlying signals
      expect(navA.url).toBe(navB.url)
      expect(navA.pathname).toBe(navB.pathname)
      expect(navA.navigating).toBe(navB.navigating)
      expect(navA.url.value).toBe('http://localhost/')
      expect(navA.pathname.value).toBe('/')
      expect(navA.navigating.value).toBe(false)

      // Navigate to /about -> navigating flips true -> false, url & pathname update, reseed runs before pru:navigate
      const pAbout = navigate('http://localhost/about', true)
      expect(navA.navigating.value).toBe(true)
      await pAbout
      expect(navA.navigating.value).toBe(false)
      expect(navA.url.value).toBe('http://localhost/about')
      expect(navA.pathname.value).toBe('/about')
      expect(reseedRoots).toEqual([document])
      expect(order).toEqual(['reseed:About', 'navigate:About'])

      // Superseded navigation keeps navigating=true until the winning navigation finishes
      const pSlow = navigate('http://localhost/slow', true)
      expect(navA.navigating.value).toBe(true)
      const pFast = navigate('http://localhost/fast', true)
      expect(navA.navigating.value).toBe(true)
      await Promise.all([pSlow, pFast])
      expect(navA.navigating.value).toBe(false)
      expect(navA.pathname.value).toBe('/fast')
      expect(navA.url.value).toBe('http://localhost/fast')

      // Disposing one island keeps listeners alive for the second island
      disposeA()
      await navigate('http://localhost/about', true)
      expect(navB.pathname.value).toBe('/about')

      // Disposing the last island tears down the shared window listeners
      const navSymbol = Symbol.for('pru.spa.nav')
      const win = window as unknown as Record<symbol, unknown>
      expect(win[navSymbol]).toBeDefined()
      disposeB()
      expect(win[navSymbol]).toBeUndefined()

      expect(seenPaths).toEqual(['/', '/about', '/fast'])
      expect(seenBusy).toEqual([false, true, false, true, false])
    }
    finally {
      hooks[reseedSymbol] = origReseed
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })

  it('auto-promotes components calling useNavigation() to islands and tree-shakes navigation.ts out of static SPA pages', async () => {
    const dir = makeTemp('prunelle-spa-treeshake-')
    linkWorkspacePackages(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })

    // Static page with zero islands
    writeFileSync(join(dir, 'src/routes/about.tsx'), `
      export default function About() {
        return <main><h1>About</h1></main>
      }
    `)

    // Component whose ONLY reactivity is useNavigation() from @prunellejs/spa/client
    writeFileSync(join(dir, 'src/components/NavBar.tsx'), `
      import { useNavigation } from '@prunellejs/spa/client'
      export function NavBar() {
        const nav = useNavigation()
        return <nav data-path={nav.pathname.value} data-busy={nav.navigating.value ? '1' : '0'}><a href="/about">About</a></nav>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { NavBar } from '../components/NavBar'
      export default function Home() {
        return <main><NavBar /><h1>Home</h1></main>
      }
    `)

    const manifest = await build({ root: dir, plugins: [spa()], minify: true, prerender: false, copyPublic: false })

    // 1. NavBar was automatically promoted to an island on '/'
    const homeRoute = manifest.routes.find(r => r.path === '/')
    expect(homeRoute?.islandChunks.length).toBeGreaterThan(0)

    // 2. '/about' has 0 islands and its eager runtime script + static chunk imports do NOT contain navigation.ts / pru.spa.nav
    const aboutRoute = manifest.routes.find(r => r.path === '/about')
    expect(aboutRoute?.islandChunks).toEqual([])
    expect(manifest.runtimeScript).toBeDefined()
    const eagerScripts = [manifest.runtimeScript!, ...(manifest.chunkImports?.[manifest.runtimeScript!] ?? [])]
    const eagerCode = eagerScripts
      .map(url => readFileSync(join(dir, 'dist/client', url.replace(/^\/_pru\//, '')), 'utf8'))
      .join('\n')
    expect(eagerCode).not.toContain('pru.spa.nav')
    expect(eagerCode).not.toContain('beforeNavigate')
    expect(eagerCode).not.toContain('afterNavigate')
    expect(eagerCode).toContain('pru.reseed')
    expect(eagerCode).toContain('pru:navigating')
  })

  it('guards top-level SPA listener installation per document and reports navigating=true immediately at 0ms', async () => {
    GlobalRegistrator.register({ url: 'http://localhost/', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch

    try {
      document.head.innerHTML = '<title>Home</title>'
      document.body.innerHTML = '<main><a id="next-link" href="/next">Next</a></main>'

      let nextFetches = 0
      let resolveSlow!: () => void
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (url === 'http://localhost/next') {
          nextFetches++
          const res = new Response('<!DOCTYPE html><html><head><title>Next</title></head><body><main>Next</main></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          })
          Object.defineProperty(res, 'url', { value: url })
          return res
        }
        if (url === 'http://localhost/slow-mount') {
          return await new Promise<Response>((resolve) => {
            resolveSlow = () => {
              const res = new Response('<!DOCTYPE html><html><head><title>Slow</title></head><body><main>Slow</main></body></html>', {
                status: 200,
                headers: { 'content-type': 'text/html' },
              })
              Object.defineProperty(res, 'url', { value: url })
              resolve(res)
            }
          })
        }
        const res = new Response('<html><body>ok</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })
        Object.defineProperty(res, 'url', { value: url })
        return res
      }) as typeof fetch

      // Importing client.ts twice in the same document must not install duplicate click listeners
      const mod1 = await import(`../../plugin-spa/src/client.ts?dup1=${Date.now()}`)
      await import(`../../plugin-spa/src/client.ts?dup2=${Date.now()}`)

      document.getElementById('next-link')!.click()
      await Bun.sleep(20)
      expect(nextFetches).toBe(1)

      // An island calling useNavigation() during the 0-150ms window (before data-pru-navigating is set) immediately sees navigating=true
      const pSlow = mod1.navigate('http://localhost/slow-mount', true)
      expect(document.documentElement.hasAttribute('data-pru-navigating')).toBe(false)

      let dispose!: () => void
      let nav!: ReturnType<typeof mod1.useNavigation>
      root((d) => {
        dispose = d
        nav = mod1.useNavigation()
      })
      expect(nav.navigating.value).toBe(true)

      resolveSlow()
      await pSlow
      expect(nav.navigating.value).toBe(false)
      dispose()
    }
    finally {
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })

  it('aborts stale SPA navigation inside startViewTransition so an aborted swap never overwrites a newer swap (#600)', async () => {
    GlobalRegistrator.register({ url: 'http://localhost/', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch
    try {
      document.head.innerHTML = '<title>Home</title><style>@view-transition{navigation:auto}</style>'
      document.body.innerHTML = '<main>Home</main>'

      const pendingCallbacks: Array<() => void> = []
      Object.defineProperty(document, 'startViewTransition', {
        configurable: true,
        value: (cb: () => void) => {
          let resolveUpdate!: () => void
          const updateCallbackDone = new Promise<void>((r) => { resolveUpdate = r })
          pendingCallbacks.push(() => { cb(); resolveUpdate() })
          return { updateCallbackDone, ready: Promise.resolve(), finished: Promise.resolve(), skipTransition() {} }
        },
      })
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) })

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const name = url.endsWith('/one') ? 'One' : 'Two'
        const res = new Response(`<!DOCTYPE html><html><head><title>${name}</title></head><body><main>${name}</main></body></html>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
        Object.defineProperty(res, 'url', { value: url })
        return res
      }) as unknown as typeof fetch

      const { navigate } = await import(`../../plugin-spa/src/client.ts?vtAbort=${Date.now()}`)
      const pOne = navigate('http://localhost/one', true)
      await Bun.sleep(10)
      expect(pendingCallbacks.length).toBe(1)

      const pTwo = navigate('http://localhost/two', true)
      await Bun.sleep(10)
      expect(pendingCallbacks.length).toBe(2)

      // Winning swap #2 commits, then stale aborted swap #1's deferred callback runs: #2 must stay!
      pendingCallbacks[1]!()
      pendingCallbacks[0]!()
      await Promise.all([pOne, pTwo])
      expect(document.querySelector('main')?.textContent).toBe('Two')
      expect(location.pathname).toBe('/two')
    }
    finally {
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })

  it('tracks search, hash, params, to signals and runs beforeNavigate/afterNavigate with auto-disposal', async () => {
    GlobalRegistrator.register({ url: 'http://localhost/orgs/acme?tab=1#top', settings: { handleDisabledFileLoadingAsSuccess: true } })
    const origFetch = globalThis.fetch
    try {
      document.head.innerHTML = '<title>Acme</title><meta name="pru-route-params" content="{&quot;org&quot;:&quot;acme&quot;}">'
      document.body.innerHTML = '<main>Acme</main>'

      const fetches: string[] = []
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        fetches.push(url)
        const html = url.includes('/beta')
          ? '<!DOCTYPE html><html><head><title>Beta</title><meta name="pru-route-params" content="{&quot;org&quot;:&quot;beta&quot;}"></head><body><main>Beta</main></body></html>'
          : '<!DOCTYPE html><html><head><title>Plain</title></head><body><main>Plain</main></body></html>'
        const res = new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
        Object.defineProperty(res, 'url', { value: url })
        return res
      }) as typeof fetch

      const { afterNavigate, beforeNavigate, navigate, useNavigation } = await import(`../../plugin-spa/src/client.ts?hooksUnit=${Date.now()}`)

      let disposeNav!: () => void
      let disposeHooks!: () => void
      let nav!: ReturnType<typeof useNavigation>
      const seenTo: Array<string | null> = []
      const afterEvents: Array<{ from: string, to: string, type: string }> = []
      let allowMode: 'allow' | 'false' | 'cancel' | 'async-false' = 'allow'

      root((d) => {
        disposeNav = d
        nav = useNavigation()
        effect(() => { seenTo.push(nav.to.value) })
      })
      root((d) => {
        disposeHooks = d
        beforeNavigate(async (ev: { cancel: () => void }) => {
          if (allowMode === 'false')
            return false
          if (allowMode === 'cancel') {
            ev.cancel()
            return undefined
          }
          if (allowMode === 'async-false') {
            await Bun.sleep(5)
            return false
          }
          return undefined
        })
        afterNavigate((ev: { from: string, to: string, type: string }) => {
          afterEvents.push({ from: ev.from, to: ev.to, type: ev.type })
        })
      })

      expect(nav.search.value).toBe('?tab=1')
      expect(nav.hash.value).toBe('#top')
      expect(nav.params.value).toEqual({ org: 'acme' })
      expect(nav.to.value).toBeNull()

      // Sync false, cancel(), and async false all prevent fetch and leave state untouched.
      for (const mode of ['false', 'cancel', 'async-false'] as const) {
        allowMode = mode
        await navigate('http://localhost/orgs/beta?tab=2#sec')
        expect(fetches).toEqual([])
        expect(nav.pathname.value).toBe('/orgs/acme')
        expect(nav.params.value).toEqual({ org: 'acme' })
        expect(afterEvents).toEqual([])
      }

      // Allowed navigation updates search, hash, params, to, and invokes afterNavigate.
      allowMode = 'allow'
      await navigate('http://localhost/orgs/beta?tab=2#sec', { replace: true })
      expect(nav.pathname.value).toBe('/orgs/beta')
      expect(nav.search.value).toBe('?tab=2')
      expect(nav.hash.value).toBe('#sec')
      expect(nav.params.value).toEqual({ org: 'beta' })
      expect(nav.to.value).toBeNull()
      expect(seenTo).toEqual([null, 'http://localhost/orgs/beta?tab=2#sec', null])
      expect(afterEvents).toEqual([{
        from: 'http://localhost/orgs/acme?tab=1#top',
        to: 'http://localhost/orgs/beta?tab=2#sec',
        type: 'programmatic',
      }])

      // Navigating to a route without params resets params to {}.
      disposeHooks()
      allowMode = 'false'
      await navigate('http://localhost/plain')
      expect(nav.pathname.value).toBe('/plain')
      expect(nav.params.value).toEqual({})
      // Disposed hooks neither blocked the navigation nor recorded another afterNavigate.
      expect(afterEvents).toHaveLength(1)

      disposeNav()
    }
    finally {
      globalThis.fetch = origFetch
      await GlobalRegistrator.unregister()
    }
  })

  it('emits layout outlet markers and route-params meta only when spa() is installed, eliding verified-pure children-only layouts safely', async () => {
    const makeApp = async (withSpa: boolean) => {
      const dir = makeTemp(`prunelle-spa-layouts-${withSpa ? 'on' : 'off'}-`)
      linkWorkspacePackages(dir)
      mkdirSync(join(dir, 'src/routes/orgs/[org]'), { recursive: true })
      mkdirSync(join(dir, 'src/routes/headed'), { recursive: true })
      mkdirSync(join(dir, 'src/routes/cached'), { recursive: true })

      writeFileSync(join(dir, 'src/routes/_layout.tsx'), `
        export default function RootLayout({ children }: { children: JSX.Element }) {
          return <div id="root-shell"><header>Shell</header><main>{children}</main></div>
        }
      `)
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
        export default function Home() { return <h1>Home</h1> }
      `)
      writeFileSync(join(dir, 'src/routes/about.tsx'), `
        export default function About() { return <h1>About</h1> }
      `)
      writeFileSync(join(dir, 'src/routes/orgs/[org]/_layout.tsx'), `
        export default function OrgLayout({ children, params }: { children: JSX.Element, params: { org: string } }) {
          return <section data-org={params.org}>{children}</section>
        }
      `)
      writeFileSync(join(dir, 'src/routes/orgs/[org]/a.tsx'), `
        export default function OrgA({ params }: { params: { org: string } }) { return <p>A:{params.org}</p> }
      `)
      writeFileSync(join(dir, 'src/routes/orgs/[org]/b.tsx'), `
        export default function OrgB({ params }: { params: { org: string } }) { return <p>B:{params.org}</p> }
      `)
      writeFileSync(join(dir, 'src/routes/headed/_layout.tsx'), `
        import { Head } from 'prunelle'
        export default function HeadedLayout({ children }: { children: JSX.Element }) {
          return <><Head><link rel="icon" href="/headed.svg" /></Head><article id="headed">{children}</article></>
        }
      `)
      writeFileSync(join(dir, 'src/routes/headed/one.tsx'), `
        export default function One() { return <p>One</p> }
      `)
      writeFileSync(join(dir, 'src/routes/cached/index.tsx'), `
        export const cache = { maxAge: 60 }
        export default function Cached() { return <p>Cached</p> }
      `)

      const { createServer } = await import('../src/server/index')
      await build({ root: dir, plugins: withSpa ? [spa()] : [], minify: false, prerender: false, copyPublic: false })
      return await createServer({ root: dir, plugins: withSpa ? [spa()] : [] })
    }

    // 1. Without spa(): zero outlet comments and zero route-params meta tags.
    const plain = await makeApp(false)
    try {
      const resHome = await plain.handle(new Request('http://localhost/'))
      const homeHtml = await resHome.text()
      expect(homeHtml).not.toContain('<!--pru-l:')
      expect(homeHtml).not.toContain('pru-route-params')

      const resOrg = await plain.handle(new Request('http://localhost/orgs/acme/a'))
      const orgHtml = await resOrg.text()
      expect(orgHtml).not.toContain('<!--pru-l:')
      expect(orgHtml).not.toContain('pru-route-params')
    }
    finally {
      await plain.dispose?.()
    }

    // 2. With spa(): deterministic layout keys, dynamic-segment keys, safe elision, and cache safety.
    const app = await makeApp(true)
    try {
      const homeHtml = await (await app.handle(new Request('http://localhost/'))).text()
      const rootKeyMatch = /<!--pru-l:([0-9a-f]{8})-->/.exec(homeHtml)
      expect(rootKeyMatch).not.toBeNull()
      const rootKey = rootKeyMatch![1]!
      expect(homeHtml).toContain(`<!--/pru-l:${rootKey}-->`)
      expect(homeHtml).not.toContain('pru-route-params')

      // Pure children-only RootLayout is now verified pure and elided when x-pru-spa-layouts matches.
      const partialRes = await app.handle(new Request('http://localhost/about', {
        headers: { 'x-pru-spa': '1', 'x-pru-spa-layouts': rootKey },
      }))
      const partialHtml = await partialRes.text()
      expect(partialRes.headers.get('x-pru-spa-layout')).toBe(rootKey)
      expect((partialRes.headers.get('vary') ?? '').toLowerCase()).toContain('x-pru-spa-layouts')
      expect(partialHtml).toContain(`<!--pru-l:${rootKey}--><h1>About</h1><!--/pru-l:${rootKey}-->`)
      expect(partialHtml).not.toContain('id="root-shell"')

      // Dynamic-segment layout encodes its param: same key for /orgs/acme/a and /orgs/acme/b, different for /orgs/beta/b.
      const acmeA = await (await app.handle(new Request('http://localhost/orgs/acme/a'))).text()
      const acmeB = await (await app.handle(new Request('http://localhost/orgs/acme/b'))).text()
      const betaB = await (await app.handle(new Request('http://localhost/orgs/beta/b'))).text()
      const keysOf = (html: string) => [...html.matchAll(/<!--pru-l:([^>]+)-->/g)].map(m => m[1])
      expect(keysOf(acmeA)).toEqual(keysOf(acmeB))
      expect(keysOf(acmeA)[1]).toContain(':acme')
      expect(keysOf(betaB)[1]).toContain(':beta')
      expect(acmeA).toContain('name="pru-route-params"')
      expect(acmeA).toContain('acme')

      // HeadedLayout emits <Head><link rel="icon"> so it must NEVER be elided (while RootLayout above it still is).
      const headedFull = await (await app.handle(new Request('http://localhost/headed/one'))).text()
      const headedKeys = keysOf(headedFull)
      expect(headedKeys).toHaveLength(2)
      const headedPartialRes = await app.handle(new Request('http://localhost/headed/one', {
        headers: { 'x-pru-spa': '1', 'x-pru-spa-layouts': headedKeys.join(',') },
      }))
      const headedPartial = await headedPartialRes.text()
      expect(headedPartialRes.headers.get('x-pru-spa-layout')).toBe(rootKey)
      expect(headedPartial).toContain('href="/headed.svg"')
      expect(headedPartial).toContain('id="headed"')
      expect(headedPartial).not.toContain('id="root-shell"')

      // Cached route never elides outer layouts and never stores partial HTML in routeCache.
      const cachedSpaRes = await app.handle(new Request('http://localhost/cached', {
        headers: { 'x-pru-spa': '1', 'x-pru-spa-layouts': rootKey },
      }))
      expect(cachedSpaRes.headers.get('x-pru-spa-layout')).toBeNull()
      expect(await cachedSpaRes.text()).toContain('id="root-shell"')
      const cachedFullRes = await app.handle(new Request('http://localhost/cached'))
      expect(await cachedFullRes.text()).toContain('id="root-shell"')
    }
    finally {
      await app.dispose?.()
    }
  })
})
