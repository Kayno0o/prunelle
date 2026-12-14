// #442: the primitives first-party plugins need, on `prunelle/config` and `prunelle/server`.

import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { definePlugin, getAppContext, serviceKey } from '../src/plugins/index'
import { createRateLimitStore } from '../src/server/rate-limit'
import { openSharedStore } from '../src/server/shared-store'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'prunelle-primitives-'))
  tempDirs.push(root)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  return root
}

describe('RateLimiter.hit(key, cost)', () => {
  it('counts a whole batch or none of it, in memory', () => {
    const store = createRateLimitStore()
    const limiter = store.limiter({ max: 5, windowMs: 60_000 })
    expect(limiter.hit('k', 3)).toBe(0)
    expect(limiter.hit('k', 3)).toBeGreaterThan(0)
    // The refused batch counted nothing: two more still fit.
    expect(limiter.hit('k', 2)).toBe(0)
    expect(limiter.hit('k')).toBeGreaterThan(0)
    expect(limiter.hit('other', 6)).toBeGreaterThan(0)
    expect(limiter.hit('other', 5)).toBe(0)
    store.close()
  })

  it('refuses a cost that is not a whole number of 1 or more', () => {
    const store = createRateLimitStore()
    const limiter = store.limiter({ max: 5, windowMs: 60_000 })
    expect(() => limiter.hit('k', 0)).toThrow('prunelle: ')
    expect(() => limiter.hit('k', 1.5)).toThrow('prunelle: ')
    store.close()
  })

  it('counts a whole batch or none of it, in the shared store', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prunelle-primitives-store-'))
    tempDirs.push(root)
    const shared = openSharedStore('data/app.db', root)
    const store = createRateLimitStore({ shared })
    const limiter = store.limiter({ max: 5, windowMs: 60_000 }, 'batch')
    try {
      expect(await limiter.hit('k', 3)).toBe(0)
      expect(await limiter.hit('k', 3)).toBeGreaterThan(0)
      expect(await limiter.hit('k', 2)).toBe(0)
      expect(await limiter.hit('k')).toBeGreaterThan(0)
      expect(await limiter.hit('big', 6)).toBeGreaterThan(0)
    }
    finally {
      store.close()
      await shared.close()
    }
  })
})

describe.skipIf(process.env.PRUNELLE_TEST_POSTGRES_URL === undefined)('RateLimiter.hit(key, cost) on Postgres', () => {
  it('counts a whole batch or none of it', async () => {
    const shared = openSharedStore(process.env.PRUNELLE_TEST_POSTGRES_URL!, tmpdir())
    const store = createRateLimitStore({ shared })
    const limiter = store.limiter({ max: 5, windowMs: 60_000 }, `batch-${crypto.randomUUID()}`)
    try {
      expect(await limiter.hit('k', 3)).toBe(0)
      expect(await limiter.hit('k', 3)).toBeGreaterThan(0)
      expect(await limiter.hit('k', 2)).toBe(0)
      expect(await limiter.hit('k')).toBeGreaterThan(0)
    }
    finally {
      store.close()
      await shared.close()
    }
  })
})

