import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { walkRoutes } from '../src/build/files'
import { ModuleGraph } from '../src/build/graph'
import { checkProject } from '../src/cli/check'
import { checkAppForms } from '../src/cli/check-forms'
import { checkAppLinks } from '../src/cli/check-links'
import { inspectProject } from '../src/cli/inspect'
import { analyzeModule, checkRouteCompliance, compileDom, compileSsr } from '../src/compiler/index'
import { findPrivateEnv, readsPrivateEnv } from '../src/compiler/server-only'
import { offsetToLineCol } from '../src/compiler/shared'
import { collectPrunelleDiagnostics } from '../src/ts-plugin/diagnostics'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const tempDirs: string[] = []

function makeApp(prefix: string, files: Record<string, string>, linkPkg = false): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  if (linkPkg) {
    mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
    symlinkSync(join(REPO_ROOT, 'packages/prunelle'), join(dir, 'node_modules/prunelle'), 'dir')
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

describe('#62.1 checkBrowserGlobals branch-scoped guards & anonymous defaults', () => {
  const warningsOf = (code: string): string[] =>
    analyzeModule('Page.tsx', code).warnings.map(w => w.message)

  test('does not let a typeof window check in onClick or another branch suppress unguarded reads', () => {
    const clickGuard = warningsOf(`
      export default function Page() {
        const w = window.innerWidth
        return <button type="button" onClick={() => { if (typeof window !== 'undefined') window.scrollTo(0, 0) }}>{w}</button>
      }
    `)
    expect(clickGuard.some(m => m.includes('`window` read while <Page> renders'))).toBe(true)

    const outsideIf = warningsOf(`
      export default function Page() {
        if (typeof window !== 'undefined') { void window.innerWidth }
        const h = document.title
        return <p>{h}</p>
      }
    `)
    expect(outsideIf.some(m => m.includes('`document` read while <Page> renders'))).toBe(true)

    const wrongGlobalGuard = warningsOf(`
      export default function Page() {
        const x = typeof localStorage !== 'undefined' ? window.innerWidth : 0
        return <p>{x}</p>
      }
    `)
    expect(wrongGlobalGuard.some(m => m.includes('`window` read while <Page> renders'))).toBe(true)
  })

  test('respects branch-scoped IfStatement, early-return, ternary, LogicalExpression, and typeof window guarding DOM globals', () => {
    expect(warningsOf(`
      export default function Page() {
        if (typeof window === 'undefined') return <p>ssr</p>
        return <p>{window.innerWidth} {document.title} {localStorage.getItem('k')}</p>
      }
    `)).toEqual([])

    expect(warningsOf(`
      export default function Page() {
        const a = typeof window !== 'undefined' && document.title
        const b = typeof localStorage === 'undefined' || localStorage.getItem('k')
        const c = typeof window === 'undefined' ? 0 : window.innerHeight
        return <p>{String(a)}{String(b)}{c}</p>
      }
    `)).toEqual([])
  })

  test('checks anonymous export default function () and export default () => components', () => {
    const anonFn = warningsOf(`export default function () { return <p>{window.innerWidth}</p> }`)
    expect(anonFn.some(m => m.includes('`window` read while <default> renders'))).toBe(true)

    const anonArrow = warningsOf(`export default () => <p>{document.title}</p>`)
    expect(anonArrow.some(m => m.includes('`document` read while <default> renders'))).toBe(true)
  })
})

describe('#62.2 check-forms cross-file locations, UI non-inputs, layout forms, and strict props param', () => {
  const signupAction = `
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
              role: { type: 'string', enum: ['user', 'admin'] },
            },
          }),
        },
      },
    }
    export const signup = action(schema, async v => v, { protect: { honeypot: true } })
    export const unguarded = action(async () => 'ok')
  `

  test('reports real file and line:col for cross-file field components and select options', async () => {
    const dir = makeApp('prunelle-forms-cross-', {
      'src/actions/signup.ts': signupAction,
      'src/components/Fields.tsx': [
        'export function EmailField() {',
        '  return <input name="emial" />',
        '}',
        'export function RoleSelect() {',
        '  return (',
        '    <select name="role">',
        '      <option value="user">User</option>',
        '      <option value="root">Root</option>',
        '    </select>',
        '  )',
        '}',
      ].join('\n'),
      'src/routes/index.tsx': [
        `import { signup } from '../actions/signup'`,
        `import { EmailField, RoleSelect } from '../components/Fields'`,
        `export default function Page() {`,
        `  return <form action={signup} method="post"><EmailField /><RoleSelect /></form>`,
        `}`,
      ].join('\n'),
    }, true)

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles) {
      graph.load(f)
      for (const dep of graph.localDeps(f))
        graph.load(dep)
    }

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.errors.some(e => e.startsWith('src/components/Fields.tsx:2:') && e.includes('[form/unknown-field]'))).toBe(true)
    expect(res.warnings.some(w => w.startsWith('src/components/Fields.tsx:8:') && w.includes('[form/invalid-option]'))).toBe(true)
  })

  test('pure external UI components do not set hasOpaqueFields while unknown external components still do', async () => {
    const dir = makeApp('prunelle-forms-ui-', {
      'src/actions/signup.ts': signupAction,
      'src/routes/missing.tsx': [
        `import { Button, Card, Stack } from '@prunellejs/ui'`,
        `import { Icon } from '@prunellejs/icons'`,
        `import { signup } from '../actions/signup'`,
        `export default function Missing() {`,
        `  return (`,
        `    <form action={signup} method="post">`,
        `      <Stack><Card><input name="email" /><Button type="submit"><Icon name="send" />Send</Button></Card></Stack>`,
        `    </form>`,
        `  )`,
        `}`,
      ].join('\n'),
      'src/routes/opaque.tsx': [
        `import { CustomRolePicker } from 'third-party-forms'`,
        `import { signup } from '../actions/signup'`,
        `export default function Opaque() {`,
        `  return <form action={signup} method="post"><input name="email" /><CustomRolePicker /></form>`,
        `}`,
      ].join('\n'),
    }, true)

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(res.errors.some(e => e.startsWith('src/routes/missing.tsx:') && e.includes('[form/missing-field]') && e.includes('"role"'))).toBe(true)
    expect(res.errors.some(e => e.startsWith('src/routes/opaque.tsx:') && e.includes('[form/missing-field]'))).toBe(false)
  })

  test('checks layout forms and components imported by _layout.tsx for [action/unguarded-public-form]', async () => {
    const dir = makeApp('prunelle-forms-layout-', {
      'src/actions/signup.ts': signupAction,
      'src/components/Newsletter.tsx': [
        `import { unguarded } from '../actions/signup'`,
        `export function Newsletter() {`,
        `  return <form action={unguarded} method="post"><button type="submit">Join</button></form>`,
        `}`,
      ].join('\n'),
      'src/routes/_layout.tsx': [
        `import { Newsletter } from '../components/Newsletter'`,
        `export default function Layout({ children }: { children?: unknown }) {`,
        `  return <div>{children}<Newsletter /></div>`,
        `}`,
      ].join('\n'),
      'src/routes/index.tsx': `export default function Home() { return <main>Home</main> }\n`,
    }, true)

    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.warnings.some(w => w.startsWith('src/components/Newsletter.tsx:') && w.includes('[action/unguarded-public-form]'))).toBe(true)
  })

  test('resolveStaticStringAttr only resolves member access on the actual props parameter', async () => {
    const dir = makeApp('prunelle-forms-props-', {
      'src/actions/signup.ts': signupAction,
      'src/components/TrickyField.tsx': [
        `export function TrickyField(props: { name: string }) {`,
        `  const config = { name: 'bogus_dynamic' }`,
        `  return <div><input name={props.name} /><input name={config.name} /></div>`,
        `}`,
      ].join('\n'),
      'src/routes/index.tsx': [
        `import { signup } from '../actions/signup'`,
        `import { TrickyField } from '../components/TrickyField'`,
        `export default function Page() {`,
        `  return <form action={signup} method="post"><TrickyField name="email" /></form>`,
        `}`,
      ].join('\n'),
    }, true)

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles) {
      graph.load(f)
      for (const dep of graph.localDeps(f))
        graph.load(dep)
    }

    const res = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    // `props.name` resolved to "email", while `config.name` is treated as opaque (dynamic), NOT mis-resolved to "email" or missing-field.
    expect(res.errors).toEqual([])
  })
})

