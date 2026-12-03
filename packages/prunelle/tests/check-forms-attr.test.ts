import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const repoRoot = join(import.meta.dir, '../../..')

function makeApp(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-164-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
  writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false, privacyNotice: false } }\n`)
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  return dir
}

const emailSchemaAction = `
import { action } from 'prunelle/server'
const emailSchema = {
  '~standard': {
    version: 1 as const,
    vendor: 'test',
    validate: (value: unknown) => ({ value: value as { email: string } }),
    jsonSchema: {
      input: () => ({
        type: 'object',
        properties: { email: { type: 'string' } },
        required: ['email'],
        additionalProperties: false,
      }),
      output: () => ({ type: 'object' }),
    },
  },
}
export const save = action(emailSchema, async (data) => data, { protect: { rateLimit: { max: 10, windowMs: 60_000 } } })
`

describe('#164 HTML form attribute support in form field checks', () => {
  it('collects an outside input with form="f1" and ignores an inside input targeting another form', async () => {
    const dir = makeApp({
      'src/actions.ts': emailSchemaAction,
      'src/routes/index.tsx': `
        import { save } from '../actions'
        export default function Home() {
          return (
            <main>
              <form action={save} id="f1" method="post">
                <input name="other" form="elsewhere" />
                <button type="submit">Save</button>
              </form>
              <input name="email" form="f1" />
            </main>
          )
        }
      `,
    })
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.errors).toEqual([])
    await build({ root: dir, minify: false, prerender: false, copyPublic: false })
  })

  it('catches unknown fields on outside inputs targeting form="f1" and missing required fields when inside input targets elsewhere', async () => {
    const dir = makeApp({
      'src/actions.ts': emailSchemaAction,
      'src/routes/unknown.tsx': `
        import { save } from '../actions'
        export default function Unknown() {
          return (
            <main>
              <form action={save} id="f1" method="post"><button type="submit">Save</button></form>
              <input name="email" form="f1" />
              <input name="typo" form="f1" />
            </main>
          )
        }
      `,
      'src/routes/missing.tsx': `
        import { save } from '../actions'
        export default function Missing() {
          return (
            <main>
              <form action={save} id="f2" method="post">
                <input name="email" form="other-form" />
                <button type="submit">Save</button>
              </form>
            </main>
          )
        }
      `,
    })
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.errors.some(e => e.includes('[form/unknown-field]') && e.includes('"typo"'))).toBe(true)
    expect(res.errors.some(e => e.includes('[form/missing-field]') && e.includes('"email"'))).toBe(true)
  })

  it('collects outside controls via sibling components, nested inside another form, and tolerates dynamic form attributes', async () => {
    const dir = makeApp({
      'src/actions.ts': emailSchemaAction,
      'src/routes/component.tsx': `
        import { save } from '../actions'
        function ExternalEmail({ target }: { target: string }) {
          return <input name="email" form={target} />
        }
        export default function WithComp() {
          return (
            <main>
              <form action={save} id="f1" method="post"><button type="submit">Save</button></form>
              <ExternalEmail target="f1" />
            </main>
          )
        }
      `,
      'src/routes/cross-form.tsx': `
        import { save } from '../actions'
        export default function CrossForm() {
          return (
            <main>
              <form action={save} id="f1" method="post"><button type="submit">Save</button></form>
              <form id="f2" method="post">
                <input name="email" form="f1" />
              </form>
            </main>
          )
        }
      `,
      'src/routes/dynamic.tsx': `
        import { save } from '../actions'
        export default function Dynamic({ fid }: { fid: string }) {
          return (
            <main>
              <form action={save} id="f1" method="post">
                <input name="other" form={fid} />
                <button type="submit">Save</button>
              </form>
              <input name="email" form={fid} />
            </main>
          )
        }
      `,
    })
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.errors).toEqual([])
  })
})

describe('#401 form fields that come from a child expression', () => {
  const routes = {
    children: `
      import { save } from '../actions'
      function Wrap(props: { children?: unknown }) { return <form action={save} method="post">{props.children}<button type="submit">Go</button></form> }
      function Wrap2({ children }: { children?: unknown }) { return <form action={save} method="post">{children}<button type="submit">Go</button></form> }
      export default function Home() { return <main><Wrap><input name="email" /></Wrap><Wrap2><input name="email" /></Wrap2></main> }
    `,
    variable: `
      import { save } from '../actions'
      const fields = <input name="email" />
      export default function Home() { return <form action={save} method="post">{fields}<button type="submit">Go</button></form> }
    `,
    call: `
      import { save } from '../actions'
      function renderFields() { return <input name="email" /> }
      export default function Home() { return <form action={save} method="post"><div>{renderFields()}</div><button type="submit">Go</button></form> }
    `,
  }

  for (const [name, source] of Object.entries(routes)) {
    it(`does not report a missing field for ${name}`, async () => {
      const dir = makeApp({ 'src/actions.ts': emailSchemaAction, 'src/routes/index.tsx': source })
      const res = await checkProject(dir, { skipTypecheck: true })
      expect(res.errors).toEqual([])
    })
  }

  it('still reports a missing field when the children are literal and lack it', async () => {
    const dir = makeApp({
      'src/actions.ts': emailSchemaAction,
      'src/routes/index.tsx': `
        import { save } from '../actions'
        export default function Home() { return <form action={save} method="post"><p>hello</p><button type="submit">Go</button></form> }
      `,
    })
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.errors.some(e => e.includes('form/missing-field'))).toBe(true)
  })

  it('still reports a missing field when the child expressions are text: a label, an error message, a translation', async () => {
    const dir = makeApp({
      'src/actions.ts': emailSchemaAction,
      'src/routes/index.tsx': `
        import { save } from '../actions'
        const t = (key: string) => key
        export default function Home({ label, errors }: { label: string, errors: { email?: string } }) {
          return <form action={save} method="post"><h2>{t('title')}</h2><label>{label}</label><p>{errors.email}</p><button type="submit">Go</button></form>
        }
      `,
    })
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.errors.some(e => e.includes('form/missing-field'))).toBe(true)
  })
})