describe('head.status', () => {
  it('tells a plugin head hook a page is a 200', async () => {
    const root = fixture({ 'src/routes/index.tsx': 'export default function Home() { return <h1>Home</h1> }\n' })
    const seen: number[] = []
    const app = await testApp({
      root,
      dev: false,
      nodeEnv: 'test',
      plugins: [definePlugin({ name: 'status-spy', head(head) { seen.push(head.status) } })],
    })
    try {
      expect((await app.get('/')).status).toBe(200)
    }
    finally {
      await app.app.dispose?.()
    }
    expect(seen).toEqual([200])
  })

  it('tells it 404 on a status page the app wrote', async () => {
    const root = fixture({
      'src/routes/index.tsx': 'export default function Home() { return <h1>Home</h1> }\n',
      'src/routes/_404.tsx': 'export default function NotFound() { return <h1>Gone</h1> }\n',
    })
    const seen: number[] = []
    const app = await testApp({
      root,
      dev: false,
      nodeEnv: 'test',
      plugins: [definePlugin({ name: 'status-spy', head(head) { seen.push(head.status) } })],
    })
    try {
      expect((await app.get('/missing')).status).toBe(404)
    }
    finally {
      await app.app.dispose?.()
    }
    expect(seen).toEqual([404])
  })

  it('tells it the status a page set in load() when only a region of it is answered (#552)', async () => {
    const root = fixture({
      'src/routes/index.tsx': 'import { Region } from \'prunelle\'\nimport type { RequestContext } from \'prunelle/server\'\nexport function load(ctx: RequestContext) { ctx.status(404); return {} }\nexport default function Home() { return <main><Region name="pane"><p>pane</p></Region></main> }\n',
    })
    const seen: number[] = []
    const app = await testApp({
      root,
      dev: false,
      nodeEnv: 'test',
      plugins: [definePlugin({ name: 'status-spy', head(head) { seen.push(head.status) } })],
    })
    try {
      const res = await app.get('/', { 'x-pru-region': 'pane' })
      expect(res.headers.get('x-pru-region')).toBe('pane')
      expect(await res.text()).not.toContain('<main')
    }
    finally {
      await app.app.dispose?.()
    }
    expect(seen).toEqual([404])
  })
})

describe('route.lang', () => {
  it('names the language a page writes with export const lang, and leaves the others without', async () => {
    const root = fixture({
      'src/routes/index.tsx': 'export default function Home() { return <h1>Home</h1> }\n',
      'src/routes/accessibilite.tsx': 'export const lang = \'fr\'\nexport default function A11y() { return <h1>Accessibilité</h1> }\n',
    })
    const manifest = await build({ root })
    expect(manifest.routes.find(route => route.path === '/accessibilite')?.lang).toBe('fr')
    expect(manifest.routes.find(route => route.path === '/')?.lang).toBeUndefined()
  })
})

describe('build-scoped services', () => {
  it('reach a page the prerender renders, whose bundle has its own app context', async () => {
    const root = fixture({
      'src/routes/index.tsx': `
        import { getAppContext } from 'prunelle/internal/server'
        import { serviceKey } from 'prunelle/config'
        export const prerender = true
        export default function Home() {
          getAppContext()?.injectBuild(serviceKey<{ notes: string[] }>('test.build-scope'))?.notes.push('rendered')
          return <h1>Home</h1>
        }
      `,
    })
    const KEY = serviceKey<{ notes: string[] }>('test.build-scope')
    let seen: string[] | undefined
    let insideBuild: unknown
    await build({
      root,
      plugins: [definePlugin({
        name: 'build-scope',
        build(ctx) {
          ctx.provide(KEY, { notes: [] })
        },
        afterPrerender(ctx) {
          seen = ctx.inject(KEY)?.notes
          insideBuild = ctx.inject(KEY)
        },
      })],
    })
    expect(insideBuild).toBeDefined()
    expect(seen).toEqual(['rendered'])
  })

  it('are not there once the build is over, in a server started after it', async () => {
    const root = fixture({ 'src/routes/index.tsx': 'export default function Home() { return <h1>Home</h1> }\n' })
    const KEY = serviceKey<string>('test.build-scope-gone')
    let found: unknown = 'unset'
    const app = await testApp({
      root,
      dev: false,
      nodeEnv: 'test',
      plugins: [definePlugin({
        name: 'build-scope-gone',
        build(ctx) {
          ctx.provide(KEY, 'only while building')
        },
        server(api) {
          api.route('GET', '/probe', () => {
            found = getAppContext()?.injectBuild(KEY)
            return new Response('ok')
          })
        },
      })],
    })
    try {
      await app.get('/probe')
    }
    finally {
      await app.app.dispose?.()
    }
    expect(found).toBeUndefined()
  })
})
