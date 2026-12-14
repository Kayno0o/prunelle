import type { RouteContext, StandardSchemaV1 } from '../src/server/index'
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { makeRequestContext } from '../src/server/http'
import { testApp } from '../src/test/index'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs)
    rmSync(d, { recursive: true, force: true })
})

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-page-exports-'))
  dirs.push(dir)
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), body)
  }
  return dir
}

const LAYOUT = 'import type { LayoutProps } from \'prunelle\'\nexport default function Layout(props: LayoutProps) { return <div id="shell">{props.children}</div> }\n'

// A Standard Schema for `?page=<n>&tag=<a>`: `page` defaults to 1 and refuses a non-number.
const QUERY_SCHEMA = `
export const searchQuery = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value: unknown) => {
      const v = (value ?? {}) as { page?: unknown, tag?: unknown }
      const page = v.page === undefined ? 1 : Number(v.page)
      if (!Number.isInteger(page) || page < 1)
        return { issues: [{ message: 'Expected a page number', path: ['page'] }] }
      return { value: { page, tag: typeof v.tag === 'string' ? v.tag : null } }
    },
  },
}
`

describe('a page skips the layouts above it with export const layouts = false (#481)', () => {
  const dir = fixture({
    'src/routes/_layout.tsx': LAYOUT,
    'src/routes/plain.tsx': 'export default function Plain() { return <main><h1>Plain</h1></main> }\n',
    'src/routes/bare.tsx': 'export const layouts = false\nexport default function Bare() { return <main><h1>Bare</h1></main> }\n',
    'src/routes/pre.tsx': 'export const layouts = false\nexport const prerender = true\nexport default function Pre() { return <main><h1>Pre</h1></main> }\n',
    'src/routes/loaded/[id].tsx': 'export const layouts = false\nexport async function load(ctx: { params: { id: string } }) { return { id: ctx.params.id } }\nexport default function Loaded(props: { data: { id: string } }) { return <main><h1>Loaded {props.data.id}</h1></main> }\n',
  })

  test('renders the page alone, static, prerendered and with a load, and the others keep the layout', async () => {
    const app = await testApp({ root: dir, outDir: 'dist-layouts' })
    expect(await (await app.get('/plain')).text()).toContain('<div id="shell">')
    for (const path of ['/bare', '/pre', '/loaded/7']) {
      const html = await (await app.get(path)).text()
      expect(html).toContain('<h1>')
      expect(html).not.toContain('id="shell"')
    }
    expect(await (await app.get('/loaded/7')).text()).toContain('Loaded 7')
  })

  test('records no layout in the manifest, so a prerendered file has none either', async () => {
    const manifest = JSON.parse(readFileSync(join(dir, 'dist-layouts/manifest.json'), 'utf8')) as { routes: { path: string, layouts: string[] }[] }
    expect(manifest.routes.find(r => r.path === '/bare')!.layouts).toEqual([])
    expect(manifest.routes.find(r => r.path === '/plain')!.layouts).toHaveLength(1)
    const prerendered = join(dir, 'dist-layouts/prerendered/pre/index.html')
    expect(existsSync(prerendered)).toBe(true)
    expect(readFileSync(prerendered, 'utf8')).not.toContain('id="shell"')
  })

  test('refuses a value other than the literal false', async () => {
    const bad = fixture({
      'src/routes/_layout.tsx': LAYOUT,
      'src/routes/a.tsx': 'export const layouts = true\nexport default function A() { return <main><h1>A</h1></main> }\n',
    })
    await expect(build({ root: bad, outDir: 'dist' })).rejects.toThrow(/layouts = true in .*a\.tsx: write layouts = false/)
  })
})

