import type { BuildManifest } from '../src/build/index'
import type { PushSubscriptionData } from '@prunellejs/pwa'
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  base64UrlDecode,
  base64UrlEncode,
  buildDefaultOfflineHtml,
  buildSwRegistrationScript,
  createVapidAuthorizationHeader,
  decryptWebPushPayload,
  encryptWebPushPayload,
  generateServiceWorker,
  generateVapidKeys,
  hasInstallableIcons,
  pwa,
  validatePushEndpoint,
} from '@prunellejs/pwa'
import { getPushSubscription, isPushSupported, subscribePush, unsubscribePush } from '@prunellejs/pwa/client'
import { assertPublicPushHost } from '../../plugin-pwa/src/push'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { runCli } from '../src/cli/index'
import { definePlugin, WEB_MANIFEST_SERVICE } from '../src/plugins/public'
import { createServer } from '../src/server/index'
import { TEST_CA, TEST_TLS } from './helpers/test-tls'

function cspSha256(script: string): string {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(script)
  return `'sha256-${hasher.digest('base64')}'`
}

const PWA_MOD = resolve(import.meta.dir, '../../plugin-pwa/src/index.ts')
const SEO_MOD = resolve(import.meta.dir, '../../plugin-seo/src/index.ts')
const I18N_MOD = resolve(import.meta.dir, '../../plugin-i18n/src/index.ts')
const CONFIG_MOD = resolve(import.meta.dir, '../src/plugins/public.ts')

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

async function makeSubscriber(): Promise<{ keyPair: CryptoKeyPair, subscription: PushSubscriptionData }> {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey))
  const auth = crypto.getRandomValues(new Uint8Array(16))
  return {
    keyPair,
    subscription: {
      endpoint: 'https://push.example.com/v1/send/abc123',
      keys: {
        p256dh: base64UrlEncode(pubRaw),
        auth: base64UrlEncode(auth),
      },
    },
  }
}

interface MockSwEnv {
  cachesStore: Map<string, Map<string, Response>>
  notifications: Array<{ title: string, options: Record<string, unknown> }>
  openedUrls: string[]
  focusedClients: string[]
  skipWaitingCalls: number
  claimCalls: number
  dispatch: (type: string, event: Record<string, unknown>) => Promise<unknown>
}

function runServiceWorkerInMockEnv(
  swCode: string,
  options: {
    origin?: string
    initialCaches?: Record<string, Record<string, Response>>
    fetchMock?: (req: Request) => Promise<Response>
    windowClients?: Array<{ url: string }>
  } = {},
): MockSwEnv {
  const origin = options.origin ?? 'https://app.example.com'
  const cachesStore = new Map<string, Map<string, Response>>()
  for (const [name, entries] of Object.entries(options.initialCaches ?? {})) {
    cachesStore.set(name, new Map(Object.entries(entries)))
  }

  const notifications: Array<{ title: string, options: Record<string, unknown> }> = []
  const openedUrls: string[] = []
  const focusedClients: string[] = []
  let skipWaitingCalls = 0
  let claimCalls = 0

  const normalizeKey = (reqOrUrl: string | Request): string => {
    const raw = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url
    return new URL(raw, origin).href
  }

  const makeCache = (name: string) => ({
    async addAll(urls: string[]) {
      let map = cachesStore.get(name)
      if (map === undefined) {
        map = new Map()
        cachesStore.set(name, map)
      }
      for (const u of urls) {
        const key = normalizeKey(u)
        const res = options.fetchMock
          ? await options.fetchMock(new Request(key))
          : new Response(`precached:${u}`, { status: 200, headers: { 'content-type': 'text/html' } })
        map.set(key, res)
      }
    },
    async match(reqOrUrl: string | Request) {
      const map = cachesStore.get(name)
      const hit = map?.get(normalizeKey(reqOrUrl))
      return hit !== undefined ? hit.clone() : undefined
    },
    async put(reqOrUrl: string | Request, res: Response) {
      let map = cachesStore.get(name)
      if (map === undefined) {
        map = new Map()
        cachesStore.set(name, map)
      }
      map.set(normalizeKey(reqOrUrl), res)
    },
  })

  const cachesApi = {
    async open(name: string) {
      if (!cachesStore.has(name))
        cachesStore.set(name, new Map())
      return makeCache(name)
    },
    async keys() {
      return [...cachesStore.keys()]
    },
    async delete(name: string) {
      return cachesStore.delete(name)
    },
    async match(reqOrUrl: string | Request) {
      const key = normalizeKey(reqOrUrl)
      for (const map of cachesStore.values()) {
        const hit = map.get(key)
        if (hit !== undefined)
          return hit.clone()
      }
      return undefined
    },
  }

  const listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>()
  const selfObj = {
    location: new URL(`${origin}/sw.js`),
    addEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    skipWaiting: async () => {
      skipWaitingCalls++
    },
    clients: {
      claim: async () => {
        claimCalls++
      },
      matchAll: async () => (options.windowClients ?? []).map(c => ({
        url: c.url,
        focus: async () => {
          focusedClients.push(c.url)
        },
      })),
      openWindow: async (url: string) => {
        openedUrls.push(url)
      },
    },
    registration: {
      showNotification: async (title: string, opts: Record<string, unknown>) => {
        notifications.push({ title, options: opts })
      },
    },
  }

  const fetchMock = options.fetchMock ?? (async (req: Request) => new Response(`net:${req.url}`, { status: 200, headers: { 'content-type': 'text/html' } }))
  const fetchImpl = (input: string | Request, init?: RequestInit) => fetchMock(typeof input === 'string' ? new Request(new URL(input, origin), init) : input)
  // Evaluate generated SW module in an isolated function scope with mock Service Worker globals.
  const runner = new Function('self', 'caches', 'fetch', swCode) as (s: unknown, c: unknown, f: unknown) => void
  runner(selfObj, cachesApi, fetchImpl)

  return {
    cachesStore,
    notifications,
    openedUrls,
    focusedClients,
    get skipWaitingCalls() { return skipWaitingCalls },
    get claimCalls() { return claimCalls },
    async dispatch(type: string, event: Record<string, unknown>): Promise<unknown> {
      const waited: Promise<unknown>[] = []
      let responded: Promise<Response> | Response | undefined
      const fullEvent = {
        ...event,
        waitUntil(p: Promise<unknown>) { waited.push(p) },
        respondWith(r: Promise<Response> | Response) { responded = r },
      }
      for (const fn of listeners.get(type) ?? [])
        fn(fullEvent)
      const response = responded !== undefined ? await responded : undefined
      // A handler may extend the event while its response is pending, as a real service worker can.
      for (let settled = 0; settled < waited.length; settled = waited.length)
        await Promise.all(waited.slice(settled))
      return response
    },
  }
}

