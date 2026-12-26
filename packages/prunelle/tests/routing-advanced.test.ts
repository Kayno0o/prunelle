// Tests for issue #1: route groups `(name)/`, optional segments `[[param]]`, and param matchers `[id=integer]`.

import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { srcChangeKind } from '../src/dev/watchers'
import { href } from '../src/href'
import { formatInspectReport, inspectProject } from '../src/cli/inspect'
import { Router } from '../src/server/router'
import { testApp } from '../src/test/index'

const PRUNELLE_PKG_DIR = join(import.meta.dir, '..')
const tempDirs: string[] = []

function makeApp(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
  for (const [file, content] of Object.entries(files)) {
    const abs = join(dir, file)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

describe('Router precedence with matchers, optionals, and catch-alls (#1)', () => {
  it('enforces static > matched param > param > optional > catch-all and falls through on matcher rejection', () => {
    const router = new Router<string>({
      integer: v => /^\d+$/.test(v),
      uuid: v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
      slug: v => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v),
      hex: v => /^[0-9a-f]+$/i.test(v),
    })
    router.add('/items/*rest', 'catchall')
    router.add('/items/*path=slug', 'matched-catchall')
    router.add('/items/:opt?', 'optional')
    router.add('/items/:any', 'param')
    router.add('/items/:slug=slug', 'slug-param')
    router.add('/items/:id=integer', 'int-param')
    router.add('/items/featured', 'static')

    expect(router.match('/items/featured')).toEqual({ data: 'static', params: {} })
    expect(router.match('/items/42')).toEqual({ data: 'int-param', params: { id: '42' } })
    expect(router.match('/items/hello-world')).toEqual({ data: 'slug-param', params: { slug: 'hello-world' } })
    expect(router.match('/items/Hello_World')).toEqual({ data: 'param', params: { any: 'Hello_World' } })
    expect(router.match('/items')).toEqual({ data: 'optional', params: {} })
    expect(router.match('/items/a/b-c')).toEqual({ data: 'matched-catchall', params: { path: 'a/b-c' } })
    expect(router.match('/items/a/BAD_SEG')).toEqual({ data: 'catchall', params: { rest: 'a/BAD_SEG' } })
  })

  it('matches optional segments in the middle, at the end, and with trailing slashes', () => {
    const router = new Router<string>()
    router.add('/:lang?/about', 'about')
    router.add('/:slug', 'slug')
    router.add('/blog/:page=integer?', 'blog')

    expect(router.match('/about')).toEqual({ data: 'about', params: {} })
    expect(router.match('/about/')).toEqual({ data: 'about', params: {} })
    expect(router.match('/fr/about')).toEqual({ data: 'about', params: { lang: 'fr' } })
    expect(router.match('/fr/about/')).toEqual({ data: 'about', params: { lang: 'fr' } })
    expect(router.match('/other')).toEqual({ data: 'slug', params: { slug: 'other' } })
    expect(router.match('/blog')).toEqual({ data: 'blog', params: {} })
    expect(router.match('/blog/')).toEqual({ data: 'blog', params: {} })
    expect(router.match('/blog/3')).toEqual({ data: 'blog', params: { page: '3' } })
    expect(router.match('/blog/not-a-number')).toBeUndefined()
  })

  it('breaks same-rank custom matcher ties by deeper segment specificity rather than registration order', () => {
    const router = new Router<string>({
      a: v => /^[a-z]+$/.test(v),
      b: v => v.length >= 2,
    })
    router.add('/:x=a/:rest', 'param-second')
    router.add('/:y=b/settings', 'static-second')

    // Both `a` and `b` match `team` (rank 8), so the static second segment (`settings`) must win over `:rest`.
    expect(router.match('/team/settings')).toEqual({ data: 'static-second', params: { y: 'team' } })
    expect(router.match('/team/other')).toEqual({ data: 'param-second', params: { x: 'team', rest: 'other' } })
  })

  it('#413 answers repeated trailing slashes alike: none of them matches', () => {
    const router = new Router<string>()
    router.add('/', 'home')
    router.add('/about', 'about')
    expect(router.match('/')).toEqual({ data: 'home', params: {} })
    expect(router.match('/about/')).toEqual({ data: 'about', params: {} })
    expect(router.match('//')).toBeUndefined()
    expect(router.match('/about//')).toBeUndefined()
  })
})

describe('Route groups (name)/, optional segments [[param]], and param matchers (#1)', () => {
  it('groups routes under (name)/ layouts and middlewares without adding URL segments', async () => {
    const root = makeApp('prunelle-groups-', {
      'src/routes/_layout.tsx': `
        export default function RootLayout({ children }: { children: unknown }) {
          return <div data-layout="root">{children}</div>
        }
      `,
      'src/routes/(marketing)/_layout.tsx': `
        export default function MarketingLayout({ children }: { children: unknown }) {
          return <section data-layout="marketing">{children}</section>
        }
      `,
      'src/routes/(marketing)/_middleware.ts': `
        import type { Middleware } from 'prunelle/server'
        const mw: Middleware = async (ctx, next) => {
          const res = await next()
          res.headers.set('x-group', 'marketing')
          return res
        }
        export default mw
      `,
      'src/routes/(marketing)/index.tsx': `
        export default function Home() {
          return <h1>Marketing Home</h1>
        }
      `,
      'src/routes/(a)/(b)/_layout.tsx': `
        export default function NestedLayout({ children }: { children: unknown }) {
          return <article data-layout="nested-b">{children}</article>
        }
      `,
      'src/routes/(a)/_middleware.ts': `
        import type { Middleware } from 'prunelle/server'
        const mw: Middleware = async (ctx, next) => {
          ctx.locals.trace = 'a'
          return next()
        }
        export default mw
      `,
      'src/routes/(a)/(b)/_middleware.ts': `
        import type { Middleware } from 'prunelle/server'
        const mw: Middleware = async (ctx, next) => {
          ctx.locals.trace = String(ctx.locals.trace ?? '') + '>b'
          return next()
        }
        export default mw
      `,
      'src/routes/(a)/(b)/page.tsx': `
        export default function NestedPage({ locals }: { locals: { trace?: string } }) {
          return <p>Nested trace={locals.trace}</p>
        }
      `,
      'src/routes/plain.tsx': `
        export default function Plain() {
          return <p>Plain page</p>
        }
      `,
    })

    const app = await testApp({ root })
    const home = await app.get('/')
    expect(home.status).toBe(200)
    expect(home.headers.get('x-group')).toBe('marketing')
    const homeHtml = await home.text()
    expect(homeHtml).toContain('data-layout="root"')
    expect(homeHtml).toContain('data-layout="marketing"')
    expect(homeHtml).toContain('Marketing Home')

    const nested = await app.get('/page')
    expect(nested.status).toBe(200)
    expect(nested.headers.get('x-group')).toBeNull()
    const nestedHtml = await nested.text()
    expect(nestedHtml).toContain('data-layout="root"')
    expect(nestedHtml).toContain('data-layout="nested-b"')
    expect(nestedHtml).toContain('Nested trace=a&gt;b')

    const plain = await app.get('/plain')
    expect(plain.status).toBe(200)
    expect(plain.headers.get('x-group')).toBeNull()
    expect(await plain.text()).not.toContain('data-layout="marketing"')

    // Unmatched URL must NOT execute `(marketing)` or `(a)` group middleware.
    const missing = await app.get('/does-not-exist')
    expect(missing.status).toBe(404)
    expect(missing.headers.get('x-group')).toBeNull()
  })

  it('serves optional segments, built-in matchers (integer, uuid, slug), catch-all matchers, and custom app matchers', async () => {
    const root = makeApp('prunelle-matchers-', {
      'src/params/hex.ts': `
        export function match(value: string): boolean {
          return /^[0-9a-f]{4}$/i.test(value)
        }
      `,
      'src/params/code.ts': `
        export default function isCode(value: string): boolean {
          return /^SKU-\\d+$/.test(value)
        }
      `,
      'src/routes/[[lang]]/about.tsx': `
        import type { PageProps } from 'prunelle/server'
        export default function About({ params }: PageProps<'/[[lang]]/about'>) {
          return <p>About lang={params.lang ?? 'default'}</p>
        }
      `,
      'src/routes/blog/[[page=integer]].tsx': `
        import type { PageProps } from 'prunelle/server'
        export default function Blog({ params }: PageProps<'/blog/[[page=integer]]'>) {
          return <p>Blog page={params.page ?? '1'}</p>
        }
      `,
      'src/routes/users/[id=integer].tsx': `
        import type { PageProps } from 'prunelle/server'
        export default function UserById({ params }: PageProps<'/users/[id=integer]'>) {
          return <p>User int={params.id}</p>
        }
      `,
      'src/routes/users/[id=uuid].tsx': `
        import type { PageProps } from 'prunelle/server'
        export default function UserByUuid({ params }: PageProps<'/users/[id=uuid]'>) {
          return <p>User uuid={params.id}</p>
        }
      `,
      'src/routes/users/[slug=slug].tsx': `
        import type { PageProps } from 'prunelle/server'
        export default function UserBySlug({ params }: PageProps<'/users/[slug=slug]'>) {
          return <p>User slug={params.slug}</p>
        }
      `,
      'src/routes/colors/[color=hex].tsx': `
        export default function Color({ params }: { params: { color: string } }) {
          return <p>Hex={params.color}</p>
        }
      `,
      'src/routes/products/[sku=code].tsx': `
        export default function Product({ params }: { params: { sku: string } }) {
          return <p>SKU={params.sku}</p>
        }
      `,
      'src/routes/docs/[...path=slug].tsx': `
        export default function Docs({ params }: { params: { path: string } }) {
          return <p>Docs={params.path}</p>
        }
      `,
    })

    const app = await testApp({ root })

    // Optional middle segment + trailing slash
    expect(await (await app.get('/about')).text()).toContain('About lang=default')
    expect(await (await app.get('/about/')).text()).toContain('About lang=default')
    expect(await (await app.get('/fr/about')).text()).toContain('About lang=fr')
    expect(await (await app.get('/fr/about/')).text()).toContain('About lang=fr')

    // Optional matched segment at end
    expect(await (await app.get('/blog')).text()).toContain('Blog page=1')
    expect(await (await app.get('/blog/7')).text()).toContain('Blog page=7')
    expect((await app.get('/blog/not-int')).status).toBe(404)

    // Built-in integer > uuid > slug fallthrough and 404
    expect(await (await app.get('/users/42')).text()).toContain('User int=42')
    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    expect(await (await app.get(`/users/${uuid}`)).text()).toContain(`User uuid=${uuid}`)
    expect(await (await app.get('/users/alice-smith')).text()).toContain('User slug=alice-smith')
    expect((await app.get('/users/Bad_Name!')).status).toBe(404)

    // Custom app matchers (both `export function match` and `export default`)
    expect(await (await app.get('/colors/ff0a')).text()).toContain('Hex=ff0a')
    expect((await app.get('/colors/zzzz')).status).toBe(404)
    expect(await (await app.get('/products/SKU-99')).text()).toContain('SKU=SKU-99')
    expect((await app.get('/products/NOPE')).status).toBe(404)

    // Catch-all with matcher (each segment validated)
    expect(await (await app.get('/docs/getting-started/routing')).text()).toContain('Docs=getting-started/routing')
    expect((await app.get('/docs/getting-started/BAD_SEGMENT')).status).toBe(404)
  })

  it('rejects unknown matchers, matchers without export, and route conflicts in both build and check', async () => {
    const unknownRoot = makeApp('prunelle-bad-matcher-', {
      'src/routes/items/[id=nonexistent].tsx': `export default function Item() { return <p>x</p> }`,
    })
    await expect(build({ root: unknownRoot })).rejects.toThrow(/unknown param matcher "nonexistent"/)
    const unknownCheck = await checkProject(unknownRoot, { skipTypecheck: true })
    expect(unknownCheck.ok).toBe(false)
    expect(unknownCheck.errors.some(e => e.includes('unknown param matcher "nonexistent"'))).toBe(true)

    const badExportRoot = makeApp('prunelle-empty-matcher-', {
      'src/params/broken.ts': `export const helper = 123`,
      'src/routes/items/[id=broken].tsx': `export default function Item() { return <p>x</p> }`,
    })
    await expect(build({ root: badExportRoot })).rejects.toThrow(/exports no param matcher/)
    const badExportCheck = await checkProject(badExportRoot, { skipTypecheck: true })
    expect(badExportCheck.ok).toBe(false)
    expect(badExportCheck.errors.some(e => e.includes('exports no param matcher'))).toBe(true)

    const groupConflictRoot = makeApp('prunelle-group-conflict-', {
      'src/routes/(a)/about.tsx': `export default function A() { return <p>A</p> }`,
      'src/routes/(b)/about.tsx': `export default function B() { return <p>B</p> }`,
    })
    await expect(build({ root: groupConflictRoot })).rejects.toThrow(/conflicting routes.*\(a\)\/about\.tsx.*\(b\)\/about\.tsx/)
    const groupConflictCheck = await checkProject(groupConflictRoot, { skipTypecheck: true })
    expect(groupConflictCheck.ok).toBe(false)
    expect(groupConflictCheck.errors.some(e => e.includes('(a)/about.tsx') && e.includes('(b)/about.tsx'))).toBe(true)

    const matcherConflictRoot = makeApp('prunelle-matcher-conflict-', {
      'src/routes/items/[id=integer].tsx': `export default function A() { return <p>A</p> }`,
      'src/routes/items/[num=integer].tsx': `export default function B() { return <p>B</p> }`,
    })
    await expect(build({ root: matcherConflictRoot })).rejects.toThrow(/conflicting routes/)
    const matcherConflictCheck = await checkProject(matcherConflictRoot, { skipTypecheck: true })
    expect(matcherConflictCheck.ok).toBe(false)
    expect(matcherConflictCheck.errors.some(e => e.includes('conflicting routes'))).toBe(true)
  })

  it('supports static export (--static) for optional and matched routes and reports groups/matchers/optionals in inspect', async () => {
    const root = makeApp('prunelle-static-opt-', {
      'src/routes/(marketing)/[[lang]]/about.tsx': `
        export function paths() { return ['/about', '/fr/about'] }
        export default function About({ params }: { params: { lang?: string } }) {
          return <h1>About {params.lang ?? 'en'}</h1>
        }
      `,
      'src/routes/(marketing)/posts/[id=integer].tsx': `
        export function paths() { return ['/posts/1', '/posts/2'] }
        export default function Post({ params }: { params: { id: string } }) {
          return <h1>Post {params.id}</h1>
        }
      `,
    })

    const report = await inspectProject(root)
    const aboutRoute = report.routes.find(r => r.path === '/:lang?/about')
    expect(aboutRoute?.groups).toEqual(['marketing'])
    expect(aboutRoute?.optionalParams).toEqual(['lang'])
    const postRoute = report.routes.find(r => r.path === '/posts/:id=integer')
    expect(postRoute?.groups).toEqual(['marketing'])
    expect(postRoute?.matchers).toEqual({ id: 'integer' })

    const text = formatInspectReport(report)
    expect(text).toContain('groups=[marketing]')
    expect(text).toContain('matchers=[id=integer]')
    expect(text).toContain('optional=[lang]')

    await build({ root, static: true })
    expect(existsSync(join(root, 'dist/about/index.html'))).toBe(true)
    expect(existsSync(join(root, 'dist/fr/about/index.html'))).toBe(true)
    expect(existsSync(join(root, 'dist/posts/1/index.html'))).toBe(true)
    expect(readFileSync(join(root, 'dist/about/index.html'), 'utf8')).toContain('About en')
    expect(readFileSync(join(root, 'dist/fr/about/index.html'), 'utf8')).toContain('About fr')
  })
})

/** An app `prunelle check` typechecks: a tsconfig.json and bun's types beside the files. */
function typedApp(prefix: string, files: Record<string, string>): string {
  const dir = makeApp(prefix, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ESNext', module: 'ESNext', moduleResolution: 'bundler', jsx: 'react-jsx', jsxImportSource: 'prunelle', strict: true, noEmit: true, skipLibCheck: true, types: ['bun'] }, include: ['src'] }),
    ...files,
  })
  mkdirSync(join(dir, 'node_modules/@types'), { recursive: true })
  symlinkSync(join(PRUNELLE_PKG_DIR, '../../node_modules/@types/bun'), join(dir, 'node_modules/@types/bun'), 'dir')
  return dir
}

