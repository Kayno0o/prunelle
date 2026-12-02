import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const SCHEMA = `
export const item = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value: unknown) => {
      const v = (value ?? {}) as { name?: unknown, count?: unknown }
      if (typeof v.name !== 'string' || v.name === '')
        return { issues: [{ message: 'Required', path: ['name'] }] }
      return { value: { name: v.name, count: Number(v.count ?? 1) } }
    },
  },
}
`

async function app() {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-route-input-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'))
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  const files: Record<string, string> = {
    'src/schema.ts': SCHEMA,
    'src/routes/api/items.ts': `import type { RequestContext } from 'prunelle/server'\nimport { item } from '../../schema'\nexport const schema = item\nexport function GET(ctx: RequestContext) { return ctx.json({ input: ctx.input }) }\nexport async function POST(ctx: RequestContext) { return ctx.json({ input: ctx.input, body: await ctx.request.json() }) }\n`,
    'src/routes/api/plain.ts': `import type { RequestContext } from 'prunelle/server'\nexport function POST(ctx: RequestContext) { return ctx.json({ input: ctx.input ?? null }) }\n`,
  }
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), body)
  }
  await build({ root: dir })
  return createServer({ root: dir })
}

const post = (path: string, body: string, type = 'application/json'): Request =>
  new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': type, 'origin': 'http://localhost' }, body })

describe('an API route that exports a schema has its input validated before the handler (#355)', () => {
  it('answers 400 with the fieldErrors envelope for a JSON body that fails', async () => {
    const server = await app()
    const res = await server.handle(post('/api/items', '{"count":2}'))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ ok: false, status: 400, error: 'Validation failed', fieldErrors: { name: 'Required' } })
  })

  it('hands the parsed value to the handler as ctx.input and leaves the body readable', async () => {
    const server = await app()
    const res = await server.handle(post('/api/items', '{"name":"a","count":"3"}'))
    expect(await res.json()).toEqual({ input: { name: 'a', count: 3 }, body: { name: 'a', count: '3' } })
  })

  it('validates the query of a GET', async () => {
    const server = await app()
    expect((await server.handle(new Request('http://localhost/api/items'))).status).toBe(400)
    const ok = await server.handle(new Request('http://localhost/api/items?name=x&count=5'))
    expect(await ok.json()).toEqual({ input: { name: 'x', count: 5 } })
  })

  it('refuses a body that is not JSON', async () => {
    const server = await app()
    const bad = await server.handle(post('/api/items', '{nope'))
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: 'Invalid request body' })
    const form = await server.handle(post('/api/items', 'name=a', 'application/x-www-form-urlencoded'))
    expect(await form.json()).toMatchObject({ error: 'Expected a JSON body' })
  })

  it('leaves a route with no schema alone', async () => {
    const server = await app()
    const res = await server.handle(post('/api/plain', 'whatever', 'text/plain'))
    expect(await res.json()).toEqual({ input: null })
  })
})
