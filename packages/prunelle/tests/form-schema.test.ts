import type { ComplianceConfig } from '../src/compiler/compliance'
import type { StandardSchemaV1 } from '../src/server/standard-schema'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { walkRoutes } from '../src/build/files'
import { ModuleGraph } from '../src/build/graph'
import { checkAppForms } from '../src/cli/check-forms'
import { extractFormSchema, lookupFieldConstraint } from '../src/server/form-schema'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-form-schema-'))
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

function mockJsonSchema(jsonSchema: Record<string, unknown>, vendor = 'zod'): StandardSchemaV1 {
  return {
    '~standard': {
      version: 1,
      vendor,
      validate: (value: unknown) => ({ value }),
      jsonSchema: {
        input: () => jsonSchema,
      },
    },
  }
}

describe('extractFormSchema (#4)', () => {
  it('extracts types, required, lengths, numeric bounds, patterns, enums, nested objects, arrays, and unions', () => {
    const schema = mockJsonSchema({
      type: 'object',
      required: ['email', 'age', 'role', 'address'],
      properties: {
        email: { type: 'string', format: 'email', maxLength: 120 },
        website: { anyOf: [{ type: 'string', format: 'uri' }, { type: 'null' }] },
        username: { type: 'string', minLength: 3, maxLength: 20, pattern: '^[a-z0-9_]+$' },
        age: { type: 'integer', minimum: 18, maximum: 120 },
        score: { type: 'number', minimum: 0, maximum: 10, multipleOf: 0.5 },
        ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
        role: { anyOf: [{ const: 'user' }, { const: 'editor' }, { const: 'admin' }] },
        tags: { type: 'array', items: { type: 'string', enum: ['news', 'tech', 'design'] } },
        address: {
          type: 'object',
          required: ['city'],
          properties: {
            city: { type: 'string', minLength: 2 },
            zip: { type: 'string', pattern: '^\\d{5}$' },
          },
        },
      },
    })

    const extracted = extractFormSchema(schema)
    expect(extracted.ok).toBe(true)
    if (!extracted.ok)
      return

    expect(extracted.fields.get('email')).toEqual({ required: true, type: 'email', maxLength: 120 })
    expect(extracted.fields.get('website')).toEqual({ type: 'url' })
    expect(extracted.fields.get('username')).toEqual({ minLength: 3, maxLength: 20, pattern: '^[a-z0-9_]+$' })
    expect(extracted.fields.get('age')).toEqual({ required: true, type: 'number', step: 1, min: 18, max: 120 })
    expect(extracted.fields.get('score')).toEqual({ type: 'number', step: 0.5, min: 0, max: 10 })
    expect(extracted.fields.get('ratio')).toEqual({ type: 'number', step: 'any', min: 0, max: 1 })
    expect(extracted.fields.get('role')).toEqual({ required: true, enumValues: ['user', 'editor', 'admin'] })
    expect(extracted.fields.get('tags')).toEqual({ isArray: true, enumValues: ['news', 'tech', 'design'] })
    expect(lookupFieldConstraint(extracted.fields, 'tags[]')).toEqual({ isArray: true, enumValues: ['news', 'tech', 'design'] })
    expect(extracted.fields.get('address.city')).toEqual({ required: true, minLength: 2 })
    expect(extracted.fields.get('address.zip')).toEqual({ pattern: '^\\d{5}$' })
    expect([...extracted.required].sort()).toEqual(['address.city', 'age', 'email', 'role'])
  })

  it('returns vendor info when schema has no JSON Schema output', () => {
    const opaque: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'hand-rolled',
        validate: value => ({ value }),
      },
    }
    expect(extractFormSchema(opaque)).toEqual({ ok: false, vendor: 'hand-rolled' })
  })
})