describe('an app augmenting prunelle/server types what it reaches', () => {
  it('types ctx.locals, PageProps locals and LayoutProps locals with the PrunelleLocals an app declares', async () => {
    const dir = typedApp('prunelle-typed-locals-', {
      'src/locals.d.ts': 'export {}\ndeclare module \'prunelle/server\' {\n  interface PrunelleLocals { user?: { name: string } }\n}\n',
      'src/routes/_layout.tsx': 'import type { LayoutProps } from \'prunelle\'\nexport default function Layout({ children, locals }: LayoutProps) { const name: string | undefined = locals.user?.name; return <main title={name}>{children}</main> }\n',
      'src/routes/index.tsx': 'import type { PageProps, RouteContext } from \'prunelle\'\nexport function load(ctx: RouteContext) { const name: string | undefined = ctx.locals.user?.name; return { name } }\nexport default function Home({ data, locals }: PageProps<typeof load>) { const name: string | undefined = locals.user?.name; return <p>{data.name} {name}</p> }\n',
    })
    expect((await checkProject(dir)).errors).toEqual([])
  })
})

describe('route patterns are types: href(), RouteContext and PageProps refuse one no route file serves (#348)', () => {
  it('builds the path of a route from its pattern and params', () => {
    expect(href('/')).toBe('/')
    expect(href('/about')).toBe('/about')
    expect(href('/posts/[slug]', { slug: 'été à Paris' })).toBe('/posts/%C3%A9t%C3%A9%20%C3%A0%20Paris')
    expect(href('/notices/[id=integer]', { id: 42 })).toBe('/notices/42')
    expect(href('/[[lang]]/about', { lang: 'fr' })).toBe('/fr/about')
    expect(href('/[[lang]]/about')).toBe('/about')
    expect(href('/[[lang]]/about', { lang: 'a b' })).toBe('/a%20b/about')
    expect(href('/docs/[...rest]', { rest: 'guide/a b' })).toBe('/docs/guide/a%20b')
    expect(href('/feeds/[name].xml', { name: 'news' })).toBe('/feeds/news.xml')
    expect(() => href('/posts/[slug]', {} as { slug: string })).toThrow('prunelle: href("/posts/[slug]") needs `slug` in its params: pass it, or link to a route without it.')
  })

  it('prunelle check writes the patterns beside the routes, and fails the typecheck of one no route serves', async () => {
    const dir = typedApp('prunelle-typed-routes-', {
      'src/routes/index.tsx': 'export default function Home() { return <main>home</main> }\n',
      'src/routes/posts/[slug].tsx': 'import type { PageProps, RouteContext } from \'prunelle\'\nexport function load(ctx: RouteContext<\'/posts/[slug]\'>) { return { slug: ctx.params.slug } }\nexport default function Post({ data }: PageProps<typeof load>) { return <main>{data.slug}</main> }\n',
      'src/routes/(admin)/settings.ts': 'export function GET() { return new Response(\'ok\') }\n',
      'src/routes/[[lang]]/about.tsx': 'import type { PageProps } from \'prunelle\'\nexport default function About({ params }: PageProps<\'/[[lang]]/about\'>) { return <main>{params.lang}</main> }\n',
      'src/routes/_components/card.tsx': 'export function Card() { return <p>card</p> }\n',
      'src/links.ts': 'import type { RouteContext } from \'prunelle\'\nimport { href } from \'prunelle\'\nexport const post = href(\'/posts/[slug]\', { slug: \'a\' })\nexport const settings = href(\'/settings\')\nexport const anyParam = (ctx: RouteContext): string | undefined => ctx.params.whatever\n',
    })
    const passed = await checkProject(dir)
    expect(passed.errors).toEqual([])
    const written = join(dir, 'src/prunelle-routes.d.ts')
    utimesSync(written, new Date(0), new Date(0))
    await checkProject(dir, { skipTypecheck: true })
    expect(statSync(written).mtimeMs).toBe(0)
    expect(readFileSync(join(dir, 'src/prunelle-routes.d.ts'), 'utf8')).toBe([
      '// Written by prunelle dev, build and check from the app\'s files: the patterns href(), RouteContext and PageProps accept, and the modules testApp().import() answers. Edits are overwritten.',
      'export {}',
      '',
      'declare module \'prunelle/server\' {',
      '  interface PrunelleRoutes {',
      '    "/": true',
      '    "/[[lang]]/about": true',
      '    "/posts/[slug]": true',
      '    "/settings": true',
      '  }',
      '}',
      '',
      'declare module \'prunelle/test\' {',
      '  interface PrunelleModules {',
      '    "src/routes/(admin)/settings.ts": typeof import("./routes/(admin)/settings")',
      '    "src/routes/[[lang]]/about.tsx": typeof import("./routes/[[lang]]/about")',
      '    "src/routes/index.tsx": typeof import("./routes/index")',
      '    "src/routes/posts/[slug].tsx": typeof import("./routes/posts/[slug]")',
      '  }',
      '}',
      '',
    ].join('\n'))

    writeFileSync(join(dir, 'src/broken.ts'), 'import type { RouteContext } from \'prunelle\'\nimport { href } from \'prunelle\'\nexport const typo = href(\'/post/[slug]\', { slug: \'a\' })\nexport const missing = href(\'/posts/[slug]\')\nexport function load(ctx: RouteContext<\'/postz/[slug]\'>) { return ctx.params }\nexport type Props = import(\'prunelle\').PageProps<\'/abot\'>\n')
    const failed = (await checkProject(dir)).errors.join('\n')
    expect(failed).toContain('src/broken.ts:3:26: error: TS2345: Argument of type \'"/post/[slug]"\' is not assignable to parameter of type \'keyof PrunelleRoutes\'.\n3 | export const typo = href(\'/post/[slug]\', { slug: \'a\' })\n                             ^')
    expect(failed).toContain('src/broken.ts:4:24: error: TS2554: Expected 2-3 arguments, but got 1.')
    expect(failed).toContain('src/broken.ts:5:40: error: TS2344: Type \'"/postz/[slug]"\' does not satisfy the constraint \'keyof PrunelleRoutes\'.')
    expect(failed).toContain('src/broken.ts:6:')
    expect(failed).toContain('\'"/abot"\'')
  })

  it('types testApp().import() from the path, so the action it answers passes to submit() with no cast, and lists only what the server bundles (#496)', async () => {
    const dir = typedApp('prunelle-496-', {
      'prunelle.config.ts': 'export default {}\n',
      'src/routes/index.tsx': 'export default function Home() { return <main>home</main> }\n',
      'src/routes/_layout.tsx': 'import type { LayoutProps } from \'prunelle\'\nexport default function Layout({ children }: LayoutProps) { return <main>{children}</main> }\n',
      'src/actions/greet.ts': 'import type { StandardSchemaV1 } from \'prunelle/server\'\nimport { action } from \'prunelle/server\'\nconst name: StandardSchemaV1<{ name: string }> = { \'~standard\': { version: 1, vendor: \'test\', validate: raw => ({ value: { name: String((raw as { name?: unknown }).name) } }) } }\nexport const greet = action(name, async input => input.name)\n',
      'src/actions/unused.ts': 'import { action } from \'prunelle/server\'\nexport const unused = action(async () => 1)\n',
      'src/routes/_helper.ts': 'import { action } from \'prunelle/server\'\nexport const helper = action(async () => 1)\n',
      'src/form.ts': [
        'import { testApp } from \'prunelle/test\'',
        'const app = await testApp({ root: import.meta.dir })',
        'const { greet } = await app.import(\'src/actions/greet.ts\')',
        'export const sent: Promise<Response> = app.submit(greet, { name: \'Ada\' })',
        'export const loose: Record<string, unknown> = await app.import(\'src/elsewhere.ts\')',
        '',
      ].join('\n'),
      'src/routes/about.tsx': 'import { greet } from \'../actions/greet\'\nexport default function About() { return <form action={greet}><button type="submit">Go</button></form> }\n',
      'src/routes/n/[id=hex].tsx': 'export default function N() { return <main>n</main> }\n',
      'src/params/hex.ts': 'export function match(value: string) { return /^[0-9a-f]+$/i.test(value) }\n',
    })
    expect((await checkProject(dir)).errors).toEqual([])
    const written = readFileSync(join(dir, 'src/prunelle-routes.d.ts'), 'utf8')
    rmSync(join(dir, 'src/prunelle-routes.d.ts'))
    await build({ root: dir, minify: false, precompress: false })
    expect(readFileSync(join(dir, 'src/prunelle-routes.d.ts'), 'utf8')).toBe(written)
    expect(written).toEndWith([
      'declare module \'prunelle/test\' {',
      '  interface PrunelleModules {',
      '    "prunelle.config.ts": typeof import("../prunelle.config")',
      '    "src/actions/greet.ts": typeof import("./actions/greet")',
      '    "src/params/hex.ts": typeof import("./params/hex")',
      '    "src/routes/_layout.tsx": typeof import("./routes/_layout")',
      '    "src/routes/about.tsx": typeof import("./routes/about")',
      '    "src/routes/index.tsx": typeof import("./routes/index")',
      '    "src/routes/n/[id=hex].tsx": typeof import("./routes/n/[id=hex]")',
      '  }',
      '}',
      '',
    ].join('\n'))
  })

  it('writes no route types for an app without a tsconfig.json, and a dev rebuild ignores a .d.ts', async () => {
    const dir = makeApp('prunelle-untyped-routes-', { 'src/routes/index.tsx': 'export default function Home() { return <main>home</main> }\n' })
    await checkProject(dir, { skipTypecheck: true })
    expect(existsSync(join(dir, 'src/prunelle-routes.d.ts'))).toBe(false)
    expect(srcChangeKind('src/prunelle-routes.d.ts')).toBeUndefined()
    expect(srcChangeKind('src/routes/index.tsx')).toBe('code')
  })
})

