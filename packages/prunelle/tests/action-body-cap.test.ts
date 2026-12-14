import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { action, createServer, definePlugin } from '../src/server/index'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs)
    rmSync(dir, { recursive: true, force: true })
})

const SCHEMA = `{ '~standard': { version: 1 as const, vendor: 'test', validate(v: unknown) { return { value: v as { msg: string } } } } }`

async function startApp() {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-action-cap-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'src/routes/api'), { recursive: true })
  mkdirSync(join(dir, 'src/actions'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/api/upload.ts'), `
    import type { RequestContext } from 'prunelle/server'
    export async function POST(ctx: RequestContext) {
      return ctx.json({ len: (await ctx.request.text()).length })
    }
  `)
  writeFileSync(join(dir, 'src/actions/caps.ts'), `
    import { action } from 'prunelle/server'
    const schema = ${SCHEMA}
    export const plain = action(schema, input => ({ len: input.msg.length }))
    export const big = action(schema, input => ({ len: input.msg.length }), { maxBodySize: 4096 })
    export const huge = action(schema, input => ({ len: input.msg.length }), { maxBodySize: 100000 })
    export const small = action(schema, input => ({ len: input.msg.length }), { maxBodySize: 50 })
  `)
  writeFileSync(join(dir, 'src/routes/_middleware.ts'), `
    import type { Middleware } from 'prunelle/server'
    const read: Middleware = async (ctx, next) => (ctx.request.method === 'POST' && ctx.url.pathname.startsWith('/readbody') ? ctx.text('mw read ' + (await ctx.request.text()).length) : next())
    export default read
  `)
  writeFileSync(join(dir, 'src/routes/index.tsx'), `
    import { big, plain, small } from '../actions/caps'
    export default function Home() {
      return <div><form action={big} method="post"><input name="msg" /></form><form action={plain} method="post"><input name="msg" /></form><form action={small} method="post"><input name="msg" /></form></div>
    }
  `)
  const manifest = await build({ root: dir })
  const urlOf = (name: string): string => manifest.actions.find(a => a.exportName === name)!.url
  const app = await createServer({ root: dir, maxRequestBodySize: 256 })
  const server = app.serve(0, '127.0.0.1')
  const origin = `http://127.0.0.1:${server.port}`
  const call = (path: string, body: string | ReadableStream<Uint8Array>, json = true) => fetch(origin + path, {
    method: 'POST',
    headers: { origin, 'content-type': json ? 'application/json' : 'text/plain' },
    body,
    // @ts-expect-error Bun needs duplex for a streamed request body
    duplex: 'half',
  })
  return { call, urlOf, stop: () => server.stop(true) }
}

const json = (size: number): string => JSON.stringify({ msg: 'a'.repeat(size) })

describe('an action sets its own body cap (#480)', () => {
  it('raises one action past the global cap through a started server and keeps every other route at the global cap', async () => {
    const { call, urlOf, stop } = await startApp()
    try {
      const big = await call(urlOf('big'), json(2000))
      expect(big.status).toBe(200)
      expect(await big.json()).toEqual({ ok: true, data: { len: 2000 } })

      expect((await call(urlOf('big'), json(5000))).status).toBe(413)
      const chunked = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(json(3000)))
          controller.enqueue(new TextEncoder().encode(' '.repeat(3000)))
          controller.close()
        },
      })
      expect((await call(urlOf('big'), chunked)).status).toBe(413)

      expect((await call('/api/upload', 'a'.repeat(1000), false)).status).toBe(413)
      expect((await call(urlOf('plain'), json(1000))).status).toBe(413)
      expect((await call(urlOf('plain'), json(100))).status).toBe(200)
      expect((await call('/api/upload', 'a'.repeat(200), false)).status).toBe(200)
    }
    finally {
      stop()
    }
  })

  it('keeps the global cap on a request no action targets, before a middleware reads it (#550)', async () => {
    const { call, urlOf, stop } = await startApp()
    try {
      expect((await call('/readbody', 'a'.repeat(5000), false)).status).toBe(413)
      expect((await call('/', 'a'.repeat(5000), false)).status).toBe(413)
      expect((await call('/readbody', 'a'.repeat(100), false)).status).toBe(200)
      expect((await call(urlOf('huge'), json(5000))).status).toBe(200)
    }
    finally {
      stop()
    }
  })

  it('lowers one action under the global cap', async () => {
    const { call, urlOf, stop } = await startApp()
    try {
      expect((await call(urlOf('small'), json(10))).status).toBe(200)
      expect((await call(urlOf('small'), json(150))).status).toBe(413)
    }
    finally {
      stop()
    }
  })

  it('refuses a cap that is not a positive whole number of bytes', () => {
    expect(() => action(() => 1, { maxBodySize: 0 })).toThrow('prunelle: an action\'s maxBodySize')
    expect(() => action(() => 1, { maxBodySize: 1.5 })).toThrow('maxBodySize')
  })
})