describe('automatic SSR HTML5 constraints (#4)', () => {
  it('injects HTML5 attributes onto form controls with 0 B client JS and respects author overrides', async () => {
    const dir = appWith({
      'src/actions/signup.ts': `
        import { action } from 'prunelle/server'

        const signupSchema = {
          '~standard': {
            version: 1 as const,
            vendor: 'zod',
            validate: (value: unknown) => ({ value }),
            jsonSchema: {
              input: () => ({
                type: 'object',
                required: ['email', 'website', 'age', 'bio', 'role', 'tags', 'token'],
                properties: {
                  email: { type: 'string', format: 'email', maxLength: 100 },
                  website: { type: 'string', format: 'uri' },
                  age: { type: 'integer', minimum: 18, maximum: 99 },
                  price: { type: 'number', minimum: 1, multipleOf: 0.5 },
                  code: { type: 'string', minLength: 4, maxLength: 8, pattern: '[A-Z0-9]+' },
                  bio: { type: 'string', minLength: 10, maxLength: 500 },
                  role: { type: 'string', enum: ['member', 'admin'] },
                  tags: { type: 'array', items: { type: 'string' } },
                  token: { type: 'string' },
                },
              }),
            },
          },
        }

        export const signup = action(signupSchema, async (input) => input, { protect: { honeypot: true } })
      `,
      'src/components/EmailField.tsx': `
        export function EmailField() {
          return <input name="email" />
        }
        export function SpreadField(props: { name: string, placeholder?: string }) {
          return <input {...props} />
        }
      `,
      'src/routes/index.tsx': `
        import { signup } from '../actions/signup'
        import { EmailField, SpreadField } from '../components/EmailField'

        export default function SignupPage() {
          return (
            <main>
              <form action={signup} method="post">
                <EmailField />
                <SpreadField name="website" placeholder="https://example.com" />
                <input name="age" />
                <input name="price" step="1" />
                <input name="code" type="text" required={false} />
                <textarea name="bio" />
                <select name="role">
                  <option value="">Choose</option>
                  <option value="member">Member</option>
                </select>
                <input type="checkbox" name="tags[]" value="a" />
                <input type="hidden" name="token" value="xyz" />
                <button type="submit">Go</button>
              </form>
              <form action="/search" method="get">
                <input name="email" />
              </form>
            </main>
          )
        }
      `,
    })

    const app = await testApp({ root: dir })
    try {
      // Static page stays 0 B client JS!
      const homeRoute = app.manifest!.routes.find(r => r.path === '/')!
      expect(homeRoute.islandChunks).toEqual([])

      const html = await (await app.get('/')).text()

      // Child component <EmailField /> receives type="email" required maxlength="100".
      expect(html).toContain('<input name="email" type="email" required maxlength="100">')
      // Spread component <SpreadField /> receives type="url" required.
      expect(html).toContain('<input name="website" placeholder="https://example.com" type="url" required>')
      // Integer field gets type="number" required min="18" max="99" step="1".
      expect(html).toContain('<input name="age" type="number" required min="18" max="99" step="1">')
      // Explicit step="1" is NOT duplicated or overridden.
      expect(html).toContain('<input name="price" step="1" type="number" min="1">')
      // Explicit type="text" and required={false} are respected while minlength/maxlength/pattern still apply.
      expect(html).toContain('<input name="code" type="text" minlength="4" maxlength="8" pattern="[A-Z0-9]+">')
      // Textarea gets required minlength maxlength.
      expect(html).toContain('<textarea name="bio" required minlength="10" maxlength="500"></textarea>')
      // Select gets required, and NO implicit <option value="admin"> is injected!
      expect(html).toContain('<select name="role" required>')
      expect(html).not.toContain('value="admin"')
      // Array checkbox does NOT get required; hidden input does NOT get required.
      expect(html).toContain('<input type="checkbox" name="tags[]" value="a">')
      expect(html).toContain('<input type="hidden" name="token" value="xyz">')
      // Plain non-action form is untouched.
      expect(html).toContain('<form action="/search" method="get"><input name="email"></form>')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('injects HTML5 constraints on island forms using useAction(fn).action', async () => {
    const dir = appWith({
      'src/actions/login.ts': `
        import { action } from 'prunelle/server'
        const loginSchema = {
          '~standard': {
            version: 1 as const,
            vendor: 'zod',
            validate: (v: unknown) => ({ value: v }),
            jsonSchema: {
              input: () => ({
                type: 'object',
                required: ['email'],
                properties: { email: { type: 'string', format: 'email' } },
              }),
            },
          },
        }
        export const login = action(loginSchema, async v => v, { protect: { honeypot: true } })
      `,
      'src/routes/index.tsx': `
        import { useAction } from 'prunelle'
        import { login } from '../actions/login'
        export default function Login() {
          const form = useAction(login)
          return (
            <form action={form.action} method="post" onSubmit={form.onSubmit}>
              <input name="email" />
              <button type="submit">Log in</button>
            </form>
          )
        }
      `,
    })

    const app = await testApp({ root: dir })
    try {
      const html = await (await app.get('/')).text()
      expect(html).toContain('<input name="email" type="email" required>')
    }
    finally {
      await app.app.dispose?.()
    }
  })
})

describe('checkAppForms static form checking (#4)', () => {
  it('reports unknown fields with closest name, missing required fields, and invalid select enum options', async () => {
    const dir = appWith({
      'src/actions/profile.ts': `
        import { action } from 'prunelle/server'
        const schema = {
          '~standard': {
            version: 1 as const,
            vendor: 'zod',
            validate: (v: unknown) => ({ value: v }),
            jsonSchema: {
              input: () => ({
                type: 'object',
                required: ['email', 'role'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  role: { type: 'string', enum: ['user', 'editor'] },
                  tags: { type: 'array', items: { type: 'string' } },
                },
              }),
            },
          },
        }
        export const updateProfile = action(schema, async v => v, { protect: { honeypot: true } })
      `,
      'src/routes/quiet.tsx': `
        import { updateProfile } from '../actions/profile'
        export default function QuietForm() {
          return (
            <form action={updateProfile} method="post">
              <input name="email" />
              <select name="role">
                {/* prunelle-ignore form/invalid-option */}
                <option value="superadmin">Superadmin</option>
              </select>
              <button type="submit">Save</button>
            </form>
          )
        }
      `,
      'src/routes/bad.tsx': `
        import { updateProfile } from '../actions/profile'
        export default function BadForm() {
          return (
            <form action={updateProfile} method="post">
              <input name="emial" />
              <select name="role">
                <option value="">Pick one</option>
                <option value="user">User</option>
                <option value="superadmin">Superadmin</option>
              </select>
              <button type="submit">Save</button>
            </form>
          )
        }
      `,
    })

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.errors.some(e => e.includes('form/unknown-field') && e.includes('"emial"') && e.includes('did you mean "email"'))).toBe(true)
    expect(res.errors.some(e => e.includes('form/missing-field') && e.includes('"email"') && e.includes('found "emial"'))).toBe(true)
    expect(res.warnings.some(w => w.includes('form/invalid-option') && w.includes('"superadmin"') && w.includes('user, editor'))).toBe(true)
    // Empty placeholder <option value=""> must NOT warn.
    expect(res.warnings.some(w => w.includes('value=""'))).toBe(false)

    expect(res.warnings.filter(w => w.includes('form/invalid-option')).map(w => w.slice(0, w.indexOf(':')))).toEqual(['src/routes/bad.tsx'])

    const ignored = await checkAppForms({ root: dir, routesDir, routeFiles, graph, compliance: { ignore: ['form/invalid-option'] } })
    expect(ignored.warnings.some(w => w.includes('form/invalid-option'))).toBe(false)
    expect(ignored.errors).toEqual(res.errors)
  })

  it('accepts a field the schema lets through as an extra key, and still refuses one a closed schema rejects', async () => {
    const schemaWith = (body: string): string => `{ '~standard': { version: 1 as const, vendor: 'zod', validate: (v: unknown) => ({ value: v }), jsonSchema: { input: () => ({ type: 'object', ${body} }) } } }`
    const email = 'required: [\'email\'], properties: { email: { type: \'string\' } }'
    const variants = {
      loose: `${email}, additionalProperties: {}`,
      catchall: `${email}, additionalProperties: { type: 'string' }`,
      open: `${email}, additionalProperties: true`,
      pattern: `${email}, patternProperties: { '^meta_': { type: 'string' } }`,
      closed: `${email}, additionalProperties: false`,
      closedPattern: `${email}, additionalProperties: false, patternProperties: {}`,
      closedEmpty: 'properties: {}, additionalProperties: false',
    }
    const files: Record<string, string> = {}
    for (const [name, extra] of Object.entries(variants)) {
      files[`src/actions/${name}.ts`] = `import { action } from 'prunelle/server'\nexport const save = action(${schemaWith(extra)}, async v => v, { protect: { honeypot: true } })\n`
      files[`src/routes/${name}.tsx`] = `import { save } from '../actions/${name}'\nexport default function F() { return <form action={save} method="post"><input name="email" /><input name="meta_color" /><button type="submit">Save</button></form> }\n`
    }
    const dir = appWith(files)
    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.errors.filter(e => e.includes('[form/unknown-field]')).map(e => e.slice(0, e.indexOf(':')))).toEqual(['src/routes/closed.tsx', 'src/routes/closedEmpty.tsx', 'src/routes/closedEmpty.tsx', 'src/routes/closedPattern.tsx'])
  })

  it('falls back to non-unicode RegExp for patternProperties with identity escapes (#219)', async () => {
    const dir = appWith({
      'src/actions/meta.ts': `
        import { action } from 'prunelle/server'
        const schema = {
          '~standard': {
            version: 1 as const,
            vendor: 'zod',
            validate: (v: unknown) => ({ value: v }),
            jsonSchema: {
              input: () => ({
                type: 'object',
                properties: { email: { type: 'string' } },
                patternProperties: { '^meta\\\\_[a-z]+$': { type: 'string' }, '^data\\\\-[a-z]+$': { type: 'string' } },
                additionalProperties: false,
              }),
            },
          },
        }
        export const save = action(schema, async v => v, { protect: { honeypot: true } })
      `,
      'src/routes/meta.tsx': `
        import { save } from '../actions/meta'
        export default function Page() {
          return <form action={save} method="post"><input name="email" /><input name="meta_tag" /><input name="data-id" /><button type="submit">Save</button></form>
        }
      `,
    })
    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)
    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.errors.filter(e => e.includes('[form/unknown-field]'))).toEqual([])
  })

  it('follows local components, handles prop-forwarded field names, array fields, and useAction(fn).action', async () => {
    const dir = appWith({
      'src/actions/order.ts': `
        import { action } from 'prunelle/server'
        const schema = {
          '~standard': {
            version: 1 as const,
            vendor: 'zod',
            validate: (v: unknown) => ({ value: v }),
            jsonSchema: {
              input: () => ({
                type: 'object',
                required: ['email', 'address'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  tags: { type: 'array', items: { type: 'string' } },
                  address: {
                    type: 'object',
                    required: ['city'],
                    properties: { city: { type: 'string' } },
                  },
                },
              }),
            },
          },
        }
        export const placeOrder = action(schema, async v => v, { protect: { honeypot: true } })
      `,
      'src/components/Field.tsx': `
        export function Field({ name }: { name: string }) {
          return <input name={name} />
        }
      `,
      'src/routes/index.tsx': `
        import { useAction } from 'prunelle'
        import { placeOrder } from '../actions/order'
        import { Field } from '../components/Field'

        function AddressFields() {
          return <input name="address.city" />
        }

        export default function OrderPage() {
          const form = useAction(placeOrder)
          return (
            <form action={form.action} method="post" onSubmit={form.onSubmit}>
              <Field name="email" />
              <AddressFields />
              <input type="checkbox" name="tags[]" value="urgent" />
              <button type="submit">Order</button>
            </form>
          )
        }
      `,
    })

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.errors).toEqual([])
    expect(res.warnings).toEqual([])
  })

  it('emits one warning per schema vendor lacking JSON Schema output', async () => {
    const dir = appWith({
      'src/actions/custom.ts': `
        import { action } from 'prunelle/server'
        const customSchema = { '~standard': { version: 1 as const, vendor: 'superstruct', validate: (v: unknown) => ({ value: v }) } }
        export const first = action(customSchema, async v => v, { protect: { honeypot: true } })
        export const second = action(customSchema, async v => v, { protect: { honeypot: true } })
      `,
      'src/routes/index.tsx': `
        import { first, second } from '../actions/custom'
        export default function Page() {
          return (
            <main>
              <form action={first} method="post"><input name="anything" /></form>
              <form action={second} method="post"><input name="other" /></form>
            </main>
          )
        }
      `,
    })

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.errors).toEqual([])
    const unsupported = res.warnings.filter(w => w.includes('form/schema-unsupported'))
    expect(unsupported).toHaveLength(1)
    expect(unsupported[0]).toContain('superstruct')
  })

  const ignoringApp = (): string => appWith({
    'src/actions/forms.ts': `
      import { action } from 'prunelle/server'
      const customSchema = { '~standard': { version: 1 as const, vendor: 'superstruct', validate: (v: unknown) => ({ value: v }) } }
      export const openA = action(async () => 'a')
      export const openB = action(async () => 'b')
      export const first = action(customSchema, async v => v, { protect: { honeypot: true } })
      export const second = action(customSchema, async v => v, { protect: { honeypot: true } })
    `,
    'src/routes/index.tsx': `
      import { first, openA, openB, second } from '../actions/forms'
      export default function Page() {
        return (
          <main>
            {/* prunelle-ignore action/unguarded-public-form */}
            <form action={openA} method="post"><button>A</button></form>
            {/* prunelle-ignore form/invalid-option */}
            <form action={openB} method="post"><button>B</button></form>
            {/* prunelle-ignore form/schema-unsupported */}
            <form action={first} method="post"><input name="anything" /></form>
            <form action={second} method="post"><input name="other" /></form>
          </main>
        )
      }
    `,
    'src/routes/other.tsx': `
      // prunelle-ignore-file action/unguarded-public-form
      import { openA } from '../actions/forms'
      export default function Other() {
        return <main><form action={openA} method="post"><button>A</button></form></main>
      }
    `,
    'src/routes/third.tsx': `
      import { openB } from '../actions/forms'
      export default function Third() {
        // prunelle-ignore action/unguarded-public-form
        return <main><form action={openB} method="post"><button>B</button></form></main>
      }
    `,
  })

  const checkIgnoringApp = async (compliance?: ComplianceConfig) => {
    const dir = ignoringApp()
    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)
    return checkAppForms({ root: dir, routesDir, routeFiles, graph, compliance })
  }

  it('silences a form warning with prunelle-ignore above its form or for its file, and only the rule named', async () => {
    const res = await checkIgnoringApp()
    expect(res.errors).toEqual([])
    expect(res.warnings.map(w => w.slice(0, w.indexOf(': warning:')) + w.slice(w.indexOf(' ['), w.indexOf(']') + 1))).toEqual([
      'src/routes/index.tsx:9:13 [action/unguarded-public-form]',
      'src/routes/index.tsx:12:13 [form/schema-unsupported]',
    ])
  })

  it('silences a form warning across the app with compliance.ignore', async () => {
    const res = await checkIgnoringApp({ ignore: ['action/unguarded-public-form'] })
    expect(res.warnings).toHaveLength(1)
    expect(res.warnings[0]).toContain('[form/schema-unsupported]')
  })
})

