import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openapi, openApiDocument, undescribed } from '@prunellejs/openapi'
import { build } from '../src/build/index'
import { extractFormSchema } from '../src/server/form-schema'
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
      const doc = await documentOf(openapi({ title: 'Notes', version: '2.0.0', production: true }))
      expect(doc.openapi).toBe('3.1.0')
      expect(doc.info).toEqual({ title: 'Notes', version: '2.0.0' })
      const url = Object.keys(doc.paths).find(p => String(doc.paths[p]!.post?.operationId).startsWith('addNote_'))!
      const op = doc.paths[url]!.post!
      const body = { schema: { $ref: `#/components/schemas/${op.operationId}Input` } }
      expect(op.requestBody).toEqual({ required: true, content: { 'application/json': body, 'application/x-www-form-urlencoded': body, 'multipart/form-data': body } })
      expect(Object.keys(op.responses as object).sort()).toEqual(['200', '204', '400', '403', '413', '429'])
      const input = `${op.operationId}Input`
      expect(doc.components.schemas[input]).toEqual({
        type: 'object',
        properties: { title: { type: 'string', minLength: 1 }, tag: { $ref: `#/components/schemas/${input}.tag` } },
        required: ['title'],
      })
      expect(doc.components.schemas[`${input}.tag`]).toEqual({ type: 'string', enum: ['a', 'b'] })
      const ping = Object.values(doc.paths).find(p => String(p.post?.operationId).startsWith('pingAction_'))!.post!
      expect(ping.requestBody).toBeUndefined()
      expect(Object.keys(ping.responses as object).sort()).toEqual(['200', '204', '400', '403', '413'])
    }
    finally {
      warn.mockRestore()
    }
  })

  it('lists an API route with a schema: its path parameters, its body for PUT and its query for GET', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const doc = await documentOf(openapi({ production: true }))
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
      const doc = await documentOf(openapi({ production: true }))
      const op = Object.values(doc.paths).find(p => String(p.post?.operationId).startsWith('hiddenInput_'))!.post!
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

  it('lists a validating route with its 400', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const doc = await documentOf(openapi({ production: true }))
      expect(Object.keys(doc.paths['/api/search']!.get!.responses as object).sort()).toEqual(['400', 'default'])
    }
    finally {
      warn.mockRestore()
    }
  })

  it('keeps to a path prefix for routes and leaves the actions listed', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const doc = await documentOf(openapi({ prefix: '/api', production: true }))
      const paths = Object.keys(doc.paths)
      expect(paths.filter(p => !p.startsWith('/_pru/')).sort()).toEqual(['/api/items/{id}', '/api/search'])
      expect(paths.filter(p => p.startsWith('/_pru/'))).toHaveLength(3)
    }
    finally {
      warn.mockRestore()
    }
  })

  it('serves nothing in production unless production is set, and at a custom path then', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const gone = await createServer({ root: await builtApp(), plugins: [openapi()] })
      expect((await gone.handle(new Request('http://localhost/openapi.json'))).status).toBe(404)
      const doc = await documentOf(openapi({ path: '/docs/api.json', production: true }), '/docs/api.json')
      expect(doc.openapi).toBe('3.1.0')
    }
    finally {
      warn.mockRestore()
    }
  })

  it('points a recursive schema at its own component', () => {
    const tree = { type: 'object', properties: { child: { $ref: '#' } } }
    const doc = openApiDocument({ actions: [{ name: 'tree', url: '/_pru/action/tree-abcd1234', input: { kind: 'json', schema: tree }, rateLimited: false }], routes: [] }, ) as unknown as Doc
    expect(Object.keys(doc.paths)).toEqual(['/_pru/action/tree-abcd1234'])
    expect(doc.components.schemas.tree_abcd1234Input).toEqual({ type: 'object', properties: { child: { $ref: '#/components/schemas/tree_abcd1234Input' } } })
  })

  it('leaves out the actions and routes named in exclude', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const doc = await documentOf(openapi({ production: true, exclude: ['addNote', '/api/search'] }))
      expect(Object.values(doc.paths).some(p => String(p.post?.operationId).startsWith('addNote_'))).toBe(false)
      expect(doc.paths['/api/search']).toBeUndefined()
      expect(doc.paths['/api/items/{id}']).toBeDefined()
    }
    finally {
      warn.mockRestore()
    }
  })

  it('keeps two actions that share an export name apart', () => {
    const one = { type: 'object', properties: { a: { type: 'string' } } }
    const two = { type: 'object', properties: { b: { type: 'string' } } }
    const doc = openApiDocument({
      actions: [
        { name: 'save', url: '/_pru/action/save-aaaaaaaa', input: { kind: 'json', schema: one }, rateLimited: false },
        { name: 'save', url: '/_pru/action/save-bbbbbbbb', input: { kind: 'json', schema: two }, rateLimited: false },
      ],
      routes: [],
    }) as unknown as Doc
    expect(doc.paths['/_pru/action/save-aaaaaaaa']!.post!.operationId).toBe('save_aaaaaaaa')
    expect(doc.paths['/_pru/action/save-bbbbbbbb']!.post!.operationId).toBe('save_bbbbbbbb')
    expect(doc.components.schemas['save_aaaaaaaaInput']).toEqual(one)
    expect(doc.components.schemas['save_bbbbbbbbInput']).toEqual(two)
  })

  it('names the error a schema library threw converting to JSON Schema', () => {
    const dates = { '~standard': { version: 1, vendor: 'zod', validate: (value: unknown) => ({ value }) }, toJSONSchema: () => { throw new Error('Date cannot be represented in JSON Schema') } }
    const extracted = extractFormSchema(dates as never)
    expect(extracted).toEqual({ ok: false, vendor: 'zod', reason: 'Date cannot be represented in JSON Schema' })
    const surface = { actions: [{ name: 'when', url: '/_pru/action/when-x', input: { kind: 'unsupported' as const, vendor: 'zod', reason: 'Date cannot be represented in JSON Schema' }, rateLimited: false }], routes: [] }
    expect(undescribed(surface)[0]).toContain('failed converting to JSON Schema (Date cannot be represented in JSON Schema)')
    expect(undescribed(surface)[0]).not.toContain('Use a schema library')
  })

  it('builds the document once in production and again on each request under dev', async () => {
    const surface = { actions: [], routes: [] }
    const run = async (dev: boolean): Promise<number> => {
      let calls = 0
      let handler: (() => Response) | undefined
      const api = { dev, site: undefined, surface: () => { calls++; return surface }, route: (_m: string, _p: string, h: () => Response) => { handler = h } }
      openapi({ production: true }).server!(api as never)
      const before = calls
      handler!()
      handler!()
      return calls - before
    }
    expect(await run(false)).toBe(1)
    expect(await run(true)).toBe(2)
  })

  it('refuses a path that does not start with a slash', () => {
    expect(() => openapi({ path: 'openapi.json' })).toThrow('prunelle: @prunellejs/openapi path "openapi.json" must start with "/"')
  })
})

