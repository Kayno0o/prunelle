// Regression tests for #432: silent correctness bugs in RouteCache SWR, i18n detectLocale,
// auth storeMode/cookies, testApp/server bundle isolation, Trusted Types policy sharing, and pwa check.

import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuth, memoryAuthStore } from '../../plugin-auth/src/index'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { createSessionManager } from '../../plugin-auth/src/session'
import { hasAsyncStoreMethods } from '../../plugin-auth/src/session-core'
import { deferredAuthStore } from '../../plugin-auth/src/store'
import { withStoreConflicts } from '../../plugin-auth/src/store-errors'
import { i18n } from '../../plugin-i18n/src/index'
import { pwa } from '../../plugin-pwa/src/index'
import { definePlugin } from '../src/plugins/index'
import { trustedHtml as swapTrustedHtml } from '../src/dom/swap'
import { trustedHtml } from '../src/dom/trusted'
import { makeRequestContext } from '../src/server/http'
import { testApp } from '../src/test/index'

const TEMP_DIRS: string[] = []

function makeApp(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  TEMP_DIRS.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

afterAll(() => {
  for (const dir of TEMP_DIRS)
    rmSync(dir, { recursive: true, force: true })
})

describe('#432 P0 silent correctness regressions', () => {
  it('1. RouteCache SWR keeps URL-derived locals cacheable during background revalidation', async () => {
    let renders = 0
    const dir = makeApp('prunelle-432-swr-i18n-', {
      'src/routes/about.tsx': `
        export const cache = { maxAge: '1s', staleWhileRevalidate: '1m' }
        let n = 0
        export async function load() { return { n: ++n } }
        export default function About({ data }: { data: { n: number } }) {
          return <p>render:{data.n}</p>
        }
      `,
    })
    const countRendersPlugin = definePlugin({
      name: 'test-count-head',
      head(_head, ctx) {
        if (ctx.locals.locale)
          renders++
      },
    })
    await using app = await testApp({
      root: dir,
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }), countRendersPlugin],
    })

    const r1 = await app.get('/fr/about')
    expect(r1.status).toBe(200)
    expect(await r1.text()).toContain('render:1')
    expect(renders).toBe(1)

    // Fresh hit does not re-render
    const r2 = await app.get('/fr/about')
    expect(await r2.text()).toContain('render:1')
    expect(renders).toBe(1)

    // Move past maxAge (1s) inside SWR window (1m): returns stale render:1 and refreshes in background to render:2
    app.clock.advance(1500)
    const r3 = await app.get('/fr/about')
    expect(await r3.text()).toContain('render:1')
    await Bun.sleep(60)
    expect(renders).toBe(2)

    // Next request must serve the refreshed cached render:2 without re-rendering (not evicted to render:3)
    const r4 = await app.get('/fr/about')
    expect(await r4.text()).toContain('render:2')
    expect(renders).toBe(2)
  })

  it('2. @prunellejs/i18n detectLocale redirects and sets Vary even when / is prerendered', async () => {
    const dir = makeApp('prunelle-432-i18n-pre-', {
      'src/routes/index.tsx': `
        export const prerender = true
        export default function Home({ locals }: { locals: { locale?: string } }) {
          return <h1>Home {locals.locale ?? 'en'}</h1>
        }
      `,
    })
    await using app = await testApp({
      root: dir,
      plugins: [i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: true })],
    })

    const frRes = await app.get('/', { 'accept-language': 'fr-FR,fr;q=0.9' })
    expect(frRes.status).toBe(302)
    expect(frRes.headers.get('location')).toBe('/fr')
    expect(frRes.headers.get('vary')?.toLowerCase()).toContain('accept-language')

    const enRes = await app.get('/', { 'accept-language': 'en-US,en;q=0.9' })
    expect(enRes.status).toBe(200)
    expect(await enRes.text()).toContain('Home en')
    expect(enRes.headers.get('vary')?.toLowerCase()).toContain('accept-language')
  })

  it('3a. @prunellejs/auth preserves async storeMode through withStoreConflicts and deferred store swap', async () => {
    const base = memoryAuthStore()
    const asyncStore = withStoreConflicts({
      ...base,
      async getSession(tokenHash: string) {
        await Promise.resolve()
        return base.getSession(tokenHash)
      },
      async getUserById(id: string) {
        await Promise.resolve()
        return base.getUserById(id)
      },
      async getUserByEmail(email: string) {
        await Promise.resolve()
        return base.getUserByEmail(email)
      },
      async createUser(u: Parameters<typeof base.createUser>[0]) {
        await Promise.resolve()
        return base.createUser(u)
      },
      async createSession(s: Parameters<typeof base.createSession>[0]) {
        await Promise.resolve()
        return base.createSession(s)
      },
    })
    expect(hasAsyncStoreMethods(asyncStore)).toBe(true)

    // Simulate deferredAuthStore swapping from sync memoryAuthStore to an async store after a sync call observed 'sync'
    const deferred = deferredAuthStore()
    const sessions = createSessionManager({
      store: deferred.store,
      cookieName: 'pru_session',
      sessionTtlMs: 3_600_000,
      absoluteTtlMs: 86_400_000,
      renewalIntervalMs: 600_000,
      storeIp: false,
      storeUserAgent: false,
      getTrustProxy: () => false,
      isSecureCookie: () => false,
    })
    // Trigger sync observation on the initial memory store
    sessions.observeAsync(deferred.store.getUserByEmail('nobody@example.com'))
    // Now swap to async store (like server(api) binding Postgres)
    deferred.use(asyncStore)
    sessions.syncStoreMode(asyncStore)
    const user = await asyncStore.createUser({ id: 'u1', email: 'pg@example.com', roles: ['user'], emailVerified: true, createdAt: 1, updatedAt: 1 })
    const login = makeRequestContext(new Request('http://localhost/auth/signin'), {}, { trustProxy: false, url: new URL('http://localhost/auth/signin') })
    await sessions.createSessionForUser(user.id, login.ctx, user)
    const headers = new Headers()
    login.cookieStore.applyTo(headers)
    const setCookie = headers.getSetCookie().find(c => c.startsWith('pru_session='))!
    const token = setCookie.split(';')[0]!.slice('pru_session='.length)
    const reqCtx = makeRequestContext(new Request('http://localhost/me', { headers: { cookie: `pru_session=${token}` } }), {}, { trustProxy: false, url: new URL('http://localhost/me') }).ctx
    const pending = sessions.prepareRequest(reqCtx)
    if (pending !== undefined)
      await pending
    expect(reqCtx.locals.user?.email).toBe('pg@example.com')

    const dir = makeApp('prunelle-432-auth-async-', {
      'src/routes/me.tsx': `
        export default function Me({ locals }: { locals: { user?: { email: string } } }) {
          return <p>{locals.user ? locals.user.email : 'anon'}</p>
        }
      `,
    })
    const authWithWrapped = createAuth({
      store: asyncStore,
      secret: 'issue-432-auth-async-store-secret-32bytes!',
      requireEmailVerification: false,
      rateLimit: false,
    })
    try {
      await using app = await testApp({ root: dir, plugins: [authWithWrapped] })
      const signup = await app.post('/auth/signup', { email: 'ada@example.com', password: 'strong-password-123' })
      expect(signup.status).toBe(201)
      const me = await app.get('/me')
      expect(await me.text()).toContain('ada@example.com')
    }
    finally {
      authWithWrapped.dispose()
    }
  })

  it('3b. @prunellejs/auth matches core httpsSite instead of forcing __Host- Secure cookies on plain HTTP in production', async () => {
    const dir = makeApp('prunelle-432-auth-http-prod-', {
      'src/routes/index.tsx': 'export default function Home() { return <p>ok</p> }\n',
    })
    const authPlain = createAuth({
      store: sqliteAuthStore(join(dir, 'plain.db')),
      secret: 'issue-432-auth-prod-http-secret-32bytes!!',
      requireEmailVerification: false,
      rateLimit: false,
    })
    const authHttpsSite = createAuth({
      store: sqliteAuthStore(join(dir, 'https.db')),
      secret: 'issue-432-auth-prod-https-secret-32bytes!',
      requireEmailVerification: false,
      rateLimit: false,
    })
    try {
      await using plainApp = await testApp({ root: dir, nodeEnv: 'production', plugins: [authPlain] })
      const plainRes = await plainApp.post('/auth/signup', { email: 'local@example.com', password: 'strong-password-123' })
      expect(plainRes.status).toBe(201)
      const plainCookies = plainRes.headers.getSetCookie()
      expect(plainCookies.some(c => c.startsWith('pru_session='))).toBe(true)
      expect(plainCookies.some(c => c.startsWith('__Host-'))).toBe(false)

      await using httpsApp = await testApp({ root: dir, nodeEnv: 'production', site: 'https://example.com', plugins: [authHttpsSite] })
      const httpsRes = await httpsApp.post('/auth/signup', { email: 'prod@example.com', password: 'strong-password-123' })
      expect(httpsRes.status).toBe(201)
      const httpsCookies = httpsRes.headers.getSetCookie()
      expect(httpsCookies.some(c => c.startsWith('__Host-pru_session=') && c.includes('Secure'))).toBe(true)
    }
    finally {
      authPlain.dispose()
      authHttpsSite.dispose()
    }
  })

  it('4. testApp() build reuse isolates module-level state across instances', async () => {
    const dir = makeApp('prunelle-432-reuse-iso-', {
      'src/state.ts': `
        let hits = 0
        export function bump(): number { return ++hits }
      `,
      'src/routes/index.tsx': `
        import { bump } from '../state'
        export default function Home() { return <p>hits:{bump()}</p> }
      `,
      'src/routes/other.tsx': `
        import { bump } from '../state'
        export default function Other() { return <p>other:{bump()}</p> }
      `,
    })

    await using app1 = await testApp({ root: dir })
    expect(await (await app1.get('/')).text()).toContain('hits:1')
    expect(await (await app1.get('/other')).text()).toContain('other:2')

    // Second testApp on the same root reuses the build folder — must still get fresh module state
    await using app2 = await testApp({ root: dir })
    expect(await (await app2.get('/')).text()).toContain('hits:1')
  })

  it('5. dom/trusted.ts and dom/swap.ts create the "prunelle" Trusted Types policy once across modules', () => {
    const g = globalThis as Record<string, unknown>
    const prevTT = g.trustedTypes
    const prevCached = g.__pruTT
    let createCalls = 0
    g.trustedTypes = {
      createPolicy(name: string, rules: { createHTML: (s: string) => string }) {
        createCalls++
        if (createCalls > 1)
          throw new TypeError(`Policy with name "${name}" already exists.`)
        return { createHTML: (s: string) => ({ __trusted: true, html: rules.createHTML(s) }) }
      },
    }
    delete g.__pruTT
    try {
      const a = trustedHtml('<b>a</b>') as unknown as { __trusted?: boolean, html?: string }
      const b = swapTrustedHtml('<i>b</i>') as unknown as { __trusted?: boolean, html?: string }
      expect(createCalls).toBe(1)
      expect(a).toEqual({ __trusted: true, html: '<b>a</b>' })
      expect(b).toEqual({ __trusted: true, html: '<i>b</i>' })
    }
    finally {
      if (prevTT === undefined)
        delete g.trustedTypes
      else
        g.trustedTypes = prevTT
      if (prevCached === undefined)
        delete g.__pruTT
      else
        g.__pruTT = prevCached
    }
  })

  it('6. @prunellejs/pwa check() warns when pages or offlinePage point at uncached dynamic routes', async () => {
    const dir = makeApp('prunelle-432-pwa-check-', {
      'src/routes/index.tsx': `
        export async function load() { return { ok: true } }
        export default function Home() { return <h1>Dynamic</h1> }
      `,
      'src/routes/offline.tsx': `
        export default function Offline() { return <h1>Offline</h1> }
      `,
      'src/routes/cached.tsx': `
        export const prerender = true
        export default function Cached() { return <h1>Cached</h1> }
      `,
      'src/routes/swr.tsx': `
        export const cache = '1h'
        export default function Swr() { return <h1>SWR</h1> }
      `,
      'public/static.html': '<h1>Static</h1>',
    })
    const warnings: string[] = []
    const errors: string[] = []
    const plugin = pwa({
      pages: ['/', '/cached', '/swr', '/static.html'],
      offlinePage: '/offline',
      manifest: {
        name: 'Test',
        startUrl: '/',
        display: 'standalone',
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' }],
      },
    })
    await plugin.check!({
      root: dir,
      routesDir: join(dir, 'src/routes'),
      publicDir: join(dir, 'public'),
      error: msg => errors.push(msg),
      warn: msg => warnings.push(msg),
    })
    expect(errors).toEqual([])
    const precacheWarns = warnings.filter(w => w.includes('[pwa/private-precache]'))
    expect(precacheWarns.some(w => w.includes('"/"'))).toBe(true)
    expect(precacheWarns.some(w => w.includes('"/offline"'))).toBe(true)
    expect(precacheWarns.some(w => w.includes('"/cached"'))).toBe(false)
    expect(precacheWarns.some(w => w.includes('"/swr"'))).toBe(false)
    expect(precacheWarns.some(w => w.includes('"/static.html"'))).toBe(false)
  })
})
