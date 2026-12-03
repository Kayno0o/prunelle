import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { definePlugin } from '../src/plugins/index'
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
  'src/routes/away.ts': 'import type { RequestContext } from \'prunelle\'\nexport function GET(ctx: RequestContext) { return ctx.redirect(\'/\') }\n',
  'public/robots.txt': 'User-agent: *\n',
}
const plugin = definePlugin({ name: 'cors-plug', server(api) { api.route('POST', '/plug', ctx => ctx.text('plug')) } })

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

  it('keeps the Vary a response already sends', async () => {
    const res = await app.fetch('/api/notes', { headers: front })
    expect(res.headers.get('vary')).toBe('Accept-Encoding, Origin')
  })

  it('gives no CORS header to an origin it does not list, one differing by port or scheme included', async () => {
    for (const origin of ['https://evil.example', 'https://front.example:8443', 'http://front.example']) {
      const res = await app.fetch('/api/notes', { headers: { origin } })
      expect([origin, res.headers.get('access-control-allow-origin')]).toEqual([origin, null])
    }
  })

  it('answers a listed origin\'s preflight with 204 before any middleware or route', async () => {
    const res = await app.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://front.example') })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://front.example')
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, HEAD, POST, PUT, PATCH, DELETE')
    expect(res.headers.get('access-control-allow-headers')).toBe('content-type, x-token')
    expect(res.headers.get('access-control-max-age')).toBe('600')
    expect(res.headers.get('vary')).toContain('Origin')
  })

  it('leaves the preflight of an origin it does not list, and a plain OPTIONS, to the app', async () => {
    const unlisted = await app.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://evil.example') })
    expect(unlisted.status).toBe(418)
    expect(unlisted.headers.get('access-control-allow-origin')).toBeNull()
    expect((await app.fetch('/api/notes', { method: 'OPTIONS', headers: { origin: 'https://front.example' } })).status).toBe(418)
  })

  it('lets a listed origin through the CSRF check on a route and a plugin route, not another origin', async () => {
    expect((await app.fetch('/api/notes', { method: 'POST', headers: front })).status).toBe(201)
    expect((await app.fetch('/plug', { method: 'POST', headers: front })).status).toBe(200)
    expect((await app.fetch('/api/notes', { method: 'POST', headers: evil })).status).toBe(403)
    expect((await noCors.fetch('/api/notes', { method: 'POST', headers: front })).status).toBe(403)
  })

  it('allows credentials and exposes headers only when asked', async () => {
    const res = await withCredentials.fetch('/api/notes', { headers: front })
    expect(res.headers.get('access-control-allow-credentials')).toBe('true')
    expect(res.headers.get('access-control-expose-headers')).toBe('x-request-id')
    const pre = await withCredentials.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://front.example') })
    expect(pre.headers.get('access-control-allow-credentials')).toBe('true')
  })

  it('with \'*\', lets any origin read but keeps the CSRF check', async () => {
    const res = await anyOrigin.fetch('/api/notes', { headers: evil })
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect((await anyOrigin.fetch('/api/notes', { method: 'POST', headers: evil })).status).toBe(403)
    expect((await anyOrigin.fetch('/api/notes')).headers.get('access-control-allow-origin')).toBeNull()
  })

  it('adds nothing without the setting', async () => {
    const res = await noCors.fetch('/api/notes', { method: 'OPTIONS', headers: preflight('https://front.example') })
    expect(res.status).toBe(418)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('answers under serve() too: a page, a public file, an API route and a preflight', async () => {
    const server = app.app.serve(0)
    try {
      for (const path of ['/', '/robots.txt', '/api/notes']) {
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

  it('refuses at startup what browsers would refuse', async () => {
    const root = appWith(files)
    await expect(testApp({ root, cors: { origins: '*', credentials: true } })).rejects.toThrow('prunelle: cors.credentials cannot go with origins: \'*\', as browsers refuse that pair: list the origins that may send credentials.')
    for (const origin of ['https://front.example/', 'https://front.example/app', 'front.example'])
      await expect(testApp({ root, cors: { origins: [origin] } })).rejects.toThrow(`prunelle: cors.origins holds "${origin}", which is not an origin: write it as scheme://host[:port], with no path or trailing slash.`)
  })
})