describe('#62.3 cacheability transitive private reads, auth headers, ip, layout load, RNG/sync I/O', () => {
  test('catches transitive <ConsentGate>, getActionError(), authorization header, ctx.ip, and layout load() in cached routes', async () => {
    const dir = makeApp('prunelle-cache-trans-', {
      'src/components/AdBox.tsx': `import { ConsentGate } from 'prunelle'\nexport function AdBox() { return <ConsentGate category="ads"><p>ad</p></ConsentGate> }\n`,
      'src/lib/flash.ts': `import { getActionError } from 'prunelle/server'\nexport function readFlash() { return getActionError() }\n`,
      'src/routes/_layout.tsx': [
        `import type { RequestContext } from 'prunelle/server'`,
        `export function load(ctx: RequestContext) { return { ip: ctx.ip } }`,
        `export default function Layout({ children }: { children?: unknown }) { return <main>{children}</main> }`,
      ].join('\n'),
      'src/routes/a.tsx': [
        `import { AdBox } from '../components/AdBox'`,
        `export const cache = '1h'`,
        `export default function A() { return <section><AdBox /></section> }`,
      ].join('\n'),
      'src/routes/b.tsx': [
        `import { readFlash } from '../lib/flash'`,
        `export const cache = '1h'`,
        `export default function B() { return <p>{String(readFlash())}</p> }`,
      ].join('\n'),
      'src/routes/c.tsx': [
        `import type { RequestContext } from 'prunelle/server'`,
        `export const cache = '1h'`,
        `export function load(ctx: RequestContext) { return { auth: ctx.headers.get('Authorization') } }`,
        `export default function C() { return <p>c</p> }`,
      ].join('\n'),
    }, true)

    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.ok).toBe(false)
    expect(checked.errors.some(e => e.includes('<ConsentGate>'))).toBe(true)
    expect(checked.errors.some(e => e.includes('getActionError()'))).toBe(true)
    expect(checked.errors.some(e => e.includes(`ctx.headers.get('authorization')`))).toBe(true)
    expect(checked.errors.some(e => e.includes('ctx.ip') && e.includes('_layout.tsx'))).toBe(true)
  })

  test('marks routes using Math.random, crypto.randomUUID, crypto.getRandomValues, Bun.randomUUIDv7, readFileSync, or bun:sqlite as non-cacheable', async () => {
    const dir = makeApp('prunelle-cache-rng-', {
      'src/routes/pure.tsx': `export default function Pure() { return <p>static</p> }\n`,
      'src/routes/rand.tsx': `export default function Rand() { return <p>{Math.random()}</p> }\n`,
      'src/routes/uuid.tsx': `export default function Uuid() { return <p>{crypto.randomUUID()}</p> }\n`,
      'src/routes/rng-bytes.tsx': `export default function Rng() { const b = new Uint8Array(4); crypto.getRandomValues(b); return <p>{b[0]}</p> }\n`,
      'src/routes/bun-uuid.tsx': `export default function BunUuid() { return <p>{Bun.randomUUIDv7()}</p> }\n`,
      'src/routes/sync-io.tsx': `import { readFileSync } from 'node:fs'\nexport default function SyncIo() { return <p>{readFileSync('/tmp/x', 'utf8')}</p> }\n`,
      'src/routes/db.tsx': `import { Database } from 'bun:sqlite'\nexport default function Db() { void Database; return <p>db</p> }\n`,
    }, true)

    const report = await inspectProject(dir)
    const byPath = new Map(report.routes.map(r => [r.path, r]))
    expect(byPath.get('/pure')?.cacheable).toBe(true)
    expect(byPath.get('/rand')?.cacheable).toBeUndefined()
    expect(byPath.get('/uuid')?.cacheable).toBeUndefined()
    expect(byPath.get('/rng-bytes')?.cacheable).toBeUndefined()
    expect(byPath.get('/bun-uuid')?.cacheable).toBeUndefined()
    expect(byPath.get('/sync-io')?.cacheable).toBeUndefined()
    expect(byPath.get('/db')?.cacheable).toBeUndefined()
  })
})

