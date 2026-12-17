import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openapi, openApiDocument } from '@prunellejs/openapi'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { definePlugin } from '../src/plugins/index'
import { createServer, route } from '../src/server/index'
import { createRequestGuards } from '../src/server/request-handler'
import type { StandardSchemaV1 } from '../src/server/standard-schema'

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function makeTempApp(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  symlinkSync(join(import.meta.dir, '../../plugin-openapi'), join(dir, 'node_modules/@prunellejs/openapi'), 'dir')
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), body)
  }
  return dir
}

function makeSchema<T>(
  validate: (v: unknown) => { value: T } | { issues: { message: string, path?: string[] }[] },
  jsonSchema?: Record<string, unknown>,
  vendor = 'test',
): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor,
      validate,
      ...(jsonSchema === undefined ? {} : { jsonSchema: { input: () => jsonSchema, output: () => jsonSchema } }),
    },
  }
}

const SHARED_SCHEMAS = `
export const make = <T>(
  validate: (v: unknown) => { value: T } | { issues: { message: string, path?: string[] }[] },
  json?: Record<string, unknown>,
  vendor = 'test',
) => ({
  '~standard': {
    version: 1 as const,
    vendor,
    validate,
    ...(json === undefined ? {} : { jsonSchema: { input: () => json, output: () => json } }),
  },
})

export const querySchema = make<{ q: string, limit: number }>(
  (raw) => {
    const v = (raw ?? {}) as { q?: unknown, limit?: unknown }
    if (typeof v.q !== 'string' || v.q === '')
      return { issues: [{ message: 'Query q is required', path: ['q'] }] }
    return { value: { q: v.q, limit: Number(v.limit ?? 10) } }
  },
  { type: 'object', required: ['q'], properties: { q: { type: 'string' }, limit: { type: 'integer' } } },
)

export const createSchema = make<{ title: string, tags?: string[] }>(
  (raw) => {
    const v = (raw ?? {}) as { title?: unknown, tags?: unknown }
    if (typeof v.title !== 'string' || v.title.trim() === '')
      return { issues: [{ message: 'Title is required', path: ['title'] }] }
    return { value: { title: v.title, ...(Array.isArray(v.tags) ? { tags: v.tags.map(String) } : {}) } }
  },
  { type: 'object', required: ['title'], properties: { title: { type: 'string', minLength: 1 }, tags: { type: 'array', items: { type: 'string' } } } },
)

export const itemResponse = make<{ id: string, title: string }>(
  v => ({ value: v as { id: string, title: string } }),
  { type: 'object', required: ['id', 'title'], properties: { id: { type: 'string' }, title: { type: 'string' } } },
)

export const listResponse = make<{ items: string[] }>(
  v => ({ value: v as { items: string[] } }),
  { type: 'object', required: ['items'], properties: { items: { type: 'array', items: { type: 'string' } } } },
)

export const notFoundResponse = make<{ error: string }>(
  v => ({ value: v as { error: string } }),
  { type: 'object', required: ['error'], properties: { error: { type: 'string' } } },
)

export const opaqueSchema = make<{ raw: string }>(
  v => ({ value: v as { raw: string } }),
  undefined,
  'opaque-lib',
)
`