describe('@prunellejs/pwa — build, static export, zero-JS & CSP', () => {
  test('emits sw.js and offline.html on build(), precaches hashed assets + pages, serves sw.js with Cache-Control: no-cache, and ships 0 external JS on static pages', async () => {
    const dir = makeTempDir('prunelle-pwa-build-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'src/components'), { recursive: true })
      writeFileSync(join(dir, 'src/components/Counter.tsx'), `
import { signal } from 'prunelle'
export default function Counter() {
  const n = signal(0)
  return <button type="button" onClick={() => { n.value++ }}>Count: {n.value}</button>
}
`)
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
export default function Home() {
  return <main><h1>Static Home</h1></main>
}
`)
      writeFileSync(join(dir, 'src/routes/about.tsx'), `
import Counter from '../components/Counter'
export default function About() {
  return <main><h1>About</h1><Counter /></main>
}
`)
      writeFileSync(join(dir, 'prunelle.config.ts'), `
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  plugins: [pwa({ pages: ['/', '/about'] })],
})
`)

      const plugin = pwa({ pages: ['/', '/about'] })
      await build({ root: dir, plugins: [plugin] })

      const manifest = JSON.parse(readFileSync(join(dir, 'dist/manifest.json'), 'utf8')) as BuildManifest
      // Zero extra client runtime forced onto static pages
      expect(manifest.runtimeOnEveryPage).toBe(false)
      const homeRoute = manifest.routes.find(r => r.path === '/')
      expect(homeRoute?.islandChunks ?? []).toEqual([])

      // Emitted sw.js and default offline.html
      const swFile = join(dir, 'dist/public/sw.js')
      const offlineFile = join(dir, 'dist/public/offline.html')
      expect(existsSync(swFile)).toBe(true)
      expect(existsSync(offlineFile)).toBe(true)

      const swCode = readFileSync(swFile, 'utf8')
      expect(swCode).toContain('pru-pwa-')
      expect(swCode).toContain('"/"')
      expect(swCode).toContain('"/about"')
      expect(swCode).toContain('"/offline.html"')
      // Every non-sidecar client asset emitted in dist/client is precached
      expect(manifest.assets.length).toBeGreaterThan(0)
      for (const asset of manifest.assets) {
        if (!/\.(?:br|gz|map)$/i.test(asset))
          expect(swCode).toContain(`"/_pru/${asset}"`)
      }
      expect(swCode).toContain("addEventListener('push'")
      expect(swCode).toContain("addEventListener('notificationclick'")

      const app = await createServer({ root: dir, plugins: [plugin] })
      try {
        // Static page receives inline SW registration script + matching strict CSP SHA-256 hash + zero external JS tags
        const homeRes = await app.handle(new Request('http://localhost/'))
        expect(homeRes.status).toBe(200)
        const html = await homeRes.text()
        const expectedInline = buildSwRegistrationScript('/sw.js')
        expect(html).toContain(`<script>${expectedInline}</script>`)
        expect(html).not.toMatch(/<script\b[^>]*\bsrc=/)
        const csp = homeRes.headers.get('content-security-policy') ?? ''
        expect(csp).toContain(cspSha256(expectedInline))

        // sw.js is served with Cache-Control: no-cache and JS content-type
        const swRes = await app.handle(new Request('http://localhost/sw.js'))
        expect(swRes.status).toBe(200)
        expect(swRes.headers.get('cache-control')).toBe('no-cache')
        expect(swRes.headers.get('content-type')).toContain('text/javascript')
        expect(await swRes.text()).toBe(swCode)

        // offline.html is served
        const offRes = await app.handle(new Request('http://localhost/offline.html'))
        expect(offRes.status).toBe(200)
        expect(await offRes.text()).toContain('You are offline')
      }
      finally {
        await app.dispose?.()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('supports build({ static: true }) with sw.js, offline.html, and meta CSP inline hash', async () => {
    const dir = makeTempDir('prunelle-pwa-static-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
export const prerender = true
export default function Home() {
  return <main><h1>Static Export</h1></main>
}
`)
      writeFileSync(join(dir, 'prunelle.config.ts'), `
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  plugins: [pwa({ pages: ['/'], offlineHtml: '<!doctype html><html><body>Custom Offline</body></html>' })],
})
`)

      const plugin = pwa({ pages: ['/'], offlineHtml: '<!doctype html><html><body>Custom Offline</body></html>' })
      await build({ root: dir, static: true, plugins: [plugin] })

      expect(existsSync(join(dir, 'dist/sw.js'))).toBe(true)
      expect(existsSync(join(dir, 'dist/offline.html'))).toBe(true)
      expect(readFileSync(join(dir, 'dist/offline.html'), 'utf8')).toContain('Custom Offline')

      const indexHtml = readFileSync(join(dir, 'dist/index.html'), 'utf8')
      const expectedInline = buildSwRegistrationScript('/sw.js')
      expect(indexHtml).toContain(`<script>${expectedInline}</script>`)
      expect(indexHtml).toContain(cspSha256(expectedInline))
      expect(indexHtml).not.toMatch(/<script\b[^>]*\bsrc=/)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('uses existing /offline route when offlinePage matches an app route, and apps without pwa() emit no sw.js', async () => {
    const dir = makeTempDir('prunelle-pwa-optin-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <p>Hi</p> }`)
      writeFileSync(join(dir, 'src/routes/offline.tsx'), `export default function Offline() { return <p>App Offline Page</p> }`)

      // Without pwa()
      await build({ root: dir })
      expect(existsSync(join(dir, 'dist/public/sw.js'))).toBe(false)

      // With pwa({ offlinePage: '/offline' }) matching existing route
      const plugin = pwa({ offlinePage: '/offline', push: false })
      await build({ root: dir, plugins: [plugin] })
      expect(existsSync(join(dir, 'dist/public/sw.js'))).toBe(true)
      expect(existsSync(join(dir, 'dist/public/offline.html'))).toBe(false)
      const swCode = readFileSync(join(dir, 'dist/public/sw.js'), 'utf8')
      expect(swCode).toContain('"/offline"')
      expect(swCode).not.toContain("addEventListener('push'")
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('lists the files of public/ for runtime caching, leaving out pages, the worker and sidecars (#440)', async () => {
    const dir = makeTempDir('prunelle-pwa-public-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'public/fonts'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <p>Hi</p> }`)
      writeFileSync(join(dir, 'public/fonts/inter.woff2'), 'font')
      writeFileSync(join(dir, 'public/fonts/inter.woff2.map'), 'map')
      await build({ root: dir, plugins: [pwa({ push: false })] })
      const swCode = readFileSync(join(dir, 'dist/public/sw.js'), 'utf8')
      expect(swCode).toContain('const PUBLIC_URLS = new Set(["/fonts/inter.woff2"])')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('lists a public file whose name needs escaping by the path a request carries (#561)', async () => {
    const dir = makeTempDir('prunelle-pwa-public-escaped-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'public/img'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <p>Hi</p> }`)
      writeFileSync(join(dir, 'public/my file.png'), 'png')
      writeFileSync(join(dir, 'public/img/café #1.png'), 'png')
      await build({ root: dir, plugins: [pwa({ push: false })] })
      const swCode = readFileSync(join(dir, 'dist/public/sw.js'), 'utf8')
      const listed = /const PUBLIC_URLS = new Set\((.*)\);/.exec(swCode)?.[1]
      expect(JSON.parse(listed ?? '[]')).toEqual([`/img/caf%C3%A9%20%231.png`, '/my%20file.png'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('fails the build on a pages entry no route serves, and accepts one a dynamic route serves (#311)', async () => {
    const dir = makeTempDir('prunelle-pwa-pages-')
    try {
      mkdirSync(join(dir, 'src/routes/posts'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <p>Hi</p> }`)
      writeFileSync(join(dir, 'src/routes/posts/[slug].tsx'), `export default function Post() { return <p>Post</p> }`)

      await build({ root: dir, plugins: [pwa({ pages: ['/', '/posts/hello'], push: false })] })
      expect(readFileSync(join(dir, 'dist/public/sw.js'), 'utf8')).toContain('"/posts/hello"')

      await expect(build({ root: dir, plugins: [pwa({ pages: ['/abuot'], push: false })] })).rejects.toThrow('pages entry "/abuot" matches no route')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('@prunellejs/pwa — generated Service Worker runtime behavior', () => {
  test('installs precache, deletes stale pru-pwa-* caches on activate, handles assets/navigations/offline/exclusions, and handles push + notificationclick', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: ['/', '/_pru/app-abc123.js', '/offline.html'],
      assetUrls: ['/_pru/app-abc123.js'],
      offlinePage: '/offline.html',
      strategy: 'network-first',
      excludePrefixes: ['/auth', '/_pru/pwa'],
      skipWaiting: true,
      pushEnabled: true,
      buildHash: 'v2hash000001',
    })

    let offline = false
    let fetchCalls = 0
    const env = runServiceWorkerInMockEnv(swCode, {
      initialCaches: {
        'pru-pwa-oldversion': { 'https://app.example.com/old': new Response('old') },
        'other-app-cache': { 'https://app.example.com/keep': new Response('keep') },
      },
      fetchMock: async (req) => {
        fetchCalls++
        if (offline)
          throw new Error('Network offline')
        const url = new URL(req.url)
        if (url.pathname === '/no-store')
          return new Response('<h1>Secret</h1>', { status: 200, headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } })
        if (url.pathname === '/offline.html')
          return new Response('<h1>Offline Fallback</h1>', { status: 200, headers: { 'content-type': 'text/html' } })
        return new Response(`<h1>Fresh:${url.pathname}</h1>`, { status: 200, headers: { 'content-type': 'text/html' } })
      },
      windowClients: [{ url: 'https://app.example.com/orders/42' }],
    })

    // 1. Install precaches URLs and calls skipWaiting
    await env.dispatch('install', {})
    expect(env.skipWaitingCalls).toBe(1)
    expect(env.cachesStore.has('pru-pwa-v2hash000001')).toBe(true)
    expect(env.cachesStore.get('pru-pwa-v2hash000001')?.has('https://app.example.com/_pru/app-abc123.js')).toBe(true)

    // 2. Activate removes old pru-pwa-* cache, preserves unrelated caches, and claims clients
    await env.dispatch('activate', {})
    expect(env.cachesStore.has('pru-pwa-oldversion')).toBe(true) // the previous build stays for tabs still open on it
    expect(env.cachesStore.has('other-app-cache')).toBe(true)
    expect(env.cachesStore.has('pru-pwa-v2hash000001')).toBe(true)
    expect(env.claimCalls).toBe(1)

    // 3. Hashed asset served cache-first (no extra network call)
    const callsBeforeAsset = fetchCalls
    const assetRes = await env.dispatch('fetch', { request: new Request('https://app.example.com/_pru/app-abc123.js') }) as Response
    expect(assetRes.status).toBe(200)
    expect(fetchCalls).toBe(callsBeforeAsset)

    const makeNavReq = (url: string): Request => {
      const req = new Request(url)
      Object.defineProperty(req, 'mode', { value: 'navigate', configurable: true })
      return req
    }

    // 4. Navigation caches HTML while online, then serves cached HTML while offline
    const navReq = makeNavReq('https://app.example.com/docs')
    const onlineNav = await env.dispatch('fetch', { request: navReq }) as Response
    expect(await onlineNav.text()).toBe('<h1>Fresh:/docs</h1>')

    // 5. Cache-Control: no-store is never cached
    const noStoreReq = makeNavReq('https://app.example.com/no-store')
    const noStoreRes = await env.dispatch('fetch', { request: noStoreReq }) as Response
    expect(await noStoreRes.text()).toBe('<h1>Secret</h1>')
    expect(env.cachesStore.get('pru-pwa-v2hash000001')?.has('https://app.example.com/no-store')).toBe(false)

    // 6. Non-GET and /auth/* requests are never intercepted
    const postRes = await env.dispatch('fetch', { request: new Request('https://app.example.com/api', { method: 'POST' }) })
    expect(postRes).toBeUndefined()
    const authRes = await env.dispatch('fetch', { request: makeNavReq('https://app.example.com/auth/login') })
    expect(authRes).toBeUndefined()

    // 7. Offline: cached page returns cached copy; uncached page falls back to /offline.html
    offline = true
    const offlineCached = await env.dispatch('fetch', { request: navReq }) as Response
    expect(await offlineCached.text()).toBe('<h1>Fresh:/docs</h1>')

    const uncachedReq = makeNavReq('https://app.example.com/never-visited')
    const fallbackRes = await env.dispatch('fetch', { request: uncachedReq }) as Response
    expect(await fallbackRes.text()).toBe('<h1>Offline Fallback</h1>')

    // 8. Push event displays notification
    await env.dispatch('push', {
      data: {
        json: () => ({ title: 'Order Shipped', body: 'Package #42', url: '/orders/42', tag: 'order-42' }),
        text: () => 'fallback',
      },
    })
    expect(env.notifications).toHaveLength(1)
    expect(env.notifications[0]?.title).toBe('Order Shipped')
    expect(env.notifications[0]?.options.body).toBe('Package #42')
    expect(env.notifications[0]?.options.tag).toBe('order-42')

    // 9. notificationclick focuses existing window or opens a new window (and blocks javascript: URLs)
    let closed = 0
    await env.dispatch('notificationclick', {
      notification: { close: () => { closed++ }, data: { url: '/orders/42' } },
    })
    expect(closed).toBe(1)
    expect(env.focusedClients).toEqual(['https://app.example.com/orders/42'])

    await env.dispatch('notificationclick', {
      notification: { close: () => { closed++ }, data: { url: '/new-page' } },
    })
    expect(env.openedUrls).toEqual(['https://app.example.com/new-page'])

    await env.dispatch('notificationclick', {
      notification: { close: () => { closed++ }, data: { url: 'javascript:alert(1)' } },
    })
    expect(env.openedUrls).toEqual(['https://app.example.com/new-page', 'https://app.example.com/'])
  })

  test('keeps the previous build\'s cache for open tabs, serves its chunks when the network lost them, and purges it when skipWaiting is off (#440)', async () => {
    const make = (skipWaiting: boolean) => generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: ['/_pru/new.js'],
      assetUrls: ['/_pru/new.js'],
      offlinePage: null,
      strategy: 'network-first',
      excludePrefixes: [],
      skipWaiting,
      pushEnabled: false,
      buildHash: 'gen3hash0001',
    })
    const stamped = (at: number, extra: Record<string, Response> = {}) => ({
      'https://app.example.com/__pru-pwa-installed': new Response(String(at)),
      ...extra,
    })
    const initialCaches = () => ({
      'pru-pwa-gen1': stamped(1),
      'pru-pwa-gen2': stamped(2, { 'https://app.example.com/_pru/old-island.js': new Response('old chunk') }),
    })
    const fetchMock = async (req: Request) => new URL(req.url).pathname === '/_pru/old-island.js'
      ? new Response('gone', { status: 404 })
      : new Response('new', { status: 200 })

    const keeping = runServiceWorkerInMockEnv(make(true), { initialCaches: initialCaches(), fetchMock })
    await keeping.dispatch('install', {})
    await keeping.dispatch('activate', {})
    expect([...keeping.cachesStore.keys()].sort()).toEqual(['pru-pwa-gen2', 'pru-pwa-gen3hash0001'])
    const chunk = await keeping.dispatch('fetch', { request: new Request('https://app.example.com/_pru/old-island.js') }) as Response
    expect(await chunk.text()).toBe('old chunk')

    const waiting = runServiceWorkerInMockEnv(make(false), { initialCaches: initialCaches(), fetchMock })
    await waiting.dispatch('install', {})
    expect(waiting.skipWaitingCalls).toBe(0)
    await waiting.dispatch('activate', {})
    expect([...waiting.cachesStore.keys()]).toEqual(['pru-pwa-gen3hash0001'])
  })

  test('caches public/ files on first use, leaves them out of the install and lets range requests through (#440)', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: [],
      assetUrls: [],
      publicUrls: ['/fonts/inter.woff2'],
      offlinePage: null,
      strategy: 'network-first',
      excludePrefixes: [],
      skipWaiting: true,
      pushEnabled: false,
      buildHash: 'pubhash00001',
    })
    let offline = false
    let fetched = 0
    const env = runServiceWorkerInMockEnv(swCode, {
      fetchMock: async () => {
        fetched++
        if (offline)
          throw new Error('offline')
        return new Response('font bytes', { status: 200, headers: { 'content-type': 'font/woff2', 'content-length': '10' } })
      },
    })
    await env.dispatch('install', {})
    expect(fetched).toBe(0)
    const font = new Request('https://app.example.com/fonts/inter.woff2')
    expect(await ((await env.dispatch('fetch', { request: font })) as Response).text()).toBe('font bytes')
    offline = true
    expect(await ((await env.dispatch('fetch', { request: font })) as Response).text()).toBe('font bytes')
    const ranged = new Request('https://app.example.com/fonts/inter.woff2', { headers: { range: 'bytes=0-9' } })
    expect(await env.dispatch('fetch', { request: ranged })).toBeUndefined()
  })

  test('keeps a public/ file only when its length is known and small, so a download cannot fill the device (#440)', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: [],
      assetUrls: [],
      publicUrls: ['/fonts/inter.woff2', '/video/big.mp4', '/video/unsized.mp4'],
      offlinePage: null,
      strategy: 'network-first',
      excludePrefixes: [],
      skipWaiting: true,
      pushEnabled: false,
      buildHash: 'caphash00001',
    })
    const env = runServiceWorkerInMockEnv(swCode, {
      fetchMock: async (req) => {
        const { pathname } = new URL(req.url)
        if (pathname === '/video/big.mp4')
          return new Response('x', { headers: { 'content-length': String(50 * 1024 * 1024) } })
        if (pathname === '/video/unsized.mp4')
          return new Response('x')
        return new Response('font', { headers: { 'content-length': '4' } })
      },
    })
    for (const path of ['/fonts/inter.woff2', '/video/big.mp4', '/video/unsized.mp4'])
      await env.dispatch('fetch', { request: new Request(`https://app.example.com${path}`) })
    const kept = [...(env.cachesStore.get('pru-pwa-caphash00001')?.keys() ?? [])].map(key => new URL(key).pathname)
    expect(kept).toEqual(['/fonts/inter.woff2'])
  })

  test('serves env.js network-first, since the server writes it at start and a kept copy would hide a changed value (#440)', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: ['/_pru/env.js'],
      assetUrls: ['/_pru/env.js'],
      offlinePage: null,
      strategy: 'network-first',
      excludePrefixes: [],
      skipWaiting: true,
      pushEnabled: false,
      buildHash: 'envhash00001',
    })
    let value = 'one'
    let offline = false
    const env = runServiceWorkerInMockEnv(swCode, {
      fetchMock: async () => {
        if (offline)
          throw new Error('offline')
        return new Response(`globalThis.env="${value}"`, { headers: { 'content-length': '20' } })
      },
    })
    await env.dispatch('install', {})
    const request = new Request('https://app.example.com/_pru/env.js')
    value = 'two'
    expect(await ((await env.dispatch('fetch', { request })) as Response).text()).toBe('globalThis.env="two"')
    offline = true
    expect(await ((await env.dispatch('fetch', { request })) as Response).text()).toBe('globalThis.env="two"')
  })

  test('supports stale-while-revalidate navigation strategy', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: ['/'],
      assetUrls: [],
      offlinePage: null,
      strategy: 'stale-while-revalidate',
      excludePrefixes: ['/auth'],
      skipWaiting: true,
      pushEnabled: false,
      buildHash: 'swrhash00001',
    })

    const env = runServiceWorkerInMockEnv(swCode, {
      initialCaches: {
        'pru-pwa-swrhash00001': {
          'https://app.example.com/': new Response('<h1>Stale</h1>', { status: 200, headers: { 'content-type': 'text/html' } }),
        },
      },
      fetchMock: async () => new Response('<h1>Updated</h1>', { status: 200, headers: { 'content-type': 'text/html' } }),
    })

    const req = new Request('https://app.example.com/')
    Object.defineProperty(req, 'mode', { value: 'navigate', configurable: true })
    const first = await env.dispatch('fetch', { request: req }) as Response
    expect(await first.text()).toBe('<h1>Stale</h1>')
    // Wait a tick for background revalidation to write the updated response into cache
    await Promise.resolve()
    await Promise.resolve()
    const second = await env.dispatch('fetch', { request: req }) as Response
    expect(await second.text()).toBe('<h1>Updated</h1>')
  })

  const navigate = (url: string): Request => {
    const req = new Request(url)
    Object.defineProperty(req, 'mode', { value: 'navigate', configurable: true })
    return req
  }

  test('never stores a private page, at install or on navigation, so a signed-in page is not served to the next visitor offline (#311)', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: ['/', '/account', '/flaky', '/missing', '/offline.html'],
      assetUrls: [],
      offlinePage: '/offline.html',
      strategy: 'network-first',
      excludePrefixes: ['/auth'],
      skipWaiting: true,
      pushEnabled: false,
      buildHash: 'privhash0001',
    })
    let offline = false
    const env = runServiceWorkerInMockEnv(swCode, {
      fetchMock: async (req) => {
        if (offline)
          throw new Error('Network offline')
        const { pathname } = new URL(req.url)
        if (pathname === '/flaky')
          throw new Error('connection reset')
        if (pathname === '/account' || pathname === '/orders/42')
          return new Response(`<h1>Signed in:${pathname}</h1>`, { headers: { 'content-type': 'text/html', 'cache-control': 'private' } })
        if (pathname === '/missing')
          return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/html' } })
        return new Response(`<h1>${pathname}</h1>`, { headers: { 'content-type': 'text/html', 'cache-control': 'no-cache' } })
      },
    })

    await env.dispatch('install', {})
    expect([...env.cachesStore.get('pru-pwa-privhash0001')!.keys()].filter(key => !key.endsWith('/__pru-pwa-installed')).sort()).toEqual(['https://app.example.com/', 'https://app.example.com/offline.html'])

    const online = await env.dispatch('fetch', { request: navigate('https://app.example.com/orders/42') }) as Response
    expect(await online.text()).toBe('<h1>Signed in:/orders/42</h1>')
    offline = true
    const later = await env.dispatch('fetch', { request: navigate('https://app.example.com/orders/42') }) as Response
    expect(await later.text()).toBe('<h1>/offline.html</h1>')
  })

  test('fails the install, and never takes over, when a built asset or the offline page cannot be fetched (#440)', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: ['/', '/_pru/app-abc123.js', '/offline.html'],
      assetUrls: ['/_pru/app-abc123.js'],
      offlinePage: '/offline.html',
      strategy: 'network-first',
      excludePrefixes: [],
      skipWaiting: true,
      pushEnabled: false,
      buildHash: 'failhash0001',
    })
    for (const broken of ['/_pru/app-abc123.js', '/offline.html']) {
      for (const failure of [() => { throw new Error('connection reset') }, () => new Response('Bad Gateway', { status: 502 })]) {
        const env = runServiceWorkerInMockEnv(swCode, {
          fetchMock: async req => new URL(req.url).pathname === broken ? failure() : new Response('<h1>ok</h1>', { headers: { 'content-type': 'text/html' } }),
        })
        await expect(env.dispatch('install', {})).rejects.toThrow()
        expect(env.skipWaitingCalls).toBe(0)
      }
    }
  })

  test('keeps a stale-while-revalidate refresh alive until the cache holds the new page (#311)', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: [],
      assetUrls: [],
      offlinePage: null,
      strategy: 'stale-while-revalidate',
      excludePrefixes: [],
      skipWaiting: true,
      pushEnabled: false,
      buildHash: 'swrhash00002',
    })
    const env = runServiceWorkerInMockEnv(swCode, {
      initialCaches: { 'pru-pwa-swrhash00002': { 'https://app.example.com/': new Response('<h1>Stale</h1>', { headers: { 'content-type': 'text/html' } }) } },
      fetchMock: () => new Promise(resolve => setTimeout(() => resolve(new Response('<h1>Updated</h1>', { headers: { 'content-type': 'text/html' } })), 5)),
    })
    const first = await env.dispatch('fetch', { request: navigate('https://app.example.com/') }) as Response
    expect(await first.text()).toBe('<h1>Stale</h1>')
    expect(await env.cachesStore.get('pru-pwa-swrhash00002')!.get('https://app.example.com/')!.clone().text()).toBe('<h1>Updated</h1>')
  })

  test('serves only built assets cache-first and opens notification links on the site only (#311)', async () => {
    const swCode = generateServiceWorker({
      swPath: '/sw.js',
      assetPrefix: '/_pru',
      precacheUrls: [],
      assetUrls: ['/_pru/app-abc123.js'],
      offlinePage: null,
      strategy: 'network-first',
      excludePrefixes: [],
      skipWaiting: true,
      pushEnabled: true,
      buildHash: 'assethash001',
    })
    const env = runServiceWorkerInMockEnv(swCode)
    const asset = await env.dispatch('fetch', { request: new Request('https://app.example.com/_pru/app-abc123.js') }) as Response
    expect(asset.status).toBe(200)
    // An unlisted file under the asset prefix goes to the network and is never kept, since it may be dynamic.
    const dynamic = await env.dispatch('fetch', { request: new Request('https://app.example.com/_pru/mail.json') }) as Response
    expect(await dynamic.text()).toBe('net:https://app.example.com/_pru/mail.json')
    expect(env.cachesStore.get('pru-pwa-assethash001')?.has('https://app.example.com/_pru/mail.json') ?? false).toBe(false)

    await env.dispatch('notificationclick', { notification: { close: () => {}, data: { url: 'https://evil.example/phish' } } })
    expect(env.openedUrls).toEqual(['https://app.example.com/'])
  })
})