describe('#62.4 signal-reads, check-links, mistakes, server-only', () => {
  test('signal-reads catches template literals & switch discriminants and allows typeof/void', () => {
    expect(() => compileSsr('A.tsx', `
      import { signal } from 'prunelle'
      export default function A() { const count = signal(0); const msg = \`n=\${count}\`; return <p>{msg}</p> }
    `)).toThrow(/count without \.value/)

    expect(() => compileSsr('B.tsx', `
      import { signal } from 'prunelle'
      export default function B() { const tab = signal('a'); switch (tab) { case 'a': return <p>a</p> } return <p>b</p> }
    `)).toThrow(/tab without \.value/)

    expect(() => compileSsr('C.tsx', `
      import { signal } from 'prunelle'
      export default function C() {
        const count = signal(0)
        void count
        const t = typeof count
        return <p>{typeof count}{t}{count.value}</p>
      }
    `)).not.toThrow()
  })

  test('mistakes refuses children attribute on non-void HTML elements but allows it on components', () => {
    expect(() => compileSsr('A.tsx', `export default function A() { return <div children="hello" /> }`)).toThrow(/children attribute on <div>.*pass children between tags/)
    expect(() => compileDom('A.tsx', `export default function A() { return <p children={123} /> }`)).toThrow(/children attribute on <p>.*pass children between tags/)
    expect(() => compileSsr('B.tsx', `const Card = (p: { children?: string }) => <div>{p.children}</div>\nexport default function B() { return <Card children="ok" /> }`)).not.toThrow()
  })

  test('server-only detects private import.meta.env while allowing PUBLIC_*, MODE, DEV, PROD', () => {
    const priv = analyzeModule('a.ts', `export const k = import.meta.env.SECRET_KEY`)
    expect(readsPrivateEnv(priv.program)).toBe(true)
    expect(findPrivateEnv(priv.program)?.source).toBe('import.meta')

    const bare = analyzeModule('b.ts', `export const all = import.meta.env`)
    expect(readsPrivateEnv(bare.program)).toBe(true)

    const safe = analyzeModule('c.ts', `export const ok = [import.meta.env.PUBLIC_URL, import.meta.env.MODE, import.meta.env.DEV, import.meta.env.PROD]`)
    expect(readsPrivateEnv(safe.program)).toBe(false)
  })

  test('check-links validates direct redirect() calls and template literal static suffix segments', async () => {
    const root = makeApp('prunelle-links-v053-', {
      'src/routes/about.tsx': `export default function About() { return <p>About</p> }\n`,
      'src/routes/users/[id]/settings.tsx': `export default function Settings() { return <p>Settings</p> }\n`,
      'src/routes/posts/[slug].tsx': `export default function Post() { return <p>Post</p> }\n`,
      'src/routes/go.ts': [
        `import { redirect } from 'prunelle/server'`,
        `export function GET() { return Math.random() > 0.5 ? redirect('/about') : redirect('/abot') }`,
      ].join('\n'),
      'src/routes/index.tsx': [
        `export default function Home({ id, slug, tab }: Record<string, string>) {`,
        `  return (`,
        `    <div>`,
        `      <a href={\`/users/\${id}/settings\`}>Valid suffix</a>`,
        `      <a href={\`/users/\${id}/settings?tab=\${tab}\`}>Valid suffix + query</a>`,
        `      <a href={\`/users/\${id}/setings\`}>Broken suffix typo</a>`,
        `      <a href={\`/posts/\${slug}/edit\`}>Missing suffix route</a>`,
        `    </div>`,
        `  )`,
        `}`,
      ].join('\n'),
    })

    const routesDir = join(root, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const analyses = new Map()
    const sources = new Map()
    for (const f of routeFiles) {
      const code = await Bun.file(f).text()
      sources.set(f, code)
      analyses.set(f, analyzeModule(f, code))
    }

    const warnings = await checkAppLinks({
      root,
      routesDir,
      publicDir: join(root, 'public'),
      assetPrefix: '/_pru',
      config: {},
      plugins: [],
      routeFiles,
      analyses,
      sources,
    })

    expect(warnings.some(w => w.includes('src/routes/go.ts:') && w.includes('"/abot"'))).toBe(true)
    expect(warnings.some(w => w.includes('src/routes/index.tsx:6:') && w.includes('/setings'))).toBe(true)
    expect(warnings.some(w => w.includes('src/routes/index.tsx:7:') && w.includes('/edit'))).toBe(true)
    expect(warnings).toHaveLength(3)
  })
})

describe('#62.5 compliance updates (RGPD media/links, RGAA img-alt/map-id/scoped-labels/callbacks, LCEN locales)', () => {
  const rulesOf = (code: string): string[] =>
    analyzeModule('Page.tsx', code).warnings.map(w => w.rule).filter((r): r is NonNullable<typeof r> => r !== undefined)

  test('rgpd/third-party-url covers img src/srcset, video, audio, source, object, embed, modulepreload, and icon', () => {
    expect(rulesOf(`export default function P() { return <img width="1" height="1" src="https://cdn.example.com/a.jpg" alt="a" /> }`)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf(`export default function P() { return <img width="1" height="1" src="/a.jpg" srcset="/a.jpg 1x, https://cdn.example.com/a@2x.jpg 2x" alt="a" /> }`)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf(`export default function P() { return <video muted src="https://cdn.example.com/v.mp4" /> }`)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf(`export default function P() { return <audio src="https://cdn.example.com/a.mp3" /> }`)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf(`export default function P() { return <picture><source src="https://cdn.example.com/a.webp" /></picture> }`)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf(`export default function P() { return <object data="https://cdn.example.com/doc.pdf" /> }`)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf(`export default function P() { return <embed src="https://cdn.example.com/doc.pdf" /> }`)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf(`export default function P() { return <link rel="modulepreload" href="https://cdn.example.com/app.js" /> }`)).toEqual(['rgpd/third-party-url'])
    expect(rulesOf(`export default function P() { return <link rel="icon" href="https://cdn.example.com/favicon.ico" /> }`)).toEqual(['rgpd/third-party-url'])
  })

  test('rgaa/img-alt flags alt={undefined} and alt={false}', () => {
    expect(rulesOf(`export default function P() { return <img width="1" height="1" src="/a.png" alt={undefined} /> }`)).toEqual(['rgaa/img-alt'])
    expect(rulesOf(`export default function P() { return <img width="1" height="1" src="/a.png" alt={false} /> }`)).toEqual(['rgaa/img-alt'])
    expect(rulesOf(`export default function P() { return <img width="1" height="1" src="/a.png" alt="" /> }`)).toEqual([])
  })

  test('rgaa/duplicate-id flags static id inside .map() and allows dynamic ids', () => {
    expect(rulesOf(`export default function P({ items }: { items: string[] }) { return <ul>{items.map(i => <li id="row">{i}</li>)}</ul> }`)).toEqual(['rgaa/duplicate-id'])
    expect(rulesOf(`export default function P({ items }: { items: string[] }) { return <ul>{items.map((i, idx) => <li id={\`row-\${idx}\`}>{i}</li>)}</ul> }`)).toEqual([])
  })

  test('rgaa/form-label scopes labelTargets per component and rgaa/nested-control resets on callbacks', () => {
    expect(rulesOf(`
      export function A() { return <label for="email">Email</label> }
      export function B() { return <input id="email" type="email" autocomplete="email" /> }
    `)).toEqual(['rgaa/form-label'])

    expect(rulesOf(`
      const open = (_x: unknown) => {}
      export default function P() {
        return <button type="button" onClick={() => open(<a href="/">x</a>)}>Open</button>
      }
    `)).toEqual([])

    expect(rulesOf(`
      const open = (_x: unknown) => {}
      export default function P() {
        return <button type="button"><span onClick={() => open(<a href="/">x</a>)} onKeyDown={() => {}}>Open</span></button>
      }
    `)).toEqual([])
  })

  test('lcen/legal-notice recognizes localized legal notice routes', () => {
    expect(checkRouteCompliance(['/', '/fr/mentions-legales'])).toEqual([])
    expect(checkRouteCompliance(['/', '/:locale/mentions-legales'])).toEqual([])
    expect(checkRouteCompliance(['/', '/:lang?/legal'])).toEqual([])
    expect(checkRouteCompliance(['/', '/[lang]/mentions-legales'])).toEqual([])
    expect(checkRouteCompliance(['/', '/[[lang]]/mentions-legales'])).toEqual([])
    expect(checkRouteCompliance(['/', '/about'])).toHaveLength(1)
  })

  test.each([['/cgv'], ['/cgu'], ['/fr/cgv']])('lcen/legal-notice does not take terms of sale or use at %p for the legal notice', (terms) => {
    expect(checkRouteCompliance(['/', terms])).toHaveLength(1)
  })
})

describe('#62.6 ts-plugin parity & prunelle.config.ts discovery', () => {
  test('ts-plugin reports invalid cache, NODE_ENV, server-only imports, private env, interactive special files, and co-located actions', () => {
    const badCache = collectPrunelleDiagnostics('/app/src/routes/index.tsx', `export const cache = 'forever'\nexport default function P() { return <p>hi</p> }\n`, { projectRoot: '/app' })
    expect(badCache.some(d => d.category === 'error' && d.message.includes('invalid cache duration'))).toBe(true)

    const nodeEnv = collectPrunelleDiagnostics('/app/src/routes/index.tsx', `export default function P() { return <p>{process.env.NODE_ENV}</p> }\n`, { projectRoot: '/app' })
    expect(nodeEnv.some(d => d.category === 'warning' && d.message.includes('process.env.NODE_ENV read in'))).toBe(true)

    const serverImp = collectPrunelleDiagnostics('/app/src/Counter.tsx', `import { readFileSync } from 'node:fs'\nimport { signal } from 'prunelle'\nexport function Counter() { const n = signal(0); return <button type="button" onClick={() => { void readFileSync; n.value++ }}>{n.value}</button> }\n`, { projectRoot: '/app' })
    expect(serverImp.some(d => d.category === 'error' && d.message.includes('server-only module "node:fs"'))).toBe(true)

    const privEnv = collectPrunelleDiagnostics('/app/src/Counter.tsx', `import { signal } from 'prunelle'\nexport function Counter() { const n = signal(import.meta.env.SECRET); return <button type="button" onClick={() => n.value = 'x'}>{n.value}</button> }\n`, { projectRoot: '/app' })
    expect(privEnv.some(d => d.category === 'error' && d.message.includes('import.meta.env'))).toBe(true)

    const badLayout = collectPrunelleDiagnostics('/app/src/routes/_layout.tsx', `import { signal } from 'prunelle'\nexport default function Layout({ children }: { children?: unknown }) { const n = signal(0); return <div onClick={() => n.value++}>{children}</div> }\n`, { projectRoot: '/app' })
    expect(badLayout.some(d => d.category === 'error' && d.message.includes('renders on the server only'))).toBe(true)

    const colocated = collectPrunelleDiagnostics('/app/src/Form.tsx', `import { signal } from 'prunelle'\nimport { action } from 'prunelle/server'\nexport const save = action(async () => 'ok')\nexport default function Form() { const n = signal(0); return <button type="button" onClick={() => n.value++}>{n.value}</button> }\n`, { projectRoot: '/app' })
    expect(colocated.some(d => d.category === 'error' && d.message.includes('exports server action "save"'))).toBe(true)
  })

  test('prunelle check discovers and analyzes prunelle.config.ts', async () => {
    const dir = makeApp('prunelle-check-cfg-', {
      'prunelle.config.ts': `import { createRateLimiter } from '@prunellejs/auth'\nvoid createRateLimiter\nexport default { compliance: { legalNotice: false } }\n`,
      'src/routes/index.tsx': `export default function Home() { return <main>ok</main> }\n`,
    })
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.warnings.some(w => w.startsWith('prunelle.config.ts:') && w.includes('createRateLimiter'))).toBe(true)
  })

  test('prunelle check warns when a file imports the removed @prunellejs/cms package (#378)', async () => {
    const dir = makeApp('prunelle-check-cms-removed-', {
      'prunelle.config.ts': `import { cms } from '@prunellejs/cms'\nvoid cms\nexport default { compliance: { legalNotice: false } }\n`,
      'src/routes/index.tsx': `export default function Home() { return <main>ok</main> }\n`,
    })
    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.warnings.some(w => w.startsWith('prunelle.config.ts:') && w.includes('@prunellejs/cms was removed'))).toBe(true)
  })
})