describe('an action module prunelle check cannot import (#144)', () => {
  it('warns once, naming the module and its error, instead of leaving its forms unchecked', async () => {
    const dir = appWith({
      'src/actions/contact.ts': `
        import { action } from 'prunelle/server'
        throw new Error('DATABASE_URL is not set')
        export const send = action(async () => ({ ok: true }))
        export const later = action(async () => ({ ok: true }))
      `,
      'src/routes/contact.tsx': `
        import { later, send } from '../actions/contact'
        export default function Contact() {
          return <main><form action={send} method="post"><button>Send</button></form><form action={later} method="post"><button>Later</button></form></main>
        }
      `,
    })
    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.errors).toEqual([])
    expect(res.warnings).toEqual([
      expect.stringMatching(/^src\/routes\/contact\.tsx:4:\d+: warning: \[form\/unchecked\] src\/actions\/contact\.ts fails to import \(DATABASE_URL is not set\), so prunelle check cannot read its actions: the forms posting to them go unchecked for their fields and protection\. Move what fails into the action's handler, or make it import without the running app\.$/),
    ])
  })
})

describe('StandardSchemaV1 jsonSchema extension (#73)', () => {
  it('accepts ~standard.jsonSchema { input, output } without casts and runs checkAppForms field checks', async () => {
    const schema: StandardSchemaV1<{ id: string }, { id: string }> = {
      '~standard': {
        version: 1,
        vendor: 'art',
        validate: (value: unknown) => {
          const rec = value as Record<string, unknown>
          return typeof rec?.id === 'string' && rec.id.length > 0
            ? { value: { id: rec.id } }
            : { issues: [{ message: 'id required', path: ['id'] }] }
        },
        jsonSchema: {
          input: ({ target }) => (target === 'draft-2020-12' || target === 'draft-07'
            ? { type: 'object', required: ['id'], properties: { id: { type: 'string', minLength: 1 } } }
            : {}),
          output: () => ({ type: 'object', required: ['id'], properties: { id: { type: 'string' } } }),
        },
      },
    }
    const extracted = extractFormSchema(schema)
    expect(extracted.ok).toBe(true)
    if (extracted.ok) {
      expect(extracted.required.has('id')).toBe(true)
      expect(extracted.fields.get('id')).toEqual({ required: true, minLength: 1 })
    }

    const dir = appWith({
      'src/actions/forget.ts': `
        import type { StandardSchemaV1 } from 'prunelle/server'
        import { action } from 'prunelle/server'

        const forgetSchema: StandardSchemaV1<{ id: string }, { id: string }> = {
          '~standard': {
            version: 1,
            vendor: 'art',
            validate: (value: unknown) => ({ value: value as { id: string } }),
            jsonSchema: {
              input: () => ({ type: 'object', required: ['id'], properties: { id: { type: 'string' } } }),
              output: () => ({ type: 'object', required: ['id'], properties: { id: { type: 'string' } } }),
            },
          },
        }
        export const forget = action(forgetSchema, async input => ({ forgotten: input.id }), { protect: { honeypot: true } })
      `,
      'src/routes/forget.tsx': `
        import { forget } from '../actions/forget'
        export default function Forget() {
          return (
            <main>
              <form action={forget} method="post">
                <input name="id" />
                <input name="typo" />
                <button>Forget</button>
              </form>
            </main>
          )
        }
      `,
    })
    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.warnings).toEqual([])
    expect(res.errors).toHaveLength(1)
    expect(res.errors[0]).toContain('[form/unknown-field]')
    expect(res.errors[0]).toContain('"typo"')
  })
})

