import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerAction } from '../src/server/index'
import { definePlugin } from '../src/plugins/index'
import { createServer } from '../src/server/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-cors-'))
  tempDirs.push(dir)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const files = {
  'src/routes/_middleware.ts': `export default async function mw(ctx: { request: Request }, next: () => Promise<Response>) {
  if (ctx.request.method === 'OPTIONS')
    return new Response('middleware wrote', { status: 418 })
  return next()
}
`,
  'src/routes/index.tsx': 'export default function Home() { return <main>home</main> }',
  'src/routes/api/notes.ts': `export function GET() { return new Response('[]', { headers: { 'content-type': 'application/json', 'vary': 'Accept-Encoding' } }) }
export function POST() { return new Response('created', { status: 201 }) }
export function OPTIONS() { return new Response('route options', { status: 200 }) }
`,
  'src/routes/api/varied.ts': 'export function GET() { return new Response(\'v\', { headers: { vary: \'origin\' } }) }\n',
  'src/actions/note.ts': 'import { action } from \'prunelle/server\'\nexport const saveNote = action(async () => ({ saved: true }), { protect: false })\n',
  'src/routes/form.tsx': 'import { saveNote } from \'../actions/note\'\nexport default function Form() { return <form action={saveNote} method="post"><button>Save</button></form> }\n',
  'src/routes/about.tsx': 'export const prerender = true\nexport default function About() { return <main>about</main> }\n',
  'src/routes/count.tsx': 'import { signal } from \'prunelle\'\nexport default function Count() { const n = signal(0); return <button onClick={() => n.value++}>{n.value}</button> }\n',
  'src/routes/away.ts': 'import type { RequestContext } from \'prunelle\'\nexport function GET(ctx: RequestContext) { return ctx.redirect(\'/\') }\n',
  'public/robots.txt': 'User-agent: *\n',
}
const plugin = definePlugin({
  name: 'cors-plug',
  server(api) {
    api.route('POST', '/plug', ctx => ctx.text('plug'))
    api.route('GET', '/plug/origins', ctx => ctx.json(api.trustedOrigins))
  },
})

const app = await testApp({ root: appWith(files), plugins: [plugin], cors: { origins: ['https://front.example'] } })
const withCredentials = await testApp({ root: appWith(files), cors: { origins: ['https://front.example'], credentials: true, exposeHeaders: ['x-request-id'] } })
const anyOrigin = await testApp({ root: appWith(files), cors: { origins: '*' } })
const noCors = await testApp({ root: appWith(files) })

afterAll(async () => {
  for (const a of [app, withCredentials, anyOrigin, noCors])
    await a.app.dispose?.()
})

