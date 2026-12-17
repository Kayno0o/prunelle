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
    expect(nav.navigating.value).toBe(false)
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
})