describe('form array [] and dotted nested field parsing (#163)', () => {
  it('maps tags[], multi-select x[], a.b, and a.b.c end-to-end while keeping a[b] rejected on both sides and blocking prototype pollution', async () => {
    const dir = appWith({
      'src/actions/order.ts': `
        import type { StandardSchemaV1 } from 'prunelle/server'
        import { action } from 'prunelle/server'

        interface OrderInput {
          tags: string[]
          x?: string[]
          address: { city: string, meta?: { code?: string } }
        }

        const orderSchema: StandardSchemaV1<OrderInput, OrderInput> = {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate(raw: unknown) {
              const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
              const issues: { message: string, path: string[] }[] = []
              if (!Array.isArray(o.tags))
                issues.push({ message: 'Expected array', path: ['tags'] })
              const addr = o.address && typeof o.address === 'object' ? o.address as Record<string, unknown> : undefined
              const city = typeof addr?.city === 'string' ? addr.city.trim() : ''
              if (city.length < 2)
                issues.push({ message: 'City too short', path: ['address', 'city'] })
              if (issues.length > 0)
                return { issues }
              return { value: o as unknown as OrderInput }
            },
            jsonSchema: {
              input: () => ({
                type: 'object',
                required: ['tags', 'address'],
                properties: {
                  tags: { type: 'array', items: { type: 'string' } },
                  x: { type: 'array', items: { type: 'string' } },
                  address: {
                    type: 'object',
                    required: ['city'],
                    properties: {
                      city: { type: 'string', minLength: 2 },
                      meta: {
                        type: 'object',
                        properties: {
                          code: { type: 'string' },
                        },
                      },
                    },
                  },
                },
              }),
            },
          },
        }
        export const placeOrder = action(orderSchema, async input => input, { protect: { honeypot: true } })
      `,
      'src/routes/index.tsx': `
        import { getActionError } from 'prunelle/server'
        import type { PageProps } from 'prunelle/server'
        import { placeOrder } from '../actions/order'
        export default function Page({ locals }: PageProps) {
          const err = getActionError(locals)
          return (
            <main>
              <form action={placeOrder} method="post">
                <input type="checkbox" name="tags[]" value="a" />
                <input type="checkbox" name="tags[]" value="b" />
                <select name="x[]" multiple>
                  <option value="one">One</option>
                  <option value="two">Two</option>
                </select>
                <input name="address.city" value={err?.values?.['address.city'] ?? ''} />
                <input name="address.meta.code" />
                <button type="submit">Send</button>
              </form>
              {err && <p id="flash">{err.values?.['address.city'] ?? ''}</p>}
            </main>
          )
        }
      `,
    })

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)
    const checked = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(checked.errors).toEqual([])
    expect(checked.warnings).toEqual([])

    const app = await testApp({ root: dir })
    try {
      const html = await (await app.get('/')).text()
      const actionUrl = /action="(\/_pru\/action\/placeorder-[^"]+)"/.exec(html)![1]!

      const postForm = (body: URLSearchParams | FormData, headers: Record<string, string> = {}) =>
        app.fetch(new Request(`http://localhost${actionUrl}`, {
          method: 'POST',
          headers: { origin: 'http://localhost', accept: 'application/json', ...headers },
          body,
        }))

      // 1. tags[] with several values, multi-select x[] with one value, nested a.b and a.b.c
      const fd = new FormData()
      fd.append('tags[]', 'a')
      fd.append('tags[]', 'b')
      fd.append('x[]', 'one')
      fd.append('address.city', 'Paris')
      fd.append('address.meta.code', 'FR75')
      fd.append('__proto__.polluted163', 'yes')
      fd.append('constructor.prototype.polluted163', 'yes')
      const res1 = await postForm(fd)
      expect(res1.status).toBe(200)
      expect(await res1.json()).toEqual({
        ok: true,
        data: {
          tags: ['a', 'b'],
          x: ['one'],
          address: { city: 'Paris', meta: { code: 'FR75' } },
        },
      })
      expect(({} as Record<string, unknown>).polluted163).toBeUndefined()

      // 2. tags[] with a single value (must stay ['a'], not 'a' and not [])
      const single = new URLSearchParams()
      single.append('tags[]', 'a')
      single.append('address.city', 'Lyon')
      const res2 = await postForm(single)
      expect(res2.status).toBe(200)
      expect(await res2.json()).toEqual({
        ok: true,
        data: { tags: ['a'], address: { city: 'Lyon' } },
      })

      // 3. tags[] with zero values (unchecked checkboxes -> [])
      const none = new URLSearchParams()
      none.append('address.city', 'Nantes')
      const res3 = await postForm(none)
      expect(res3.status).toBe(200)
      expect(await res3.json()).toEqual({
        ok: true,
        data: { tags: [], address: { city: 'Nantes' } },
      })

      // 4. bracket notation a[b] does NOT populate address.city (consistent with check-forms suggesting address.city)
      const bracket = new URLSearchParams()
      bracket.append('tags[]', 'a')
      bracket.append('address[city]', 'Paris')
      const res4 = await postForm(bracket)
      expect(res4.status).toBe(400)

      // 5. zero-JS validation failure flashes dotted address.city value back
      const bad = new URLSearchParams()
      bad.append('tags[]', 'a')
      bad.append('address.city', 'P')
      const noJsRes = await app.fetch(new Request(`http://localhost${actionUrl}`, {
        method: 'POST',
        headers: { origin: 'http://localhost', referer: 'http://localhost/', accept: 'text/html' },
        body: bad,
      }))
      expect(noJsRes.status).toBe(303)
      const afterHtml = await (await app.get('/')).text()
      expect(afterHtml).toContain('<p id="flash">P</p>')
    }
    finally {
      await app.dispose?.()
    }
  })
})