describe('Unified Route Contract on file API routes and api.route() (#434, #583)', () => {
  it('validates per-method schemas, supports form bodies, and enforces per-method csrf on file routes', async () => {
    const dir = makeTempApp('prunelle-route-contract-file-', {
      'src/schemas.ts': SHARED_SCHEMAS,
      'src/routes/api/items.ts': `
        import { route } from 'prunelle/server'
        import { createSchema, itemResponse, listResponse, querySchema } from '../../schemas'

        export const GET = route({
          schema: querySchema,
          response: listResponse,
          handle(ctx) {
            const q: string = ctx.input.q
            const limit: number = ctx.input.limit
            return ctx.json({ q, limit })
          },
        })

        export const POST = route({
          schema: createSchema,
          response: { 201: itemResponse },
          security: 'bearer',
          handle(ctx) {
            const title: string = ctx.input.title
            return ctx.json({ id: '1', title, tags: ctx.input.tags ?? [] }, { status: 201 })
          },
        })

        export const PUT = route({
          csrf: false,
          schema: createSchema,
          handle(ctx) {
            return ctx.json({ updated: ctx.input.title })
          },
        })
      `,
    })
    await build({ root: dir })
    const app = await createServer({ root: dir })
    try {
      // GET validates query with querySchema
      const badGet = await app.handle(new Request('http://localhost/api/items'))
      expect(badGet.status).toBe(400)
      expect(await badGet.json()).toMatchObject({ ok: false, status: 400, error: 'Validation failed', fieldErrors: { q: 'Query q is required' } })

      const okGet = await app.handle(new Request('http://localhost/api/items?q=books&limit=5'))
      expect(okGet.status).toBe(200)
      expect(await okGet.json()).toEqual({ q: 'books', limit: 5 })

      // POST validates JSON body with createSchema
      const badPost = await app.handle(new Request('http://localhost/api/items', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ title: '' }),
      }))
      expect(badPost.status).toBe(400)
      expect(await badPost.json()).toMatchObject({ ok: false, status: 400, fieldErrors: { title: 'Title is required' } })

      const okPost = await app.handle(new Request('http://localhost/api/items', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Hello' }),
      }))
      expect(okPost.status).toBe(201)
      expect(await okPost.json()).toEqual({ id: '1', title: 'Hello', tags: [] })

      // POST also accepts urlencoded form body
      const formPost = await app.handle(new Request('http://localhost/api/items', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/x-www-form-urlencoded' },
        body: 'title=FromForm&tags[]=a&tags[]=b',
      }))
      expect(formPost.status).toBe(201)
      expect(await formPost.json()).toEqual({ id: '1', title: 'FromForm', tags: ['a', 'b'] })

      // Per-method csrf: PUT has csrf: false, POST keeps csrf: true
      const crossPost = await app.handle(new Request('http://localhost/api/items', {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Blocked' }),
      }))
      expect(crossPost.status).toBe(403)

      const crossPut = await app.handle(new Request('http://localhost/api/items', {
        method: 'PUT',
        headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Allowed' }),
      }))
      expect(crossPut.status).toBe(200)
      expect(await crossPut.json()).toEqual({ updated: 'Allowed' })
    }
    finally {
      await app.dispose?.()
    }
  })

  it('validates JSON body, form body, and GET query on api.route() with narrowed ctx.input (#583)', async () => {
    const dir = makeTempApp('prunelle-route-contract-plugin-', {
      'src/routes/index.tsx': 'export default function Home() { return <main>home</main> }\n',
    })
    await build({ root: dir })

    const postSchema = makeSchema<{ name: string }>(
      (raw) => {
        const v = (raw ?? {}) as { name?: unknown }
        if (typeof v.name !== 'string' || v.name === '')
          return { issues: [{ message: 'Name required', path: ['name'] }] }
        return { value: { name: v.name } }
      },
      { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    )
    const getSchema = makeSchema<{ page: number }>(
      (raw) => {
        const v = (raw ?? {}) as { page?: unknown }
        const n = Number(v.page)
        if (!Number.isInteger(n) || n < 1)
          return { issues: [{ message: 'Positive integer required', path: ['page'] }] }
        return { value: { page: n } }
      },
      { type: 'object', required: ['page'], properties: { page: { type: 'integer', minimum: 1 } } },
    )

    const plugin = definePlugin({
      name: 'typed-api',
      server(api) {
        api.route('POST', '/plug/items', async (ctx) => {
          const name: string = ctx.input.name
          const bodyText = await ctx.request.text()
          return ctx.json({ name, bodyReadable: bodyText.length > 0 })
        }, { schema: postSchema })
        api.route('GET', '/plug/items', (ctx) => {
          const page: number = ctx.input.page
          return ctx.json({ page })
        }, { schema: getSchema })
      },
    })

    const app = await createServer({ root: dir, plugins: [plugin] })
    try {
      const badPost = await app.handle(new Request('http://localhost/plug/items', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }))
      expect(badPost.status).toBe(400)
      expect(await badPost.json()).toMatchObject({ ok: false, status: 400, error: 'Validation failed', fieldErrors: { name: 'Name required' } })

      const okPost = await app.handle(new Request('http://localhost/plug/items', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'alpha' }),
      }))
      expect(okPost.status).toBe(200)
      expect(await okPost.json()).toEqual({ name: 'alpha', bodyReadable: true })

      const formPost = await app.handle(new Request('http://localhost/plug/items', {
        method: 'POST',
        headers: { origin: 'http://localhost', 'content-type': 'application/x-www-form-urlencoded' },
        body: 'name=beta',
      }))
      expect(formPost.status).toBe(200)
      expect(await formPost.json()).toEqual({ name: 'beta', bodyReadable: true })

      const badGet = await app.handle(new Request('http://localhost/plug/items?page=0'))
      expect(badGet.status).toBe(400)
      expect(await badGet.json()).toMatchObject({ ok: false, status: 400, fieldErrors: { page: 'Positive integer required' } })

      const okGet = await app.handle(new Request('http://localhost/plug/items?page=3'))
      expect(okGet.status).toBe(200)
      expect(await okGet.json()).toEqual({ page: 3 })
    }
    finally {
      await app.dispose?.()
    }
  })

  it('rejects invalid route() contract options eagerly', () => {
    expect(() => route({ maxBodySize: 0, handle: ctx => ctx.text('ok') })).toThrow('maxBodySize')
    expect(() => route({ cors: { origins: '*', credentials: true }, handle: ctx => ctx.text('ok') })).toThrow('cors.credentials')
    expect(() => route({ response: {}, handle: ctx => ctx.text('ok') })).toThrow('response map cannot be empty')
    expect(() => route({ response: { 99: makeSchema(v => ({ value: v })) }, handle: ctx => ctx.text('ok') })).toThrow('not an HTTP status code')
    expect(() => route({ security: 'oauth' as 'bearer', handle: ctx => ctx.text('ok') })).toThrow('security "oauth" is unknown')
  })
})