describe('@prunellejs/openapi document slips (#399, #400, #420)', () => {
  const none = { kind: 'none' as const }
  const json = (schema: Record<string, unknown>) => ({ kind: 'json' as const, schema })
  const docOf = (routes: { path: string, methods: string[], input: unknown }[], actions: unknown[] = []) =>
    openApiDocument({ actions, routes } as never) as { paths: Record<string, Record<string, { operationId: string, parameters: { name: string, in: string, required: boolean, schema: unknown }[], requestBody?: unknown }>>, components: { schemas: Record<string, unknown> } }

  it('documents an optional segment as two paths, not a required path parameter (#399)', () => {
    const doc = docOf([{ path: '/api/:lang?/posts', methods: ['GET'], input: none }])
    expect(Object.keys(doc.paths).sort()).toEqual(['/api/posts', '/api/{lang}/posts'])
    expect(doc.paths['/api/posts']!.get!.parameters).toEqual([])
    expect(doc.paths['/api/{lang}/posts']!.get!.parameters).toEqual([{ name: 'lang', in: 'path', required: true, schema: { type: 'string' } }])
    expect(docOf([{ path: '/:lang?', methods: ['GET'], input: none }]).paths).toHaveProperty(['/'])
    const ids = Object.values(doc.paths).map(p => p.get!.operationId)
    expect(new Set(ids).size).toBe(2)
  })

  it('gives routes that differ in punctuation alone their own operationId and input component (#400)', () => {
    const input = json({ type: 'object', properties: { a: { type: 'string' } } })
    const doc = docOf([
      { path: '/api/foo-bar', methods: ['POST'], input },
      { path: '/api/foo/bar', methods: ['POST'], input },
      { path: '/u/:id', methods: ['GET'], input: none },
      { path: '/u/id', methods: ['GET'], input: none },
      { path: '/api/solo', methods: ['GET'], input: none },
    ])
    const ids = Object.values(doc.paths).map(p => (p.post ?? p.get)!.operationId)
    expect(new Set(ids).size).toBe(5)
    expect(doc.paths['/api/solo']!.get!.operationId).toBe('get_api_solo')
    expect(Object.keys(doc.components.schemas).filter(k => k.endsWith('Input'))).toHaveLength(2)
  })

  it('keeps component keys to the characters OpenAPI allows (#420)', () => {
    const action = { name: '$save', url: '/_pru/action/save-abc', input: json({ type: 'object', $defs: { 'My Type': { type: 'string' } }, properties: { t: { $ref: '#/$defs/My Type' } } }), rateLimited: false }
    const doc = docOf([], [action])
    for (const key of Object.keys(doc.components.schemas))
      expect(key).toMatch(/^[\w.-]+$/)
    expect(JSON.stringify(doc)).not.toContain('#/$defs')
  })

  it('points a $ref into a definition, or into the root, at the component and the same path inside it (#434)', () => {
    const schema = { type: 'object', properties: { a: { $ref: '#/$defs/x/properties/y' }, b: { $ref: '#/properties/c' }, c: { type: 'string' } }, $defs: { x: { type: 'object', properties: { y: { type: 'integer' } } } } }
    const doc = docOf([], [{ name: 'nested', url: '/_pru/action/nested-abc', input: json(schema), rateLimited: false }])
    const input = doc.components.schemas.nested_abcInput as { properties: Record<string, unknown> }
    expect(input.properties.a).toEqual({ $ref: '#/components/schemas/nested_abcInput.x/properties/y' })
    expect(input.properties.b).toEqual({ $ref: '#/components/schemas/nested_abcInput/properties/c' })
    expect(doc.components.schemas['nested_abcInput.x']).toBeDefined()
  })

  it('accepts the form media types an action takes next to JSON (#434)', () => {
    const action = { name: 'save', url: '/_pru/action/save-abc', input: json({ type: 'object', properties: { t: { type: 'string' } } }), rateLimited: false }
    const content = (docOf([], [action]).paths['/_pru/action/save-abc']!.post as unknown as { requestBody: { content: Record<string, unknown> } }).requestBody.content
    const schema = { schema: { $ref: '#/components/schemas/save_abcInput' } }
    expect(content).toEqual({ 'application/json': schema, 'application/x-www-form-urlencoded': schema, 'multipart/form-data': schema })
  })

  it('hoists the $defs of a GET query and reads the properties of allOf (#420)', () => {
    const doc = docOf([
      { path: '/b', methods: ['GET'], input: json({ type: 'object', properties: { filter: { $ref: '#/$defs/Node' } }, $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } } }) },
      { path: '/c', methods: ['GET'], input: json({ allOf: [{ type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }, { type: 'object', properties: { page: { type: 'integer' } } }] }) },
    ])
    const filter = doc.paths['/b']!.get!.parameters[0]!
    expect(filter.schema).toEqual({ $ref: '#/components/schemas/get_bQuery.Node' })
    expect(doc.components.schemas['get_bQuery.Node']).toEqual({ type: 'object', properties: { next: { $ref: '#/components/schemas/get_bQuery.Node' } } })
    expect(doc.paths['/c']!.get!.parameters).toEqual([
      { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'page', in: 'query', required: false, schema: { type: 'integer' } },
    ])
  })
})