const front = { origin: 'https://front.example', 'sec-fetch-site': 'cross-site' }
const evil = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }
const preflight = (origin: string) => ({ origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type, x-token' })

describe('cors in prunelle.config.ts answers the origins it lists (#430)', () => {
  it('gives a listed origin its own origin back, varying on Origin, on a page, an API route, a redirect and a 404', async () => {
    for (const path of ['/', '/api/notes', '/away', '/missing']) {
      const res = await app.fetch(path, { headers: front, redirect: 'manual' })
      expect([path, res.headers.get('access-control-allow-origin')]).toEqual([path, 'https://front.example'])
      expect(res.headers.get('vary')).toContain('Origin')
      expect(res.headers.get('access-control-allow-credentials')).toBeNull()
    }
  })

  it('keeps the Vary a response already sends, without naming Origin twice', async () => {
    expect((await app.fetch('/api/notes', { headers: front })).headers.get('vary')).toBe('Accept-Encoding, Origin')
    expect((await app.fetch('/api/varied', { headers: front })).headers.get('vary')).toBe('origin')
  })

  it('gives no CORS header to an origin it does not list, one differing by port or scheme included, but still varies on Origin', async () => {
    for (const origin of ['https://evil.example', 'https://front.example:8443', 'http://front.example']) {
      const res = await app.fetch('/api/notes', { headers: { origin } })
      expect([origin, res.headers.get('access-control-allow-origin'), res.headers.get('vary')]).toEqual([origin, null, 'Accept-Encoding, Origin'])
    }
    const plain = await app.fetch('/api/notes')
    expect([plain.headers.get('access-control-allow-origin'), plain.headers.get('vary')]).toEqual([null, 'Accept-Encoding, Origin'])
  })

  it('answers a listed origin\'s preflight with 204 before any middleware or route', async () => {
    const res = await app.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://front.example') })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://front.example')
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, HEAD, POST, PUT, PATCH, DELETE')
    expect(res.headers.get('access-control-allow-headers')).toBe('content-type, x-token')
    expect(res.headers.get('access-control-max-age')).toBe('600')
    expect(res.headers.get('vary')).toContain('Origin')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('leaves the preflight of an origin it does not list, and a plain OPTIONS, to the app', async () => {
    const unlisted = await app.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://evil.example') })
    expect(unlisted.status).toBe(418)
    expect(unlisted.headers.get('access-control-allow-origin')).toBeNull()
    expect((await app.fetch('/api/notes', { method: 'OPTIONS', headers: { origin: 'https://front.example' } })).status).toBe(418)
  })

  it('lets a listed origin through the CSRF check on a route, a server action and a plugin route, not another origin', async () => {
    expect((await app.fetch('/api/notes', { method: 'POST', headers: front })).status).toBe(201)
    expect((await app.fetch('/plug', { method: 'POST', headers: front })).status).toBe(200)
    const { saveNote } = await app.import('src/actions/note.ts') as { saveNote: ServerAction<Record<string, never>, { saved: boolean }> }
    const json = { 'content-type': 'application/json', 'accept': 'application/json' }
    expect((await app.fetch(saveNote.url, { method: 'POST', headers: { ...front, ...json }, body: '{}' })).status).toBe(200)
    expect((await app.fetch(saveNote.url, { method: 'POST', headers: { ...evil, ...json }, body: '{}' })).status).toBe(403)
    expect((await app.fetch('/api/notes', { method: 'POST', headers: evil })).status).toBe(403)
    expect((await noCors.fetch('/api/notes', { method: 'POST', headers: front })).status).toBe(403)
  })

  it('hands plugins the listed origins with the trusted ones, as their own origin checks read them', async () => {
    expect(await (await app.fetch('/plug/origins')).json()).toEqual(['https://front.example'])
  })

  it('allows credentials and exposes headers only when asked', async () => {
    const res = await withCredentials.fetch('/api/notes', { headers: front })
    expect(res.headers.get('access-control-allow-credentials')).toBe('true')
    expect(res.headers.get('access-control-expose-headers')).toBe('x-request-id')
    expect((await withCredentials.fetch('/api/notes', { headers: evil })).headers.get('access-control-expose-headers')).toBeNull()
    const pre = await withCredentials.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://front.example') })
    expect(pre.headers.get('access-control-allow-credentials')).toBe('true')
  })

  it('with \'*\', answers every request alike, lets any origin read, and keeps the CSRF check', async () => {
    for (const headers of [evil, {}]) {
      const res = await anyOrigin.fetch('/api/notes', { headers })
      expect([res.headers.get('access-control-allow-origin'), res.headers.get('vary')]).toEqual(['*', 'Accept-Encoding'])
    }
    const pre = await anyOrigin.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://evil.example') })
    expect(pre.headers.get('access-control-allow-methods')).toBe('GET, HEAD')
    expect((await anyOrigin.fetch('/api/notes', { method: 'POST', headers: evil })).status).toBe(403)
  })

  it('adds nothing without the setting', async () => {
    const res = await noCors.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://front.example') })
    expect(res.status).toBe(418)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('answers under serve() too: a page, a pre-rendered page, a public file, a script, an API route and a preflight', async () => {
    const server = app.app.serve(0)
    try {
      const html = await (await fetch(new URL('/count', server.url))).text()
      const script = html.match(/\/_pru\/[\w.-]+\.js/)![0]
      for (const path of ['/', '/about', '/robots.txt', script, '/api/notes']) {
        const res = await fetch(new URL(path, server.url), { headers: { origin: 'https://front.example' } })
        expect([path, res.headers.get('access-control-allow-origin')]).toEqual([path, 'https://front.example'])
      }
      const pre = await fetch(new URL('/robots.txt', server.url), { method: 'OPTIONS', headers: preflight('https://front.example') })
      expect(pre.status).toBe(204)
    }
    finally {
      await server.stop(true)
    }
  })

  it('answers under prunelle start --static too', async () => {
    const root = appWith({ 'prunelle.config.ts': 'export default { cors: { origins: [\'https://front.example\'] } }\n', 'dist/index.html': '<!DOCTYPE html><h1>Home</h1>' })
    const site = await createServer({ root })
    const res = await site.handle(new Request('http://localhost/', { headers: front }))
    expect([res.headers.get('access-control-allow-origin'), res.headers.get('vary')]).toEqual(['https://front.example', 'Accept-Encoding, Origin'])
    const pre = await site.handle(new Request('http://localhost/', { method: 'OPTIONS', headers: preflight('https://front.example') }))
    expect([pre.status, pre.headers.get('access-control-allow-origin'), pre.headers.get('x-content-type-options')]).toEqual([204, 'https://front.example', 'nosniff'])
  })

  it('refuses at startup what browsers would refuse', async () => {
    const root = appWith(files)
    await expect(testApp({ root, cors: { origins: '*', credentials: true } })).rejects.toThrow('prunelle: cors.credentials cannot go with origins: \'*\', as browsers refuse that pair: list the origins that may send credentials.')
    await expect(testApp({ root, cors: { origins: 'https://front.example' as unknown as string[] } })).rejects.toThrow('prunelle: cors.origins is "https://front.example", which is not a list: write origins: [\'https://front.example\'], or \'*\' to let any origin read.')
    for (const origin of ['https://front.example/', 'https://front.example/app', 'front.example'])
      await expect(testApp({ root, cors: { origins: [origin] } })).rejects.toThrow(`prunelle: cors.origins holds "${origin}", which is not an origin: write it as scheme://host[:port], with no path or trailing slash.`)
  })
})