describe('serveBodyCap across routes & checkBodyLimit security fix (#588)', () => {
  it('checkBodyLimit compares against serveBodyCap, never skipping enforcement when serveBodyCap > maxRequestBodySize', async () => {
    const guards = createRequestGuards(256, 8192, res => res)
    const bigReq = new Request('http://localhost/api/default', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'x'.repeat(1000),
    })
    // Even with bodyLimited = true (Bun enforced 8192), a route using default limit (256) MUST still reject 1000 bytes with 413!
    const res = await guards.checkBodyLimit(bigReq, true)
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(413)

    // And holdToGlobalCap MUST NOT return the uncapped request when serveBodyCap > maxRequestBodySize!
    const held = guards.holdToGlobalCap(new Request('http://localhost/404', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'content-length': '1000' },
      body: 'x'.repeat(1000),
    }), true)
    expect(held).toBeInstanceOf(Response)
    expect((held as Response).status).toBe(413)
  })

  it('honors per-route maxBodySize on file and plugin routes under Bun.serve while strictly holding all other routes to maxRequestBodySize', async () => {
    const dir = makeTempApp('prunelle-route-bodycap-', {
      'src/routes/api/big.ts': `
        import { route } from 'prunelle/server'
        export const POST = route({
          maxBodySize: 8192,
          async handle(ctx) {
            return ctx.json({ len: (await ctx.request.text()).length })
          },
        })
      `,
      'src/routes/api/tiny.ts': `
        import { route } from 'prunelle/server'
        export const POST = route({
          maxBodySize: 32,
          async handle(ctx) {
            return ctx.json({ len: (await ctx.request.text()).length })
          },
        })
      `,
      'src/routes/api/default.ts': `
        import type { RequestContext } from 'prunelle/server'
        export async function POST(ctx: RequestContext) {
          return ctx.json({ len: (await ctx.request.text()).length })
        }
      `,
      'src/routes/_middleware.ts': `
        import type { Middleware } from 'prunelle/server'
        const mw: Middleware = async (ctx, next) => (ctx.url.pathname === '/mw-read' && ctx.request.method === 'POST' ? ctx.text('len=' + (await ctx.request.text()).length) : next())
        export default mw
      `,
    })
    await build({ root: dir })

    const plugin = definePlugin({
      name: 'caps-plug',
      server(api) {
        api.route('POST', '/plug/big', async ctx => ctx.json({ len: (await ctx.request.text()).length }), { maxBodySize: 16384 })
        api.route('POST', '/plug/tiny', async ctx => ctx.json({ len: (await ctx.request.text()).length }), { maxBodySize: 32 })
        api.route('POST', '/plug/default', async ctx => ctx.json({ len: (await ctx.request.text()).length }))
      },
    })

    const app = await createServer({ root: dir, maxRequestBodySize: 256, plugins: [plugin] })
    const server = app.serve(0, '127.0.0.1')
    const origin = `http://127.0.0.1:${server.port}`
    const send = (path: string, body: string | ReadableStream<Uint8Array>) => fetch(origin + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'text/plain' },
      body,
      // @ts-expect-error Bun duplex for streamed request bodies
      duplex: 'half',
    })
    const chunkedOf = (size: number) => new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('a'.repeat(Math.floor(size / 2))))
        c.enqueue(new TextEncoder().encode('b'.repeat(size - Math.floor(size / 2))))
        c.close()
      },
    })

    try {
      // Raised caps work past global 256 up to their declared limit
      expect((await send('/api/big', 'a'.repeat(4000))).status).toBe(200)
      expect((await send('/api/big', 'a'.repeat(9000))).status).toBe(413)
      expect((await send('/plug/big', 'a'.repeat(12000))).status).toBe(200)
      expect((await send('/plug/big', 'a'.repeat(20000))).status).toBe(413)

      // Lower caps enforce below global 256
      expect((await send('/api/tiny', 'a'.repeat(20))).status).toBe(200)
      expect((await send('/api/tiny', 'a'.repeat(64))).status).toBe(413)
      expect((await send('/plug/tiny', 'a'.repeat(20))).status).toBe(200)
      expect((await send('/plug/tiny', 'a'.repeat(64))).status).toBe(413)

      // Default routes, plugin routes, and middleware-reading 404 paths STILL strictly enforce global 256 (both Content-Length and chunked!)
      expect((await send('/api/default', 'a'.repeat(1000))).status).toBe(413)
      expect((await send('/api/default', chunkedOf(1000))).status).toBe(413)
      expect((await send('/api/default', 'a'.repeat(100))).status).toBe(200)

      expect((await send('/plug/default', 'a'.repeat(1000))).status).toBe(413)
      expect((await send('/plug/default', chunkedOf(1000))).status).toBe(413)
      expect((await send('/plug/default', 'a'.repeat(100))).status).toBe(200)

      expect((await send('/mw-read', 'a'.repeat(1000))).status).toBe(413)
      expect((await send('/mw-read', chunkedOf(1000))).status).toBe(413)
      expect((await send('/mw-read', 'a'.repeat(100))).status).toBe(200)
    }
    finally {
      server.stop(true)
      await app.dispose?.()
    }
  })
})