describe('a page\'s load sets the response status with ctx.status (#482)', () => {
  const dir = fixture({
    'src/routes/_layout.tsx': LAYOUT,
    'src/routes/game/[id].tsx': `import type { RouteContext } from 'prunelle'
export async function load(ctx: RouteContext<'/game/[id]'>) {
  if (ctx.params.id === 'missing') {
    ctx.status(404)
    return { game: null }
  }
  return { game: ctx.params.id }
}
export default function Game(props: { data: { game: string | null } }) {
  return props.data.game === null ? <main><h1>No such game</h1></main> : <main><h1>Game {props.data.game}</h1></main>
}
`,
    'src/routes/cached/[id].tsx': `export const cache = '60s'
export async function load(ctx: { params: { id: string }, status: (code: number) => void }) {
  if (ctx.params.id === 'gone')
    ctx.status(410)
  return { id: ctx.params.id }
}
export default function Cached(props: { data: { id: string } }) { return <main><h1>Cached {props.data.id}</h1></main> }
`,
    'src/routes/slow/[id].tsx': `import { Suspense } from 'prunelle'
export async function load(ctx: { status: (code: number) => void }) { ctx.status(404); return {} }
async function Later() { await Bun.sleep(5); return <p>later</p> }
export default function Slow() { return <main><h1>Slow</h1><Suspense fallback={<p>wait</p>}><Later /></Suspense></main> }
`,
    'src/routes/pre.tsx': `export const prerender = true
export async function load(ctx: { status: (code: number) => void }) { ctx.status(404); return {} }
export default function Pre() { return <main><h1>Nothing here</h1></main> }
`,
  })

  test('answers the status with the page\'s own markup, inside its layouts', async () => {
    const app = await testApp({ root: dir, outDir: 'dist-status' })
    const missing = await app.get('/game/missing')
    expect(missing.status).toBe(404)
    const html = await missing.text()
    expect(html).toContain('No such game')
    expect(html).toContain('id="shell"')
    const found = await app.get('/game/chess')
    expect(found.status).toBe(200)
    expect(await found.text()).toContain('Game chess')
    expect((await app.fetch('/game/missing', { method: 'HEAD' })).status).toBe(404)
  })

  test('keeps a page with a status out of the route cache', async () => {
    const app = await testApp({ root: dir, outDir: 'dist-status' })
    expect((await app.get('/cached/gone')).status).toBe(410)
    expect((await app.get('/cached/gone')).status).toBe(410)
    expect((await app.get('/cached/fine')).status).toBe(200)
    expect((await app.get('/cached/fine')).status).toBe(200)
  })

  test('answers the status on a streamed page', async () => {
    const app = await testApp({ root: dir, outDir: 'dist-status' })
    const res = await app.get('/slow/1')
    expect(res.status).toBe(404)
    expect(await res.text()).toContain('later')
  })

  test('a prerendered page that answers a status is not prerendered, and answers it at request time', async () => {
    const warnings: string[] = []
    const warn = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')) }
    try {
      await build({ root: dir, outDir: 'dist-status-pre' })
    }
    finally {
      console.warn = warn
    }
    expect(warnings.join('\n')).toContain('answered HTTP 404')
    expect(existsSync(join(dir, 'dist-status-pre/prerendered/pre/index.html'))).toBe(false)
    const app = await testApp({ root: dir, outDir: 'dist-status-pre' })
    const res = await app.get('/pre')
    expect(res.status).toBe(404)
    expect(await res.text()).toContain('Nothing here')
  })

  test('refuses a status that is not a page answer', () => {
    const { ctx } = makeRequestContext(new Request('http://localhost/'), {})
    for (const code of [200.5, 99, 600, 302, 204])
      expect(() => ctx.status(code)).toThrow(`prunelle: ctx.status(${code})`)
    expect(() => ctx.status(404)).not.toThrow()
  })
})

