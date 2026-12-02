import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openapi, openApiDocument } from '@prunellejs/openapi'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const SCHEMAS = `
const make = (vendor: string, json: Record<string, unknown> | undefined) => ({
  '~standard': {
    version: 1,
    vendor,
    validate: (value: unknown) => ({ value }),
    ...(json === undefined ? {} : { jsonSchema: { input: () => json } }),
  },
})
export const note = make('test', {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: { title: { type: 'string', minLength: 1 }, tag: { $ref: '#/$defs/tag' } },
  required: ['title'],
  $defs: { tag: { type: 'string', enum: ['a', 'b'] } },
})
export const query = make('test', { type: 'object', properties: { q: { type: 'string' }, page: { type: 'integer' } }, required: ['q'] })
export const opaque = make('opaque-lib', undefined)
`

let appDir: string | undefined
async function builtApp(): Promise<string> {
  if (appDir !== undefined)
    return appDir
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-openapi-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'))
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  const files: Record<string, string> = {
    'src/schemas.ts': SCHEMAS,
    'src/actions/notes.ts': `import { action } from 'prunelle/server'\nimport { note, opaque } from '../schemas'\nexport const addNote = action(note, input => ({ saved: input }), { rateLimit: { max: 5, windowMs: 60_000 } })\nexport const pingAction = action(() => ({ pong: true }))\nexport const hiddenInput = action(opaque, () => ({ ok: true }))\n`,
    'src/routes/index.tsx': `import { addNote, hiddenInput, pingAction } from '../actions/notes'\nexport default function Home() { return <div><form method="post" action={addNote}><input name="title" /></form><form method="post" action={pingAction}></form><form method="post" action={hiddenInput}></form></div> }\n`,
    'src/routes/api/search.ts': `import type { RequestContext } from 'prunelle/server'\nimport { query } from '../../schemas'\nexport const schema = query\nexport function GET(ctx: RequestContext) { return ctx.json([]) }\n`,
    'src/routes/api/items/[id].ts': `import type { RequestContext } from 'prunelle/server'\nimport { note } from '../../../schemas'\nexport const schema = note\nexport function PUT(ctx: RequestContext) { return ctx.json({}) }\nexport function GET(ctx: RequestContext) { return ctx.json({}) }\n`,
  }
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), body)
  }
  await build({ root: dir })
  appDir = dir
  return dir
}

interface Doc { openapi: string, info: Record<string, string>, paths: Record<string, Record<string, Record<string, unknown>>>, components: { schemas: Record<string, Record<string, unknown>> } }

async function documentOf(plugin: ReturnType<typeof openapi>, path = '/openapi.json'): Promise<Doc> {
  const app = await createServer({ root: await builtApp(), plugins: [plugin] })
  const res = await app.handle(new Request(`http://localhost${path}`))
  expect(res.status).toBe(200)
  return await res.json() as Doc
}

describe('@prunellejs/openapi describes the actions and API routes of an app (#355)', () => {
  it('lists each action as a POST with its input schema, the result envelope and its 429 when it limits calls', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const doc = await documentOf(openapi({ title: 'Notes', version: '2.0.0' }))
      expect(doc.openapi).toBe('3.1.0')
      expect(doc.info).toEqual({ title: 'Notes', version: '2.0.0' })
      const url = Object.keys(doc.paths).find(p => doc.paths[p]!.post?.operationId === 'addNote')!
      const op = doc.paths[url]!.post!
      expect(op.requestBody).toEqual({ required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/addNoteInput' } } } })
      expect(Object.keys(op.responses as object).sort()).toEqual(['200', '400', '429'])
      expect(doc.components.schemas.addNoteInput).toEqual({
        type: 'object',
        properties: { title: { type: 'string', minLength: 1 }, tag: { $ref: '#/components/schemas/addNoteInput.tag' } },
        required: ['title'],
      })
      expect(doc.components.schemas['addNoteInput.tag']).toEqual({ type: 'string', enum: ['a', 'b'] })
      const ping = Object.values(doc.paths).find(p => p.post?.operationId === 'pingAction')!.post!
      expect(ping.requestBody).toBeUndefined()
      expect(Object.keys(ping.responses as object).sort()).toEqual(['200', '400'])
    }
    finally {
      warn.mockRestore()
    }
  })

  it('lists an API route with a schema: its path parameters, its body for PUT and its query for GET', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const doc = await documentOf(openapi())
      const item = doc.paths['/api/items/{id}']!
      expect(item.put!.parameters).toEqual([{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }])
      expect(item.put!.requestBody).toBeDefined()
      expect(item.get!.requestBody).toBeUndefined()
      expect((item.get!.parameters as { name: string }[]).map(p => p.name)).toEqual(['id', 'title', 'tag'])
      expect(doc.paths['/api/search']!.get!.parameters).toEqual([
        { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
        { name: 'page', in: 'query', required: false, schema: { type: 'integer' } },
      ])
      expect(Object.keys(doc.paths).some(p => p === '/')).toBe(false)
    }
    finally {
      warn.mockRestore()
    }
  })

  it('lists an action whose schema has no JSON Schema without its input and says so at start', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const doc = await documentOf(openapi())
      const op = Object.values(doc.paths).find(p => p.post?.operationId === 'hiddenInput')!.post!
      expect(op.requestBody).toBeUndefined()
      expect(String(op.description)).toContain('no JSON Schema output')
      const messages = warn.mock.calls.map(c => String(c[0]))
      expect(messages).toHaveLength(1)
      expect(messages[0]).toContain('action "hiddenInput" without its input: its "opaque-lib" schema has no JSON Schema output')
    }
    finally {
      warn.mockRestore()
    }
  })

  it('keeps to a path prefix', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const doc = await documentOf(openapi({ prefix: '/api' }))
      expect(Object.keys(doc.paths).sort()).toEqual(['/api/items/{id}', '/api/search'])
      expect(warn).not.toHaveBeenCalled()
    }
    finally {
      warn.mockRestore()
    }
  })

  it('serves nothing in production with devOnly, and at a custom path otherwise', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const gone = await createServer({ root: await builtApp(), plugins: [openapi({ devOnly: true })] })
      expect((await gone.handle(new Request('http://localhost/openapi.json'))).status).toBe(404)
      const doc = await documentOf(openapi({ path: '/docs/api.json' }), '/docs/api.json')
      expect(doc.openapi).toBe('3.1.0')
    }
    finally {
      warn.mockRestore()
    }
  })

  it('treats the prefix / as the whole app and points a recursive schema at its own component', () => {
    const tree = { type: 'object', properties: { child: { $ref: '#' } } }
    const doc = openApiDocument({ actions: [{ name: 'tree', url: '/_pru/tree', input: { kind: 'json', schema: tree }, rateLimited: false }], routes: [] }, { prefix: '/' }) as unknown as Doc
    expect(Object.keys(doc.paths)).toEqual(['/_pru/tree'])
    expect(doc.components.schemas.treeInput).toEqual({ type: 'object', properties: { child: { $ref: '#/components/schemas/treeInput' } } })
  })

  it('refuses a path that does not start with a slash', () => {
    expect(() => openapi({ path: 'openapi.json' })).toThrow('prunelle: @prunellejs/openapi path "openapi.json" must start with "/"')
  })
})