describe('a request no action receives is held to the global cap whoever raised Bun\'s limit (#549, #550)', () => {
  async function handleApp(withHuge: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-action-cap-handle-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/actions'), { recursive: true })
    writeFileSync(join(dir, 'src/actions/caps.ts'), `
      import { action } from 'prunelle/server'
      const schema = ${SCHEMA}
      export const plain = action(schema, input => ({ len: input.msg.length }))
      ${withHuge ? 'export const huge = action(schema, input => ({ len: input.msg.length }), { maxBodySize: 100000 })' : ''}
    `)
    writeFileSync(join(dir, 'src/routes/_middleware.ts'), `
      import type { Middleware } from 'prunelle/server'
      const read: Middleware = async (ctx, next) => (ctx.request.method !== 'GET' ? ctx.text('mw read ' + (await ctx.request.text()).length) : next())
      export default read
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { plain } from '../actions/caps'
      export default function Home() {
        return <form action={plain} method="post"><input name="msg" /></form>
      }
    `)
    const manifest = await build({ root: dir })
    // Reads a PUT's body on every path, action URLs included, and leaves any other method's body alone.
    const reader = definePlugin({
      name: 'put-reader',
      server(api) {
        api.use(async (ctx, next) => (ctx.request.method === 'PUT' ? ctx.text(`read ${(await ctx.request.text()).length}`) : next()))
      },
    })
    const app = await createServer({ root: dir, maxRequestBodySize: 256, plugins: [reader] })
    const origin = 'http://localhost'
    const send = (method: string, path: string, size: number, withLength = false) => app.handle(new Request(origin + path, {
      method,
      headers: { origin, 'content-type': 'text/plain', ...(withLength ? { 'content-length': String(size) } : {}) },
      body: 'a'.repeat(size),
    }))
    const urlOf = (name: string): string => manifest.actions.find(a => a.exportName === name)!.url
    return { send, urlOf }
  }

  it('holds a PUT or DELETE on an action URL to the global cap, not the cap the action raised', async () => {
    const { send, urlOf } = await handleApp(true)
    expect((await send('PUT', urlOf('huge'), 5000)).status).toBe(413)
    expect((await send('PUT', urlOf('plain'), 5000)).status).toBe(413)
    expect(await (await send('PUT', urlOf('huge'), 100)).text()).toBe('read 100')
    expect((await send('DELETE', urlOf('huge'), 5000, true)).status).toBe(413)
    expect((await send('DELETE', urlOf('huge'), 5000)).status).toBe(405)
  })

  it('holds a 404 and a page-route request to the global cap when no action raised it, as prunelle dev runs the app', async () => {
    const { send } = await handleApp(false)
    expect((await send('POST', '/nowhere', 5000)).status).toBe(413)
    expect((await send('PUT', '/', 5000)).status).toBe(413)
    expect((await send('POST', '/', 5000)).status).toBe(413)
    expect((await send('POST', '/', 100)).status).toBe(200)
    expect((await send('PATCH', '/nowhere', 5000, true)).status).toBe(413)
  })
})