describe('route names the router cannot match (#417)', () => {
  const page = 'export default function P() { return <main>p</main> }\n'

  it('refuses a segment mixing text and a parameter, in a file or a folder, at build and in prunelle check', async () => {
    for (const file of ['src/routes/pre-[id].tsx', 'src/routes/docs/[id]-edit/index.tsx']) {
      const dir = makeApp('prunelle-partial-segment-', { [file]: page })
      await expect(build({ root: dir })).rejects.toThrow(`prunelle build: ${file} names a route`)
      expect((await checkProject(dir, { skipTypecheck: true })).errors.join('\n')).toContain('mixes text and a parameter')
    }
  })

  it('refuses an optional catch-all, and still accepts [id], [[lang]], [...rest] and (group) names', async () => {
    const dir = makeApp('prunelle-optional-catch-all-', { 'src/routes/wiki/[[...rest]].tsx': page })
    await expect(build({ root: dir })).rejects.toThrow('src/routes/wiki/[[...rest]].tsx names a route "[[...rest]]", an optional catch-all prunelle does not route: name it [...rest] for the sub-paths and add an index route for the bare path.')
    const ok = makeApp('prunelle-route-names-', {
      'src/routes/[id].tsx': page,
      'src/routes/(g)/[[lang]]/about.tsx': page,
      'src/routes/docs/[...rest=slug].tsx': page,
    })
    await expect(build({ root: ok })).resolves.toBeDefined()
  })
})