describe('a page types its query string with export const query (#485)', () => {
  const dir = fixture({
    'src/schema.ts': QUERY_SCHEMA,
    'src/routes/search.tsx': `import type { RouteContext } from 'prunelle'
import { searchQuery } from '../schema'
export const query = searchQuery
export async function load(ctx: RouteContext<'/search', typeof query>) {
  return { page: ctx.query.page, tag: ctx.query.tag }
}
export default function Search(props: { data: { page: number, tag: string | null } }) {
  return <main><h1>Page {props.data.page} of {props.data.tag ?? 'all'}</h1></main>
}
`,
    'src/routes/plain.tsx': 'export async function load(ctx: { query?: unknown }) { return { q: typeof ctx.query } }\nexport default function Plain(props: { data: { q: string } }) { return <main><h1>{props.data.q}</h1></main> }\n',
  })

  test('hands load the parsed query, with the schema\'s defaults', async () => {
    const app = await testApp({ root: dir, outDir: 'dist-query' })
    expect(await (await app.get('/search')).text()).toContain('Page 1 of all')
    expect(await (await app.get('/search?page=3&tag=a')).text()).toContain('Page 3 of a')
  })

  test('answers 400 for an invalid query, as a page for a browser and as JSON for a client', async () => {
    const app = await testApp({ root: dir, outDir: 'dist-query' })
    const html = await app.fetch('/search?page=abc', { headers: { accept: 'text/html' } })
    expect(html.status).toBe(400)
    expect(html.headers.get('content-type')).toContain('text/html')
    const json = await app.fetch('/search?page=abc', { headers: { accept: 'application/json' } })
    expect(json.status).toBe(400)
    expect(await json.json()).toMatchObject({ ok: false, status: 400, fieldErrors: { page: 'Expected a page number' } })
  })

  test('leaves a page with no query export alone', async () => {
    const app = await testApp({ root: dir, outDir: 'dist-query' })
    expect(await (await app.get('/plain?x=1')).text()).toContain('undefined')
  })

  test('refuses a query export that is not a Standard Schema, and one with no load to read it', async () => {
    const noLoad = fixture({
      'src/schema.ts': QUERY_SCHEMA,
      'src/routes/a.tsx': 'import { searchQuery } from \'../schema\'\nexport const query = searchQuery\nexport default function A() { return <main><h1>A</h1></main> }\n',
    })
    await expect(build({ root: noLoad, outDir: 'dist' })).rejects.toThrow(/query in .*a\.tsx: .*load/)
    const wrong = fixture({
      'src/routes/b.tsx': 'export const query = { page: 1 }\nexport async function load() { return {} }\nexport default function B() { return <main><h1>B</h1></main> }\n',
    })
    await expect(testApp({ root: wrong, outDir: 'dist' })).rejects.toThrow('prunelle: export const query in')
  })

  test('refuses a query export beside prerender = true, which would never see a query (#556)', async () => {
    const root = fixture({
      'src/schema.ts': QUERY_SCHEMA,
      'src/routes/a.tsx': 'import { searchQuery } from \'../schema\'\nexport const query = searchQuery\nexport const prerender = true\nexport async function load() { return {} }\nexport default function A() { return <main><h1>A</h1></main> }\n',
    })
    await expect(build({ root, outDir: 'dist' })).rejects.toThrow(/query in .*a\.tsx: prerender = true/)
  })

  test('refuses a query export in a static export, and autoPrerender leaves such a page dynamic (#556)', async () => {
    const root = fixture({
      'src/schema.ts': QUERY_SCHEMA,
      'src/routes/a.tsx': 'import { searchQuery } from \'../schema\'\nexport const query = searchQuery\nexport async function load() { return {} }\nexport default function A() { return <main><h1>A</h1></main> }\n',
    })
    await expect(build({ root, outDir: 'dist-static', static: true })).rejects.toThrow(/query is read on each request.*--static/s)
    const manifest = await build({ root, outDir: 'dist-auto', autoPrerender: true })
    expect(manifest.routes.find(r => r.path === '/a')?.prerender).toBeFalsy()
  })

  test('lets a strict schema ignore the tracking parameters the route cache strips, and still refuses others (#556)', async () => {
    const root = fixture({
      'src/routes/strict.tsx': `export const query = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => {
  const unknown = Object.keys(value as object).filter(key => key !== 'page')
  return unknown.length > 0 ? { issues: unknown.map(key => ({ message: 'Unknown parameter', path: [key] })) } : { value }
} } }
export async function load(ctx: { query: unknown }) { return { keys: Object.keys(ctx.query as object).join(',') } }
export default function Strict(props: { data: { keys: string } }) { return <main><h1>keys [{props.data.keys}]</h1></main> }
`,
    })
    const app = await testApp({ root, outDir: 'dist-strict' })
    const ok = await app.get('/strict?page=2&utm_source=a&gclid=b&fbclid=c&mc_eid=d')
    expect(ok.status).toBe(200)
    expect(await ok.text()).toContain('keys [page]')
    expect((await app.get('/strict?page=2&other=1')).status).toBe(400)
  })

  test('types ctx.query from the schema', () => {
    const schema = {} as StandardSchemaV1<unknown, { page: number }>
    const read = (ctx: RouteContext<'/search', typeof schema>): number => ctx.query.page
    expect(read).toBeFunction()
  })
})