describe('a dotted form field colliding with another field (#308)', () => {
  it('answers 400 naming the colliding field instead of handing the action a partial body', async () => {
    const dir = appWith({
      'src/actions/echo.ts': `
        import { action } from 'prunelle/server'

        const passThrough = { '~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) } }

        export const withSchema = action(passThrough, async (input: unknown) => input)
        export const withHoneypot = action(async (_input: unknown, ctx) => ctx.json({ ok: true }), { protect: { honeypot: true } })
      `,
      'src/routes/index.tsx': `
        import { withHoneypot, withSchema } from '../actions/echo'

        export default function Page() {
          return (
            <main>
              <form action={withSchema}><button>Send</button></form>
              <form action={withHoneypot}><button>Send</button></form>
            </main>
          )
        }
      `,
    })

    const app = await testApp({ root: dir })
    try {
      const html = await (await app.get('/')).text()
      const [schemaUrl, honeypotUrl] = [...html.matchAll(/action="(\/_pru\/action\/[^"]+)"/g)].map(m => m[1]!)
      const post = async (url: string, fields: [string, string][]) => {
        const res = await app.fetch(new Request(`http://localhost${url}`, {
          method: 'POST',
          headers: { origin: 'http://localhost', accept: 'application/json' },
          body: new URLSearchParams(fields),
        }))
        return { status: res.status, body: await res.json() as { fieldErrors?: Record<string, string> } }
      }

      const cases: [fields: [string, string][], field: string][] = [
        [[['a', '1'], ['a.b', '2']], 'a.b'],
        [[['a.b', '2'], ['a', '1']], 'a'],
        [[['a.b', '1'], ['a.b.c', '2']], 'a.b.c'],
        [[['x[]', '1'], ['x.y', '2']], 'x.y'],
      ]
      for (const [fields, field] of cases) {
        const res = await post(schemaUrl!, fields)
        expect({ fields, status: res.status, named: Object.keys(res.body.fieldErrors ?? {}) }).toEqual({ fields, status: 400, named: [field] })
      }

      const viaProtect = await post(honeypotUrl!, [['a', '1'], ['a.b', '2']])
      expect({ status: viaProtect.status, named: Object.keys(viaProtect.body.fieldErrors ?? {}) }).toEqual({ status: 400, named: ['a.b'] })

      const fine = await post(schemaUrl!, [['a.b', '1'], ['a.b', '2'], ['a.c', '3']])
      expect(fine).toEqual({ status: 200, body: { ok: true, data: { a: { b: ['1', '2'], c: '3' } } } } as never)
    }
    finally {
      await app.dispose()
    }
  })

  it('coerces known JSON Schema array fields before validateSchema so French/custom error messages work on checkbox groups (#384)', async () => {
    const dir = appWith({
      'src/routes/index.tsx': `
        import type { StandardSchemaV1 } from 'prunelle/server'
        import { action } from 'prunelle/server'

        const frenchSchema: StandardSchemaV1<{ tags: string[] }, { tags: string[] }> = {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate(raw: unknown) {
              const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
              if (!Array.isArray(obj.tags))
                return { issues: [{ message: 'Format invalide', path: ['tags'] }] }
              if (obj.tags.length === 0)
                return { issues: [{ message: 'Choisissez au moins une option', path: ['tags'] }] }
              return { value: { tags: obj.tags.map(String) } }
            },
            jsonSchema: {
              input: () => ({
                type: 'object',
                required: ['tags'],
                properties: {
                  tags: { type: 'array', items: { type: 'string' } },
                },
              }),
            },
          },
        }

        export const saveTags = action(frenchSchema, async input => input)

        export default function Page() {
          return (
            <main>
              <form action={saveTags} method="post">
                <input type="checkbox" name="tags" value="news" />
                <input type="checkbox" name="tags" value="tech" />
                <button>Envoyer</button>
              </form>
            </main>
          )
        }
      `,
    })

    const app = await testApp({ root: dir })
    try {
      const html = await (await app.get('/')).text()
      const actionUrl = /action="(\/_pru\/action\/[^"]+)"/.exec(html)![1]!

      // Single checked box -> coerced to ['news'] before validateSchema (never trips on French 'Format invalide')
      const oneRes = await app.fetch(new Request(`http://localhost${actionUrl}`, {
        method: 'POST',
        headers: { origin: 'http://localhost', accept: 'application/json' },
        body: new URLSearchParams([['tags', 'news']]),
      }))
      expect(oneRes.status).toBe(200)
      expect(await oneRes.json()).toEqual({ ok: true, data: { tags: ['news'] } })

      // Unchecked group -> coerced to [] before validateSchema so custom French min(1) message is returned
      const noneRes = await app.fetch(new Request(`http://localhost${actionUrl}`, {
        method: 'POST',
        headers: { origin: 'http://localhost', accept: 'application/json' },
        body: new URLSearchParams([]),
      }))
      expect(noneRes.status).toBe(400)
      const body = await noneRes.json() as { fieldErrors?: Record<string, string> }
      expect(body.fieldErrors?.tags).toBe('Choisissez au moins une option')
    }
    finally {
      await app.dispose()
    }
  })
})