describe('@prunellejs/pwa — VAPID (RFC 8292) & aes128gcm (RFC 8291)', () => {
  test('generateVapidKeys() produces valid P-256 keys and signs ES256 JWT verifiable with Web Crypto', async () => {
    const keys = await generateVapidKeys()
    const pubBytes = base64UrlDecode(keys.publicKey)
    const privBytes = base64UrlDecode(keys.privateKey)
    expect(pubBytes.byteLength).toBe(65)
    expect(pubBytes[0]).toBe(0x04)
    expect(privBytes.byteLength).toBe(32)

    const { authorization, token } = await createVapidAuthorizationHeader({
      audience: 'https://push.example.com',
      vapid: { ...keys, subject: 'mailto:ops@example.com' },
      expirationSeconds: 3600,
    })

    expect(authorization).toBe(`vapid t=${token}, k=${keys.publicKey}`)
    const parts = token.split('.')
    expect(parts).toHaveLength(3)

    const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[0]!))) as Record<string, unknown>
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(parts[1]!))) as Record<string, unknown>
    expect(header).toEqual({ typ: 'JWT', alg: 'ES256' })
    expect(payload.aud).toBe('https://push.example.com')
    expect(payload.sub).toBe('mailto:ops@example.com')
    expect(typeof payload.exp).toBe('number')

    // Verify ES256 signature using Web Crypto ECDSA P-256 public key
    const verifyKey = await crypto.subtle.importKey('raw', pubBytes, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    const sigBytes = base64UrlDecode(parts[2]!)
    expect(sigBytes.byteLength).toBe(64)
    const signingInput = new TextEncoder().encode(`${parts[0]!}.${parts[1]!}`)
    const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifyKey, sigBytes, signingInput)
    expect(valid).toBe(true)
  })

  test('RFC 8291 aes128gcm encrypt/decrypt round-trip recovers exact UTF-8 plaintext (single and multi-record)', async () => {
    const { keyPair, subscription } = await makeSubscriber()
    const message = JSON.stringify({ title: 'Nouveau message', body: 'Commande expédiée 🚀', url: '/orders/99' })

    // Single-record default (rs = 4096)
    const encrypted = await encryptWebPushPayload(subscription.keys, message)
    // Header is 86 bytes: salt(16) + rs(4) + idlen(1 = 65) + asPub(65)
    expect(encrypted[20]).toBe(65)
    expect(new DataView(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength).getUint32(16, false)).toBe(4096)

    const decrypted = await decryptWebPushPayload(encrypted, keyPair, subscription.keys.auth)
    expect(new TextDecoder().decode(decrypted)).toBe(message)

    // Multi-record test (small recordSize = 40 -> 23 bytes plaintext per record)
    const longMessage = 'Prunelle Web Push multi-record RFC 8188 test payload — '.repeat(4)
    const multiEncrypted = await encryptWebPushPayload(subscription.keys, longMessage, { recordSize: 40 })
    const multiDecrypted = await decryptWebPushPayload(multiEncrypted, keyPair, subscription.keys.auth)
    expect(new TextDecoder().decode(multiDecrypted)).toBe(longMessage)
  })

  test('encrypts the RFC 8291 section 5 example to the exact body the RFC gives (#311)', async () => {
    const asPublic = base64UrlDecode('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8')
    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: base64UrlEncode(asPublic.subarray(1, 33)),
      y: base64UrlEncode(asPublic.subarray(33, 65)),
      d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
    }
    const asKeyPair = {
      privateKey: await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
      publicKey: await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, true, []),
    }
    const body = await encryptWebPushPayload(
      { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
      'When I grow up, I want to be a watermelon',
      { salt: base64UrlDecode('DGv6ra1nlYgDCS1FRnbzlw'), asKeyPair },
    )
    expect(base64UrlEncode(body)).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN')
  })

  test('sends a push without following redirects and gives up on an endpoint that never answers (#311)', async () => {
    const vapid = await generateVapidKeys()
    const { subscription } = await makeSubscriber()
    const plugin = pwa({ push: { ...vapid, subject: 'mailto:ops@example.com' } })

    let seen: RequestInit | undefined
    const redirected = await plugin.push(subscription, 'hi', {
      fetch: async (_url, init) => {
        seen = init
        return new Response(null, { status: 307, headers: { location: 'http://10.0.0.5/admin' } })
      },
    })
    expect(seen?.redirect).toBe('manual')
    expect(redirected).toEqual({ ok: false, status: 307, gone: false })

    const hanging = plugin.push(subscription, 'hi', {
      timeoutMs: 20,
      fetch: (_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      }),
    })
    await expect(hanging).rejects.toThrow('timed out')
  })

  test('refuses a push endpoint whose name resolves to a private address (#311)', async () => {
    const lookup = async (host: string) => host === 'rebind.example.com' ? [{ address: '10.0.0.5' }] : [{ address: '142.250.1.1' }]
    await expect(assertPublicPushHost('rebind.example.com', lookup)).rejects.toThrow('private or loopback')
    await expect(assertPublicPushHost('fcm.googleapis.com', lookup)).resolves.toEqual(['142.250.1.1'])
    const mapped = async () => [{ address: '::ffff:127.0.0.1' }]
    await expect(assertPublicPushHost('mapped.example.com', mapped)).rejects.toThrow('private or loopback')
  })

  test('connects to the address it checked, so a second DNS answer cannot redirect the push (#440)', async () => {
    const vapid = await generateVapidKeys()
    const { subscription } = await makeSubscriber()
    const plugin = pwa({ push: { ...vapid, subject: 'mailto:ops@example.com' } })
    const realLookup = Bun.dns.lookup
    const realFetch = globalThis.fetch
    let lookups = 0
    let seen: { url: string, init: RequestInit & { tls?: { serverName?: string } } } | undefined
    Bun.dns.lookup = (async () => [{ address: lookups++ === 0 ? '142.250.1.1' : '10.0.0.5' }]) as unknown as typeof Bun.dns.lookup
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen = { url, init }
      return new Response(null, { status: 201 })
    }) as unknown as typeof fetch
    try {
      await plugin.push(subscription, 'hi')
    }
    finally {
      Bun.dns.lookup = realLookup
      globalThis.fetch = realFetch
    }
    expect(lookups).toBe(1)
    expect(seen?.url).toBe('https://142.250.1.1/v1/send/abc123')
    expect(new Headers(seen?.init.headers).get('host')).toBe('push.example.com')
    expect(seen?.init.tls?.serverName).toBe('push.example.com')
  })

  test('tries the next checked address when the first one does not connect, and gives up only after the last (#440)', async () => {
    const vapid = await generateVapidKeys()
    const { subscription } = await makeSubscriber()
    const plugin = pwa({ push: { ...vapid, subject: 'mailto:ops@example.com' } })
    const realLookup = Bun.dns.lookup
    const realFetch = globalThis.fetch
    const tried: string[] = []
    let reachable = ['142.250.1.2']
    Bun.dns.lookup = (async () => [{ address: '142.250.1.1' }, { address: '2a00:1450::1' }, { address: '142.250.1.2' }]) as unknown as typeof Bun.dns.lookup
    globalThis.fetch = (async (url: string) => {
      tried.push(new URL(url).hostname)
      if (!reachable.includes(new URL(url).hostname))
        throw new Error('connect ECONNREFUSED')
      return new Response(null, { status: 201 })
    }) as unknown as typeof fetch
    try {
      expect(await plugin.push(subscription, 'hi')).toEqual({ ok: true, status: 201, gone: false })
      expect(tried).toEqual(['142.250.1.1', '[2a00:1450::1]', '142.250.1.2'])
      tried.length = 0
      reachable = []
      await expect(plugin.push(subscription, 'hi')).rejects.toThrow('ECONNREFUSED')
      expect(tried).toHaveLength(3)
    }
    finally {
      Bun.dns.lookup = realLookup
      globalThis.fetch = realFetch
    }
  })

  test('an address that hangs takes only its share of the push timeout, so the next one is still tried (#440)', async () => {
    const vapid = await generateVapidKeys()
    const { subscription } = await makeSubscriber()
    const plugin = pwa({ push: { ...vapid, subject: 'mailto:ops@example.com', timeoutMs: 900 } })
    const realLookup = Bun.dns.lookup
    const realFetch = globalThis.fetch
    Bun.dns.lookup = (async () => [{ address: '142.250.1.1' }, { address: '142.250.1.2' }]) as unknown as typeof Bun.dns.lookup
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      init.signal!.throwIfAborted()
      if (new URL(url).hostname === '142.250.1.2')
        return new Response(null, { status: 201 })
      return await new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
    }) as unknown as typeof fetch
    try {
      expect(await plugin.push(subscription, 'hi')).toEqual({ ok: true, status: 201, gone: false })
    }
    finally {
      Bun.dns.lookup = realLookup
      globalThis.fetch = realFetch
    }
  })

  test('Bun verifies a pinned push connection against the endpoint name and sends that name as Host (#440)', async () => {
    const serve = (name: keyof typeof TEST_TLS) => Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      tls: TEST_TLS[name],
      fetch: req => new Response(req.headers.get('host')),
    })
    const right = serve('push.test.invalid')
    const wrong = serve('other.test.invalid')
    try {
      const pinned = (port: number, serverName: string) => fetch(`https://127.0.0.1:${port}/send`, {
        headers: { Host: 'push.test.invalid' },
        tls: { ca: TEST_CA, serverName },
      } as RequestInit)
      const ok = await pinned(right.port!, 'push.test.invalid')
      expect(await ok.text()).toBe('push.test.invalid')
      await expect(pinned(right.port!, 'other.test.invalid')).rejects.toThrow()
      await expect(pinned(wrong.port!, 'push.test.invalid')).rejects.toThrow()
    }
    finally {
      await right.stop(true)
      await wrong.stop(true)
    }
  })

  test('pwa.push() delivers encrypted payload, returns ok/status/gone, and enforces SSRF endpoint checks', async () => {
    const vapid = await generateVapidKeys()
    const { keyPair, subscription } = await makeSubscriber()

    let capturedUrl = ''
    let capturedHeaders: Record<string, string> = {}
    let capturedBody: Uint8Array = new Uint8Array(0)
    let mockStatus = 201

    const handle = pwa({
      push: {
        publicKey: vapid.publicKey,
        privateKey: vapid.privateKey,
        subject: 'https://app.example.com',
        fetch: async (input, init) => {
          capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries())
          capturedBody = init?.body instanceof Uint8Array ? init.body : new Uint8Array(0)
          return new Response(null, { status: mockStatus })
        },
      },
    })

    // 201 Created
    const res201 = await handle.push(
      subscription,
      { title: 'Hello', body: 'World', url: '/inbox' },
      { ttl: 120, urgency: 'high', topic: 'inbox-1' },
    )
    expect(res201).toEqual({ ok: true, status: 201, gone: false })
    expect(capturedUrl).toBe(subscription.endpoint)
    expect(capturedHeaders['content-encoding']).toBe('aes128gcm')
    expect(capturedHeaders['content-type']).toBe('application/octet-stream')
    expect(capturedHeaders.ttl).toBe('120')
    expect(capturedHeaders.urgency).toBe('high')
    expect(capturedHeaders.topic).toBe('inbox-1')
    expect(capturedHeaders.authorization).toStartWith('vapid t=')
    expect(capturedHeaders.authorization).toEndWith(`, k=${vapid.publicKey}`)

    const decryptedText = new TextDecoder().decode(await decryptWebPushPayload(capturedBody, keyPair, subscription.keys.auth))
    expect(JSON.parse(decryptedText)).toEqual({ title: 'Hello', body: 'World', url: '/inbox' })

    // 410 Gone
    mockStatus = 410
    const res410 = await handle.push(subscription, 'plain text')
    expect(res410).toEqual({ ok: false, status: 410, gone: true })

    // 404 Not Found -> gone: true
    mockStatus = 404
    const res404 = await handle.push(subscription, 'plain text')
    expect(res404).toEqual({ ok: false, status: 404, gone: true })

    // SSRF rejection
    for (const badEndpoint of [
      'http://push.example.com/send',
      'https://localhost/send',
      'https://sub.localhost/send',
      'https://127.0.0.1/send',
      'https://10.0.0.5/send',
      'https://169.254.169.254/latest/meta-data',
      'https://192.168.1.1/send',
      'https://[::1]/send',
      'https://[::ffff:127.0.0.1]/send',
      'https://user:pass@push.example.com/send',
    ]) {
      expect(() => validatePushEndpoint(badEndpoint)).toThrow()
      await expect(handle.push({ ...subscription, endpoint: badEndpoint }, 'x')).rejects.toThrow()
    }

    // allowInsecureEndpoint permits http://127.0.0.1 for local tests
    mockStatus = 201
    const localRes = await handle.push(
      { ...subscription, endpoint: 'http://127.0.0.1:9999/push' },
      'local',
      { allowInsecureEndpoint: true },
    )
    expect(localRes).toEqual({ ok: true, status: 201, gone: false })
  })

  test('exposes GET /_pru/pwa/vapid with configured public key (or 404 when unconfigured)', async () => {
    const dir = makeTempDir('prunelle-pwa-vapid-route-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <p>Hi</p> }`)
      const vapid = await generateVapidKeys()

      const configuredPlugin = pwa({ push: { publicKey: vapid.publicKey } })
      await build({ root: dir, plugins: [configuredPlugin] })
      const app1 = await createServer({ root: dir, plugins: [configuredPlugin] })
      try {
        const res = await app1.handle(new Request('http://localhost/_pru/pwa/vapid'))
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ publicKey: vapid.publicKey })
      }
      finally {
        await app1.dispose?.()
      }

      // Unconfigured (no explicit key and ensure env is unset during test)
      const prevEnv = process.env.VAPID_PUBLIC_KEY
      delete process.env.VAPID_PUBLIC_KEY
      try {
        const unconfiguredPlugin = pwa()
        const app2 = await createServer({ root: dir, plugins: [unconfiguredPlugin] })
        try {
          const res = await app2.handle(new Request('http://localhost/_pru/pwa/vapid'))
          expect(res.status).toBe(404)
        }
        finally {
          await app2.dispose?.()
        }
      }
      finally {
        if (prevEnv !== undefined)
          process.env.VAPID_PUBLIC_KEY = prevEnv
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('@prunellejs/pwa/client — browser push helpers', () => {
  test('isPushSupported, subscribePush, getPushSubscription, and unsubscribePush work with browser APIs', async () => {
    const vapid = await generateVapidKeys()
    const { subscription: subData } = await makeSubscriber()

    const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const prevNotificationDesc = Object.getOwnPropertyDescriptor(globalThis, 'Notification')
    const prevFetch = globalThis.fetch
    const restoreProp = (key: string, desc: PropertyDescriptor | undefined): void => {
      if (desc !== undefined)
        Object.defineProperty(globalThis, key, desc)
      else
        delete (globalThis as Record<string, unknown>)[key]
    }

    let activeSub: PushSubscription | null = null
    let unsubscribed = false
    const makeMockPushSub = (): PushSubscription => ({
      endpoint: subData.endpoint,
      expirationTime: null,
      options: {} as PushSubscriptionOptions,
      getKey: () => null,
      toJSON: () => ({ endpoint: subData.endpoint, expirationTime: null, keys: { ...subData.keys } }),
      unsubscribe: async () => {
        activeSub = null
        unsubscribed = true
        return true
      },
    })

    try {
      const mockReg = {
        pushManager: {
          getSubscription: async () => activeSub,
          subscribe: async (opts: { userVisibleOnly: boolean, applicationServerKey: Uint8Array }) => {
            expect(opts.userVisibleOnly).toBe(true)
            expect(opts.applicationServerKey.byteLength).toBe(65)
            activeSub = makeMockPushSub()
            return activeSub
          },
        },
      }
      Object.defineProperty(globalThis, 'window', { value: { PushManager: class {}, Notification: { permission: 'granted' } }, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: { ready: Promise.resolve(mockReg) } }, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'Notification', { value: { permission: 'granted', requestPermission: async () => 'granted' }, configurable: true, writable: true })
      globalThis.fetch = (async (input) => {
        expect(String(input)).toBe('/_pru/pwa/vapid')
        return new Response(JSON.stringify({ publicKey: vapid.publicKey }), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch

      expect(isPushSupported()).toBe(true)
      expect(await getPushSubscription()).toBeNull()

      const created = await subscribePush()
      expect(created.endpoint).toBe(subData.endpoint)
      expect(created.keys).toEqual(subData.keys)

      const fetched = await getPushSubscription()
      expect(fetched?.endpoint).toBe(subData.endpoint)

      expect(await unsubscribePush()).toBe(true)
      expect(unsubscribed).toBe(true)
      expect(await unsubscribePush()).toBe(false)
    }
    finally {
      restoreProp('window', prevWindowDesc)
      restoreProp('navigator', prevNavigatorDesc)
      restoreProp('Notification', prevNotificationDesc)
      globalThis.fetch = prevFetch
    }
  })

  test('subscribes again when the held subscription was made under another VAPID key, and keeps one made under the current key (#440)', async () => {
    const current = await generateVapidKeys()
    const rotated = await generateVapidKeys()
    const { subscription: subData } = await makeSubscriber()
    const bytes = (key: string): ArrayBuffer => Uint8Array.from(Buffer.from(key, 'base64url')).buffer
    const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const prevNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const prevNotificationDesc = Object.getOwnPropertyDescriptor(globalThis, 'Notification')
    const prevFetch = globalThis.fetch
    const restoreProp = (key: string, desc: PropertyDescriptor | undefined): void => {
      if (desc !== undefined)
        Object.defineProperty(globalThis, key, desc)
      else
        delete (globalThis as Record<string, unknown>)[key]
    }
    try {
      for (const [heldKey, resubscribes] of [[rotated.publicKey, true], [current.publicKey, false]] as const) {
        let unsubscribed = 0
        let subscribed = 0
        const held = {
          endpoint: 'https://push.example.com/old',
          options: { applicationServerKey: bytes(heldKey) },
          toJSON: () => ({ endpoint: 'https://push.example.com/old', keys: { ...subData.keys } }),
          unsubscribe: async () => { unsubscribed++; return true },
        } as unknown as PushSubscription
        const mockReg = {
          pushManager: {
            getSubscription: async () => held,
            subscribe: async () => {
              subscribed++
              return { endpoint: subData.endpoint, toJSON: () => ({ endpoint: subData.endpoint, keys: { ...subData.keys } }) }
            },
          },
        }
        Object.defineProperty(globalThis, 'window', { value: { PushManager: class {}, Notification: { permission: 'granted' } }, configurable: true, writable: true })
        Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: { ready: Promise.resolve(mockReg) } }, configurable: true, writable: true })
        Object.defineProperty(globalThis, 'Notification', { value: { permission: 'granted', requestPermission: async () => 'granted' }, configurable: true, writable: true })
        globalThis.fetch = (async () => new Response(JSON.stringify({ publicKey: current.publicKey }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

        const result = await subscribePush()
        expect([unsubscribed, subscribed]).toEqual(resubscribes ? [1, 1] : [0, 0])
        expect(result.endpoint).toBe(resubscribes ? subData.endpoint : 'https://push.example.com/old')
      }
    }
    finally {
      restoreProp('window', prevWindowDesc)
      restoreProp('navigator', prevNavigatorDesc)
      restoreProp('Notification', prevNotificationDesc)
      globalThis.fetch = prevFetch
    }
  })
})

describe('@prunellejs/pwa — CLI command `prunelle pwa-vapid`', () => {
  test('prints env vars by default and valid JSON with --json via `runCli`', async () => {
    const dir = makeTempDir('prunelle-pwa-cli-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <p>Hi</p> }`)
      writeFileSync(join(dir, 'prunelle.config.ts'), `
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({ plugins: [pwa()] })
`)

      const captureLogs = async (argv: string[]): Promise<{ code: number, lines: string[] }> => {
        const lines: string[] = []
        const origLog = console.log
        console.log = (...args: unknown[]) => {
          lines.push(args.map(String).join(' '))
        }
        try {
          const code = await runCli(argv, { cwd: dir })
          return { code, lines }
        }
        finally {
          console.log = origLog
        }
      }

      const envRun = await captureLogs(['pwa-vapid', '--subject', 'mailto:dev@example.com'])
      expect(envRun.code).toBe(0)
      const envOut = envRun.lines.join('\n')
      expect(envOut).toContain('VAPID_PUBLIC_KEY=')
      expect(envOut).toContain('VAPID_PRIVATE_KEY=')
      expect(envOut).toContain('VAPID_SUBJECT=mailto:dev@example.com')

      const jsonRun = await captureLogs(['pwa-vapid', '--json'])
      expect(jsonRun.code).toBe(0)
      const parsed = JSON.parse(jsonRun.lines.join('\n')) as { publicKey: string, privateKey: string, subject: string }
      expect(base64UrlDecode(parsed.publicKey).byteLength).toBe(65)
      expect(base64UrlDecode(parsed.privateKey).byteLength).toBe(32)
      expect(parsed.subject).toStartWith('mailto:')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('@prunellejs/pwa — prunelle check manifest installability warnings', () => {
  function createMinimalCheckApp(configSource: string): string {
    const dir = makeTempDir('prunelle-pwa-check-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
import { Head } from 'prunelle'
export default function Home() {
  return <><Head><title>Home</title><meta name="description" content="A sample page" /></Head><main><h1>Home</h1></main></>
}
`)
    writeFileSync(join(dir, 'prunelle.config.ts'), configSource)
    return dir
  }

  test('warns [pwa/manifest-missing] when no manifest is configured or in public/', async () => {
    const dir = createMinimalCheckApp(`
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({ plugins: [pwa()] })
`)
    try {
      const res = await checkProject(dir, { skipTypecheck: true })
      const pwaWarns = res.warnings.filter(w => w.includes('[pwa/'))
      expect(pwaWarns).toHaveLength(1)
      expect(pwaWarns[0]).toContain('[pwa/manifest-missing]')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('compliance.ignore silences a plugin rule such as pwa/manifest-missing (#448)', async () => {
    const dir = createMinimalCheckApp(`
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({ plugins: [pwa()], compliance: { ignore: ['pwa/manifest-missing'] } })
`)
    try {
      const res = await checkProject(dir, { skipTypecheck: true })
      expect(res.warnings.filter(w => w.includes('[pwa/'))).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('compliance.ignore types the rules of the plugins the config imports, and refuses a misspelt one (#448)', async () => {
    const config = (ignore: string): string => `
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
import { seo } from ${JSON.stringify(SEO_MOD)}
export default defineConfig({ site: 'https://example.fr', plugins: [seo(), pwa()], compliance: { ignore: [${ignore}] } })
`
    const dir = createMinimalCheckApp(config(`'pwa/manifest-missing', 'seo/missing-image', 'rgaa/img-alt'`))
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'ESNext', moduleResolution: 'bundler', jsx: 'react-jsx', jsxImportSource: 'prunelle', strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, types: ['bun'] }, include: ['prunelle.config.ts'] }))
    mkdirSync(join(dir, 'node_modules/@types'), { recursive: true })
    symlinkSync(resolve(import.meta.dir, '../../../node_modules/@types/bun'), join(dir, 'node_modules/@types/bun'), 'dir')
    try {
      expect((await checkProject(dir)).errors).toEqual([])
      writeFileSync(join(dir, 'prunelle.config.ts'), config(`'pwa/manifest-mising'`))
      expect((await checkProject(dir)).errors.join('\n')).toContain('"pwa/manifest-mising"')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  test('warns on an incomplete manifest of pwa({ manifest })', async () => {
    const dir = createMinimalCheckApp(`
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { seo } from ${JSON.stringify(SEO_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  site: 'https://example.com',
  plugins: [
    seo({ image: '/og.png' }),
    pwa({
      manifest: {
        display: 'browser',
        startUrl: '',
        icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }],
      },
    }),
  ],
})
`)
    try {
      const res = await checkProject(dir, { skipTypecheck: true })
      const pwaWarns = res.warnings.filter(w => w.includes('[pwa/'))
      expect(pwaWarns.some(w => w.includes('[pwa/manifest-name]'))).toBe(true)
      expect(pwaWarns.some(w => w.includes('[pwa/manifest-start-url]'))).toBe(true)
      expect(pwaWarns.some(w => w.includes('[pwa/manifest-display]'))).toBe(true)
      expect(pwaWarns.some(w => w.includes('[pwa/manifest-icons]'))).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('produces zero [pwa/*] warnings for complete installable manifest (PNG 192+512 or SVG any)', async () => {
    const dir = createMinimalCheckApp(`
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { seo } from ${JSON.stringify(SEO_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  site: 'https://example.com',
  plugins: [
    seo({ image: '/og.png' }),
    pwa({
      manifest: {
        name: 'Prunelle App',
        shortName: 'Prunelle',
        startUrl: '/',
        display: 'standalone',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
    }),
  ],
})
`)
    try {
      const res = await checkProject(dir, { skipTypecheck: true })
      const pwaWarns = res.warnings.filter(w => w.includes('[pwa/'))
      expect(pwaWarns).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // Also verify an SVG `any` icon
    const dirSvg = createMinimalCheckApp(`
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { seo } from ${JSON.stringify(SEO_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  site: 'https://example.com',
  plugins: [
    seo({ image: '/og.png' }),
    pwa({ manifest: { name: 'SVG App', display: 'minimal-ui', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }] } }),
  ],
})
`)
    try {
      mkdirSync(join(dirSvg, 'public'), { recursive: true })
      writeFileSync(join(dirSvg, 'public/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"></svg>')
      const res = await checkProject(dirSvg, { skipTypecheck: true })
      expect(res.warnings.filter(w => w.includes('[pwa/'))).toEqual([])
    }
    finally {
      rmSync(dirSvg, { recursive: true, force: true })
    }
  })

  test('reads fallback public/manifest.webmanifest when @prunellejs/seo manifest is absent', async () => {
    const dir = createMinimalCheckApp(`
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({ plugins: [pwa()] })
`)
    try {
      mkdirSync(join(dir, 'public'), { recursive: true })
      // Incomplete public/manifest.webmanifest
      writeFileSync(join(dir, 'public/manifest.webmanifest'), JSON.stringify({
        name: 'Public App',
        display: 'standalone',
        icons: [{ src: '/only-512.png', sizes: '512x512', type: 'image/png' }],
      }))
      const incomplete = await checkProject(dir, { skipTypecheck: true })
      const warns = incomplete.warnings.filter(w => w.includes('[pwa/'))
      expect(warns.some(w => w.includes('public/manifest.webmanifest') && w.includes('[pwa/manifest-start-url]'))).toBe(true)
      expect(warns.some(w => w.includes('public/manifest.webmanifest') && w.includes('[pwa/manifest-icons]'))).toBe(true)

      // A start_url off the site opens another origin when the app is launched (#311)
      for (const startUrl of ['//evil.example/', 'javascript:alert(1)']) {
        writeFileSync(join(dir, 'public/manifest.webmanifest'), JSON.stringify({
          name: 'Public App',
          start_url: startUrl,
          display: 'fullscreen',
          icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
        }))
        const offSite = await checkProject(dir, { skipTypecheck: true })
        expect(offSite.warnings.filter(w => w.includes('[pwa/manifest-start-url]'))).toHaveLength(1)
      }

      // Complete public/manifest.webmanifest
      writeFileSync(join(dir, 'public/manifest.webmanifest'), JSON.stringify({
        name: 'Public App',
        start_url: '/',
        display: 'fullscreen',
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
      }))
      const complete = await checkProject(dir, { skipTypecheck: true })
      expect(complete.warnings.filter(w => w.includes('[pwa/'))).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('plugin ordering works even when pwa() is listed before seo() in plugins array', async () => {
    const dir = createMinimalCheckApp(`
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { seo } from ${JSON.stringify(SEO_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  site: 'https://example.com',
  plugins: [
    pwa({
      manifest: {
        name: 'Ordered App',
        display: 'standalone',
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
      },
    }),
    seo({ image: '/og.png' }),
  ],
})
`)
    try {
      const res = await checkProject(dir, { skipTypecheck: true })
      expect(res.warnings.filter(w => w.includes('[pwa/'))).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('@prunellejs/pwa — Web Push payload limit & non-public endpoint ranges (#187)', () => {
  test('refuses payloads over the 3993-byte plaintext / 4096-byte body limit before sending, while accepting 3993 bytes', async () => {
    const vapid = await generateVapidKeys()
    const { keyPair, subscription } = await makeSubscriber()

    let fetchCalls = 0
    let lastBodyLen = 0
    const handle = pwa({
      push: {
        publicKey: vapid.publicKey,
        privateKey: vapid.privateKey,
        subject: 'https://app.example.com',
        fetch: async (_input, init) => {
          fetchCalls++
          lastBodyLen = init?.body instanceof Uint8Array ? init.body.byteLength : 0
          return new Response(null, { status: 201 })
        },
      },
    })

    // Exact 3993-byte plaintext encrypts to exactly 4096 bytes and succeeds
    const maxPlain = 'a'.repeat(3993)
    const okRes = await handle.push(subscription, maxPlain)
    expect(okRes).toEqual({ ok: true, status: 201, gone: false })
    expect(fetchCalls).toBe(1)
    expect(lastBodyLen).toBe(4096)

    const okEnc = await encryptWebPushPayload(subscription.keys, maxPlain)
    expect(okEnc.byteLength).toBe(4096)
    expect(new TextDecoder().decode(await decryptWebPushPayload(okEnc, keyPair, subscription.keys.auth))).toBe(maxPlain)

    // 3994-byte and 4079-byte payloads are refused before calling fetch, naming the limit
    for (const oversized of ['a'.repeat(3994), 'a'.repeat(4079), 'é'.repeat(2000)]) {
      await expect(handle.push(subscription, oversized)).rejects.toThrow(/3993|4096/)
      await expect(encryptWebPushPayload(subscription.keys, oversized)).rejects.toThrow(/3993|4096/)
    }
    expect(fetchCalls).toBe(1)
  })

  test('blocks non-public IPv4 special-purpose ranges and IPv6 IPv4-compatible/NAT64/6to4/Teredo/doc ranges', () => {
    for (const blocked of [
      'https://[::127.0.0.1]/send',
      'https://[::10.0.0.1]/send',
      'https://[::ffff:192.0.0.1]/send',
      'https://[::ffff:198.18.0.1]/send',
      'https://[::ffff:0:127.0.0.1]/send',
      'https://[64:ff9b::7f00:1]/send',
      'https://[64:ff9b:1::1]/send',
      'https://[2002:7f00:1::]/send',
      'https://[2001::1]/send',
      'https://[2001:db8::1]/send',
      'https://[2001:2::1]/send',
      'https://[100::1]/send',
      'https://[fec0::1]/send',
      'https://198.18.0.1/send',
      'https://198.19.255.254/send',
      'https://192.0.0.1/send',
      'https://192.0.2.1/send',
      'https://198.51.100.1/send',
      'https://203.0.113.1/send',
      'https://192.88.99.1/send',
    ]) {
      expect(() => validatePushEndpoint(blocked)).toThrow(/prunelle:/)
    }

    // Genuine public IPv4, IPv6, and domain endpoints remain allowed
    for (const allowed of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://8.8.8.8/send',
      'https://[2001:4860:4860::8888]/send',
      'https://[2606:4700:4700::1111]/send',
    ]) {
      expect(validatePushEndpoint(allowed).protocol).toBe('https:')
    }
  })
})

describe('@prunellejs/pwa — manifest, cache hash, offline CSP/lang, icons & push cleanup (#382)', () => {
  test('pwa({ manifest }) emits manifest.webmanifest, head tags, and WEB_MANIFEST_SERVICE without @prunellejs/seo', async () => {
    const dir = makeTempDir('prunelle-pwa-manifest-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
import { Head } from 'prunelle'
export default function Home() {
  return <><Head><title>Home</title><meta name="description" content="Home" /></Head><main><h1>Home</h1></main></>
}
`)
      writeFileSync(join(dir, 'prunelle.config.ts'), `
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  plugins: [
    pwa({
      manifest: {
        name: 'Standalone PWA',
        shortName: 'PWA',
        description: 'Works without seo',
        themeColor: '#0f172a',
        backgroundColor: '#ffffff',
        display: 'standalone',
        startUrl: '/app',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
    }),
  ],
})
`)

      let seenManifestSource: string | undefined
      let seenManifestName: string | undefined
      const readerPlugin = definePlugin({
        name: 'test-manifest-reader',
        after: ['@prunellejs/pwa'],
        build(ctx) {
          const info = ctx.inject(WEB_MANIFEST_SERVICE)
          seenManifestSource = info?.source
          seenManifestName = info?.name
        },
      })
      const pwaPlugin = pwa({
        manifest: {
          name: 'Standalone PWA',
          shortName: 'PWA',
          description: 'Works without seo',
          themeColor: '#0f172a',
          backgroundColor: '#ffffff',
          display: 'standalone',
          startUrl: '/app',
          icons: [
            { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
            { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          ],
        },
      })

      await build({ root: dir, plugins: [pwaPlugin, readerPlugin] })
      expect(seenManifestSource).toBe('@prunellejs/pwa')
      expect(seenManifestName).toBe('Standalone PWA')

      const manifestPath = join(dir, 'dist/public/manifest.webmanifest')
      expect(existsSync(manifestPath)).toBe(true)
      expect(JSON.parse(readFileSync(manifestPath, 'utf8'))).toEqual({
        name: 'Standalone PWA',
        short_name: 'PWA',
        description: 'Works without seo',
        start_url: '/app',
        display: 'standalone',
        theme_color: '#0f172a',
        background_color: '#ffffff',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      })

      const app = await createServer({ root: dir, plugins: [pwaPlugin] })
      try {
        const res = await app.handle(new Request('http://localhost/'))
        const html = await res.text()
        expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest">')
        expect(html).toContain('<meta name="theme-color" content="#0f172a">')
      }
      finally {
        await app.dispose?.()
      }

      const check = await checkProject(dir, { skipTypecheck: true })
      expect(check.errors.filter(e => e.includes('[pwa/'))).toEqual([])
      expect(check.warnings.filter(w => w.includes('[pwa/'))).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('serves a worker that caches nothing in dev, where no sw.js is built, and a 404 outside dev (#440)', async () => {
    const dir = makeTempDir('prunelle-pwa-dev-sw-')
    try {
      for (const dev of [true, false]) {
        const routes = new Map<string, () => Response>()
        pwa().server?.({ dev, outDir: dir, config: {}, getBuildData: () => undefined, route: (_method: string, path: string, handler: () => Response) => routes.set(path, handler) } as never)
        const res = routes.get('/sw.js')!()
        expect(res.status).toBe(dev ? 200 : 404)
        if (dev) {
          expect(res.headers.get('content-type')).toContain('text/javascript')
          expect(await res.text()).not.toContain("addEventListener('fetch'")
        }
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('rotates SW CACHE_NAME on HTML-only deploys for both static and SSR sites while remaining deterministic', async () => {
    const extractCacheName = (swCode: string): string => {
      const m = /const CACHE_NAME = "(pru-pwa-[a-f0-9]+)"/.exec(swCode)
      expect(m).not.toBeNull()
      return m![1]!
    }

    // 1. Static HTML-only site (zero islands / zero client assets)
    const staticDir = makeTempDir('prunelle-pwa-hash-static-')
    try {
      mkdirSync(join(staticDir, 'src/routes'), { recursive: true })
      writeFileSync(join(staticDir, 'src/routes/index.tsx'), 'export const prerender = true\nexport default function Home() { return <main><h1>Version 1</h1></main> }\n')

      await build({ root: staticDir, static: true, plugins: [pwa({ pages: ['/'], push: false })] })
      const hashV1a = extractCacheName(readFileSync(join(staticDir, 'dist/sw.js'), 'utf8'))

      await build({ root: staticDir, static: true, plugins: [pwa({ pages: ['/'], push: false })] })
      const hashV1b = extractCacheName(readFileSync(join(staticDir, 'dist/sw.js'), 'utf8'))
      expect(hashV1b).toBe(hashV1a)

      writeFileSync(join(staticDir, 'src/routes/index.tsx'), 'export const prerender = true\nexport default function Home() { return <main><h1>Version 2</h1></main> }\n')
      await build({ root: staticDir, static: true, plugins: [pwa({ pages: ['/'], push: false })] })
      const hashV2 = extractCacheName(readFileSync(join(staticDir, 'dist/sw.js'), 'utf8'))
      expect(hashV2).not.toBe(hashV1a)
    }
    finally {
      rmSync(staticDir, { recursive: true, force: true })
    }

    // 2. SSR-only site (no prerender, zero islands / zero client assets)
    const ssrDir = makeTempDir('prunelle-pwa-hash-ssr-')
    try {
      mkdirSync(join(ssrDir, 'src/routes'), { recursive: true })
      writeFileSync(join(ssrDir, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>SSR v1</h1></main> }\n')

      await build({ root: ssrDir, plugins: [pwa({ pages: ['/'], push: false })] })
      const ssrV1a = extractCacheName(readFileSync(join(ssrDir, 'dist/public/sw.js'), 'utf8'))

      await build({ root: ssrDir, plugins: [pwa({ pages: ['/'], push: false })] })
      const ssrV1b = extractCacheName(readFileSync(join(ssrDir, 'dist/public/sw.js'), 'utf8'))
      expect(ssrV1b).toBe(ssrV1a)

      writeFileSync(join(ssrDir, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>SSR v2</h1></main> }\n')
      await build({ root: ssrDir, plugins: [pwa({ pages: ['/'], push: false })] })
      const ssrV2 = extractCacheName(readFileSync(join(ssrDir, 'dist/public/sw.js'), 'utf8'))
      expect(ssrV2).not.toBe(ssrV1a)
    }
    finally {
      rmSync(ssrDir, { recursive: true, force: true })
    }
  })

  test('DEFAULT_OFFLINE_HTML is CSP-safe (no inline <style> tag) and respects app lang / i18n defaultLocale', async () => {
    const enHtml = buildDefaultOfflineHtml()
    expect(enHtml).toContain('<html lang="en">')
    expect(enHtml).toContain('You are offline')
    expect(enHtml).toContain('Retry')
    expect(enHtml).not.toContain('<style')
    expect(enHtml).not.toContain('<script')
    expect(enHtml).toContain('style="')

    const frHtml = buildDefaultOfflineHtml('fr-FR')
    expect(frHtml).toContain('<html lang="fr">')
    expect(frHtml).toContain('<title>Hors ligne</title>')
    expect(frHtml).toContain('Vous êtes hors ligne')
    expect(frHtml).toContain('Réessayer')
    expect(frHtml).not.toContain('<style')

    // Build with config lang: 'fr' emits French offline.html
    const dir = makeTempDir('prunelle-pwa-lang-fr-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>Accueil</h1></main> }\n')
      await build({ root: dir, lang: 'fr', plugins: [pwa({ push: false })] })
      const offline = readFileSync(join(dir, 'dist/public/offline.html'), 'utf8')
      expect(offline).toContain('<html lang="fr">')
      expect(offline).toContain('Vous êtes hors ligne')
      expect(offline).not.toContain('<style')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // Build with @prunellejs/i18n defaultLocale: 'fr' and no config lang emits French offline.html
    const i18nDir = makeTempDir('prunelle-pwa-i18n-fr-')
    try {
      mkdirSync(join(i18nDir, 'src/routes'), { recursive: true })
      writeFileSync(join(i18nDir, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>Accueil</h1></main> }\n')
      writeFileSync(join(i18nDir, 'prunelle.config.ts'), `
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { i18n } from ${JSON.stringify(I18N_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  plugins: [pwa({ push: false }), i18n({ locales: ['fr', 'en'], defaultLocale: 'fr', messages: { fr: {}, en: {} } })],
})
`)
      await build({ root: i18nDir })
      const offline = readFileSync(join(i18nDir, 'dist/public/offline.html'), 'utf8')
      expect(offline).toContain('<html lang="fr">')
      expect(offline).toContain('Vous êtes hors ligne')
      expect(offline).not.toContain('<style')
    }
    finally {
      rmSync(i18nDir, { recursive: true, force: true })
    }
  })

  test('hasInstallableIcons requires a [192, 512) icon + >=512 icon (or any SVG), rejecting two 512x512 icons', async () => {
    expect(hasInstallableIcons([
      { src: '/a-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/b-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ])).toBe(false)
    expect(hasInstallableIcons([
      { src: '/a-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/b-192.png', sizes: '192x192', type: 'image/png' },
    ])).toBe(false)
    expect(hasInstallableIcons([
      { src: '/icon-144.png', sizes: '144x144', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    ])).toBe(false)
    expect(hasInstallableIcons([
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    ])).toBe(true)
    expect(hasInstallableIcons([
      { src: '/multi.ico', sizes: '192x192 512x512' },
    ])).toBe(true)
    expect(hasInstallableIcons([
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
    ])).toBe(true)

    const dir = makeTempDir('prunelle-pwa-two-512-')
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), `
import { Head } from 'prunelle'
export default function Home() {
  return <><Head><title>Home</title><meta name="description" content="Home" /></Head><main><h1>Home</h1></main></>
}
`)
      writeFileSync(join(dir, 'prunelle.config.ts'), `
import { defineConfig } from ${JSON.stringify(CONFIG_MOD)}
import { pwa } from ${JSON.stringify(PWA_MOD)}
export default defineConfig({
  plugins: [
    pwa({
      manifest: {
        name: 'Two 512 App',
        icons: [
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
    }),
  ],
})
`)
      const check = await checkProject(dir, { skipTypecheck: true })
      expect(check.warnings.some(w => w.includes('[pwa/manifest-icons]'))).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('sendWebPush cancels response.body on success and error responses to avoid socket leaks', async () => {
    const vapid = await generateVapidKeys()
    const { subscription } = await makeSubscriber()
    const handle = pwa({ push: { ...vapid, subject: 'mailto:ops@example.com' } })

    const cancelledStatuses: number[] = []
    for (const status of [201, 410, 500]) {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`body-${status}`))
        },
        cancel() {
          cancelledStatuses.push(status)
        },
      })
      const res = await handle.push(subscription, 'hello', {
        fetch: async () => new Response(body, { status }),
      })
      expect(res.status).toBe(status)
      expect(res.ok).toBe(status === 201)
      expect(res.gone).toBe(status === 410)
    }
    expect(cancelledStatuses).toEqual([201, 410, 500])

    // Even if cancelling the stream rejects, sendWebPush still returns the HTTP result cleanly
    const throwingBody = new ReadableStream({
      cancel() {
        return Promise.reject(new Error('stream already closed'))
      },
    })
    const res = await handle.push(subscription, 'hello', {
      fetch: async () => new Response(throwingBody, { status: 201 }),
    })
    expect(res).toEqual({ ok: true, status: 201, gone: false })
  })
})