describe('Per-route CORS on file routes and api.route() (#589)', () => {
  it('handles preflight, decorates normal and error responses, and leaves sibling routes untouched', async () => {
    const dir = makeTempApp('prunelle-per-route-cors-', {
      'src/schemas.ts': SHARED_SCHEMAS,
      'src/routes/api/public.ts': `
        import { route } from 'prunelle/server'
        import { createSchema } from '../../schemas'

        export const POST = route({
          schema: createSchema,
          cors: {
            origins: ['https://front.example'],
            credentials: true,
            methods: ['POST'],
            allowHeaders: ['authorization', 'content-type'],
            exposeHeaders: ['x-custom'],
          },
          handle(ctx) {
            if (ctx.input.title === 'boom')
              throw new Error('boom')
            return ctx.json({ title: ctx.input.title }, { headers: { 'x-custom': '1' } })
          },
        })
      `,
      'src/routes/api/private.ts': `
        import type { RequestContext } from 'prunelle/server'
        export function POST(ctx: RequestContext) { return ctx.json({ ok: true }) }
      `,
    })
    await build({ root: dir })

    const plugin = definePlugin({
      name: 'cors-plugin-routes',
      server(api) {
        api.route('POST', '/plug/open', ctx => ctx.json({ input: ctx.input }), {
          schema: makeSchema<{ name: string }>(v => {
            const obj = (v ?? {}) as { name?: unknown }
            return typeof obj.name === 'string' && obj.name !== '' ? { value: { name: obj.name } } : { issues: [{ message: 'Required', path: ['name'] }] }
          }),
          cors: {
            origins: ['https://front.example'],
            methods: ['POST'],
            allowHeaders: ['x-token', 'content-type'],
          },
        })
        api.route('GET', '/plug/star', ctx => ctx.json({ public: true }), {
          cors: { origins: '*' },
        })
        api.route('GET', '/plug/closed', ctx => ctx.json({ secret: true }))
      },
    })

    const app = await createServer({ root: dir, plugins: [plugin] })
    const front = { origin: 'https://front.example', 'sec-fetch-site': 'cross-site' }
    const evil = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }

    try {
      // File route: automatic 204 preflight without OPTIONS export
      const preFile = await app.handle(new Request('http://localhost/api/public', {
        method: 'OPTIONS',
        headers: { origin: 'https://front.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
      }))
      expect(preFile.status).toBe(204)
      expect(preFile.headers.get('access-control-allow-origin')).toBe('https://front.example')
      expect(preFile.headers.get('access-control-allow-credentials')).toBe('true')
      expect(preFile.headers.get('access-control-allow-methods')).toBe('POST')
      expect(preFile.headers.get('access-control-allow-headers')).toBe('authorization, content-type')

      // File route: disallowed origin preflight is NOT answered 204 with CORS
      const preEvil = await app.handle(new Request('http://localhost/api/public', {
        method: 'OPTIONS',
        headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
      }))
      expect(preEvil.status).not.toBe(204)
      expect(preEvil.headers.get('access-control-allow-origin')).toBeNull()

      // File route: POST from allowed origin passes CSRF + gets CORS headers
      const okFile = await app.handle(new Request('http://localhost/api/public', {
        method: 'POST',
        headers: { ...front, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'hi' }),
      }))
      expect(okFile.status).toBe(200)
      expect(okFile.headers.get('access-control-allow-origin')).toBe('https://front.example')
      expect(okFile.headers.get('access-control-allow-credentials')).toBe('true')
      expect(okFile.headers.get('access-control-expose-headers')).toBe('x-custom')
      expect(okFile.headers.get('vary')).toContain('Origin')

      // File route: validation error (400) and thrown error (500) ALSO carry CORS headers
      const err400 = await app.handle(new Request('http://localhost/api/public', {
        method: 'POST',
        headers: { ...front, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '' }),
      }))
      expect(err400.status).toBe(400)
      expect(err400.headers.get('access-control-allow-origin')).toBe('https://front.example')

      const err500 = await app.handle(new Request('http://localhost/api/public', {
        method: 'POST',
        headers: { ...front, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ title: 'boom' }),
      }))
      expect(err500.status).toBe(500)
      expect(err500.headers.get('access-control-allow-origin')).toBe('https://front.example')

      // Sibling file route /api/private is completely untouched
      const privPre = await app.handle(new Request('http://localhost/api/private', {
        method: 'OPTIONS',
        headers: { origin: 'https://front.example', 'access-control-request-method': 'POST' },
      }))
      expect(privPre.status).not.toBe(204)
      expect(privPre.headers.get('access-control-allow-origin')).toBeNull()
      const privPost = await app.handle(new Request('http://localhost/api/private', {
        method: 'POST',
        headers: front,
      }))
      expect(privPost.status).toBe(403)
      expect(privPost.headers.get('access-control-allow-origin')).toBeNull()

      // Plugin route: automatic 204 preflight, 200 & 400 decorated
      const prePlug = await app.handle(new Request('http://localhost/plug/open', {
        method: 'OPTIONS',
        headers: { origin: 'https://front.example', 'access-control-request-method': 'POST' },
      }))
      expect(prePlug.status).toBe(204)
      expect(prePlug.headers.get('access-control-allow-origin')).toBe('https://front.example')
      expect(prePlug.headers.get('access-control-allow-methods')).toBe('POST')
      expect(prePlug.headers.get('access-control-allow-headers')).toBe('x-token, content-type')

      const plug400 = await app.handle(new Request('http://localhost/plug/open', {
        method: 'POST',
        headers: { ...front, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }))
      expect(plug400.status).toBe(400)
      expect(plug400.headers.get('access-control-allow-origin')).toBe('https://front.example')

      const plugStar = await app.handle(new Request('http://localhost/plug/star', { headers: evil }))
      expect(plugStar.status).toBe(200)
      expect(plugStar.headers.get('access-control-allow-origin')).toBe('*')

      // Sibling plugin route /plug/closed is untouched (no CORS origin, no Vary: Origin)
      const plugClosed = await app.handle(new Request('http://localhost/plug/closed', { headers: front }))
      expect(plugClosed.status).toBe(200)
      expect(plugClosed.headers.get('access-control-allow-origin')).toBeNull()
      expect(plugClosed.headers.get('vary') ?? '').not.toContain('Origin')
    }
    finally {
      await app.dispose?.()
    }
  })

  it('refuses origins: "*" with credentials: true on api.route()', async () => {
    const dir = makeTempApp('prunelle-per-route-cors-bad-', {
      'src/routes/index.tsx': 'export default function Home() { return <main>ok</main> }\n',
    })
    await build({ root: dir })
    const bad = definePlugin({
      name: 'bad-cors',
      server(api) {
        api.route('GET', '/bad', ctx => ctx.text('nope'), { cors: { origins: '*', credentials: true } })
      },
    })
    await expect(createServer({ root: dir, plugins: [bad] })).rejects.toThrow('cors.credentials')
  })
})