describe('#63 compiler performance: lazy ExprContext, O(1) dom alias resolution, O(log N) offsetToLineCol', () => {
  test('caches ExprContext lazily on ModuleAnalysis across compileSsr and compileDom', () => {
    const src = `export default function Card({ title }: { title: string }) { return <section><h1>{title}</h1></section> }\n`
    const analysis = analyzeModule('Card.tsx', src)
    expect(analysis.exprContext).toBeUndefined()

    compileSsr('Card.tsx', src, { analysis })
    const ssrCtx = analysis.exprContext
    expect(ssrCtx).toBeDefined()

    compileDom('Card.tsx', src, { analysis })
    expect(analysis.exprContext).toBe(ssrCtx)
  })

  test('compiles deeply nested DOM trees in linear time with zero leftover __SUB_ placeholders', () => {
    const depth = 120
    let inner = '<span>{x}</span>'
    for (let i = 0; i < depth; i++)
      inner = `<div data-d="${i}" title={x}>${inner}</div>`
    const src = `export default function Deep({ x }: { x: string }) { return ${inner} }\n`

    const t0 = performance.now()
    const out = compileDom('Deep.tsx', src).code
    const elapsed = performance.now() - t0
    expect(elapsed).toBeLessThan(1000)
    expect(out).not.toContain('__SUB_')
    expect(out).toContain('__template(')
  })

  test('offsetToLineCol matches exact linear scan across edge cases and large files', () => {
    const sample = 'ab\ncd\r\nef\n'
    const linear = (code: string, offset: number): { line: number, col: number } => {
      let line = 1
      let col = 1
      const end = Math.min(Math.max(0, offset), code.length)
      for (let i = 0; i < end; i++) {
        if (code.charCodeAt(i) === 10) { line++; col = 1 }
        else { col++ }
      }
      return { line, col }
    }
    for (let off = -2; off <= sample.length + 2; off++)
      expect(offsetToLineCol(sample, off)).toEqual(linear(sample, off))

    const large = Array.from({ length: 5000 }, (_, i) => `const line_${i} = ${i}`).join('\n')
    const probeOffset = large.indexOf('line_4321')
    expect(offsetToLineCol(large, probeOffset)).toEqual({ line: 4322, col: 7 })
  })
})