describe('@prunellejs/openapi rework: per-method schemas, responses, security, param matchers, nested $defs, plugin routes & prunelle check (#434, #583)', () => {
  it('emits per-method input/response schemas, securitySchemes, typed path params, action response/security, and plugin routes', async () => {
    const dir = makeTempApp('prunelle-openapi-v2-', {
      'src/schemas.ts': SHARED_SCHEMAS,
      'src/actions/items.ts': `
        import { action } from 'prunelle/server'
        import { createSchema, itemResponse } from '../schemas'
        export const createItem = action(createSchema, input => ({ id: '1', title: input.title }), {
          response: itemResponse,
          security: 'cookie',
        })
      `,
      'src/routes/index.tsx': `
        import { createItem } from '../actions/items'
        export default function Home() { return <form action={createItem} method="post"><input name="title" /></form> }
      `,
      'src/routes/api/items/[id=integer].ts': `
        import { route } from 'prunelle/server'
        import { createSchema, itemResponse, notFoundResponse, querySchema } from '../../../schemas'

        export const GET = route({
          schema: querySchema,
          response: { 200: itemResponse, 404: notFoundResponse },
          security: 'none',
          handle(ctx) { return ctx.json({ id: ctx.params.id, title: ctx.input.q }) },
        })

        export const PUT = route({
          schema: createSchema,
          response: { 200: itemResponse },
          security: 'bearer',
          handle(ctx) { return ctx.json({ id: ctx.params.id, title: ctx.input.title }) },
        })
      `,
      'src/routes/api/users/[uid=uuid].ts': `
        import { route } from 'prunelle/server'
        import { itemResponse } from '../../../schemas'
        export const GET = route({
          response: itemResponse,
          security: { type: 'apiKey', name: 'x-service-key', in: 'header' },
          handle(ctx) { return ctx.json({ id: ctx.params.uid, title: 'u' }) },
        })
      `,
    })
    await build({ root: dir })

    const extPlugin = definePlugin({
      name: 'ext-api',
      server(api) {
        api.route('POST', '/api/ext/:num=integer', ctx => ctx.json({ id: ctx.params.num, title: ctx.input.name }), {
          schema: makeSchema<{ name: string }>(v => ({ value: v as { name: string } }), { type: 'object', required: ['name'], properties: { name: { type: 'string' } } }),
          response: { 201: makeSchema(v => ({ value: v }), { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }) },
          security: 'apiKey',
          rateLimit: { max: 10, windowMs: 60_000 },
        })
      },
    })

    const app = await createServer({ root: dir, plugins: [openapi({ production: true, title: 'V2' }), extPlugin] })
    try {
      const res = await app.handle(new Request('http://localhost/openapi.json'))
      expect(res.status).toBe(200)
      const doc = await res.json() as {
        paths: Record<string, Record<string, Record<string, unknown>>>
        components: { schemas: Record<string, unknown>, securitySchemes?: Record<string, unknown> }
      }

      // OpenAPI does not list its own /openapi.json route
      expect(doc.paths['/openapi.json']).toBeUndefined()

      // Per-method file route with integer path param
      const itemPath = doc.paths['/api/items/{id}']!
      expect(itemPath).toBeDefined()
      const getOp = itemPath.get!
      const putOp = itemPath.put!
      // GET has integer path param + query params from querySchema, NOT createSchema!
      expect(getOp.parameters).toEqual([
        { name: 'id', in: 'path', required: true, schema: { type: 'integer' } },
        { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'limit', in: 'query', required: false, schema: { type: 'integer' } },
      ])
      expect(getOp.requestBody).toBeUndefined()
      expect(getOp.security).toEqual([])
      expect(Object.keys(getOp.responses as object).sort()).toEqual(['200', '400', '404'])
      expect((getOp.responses as Record<string, unknown>).default).toBeUndefined()

      // PUT has integer path param + createSchema body + bearer security
      expect(putOp.parameters).toEqual([{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }])
      expect(putOp.requestBody).toBeDefined()
      expect(putOp.security).toEqual([{ bearerAuth: [] }])
      expect(Object.keys(putOp.responses as object).sort()).toEqual(['200', '400'])

      // UUID path param + custom apiKey header
      const userPath = doc.paths['/api/users/{uid}']!
      expect(userPath.get!.parameters).toEqual([{ name: 'uid', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }])
      expect(userPath.get!.security).toEqual([{ 'apiKey_x-service-key': [] }])

      // Plugin route registered AFTER openapi() is included via live api.surface()
      const extPath = doc.paths['/api/ext/{num}']!
      expect(extPath).toBeDefined()
      expect(extPath.post!.parameters).toEqual([{ name: 'num', in: 'path', required: true, schema: { type: 'integer' } }])
      expect(extPath.post!.security).toEqual([{ apiKeyAuth: [] }])
      expect(Object.keys(extPath.post!.responses as object).sort()).toEqual(['201', '400', '429'])

      // Action has typed output schema & cookie security
      const actUrl = Object.keys(doc.paths).find(p => String(doc.paths[p]!.post?.operationId).startsWith('createItem_'))!
      const actOp = doc.paths[actUrl]!.post!
      expect(actOp.security).toEqual([{ cookieAuth: [] }])
      const act200 = (actOp.responses as Record<string, { content: { 'application/json': { schema: { properties: { data: unknown } } } } }>)[200]!
      expect(act200.content['application/json'].schema.properties.data).toEqual({ $ref: `#/components/schemas/${actOp.operationId}Output` })
      expect(doc.components.schemas[`${actOp.operationId}Output`]).toEqual({
        type: 'object',
        required: ['id', 'title'],
        properties: { id: { type: 'string' }, title: { type: 'string' } },
      })

      // Security schemes registered cleanly in components.securitySchemes
      expect(doc.components.securitySchemes).toMatchObject({
        bearerAuth: { type: 'http', scheme: 'bearer' },
        cookieAuth: { type: 'apiKey', in: 'cookie', name: 'session' },
        apiKeyAuth: { type: 'apiKey', in: 'header', name: 'x-api-key' },
      })
    }
    finally {
      await app.dispose?.()
    }
  })

  it('hoists nested $defs inside $defs and properties, rewrites nested JSON Pointer $refs, and preserves literal "definitions" properties', () => {
    const nested = {
      type: 'object',
      properties: {
        outer: { $ref: '#/$defs/Outer' },
        user: {
          type: 'object',
          $defs: {
            Role: { type: 'string', enum: ['admin', 'member'] },
          },
          properties: {
            role: { $ref: '#/properties/user/$defs/Role' },
          },
        },
        // A real domain property literally named "definitions" must NOT be stripped!
        definitions: { type: 'array', items: { type: 'string' } },
      },
      $defs: {
        Outer: {
          type: 'object',
          $defs: {
            Inner: {
              type: 'object',
              properties: { code: { type: 'integer' } },
            },
          },
          properties: {
            inner: { $ref: '#/$defs/Outer/$defs/Inner' },
            innerCode: { $ref: '#/$defs/Outer/$defs/Inner/properties/code' },
          },
        },
      },
    }

    const doc = openApiDocument({
      actions: [{ name: 'deep', url: '/_pru/action/deep-1234', input: { kind: 'json', schema: nested }, rateLimited: false }],
      routes: [],
    }) as { components: { schemas: Record<string, Record<string, unknown>> } }

    const serialized = JSON.stringify(doc)
    expect(serialized).not.toContain('#/$defs')
    expect(serialized).not.toContain('$defs')

    const root = doc.components.schemas.deep_1234Input as { properties: Record<string, Record<string, unknown>> }
    // Literal "definitions" property preserved!
    expect(root.properties.definitions).toEqual({ type: 'array', items: { type: 'string' } })

    // Nested $defs/Outer/$defs/Inner hoisted and rewritten
    const outer = doc.components.schemas['deep_1234Input.Outer'] as { properties: Record<string, unknown> }
    expect(outer).toBeDefined()
    expect(outer.properties.inner).toEqual({ $ref: '#/components/schemas/deep_1234Input.Outer.Inner' })
    expect(outer.properties.innerCode).toEqual({ $ref: '#/components/schemas/deep_1234Input.Outer.Inner/properties/code' })
    expect(doc.components.schemas['deep_1234Input.Outer.Inner']).toEqual({ type: 'object', properties: { code: { type: 'integer' } } })

    // Property-scoped $defs/Role hoisted and rewritten
    const userRoleRef = (root.properties.user!.properties as Record<string, { $ref: string }>).role!.$ref
    expect(userRoleRef.startsWith('#/components/schemas/')).toBe(true)
    const roleKey = userRoleRef.slice('#/components/schemas/'.length)
    expect(doc.components.schemas[roleKey]).toEqual({ type: 'string', enum: ['admin', 'member'] })
  })

  it('wires undescribed() warnings into prunelle check via openapi plugin check(ctx)', async () => {
    const dir = makeTempApp('prunelle-openapi-check-', {
      'prunelle.config.ts': `
        import { openapi } from '@prunellejs/openapi'
        import { defineConfig } from 'prunelle/config'
        export default defineConfig({ plugins: [openapi({ title: 'Checked API' })] })
      `,
      'src/schemas.ts': SHARED_SCHEMAS,
      'src/actions/opaque.ts': `
        import { action } from 'prunelle/server'
        import { opaqueSchema } from '../schemas'
        export const saveOpaque = action(opaqueSchema, () => ({ ok: true }))
      `,
      'src/routes/index.tsx': `
        import { saveOpaque } from '../actions/opaque'
        export default function Home() { return <main><form action={saveOpaque} method="post"><button>Go</button></form></main> }
      `,
      'src/routes/api/opaque.ts': `
        import { route } from 'prunelle/server'
        import { opaqueSchema } from '../../schemas'
        export const POST = route({ schema: opaqueSchema, handle: ctx => ctx.json({ ok: true }) })
      `,
    })

    const result = await checkProject(dir, { skipTypecheck: true })
    const openapiWarnings = result.warnings.filter(w => w.includes('[openapi/undescribed]'))
    expect(openapiWarnings.length).toBe(2)
    expect(openapiWarnings.some(w => w.includes('saveOpaque'))).toBe(true)
    expect(openapiWarnings.some(w => w.includes('/api/opaque'))).toBe(true)

    // Silencing via compliance.ignore drops [openapi/undescribed]
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { openapi } from '@prunellejs/openapi'
      import { defineConfig } from 'prunelle/config'
      export default defineConfig({ compliance: { ignore: ['openapi/undescribed'] }, plugins: [openapi({ title: 'Checked API' })] })
    `)
    const silenced = await checkProject(dir, { skipTypecheck: true })
    expect(silenced.warnings.filter(w => w.includes('[openapi/undescribed]'))).toHaveLength(0)
  })

  it('emits typed optional path params (/api/:page=integer?/list) as two paths', () => {
    const doc = openApiDocument({
      actions: [],
      routes: [{ path: '/api/:page=integer?/list', methods: ['GET'], input: { kind: 'none' } }],
    }) as { paths: Record<string, Record<string, { parameters: unknown[] }>> }
    expect(Object.keys(doc.paths).sort()).toEqual(['/api/list', '/api/{page}/list'])
    expect(doc.paths['/api/list']!.get!.parameters).toEqual([])
    expect(doc.paths['/api/{page}/list']!.get!.parameters).toEqual([{ name: 'page', in: 'path', required: true, schema: { type: 'integer' } }])
  })
})
