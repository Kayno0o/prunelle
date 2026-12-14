import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { seo } from '../../plugin-seo/src/index'
import type { ServiceKey } from '../src/plugins/index'
import { I18N_CONFIG_SERVICE } from '../src/plugins/index'
import { build } from '../src/build/index'
import { walkRoutes } from '../src/build/files'
import { ancestorFiles, fileToRoutePath } from '../src/build/routes'
import { checkProject, diagnosticData } from '../src/cli/check'
import { createServer } from '../src/server/index'
import { startCompiled } from './helpers/compiled'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeTemp } = useTempFixtures()

// Runs seo()'s check on `dir` with the routes core finds there (`walkRoutes`, `fileToRoutePath`, `ancestorFiles`), as `prunelle check` hands them over.
async function runSeoCheck(dir: string, options: Parameters<typeof seo>[0] = {}, site?: string): Promise<{ errors: string[], warnings: string[] }> {
  const errors: string[] = []
  const warnings: string[] = []
  const routesDir = join(dir, 'src/routes')
  const routes = (existsSync(routesDir) ? walkRoutes(routesDir).sort() : [])
    .filter(file => !basename(file).startsWith('_'))
    .map(file => ({ path: fileToRoutePath(routesDir, file), file, layouts: ancestorFiles(routesDir, file, ['_layout.tsx']) }))
  await seo(options).check!({
    root: dir,
    site,
    routesDir,
    routes,
    error: msg => errors.push(msg),
    warn: msg => warnings.push(msg),
  })
  return { errors, warnings }
}

describe('@prunellejs/seo prunelle check diagnostics (#15)', async () => {
  it('warns on missing site unless configured in seo({ site }) or top-level prunelle.config.ts', async () => {
    const dir = makeTemp('prunelle-seo-site-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export default function Home() {
        return <Head><title>Home</title><meta name="description" content="Home page." /></Head>
      }
    `)

    // Neither seo({ site }) nor prunelle.config.ts site
    const missing = await runSeoCheck(dir)
    expect(missing.warnings.some(w => w.includes('[seo/missing-site]'))).toBe(true)
    // Missing share image does NOT fire when site is unset
    expect(missing.warnings.some(w => w.includes('[seo/missing-image]'))).toBe(false)

    // Nested `site` inside another plugin option must NOT fool top-level detection
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      export default defineConfig({
        plugins: [other({ card: { site: 'https://nested.test' } })],
      })
    `)
    const nestedOnly = await runSeoCheck(dir)
    expect(nestedOnly.warnings.some(w => w.includes('[seo/missing-site]'))).toBe(true)

    // The `site` prunelle check hands over (read from prunelle.config.ts by core) satisfies the check; the file itself is no longer parsed (#438)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      export default defineConfig({
        site: 'https://example.test',
        plugins: [],
      })
    `)
    expect((await runSeoCheck(dir, { image: '/og.png' })).warnings.some(w => w.includes('[seo/missing-site]'))).toBe(true)
    const fromConfig = await runSeoCheck(dir, { image: '/og.png' }, 'https://example.test')
    expect(fromConfig.warnings).toEqual([])

    // Direct seo({ site }) satisfies site check
    const fromOption = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png' })
    expect(fromOption.warnings).toEqual([])
  })

  it('warns on missing title and missing description, respecting _layout.tsx, dynamic expressions, comments, SVG titles, and API routes', async () => {
    const dir = makeTemp('prunelle-seo-missing-')
    mkdirSync(join(dir, 'src/routes/api'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/nested'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/_components'), { recursive: true })

    // Page missing both title and description (has an SVG <title> and commented <Head><title> that must not count)
    writeFileSync(join(dir, 'src/routes/bare.tsx'), `
      import { Head } from 'prunelle'
      export default function Bare() {
        return (
          <main>
            {/* <Head><title>Commented title</title><meta name="description" content="Commented" /></Head> */}
            <svg><title>Logo icon</title></svg>
            <h1>Bare</h1>
          </main>
        )
      }
    `)

    // Page with empty <title></title> and empty description
    writeFileSync(join(dir, 'src/routes/empty.tsx'), `
      import { Head } from 'prunelle'
      export default function Empty() {
        return (
          <Head>
            <title>   </title>
            <meta name="description" content="" />
          </Head>
        )
      }
    `)

    // Dynamic title and description (content attribute before name attribute)
    writeFileSync(join(dir, 'src/routes/dynamic.tsx'), `
      import { Head } from 'prunelle'
      export default function Dynamic({ data }: { data: { title: string, desc: string } }) {
        return (
          <Head>
            <title>{data.title}</title>
            <meta content={data.desc} name="description" />
          </Head>
        )
      }
    `)

    // Inherited from nested _layout.tsx
    writeFileSync(join(dir, 'src/routes/nested/_layout.tsx'), `
      import type { PrunelleChild } from 'prunelle'
      import { Head } from 'prunelle'
      export default function NestedLayout({ children }: { children: PrunelleChild }) {
        return (
          <>
            <Head>
              <title>Nested Section</title>
              <meta name="description" content="Inherited description." />
            </Head>
            {children}
          </>
        )
      }
    `)
    writeFileSync(join(dir, 'src/routes/nested/index.tsx'), `
      export default function NestedHome() {
        return <p>Nested</p>
      }
    `)

    // Ignored routes: API, GET handler, _404, 404, _components helper
    writeFileSync(join(dir, 'src/routes/api/health.ts'), `export function GET() { return new Response('ok') }`)
    writeFileSync(join(dir, 'src/routes/feed.ts'), `export function GET() { return new Response('xml') }`)
    writeFileSync(join(dir, 'src/routes/_404.tsx'), `export default function NotFound() { return <p>404</p> }`)
    writeFileSync(join(dir, 'src/routes/404.tsx'), `export default function NotFoundPage() { return <p>404</p> }`)
    writeFileSync(join(dir, 'src/routes/_components/Helper.tsx'), `export default function Helper() { return <span /> }`)

    const { warnings } = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png', name: 'Site Name' })

    const missingTitles = warnings.filter(w => w.includes('[seo/missing-title]'))
    expect(missingTitles.length).toBe(2)
    expect(missingTitles.some(w => w.startsWith('src/routes/bare.tsx:1:1:'))).toBe(true)
    expect(missingTitles.some(w => w.startsWith('src/routes/empty.tsx:6:'))).toBe(true)

    const missingDescs = warnings.filter(w => w.includes('[seo/missing-description]'))
    expect(missingDescs.length).toBe(2)
    expect(missingDescs.some(w => w.startsWith('src/routes/bare.tsx:1:1:'))).toBe(true)
    expect(missingDescs.some(w => w.startsWith('src/routes/empty.tsx:7:'))).toBe(true)

    // Fallback description in seo({ description }) silences missing-description
    const withFallback = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png', description: 'Fallback site description.' })
    expect(withFallback.warnings.some(w => w.includes('[seo/missing-description]'))).toBe(false)
    // Fallback description in localized record also silences missing-description
    const withLocaleFallback = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png', description: { fr: 'Description par défaut.' } })
    expect(withLocaleFallback.warnings.some(w => w.includes('[seo/missing-description]'))).toBe(false)
  })

  it('warns on titles over 60 chars (including titleTemplate) and descriptions over 160 chars', async () => {
    const dir = makeTemp('prunelle-seo-lengths-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    // 52 chars raw -> 68 chars with '%s | Acme Studio' -> warns
    writeFileSync(join(dir, 'src/routes/templated.tsx'), `
      import { Head } from 'prunelle'
      export default function Templated() {
        return (
          <Head>
            <title>A very clear and descriptive page heading for guides</title>
            <meta name="description" content="${'a'.repeat(161)}" />
          </Head>
        )
      }
    `)

    // Already contains `name` ("Acme Studio"), so titleTemplate is NOT applied; 58 chars after decoding &amp; -> ok!
    // Description is exactly 160 chars -> ok!
    writeFileSync(join(dir, 'src/routes/exact.tsx'), `
      import { Head } from 'prunelle'
      export default function Exact() {
        return (
          <Head>
            <title>Acme Studio &amp; Engineering Handbook for Fast Modern Web Apps!</title>
            <meta name="description" content="${'b'.repeat(160)}" />
          </Head>
        )
      }
    `)

    // Check length of decoded title in exact.tsx: "Acme Studio & Engineering Handbook for Fast Modern Web Apps!" is 60 chars
    const { warnings } = await runSeoCheck(dir, {
      site: 'https://example.test',
      name: 'Acme Studio',
      titleTemplate: '%s | Acme Studio',
      description: { en: 'Short.', fr: 'c'.repeat(165) },
      image: '/og.png',
    })

    const longTitles = warnings.filter(w => w.includes('[seo/long-title]'))
    expect(longTitles.length).toBe(1)
    expect(longTitles[0]).toContain('src/routes/templated.tsx:6:')
    expect(longTitles[0]).toContain('66 characters')

    const longDescs = warnings.filter(w => w.includes('[seo/long-description]'))
    expect(longDescs.length).toBe(2)
    expect(longDescs.some(w => w.startsWith('prunelle.config.ts:1:1:') && w.includes('locale "fr"') && w.includes('165 characters'))).toBe(true)
    expect(longDescs.some(w => w.startsWith('src/routes/templated.tsx:7:') && w.includes('161 characters'))).toBe(true)
  })

  it('warns on duplicate static titles and descriptions across routes', async () => {
    const dir = makeTemp('prunelle-seo-dups-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/about.tsx'), `
      import { Head } from 'prunelle'
      export default function About() {
        return (
          <Head>
            <title>Company Overview</title>
            <meta name="description" content="Learn more about our studio and craft." />
          </Head>
        )
      }
    `)
    writeFileSync(join(dir, 'src/routes/team.tsx'), `
      import { Head } from 'prunelle'
      export default function Team() {
        return (
          <Head>
            <title>Company Overview</title>
            <meta name="description" content="Learn more about our studio and craft." />
          </Head>
        )
      }
    `)

    const { warnings } = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png' })
    const dupTitle = warnings.filter(w => w.includes('[seo/duplicate-title]'))
    const dupDesc = warnings.filter(w => w.includes('[seo/duplicate-description]'))
    expect(dupTitle.length).toBe(1)
    expect(dupTitle[0]).toContain('src/routes/team.tsx:6:')
    expect(dupTitle[0]).toContain('/about')
    expect(dupDesc.length).toBe(1)
    expect(dupDesc[0]).toContain('src/routes/team.tsx:7:')
    expect(dupDesc[0]).toContain('/about')
  })

  it('warns on noindex routes in sitemap unless excluded or sitemap is disabled', async () => {
    const dir = makeTemp('prunelle-seo-noindex-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/secret.tsx'), `
      import { Head } from 'prunelle'
      export default function Secret() {
        return (
          <Head>
            <title>Secret</title>
            <meta name="description" content="Private preview page." />
            <meta name="robots" content="noindex, nofollow" />
          </Head>
        )
      }
    `)
    writeFileSync(join(dir, 'src/routes/public.tsx'), `
      import { Head } from 'prunelle'
      export default function Public() {
        return (
          <Head>
            <title>Public</title>
            <meta name="description" content="Public indexed page." />
            <meta name="robots" content="index, follow" />
          </Head>
        )
      }
    `)

    const flagged = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png' })
    const noindex = flagged.warnings.filter(w => w.includes('[seo/noindex-in-sitemap]'))
    expect(noindex.length).toBe(1)
    expect(noindex[0]).toContain('src/routes/secret.tsx:8:')
    expect(noindex[0]).toContain('sitemapExclude')

    const excluded = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png', sitemapExclude: ['/secret'] })
    expect(excluded.warnings.some(w => w.includes('[seo/noindex-in-sitemap]'))).toBe(false)

    const noSitemap = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png', sitemap: false })
    expect(noSitemap.warnings.some(w => w.includes('[seo/noindex-in-sitemap]'))).toBe(false)
  })

  it('warns on missing share image when site is set and neither seo({ image }) nor og:image is present', async () => {
    const dir = makeTemp('prunelle-seo-og-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export default function Home() {
        return (
          <Head>
            <title>Home</title>
            <meta name="description" content="Home page description." />
            <meta property="og:image" content="/cards/home.png" />
          </Head>
        )
      }
    `)
    writeFileSync(join(dir, 'src/routes/pricing.tsx'), `
      import { Head } from 'prunelle'
      export default function Pricing() {
        return (
          <Head>
            <title>Pricing</title>
            <meta name="description" content="Transparent plans." />
          </Head>
        )
      }
    `)

    const { warnings } = await runSeoCheck(dir, { site: 'https://example.test' })
    const missingImg = warnings.filter(w => w.includes('[seo/missing-image]'))
    expect(missingImg.length).toBe(1)
    expect(missingImg[0]).toContain('src/routes/pricing.tsx:1:1:')

    const withDefaultImg = await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png' })
    expect(withDefaultImg.warnings).toEqual([])
  })

  it('asks no share image of a route a layout marks noindex (#529)', async () => {
    const dir = makeTemp('prunelle-seo-og-noindex-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/_layout.tsx'), `
      import { Head } from 'prunelle'
      export default function Layout(props: { children: unknown }) {
        return <><Head><meta name="robots" content="noindex, nofollow" /></Head>{props.children}</>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export default function Panel() {
        return <Head><title>Panel</title><meta name="description" content="A private panel." /></Head>
      }
    `)

    const { warnings } = await runSeoCheck(dir, { site: 'https://example.test', sitemap: false })
    expect(warnings.filter(w => w.includes('[seo/missing-image]'))).toEqual([])
  })

  it('counts a <Head> set by a component the page or its layout renders (#491)', async () => {
    const dir = makeTemp('prunelle-seo-component-head-')
    mkdirSync(join(dir, 'src/routes/docs'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    const page = (imports: string, body: string): string => `
      import { Head } from 'prunelle'
      ${imports}
      export default function Page() {
        return <main><Head><title>Page</title><meta name="description" content="Page." /></Head>${body}</main>
      }
    `
    const imageWarnings = async (): Promise<string[]> => (await runSeoCheck(dir, { site: 'https://example.test' })).warnings.filter(w => w.includes('[seo/missing-image]'))
    writeFileSync(join(dir, 'src/components/card.tsx'), `
      import { Head } from 'prunelle'
      export function Card() { return <Head><meta property="og:image" content="/x.png" /></Head> }
    `)
    writeFileSync(join(dir, 'src/components/plain.tsx'), `
      export function Plain() { return <p>plain</p> }
    `)

    // Rendered by the page
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import { Card } from '../components/card'`, '<Card />'))
    expect(await imageWarnings()).toEqual([])

    // Imported but never rendered
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import { Card } from '../components/card'`, ''))
    expect((await imageWarnings()).length).toBe(1)

    // Rendered under another name, and through a namespace import
    writeFileSync(join(dir, 'src/components/ns.tsx'), `
      import * as Parts from './card'
      export function Wrapper() { return <Parts.Card /> }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import { Wrapper as Box } from '../components/ns'`, '<Box />'))
    expect(await imageWarnings()).toEqual([])

    // An import that spells the extension
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import { Card } from '../components/card.tsx'`, '<Card />'))
    expect(await imageWarnings()).toEqual([])

    // Two components deep
    writeFileSync(join(dir, 'src/components/outer.tsx'), `
      import { Card } from './card'
      export function Outer() { return <div><Card /></div> }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import { Outer } from '../components/outer'`, '<Outer />'))
    expect(await imageWarnings()).toEqual([])

    // Components that set no og:image
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import { Plain } from '../components/plain'`, '<Plain />'))
    expect((await imageWarnings()).length).toBe(1)

    // A rendered `<CardList>` does not render the imported `Card`
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import { Card } from '../components/card'\nimport { Plain as CardList } from '../components/plain'`, '<CardList />'))
    expect((await imageWarnings()).length).toBe(1)

    // A folder with an index.tsx
    mkdirSync(join(dir, 'src/components/hero'), { recursive: true })
    writeFileSync(join(dir, 'src/components/hero/index.tsx'), `
      import { Head } from 'prunelle'
      export default function Hero() { return <Head><meta property="og:image" content="/hero.png" /></Head> }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import Hero from '../components/hero'`, '<Hero />'))
    expect(await imageWarnings()).toEqual([])

    // Rendered by a layout, and a render cycle ends
    writeFileSync(join(dir, 'src/routes/index.tsx'), page(`import { Plain } from '../components/plain'`, '<Plain />'))
    writeFileSync(join(dir, 'src/components/loop.tsx'), `
      import { Loop } from './loop'
      import { Card } from './card'
      export function Looping() { return <><Card /><Loop /></> }
    `)
    writeFileSync(join(dir, 'src/routes/_layout.tsx'), `
      import { Looping } from '../components/loop'
      export default function Layout(props: { children: unknown }) { return <div><Looping />{props.children}</div> }
    `)
    expect(await imageWarnings()).toEqual([])
  })

  it('counts a title and description set by a component the page renders (#491)', async () => {
    const dir = makeTemp('prunelle-seo-component-title-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    writeFileSync(join(dir, 'src/components/meta.tsx'), `
      import { Head } from 'prunelle'
      export function Meta() { return <Head><title>From component</title><meta name="description" content="Set by a component." /></Head> }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Meta } from '../components/meta'
      export default function Home() { return <Meta /> }
    `)
    expect((await runSeoCheck(dir, { site: 'https://example.test', image: '/og.png' })).warnings).toEqual([])
  })

  it('warns when seo({ image }) names a file the public folder does not hold (#135)', async () => {
    const dir = makeTemp('prunelle-seo-image-file-')
    linkWorkspacePackages(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export default function Home() {
        return <Head><title>Home</title><meta name="description" content="Home page." /></Head>
      }
    `)
    const configure = (image: string, publicDir?: string): void => writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      import { seo } from '@prunellejs/seo'
      export default defineConfig({
        site: 'https://example.test',
        compliance: { legalNotice: false },
        ${publicDir === undefined ? '' : `publicDir: '${publicDir}',`}
        plugins: [seo({ image: '${image}' })],
      })
    `)
    const imageWarnings = async (): Promise<string[]> =>
      (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[seo/missing-image-file]'))

    configure('/og.png')
    const missing = await imageWarnings()
    expect(missing).toHaveLength(1)
    expect(missing[0]).toContain('public/og.png does not exist')

    mkdirSync(join(dir, 'static/cards'), { recursive: true })
    writeFileSync(join(dir, 'static/cards/og.png'), 'png')
    configure('/cards/og.png?v=2', 'static')
    expect(await imageWarnings()).toEqual([])

    configure('/cards/og.png')
    expect(await imageWarnings()).toHaveLength(1)

    configure('https://cdn.example.test/og.png')
    expect(await imageWarnings()).toEqual([])
  })

  it('leaves the HTML files shipped from public/ out of the prerendered-page rules, under --static and a server build (#72)', async () => {
    const dir = makeTemp('prunelle-seo-public-html-')
    linkWorkspacePackages(dir)
    const page = (name: string) => `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function ${name}() {
        return <main><Head><title>Same title</title><meta name="description" content="${name} page." /></Head><h1>${name}</h1></main>
      }
    `
    const demo = '<!doctype html><html><head><title>Demo shop</title><meta name="description" content="A demo shop."></head><body>demo</body></html>'
    for (const [path, content] of Object.entries({
      'prunelle.config.ts': `
        import { defineConfig } from 'prunelle/config'
        import { seo } from '@prunellejs/seo'
        export default defineConfig({ compliance: { legalNotice: false }, plugins: [seo({ name: 'Blog' })] })
      `,
      'src/routes/index.tsx': page('Home'),
      'src/routes/about.tsx': page('About'),
      'public/demo/shop.html': demo,
      'public/demo/shop/index.html': demo,
      'public/demo/cart/index.html': demo,
      'public/404.html': demo.replace('Demo shop', 'y'.repeat(70)),
      'src/routes/_404.tsx': `export default function NotFound() { return <h1>Not found</h1> }\n`,
    })) {
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), content)
    }
    const pageWarnings = async (): Promise<string[]> => (await checkProject(dir, { skipTypecheck: true })).warnings
      .filter(w => /\[seo\/(?:duplicate|long|noindex)/.test(w))
      .map(w => w.replace(/^[^ ]+ warning: /, ''))
    const titleClash = '[seo/duplicate-title] route "/" has the same <title> ("Same title") as "/about" (src/routes/about.tsx): give each page a unique <title>.'

    await build({ root: dir, static: true })
    expect(await pageWarnings()).toEqual([titleClash])

    // An exported file that no longer matches its public/ original is checked as a page.
    writeFileSync(join(dir, 'dist/demo/cart/index.html'), demo.replace('Demo shop', 'x'.repeat(70)))
    expect(await pageWarnings()).toEqual([titleClash, '[seo/long-title] prerendered page "/demo/cart" has a 70-character <title> (recommended max 60): shorten the title to 60 characters or fewer.'])

    await build({ root: dir })
    expect(await pageWarnings()).toEqual([titleClash])
  })

  it('catches duplicate titles/descriptions across prerendered dynamic pages after build via checkProject()', async () => {
    const dir = makeTemp('prunelle-seo-prerender-')
    linkWorkspacePackages(dir)
    mkdirSync(join(dir, 'src/routes/posts'), { recursive: true })
    mkdirSync(join(dir, 'public'))
    writeFileSync(join(dir, 'public/og.png'), 'png')

    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      import { seo } from '@prunellejs/seo'
      export default defineConfig({
        site: 'https://example.test',
        compliance: { legalNotice: false },
        plugins: [
          seo({
            name: 'Blog',
            titleTemplate: '%s | Blog',
            image: '/og.png',
          }),
        ],
      })
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export const prerender = true
      export default function Home() {
        return (
          <main>
            <Head>
              <title>Home</title>
              <meta name="description" content="Welcome to the blog." />
            </Head>
            <h1>Home</h1>
          </main>
        )
      }
    `)
    writeFileSync(join(dir, 'src/routes/posts/[slug].tsx'), `
      import { Head } from 'prunelle'
      import type { RequestContext } from 'prunelle/server'
      export const prerender = true
      export function paths() {
        return ['/posts/alpha', '/posts/beta']
      }
      export async function load(ctx: RequestContext) {
        return { slug: ctx.params.slug }
      }
      export default function Post({ data }: { data: { slug: string } }) {
        return (
          <article>
            <Head>
              <title>{'Shared Post Title'}</title>
              <meta name="description" content={'Identical post summary across slugs.'} />
            </Head>
            <h1>{data.slug}</h1>
          </article>
        )
      }
    `)

    // Pre-build check: clean for single route (no duplicate yet across routes)
    const beforeBuild = await checkProject(dir, { skipTypecheck: true })
    expect(beforeBuild.ok).toBe(true)
    expect(beforeBuild.warnings.filter(w => w.includes('[seo/'))).toEqual([])

    // Build & prerender the two dynamic URLs
    await build({ root: dir })

    // Post-build check: detects duplicate title & description across /posts/alpha and /posts/beta!
    const afterBuild = await checkProject(dir, { skipTypecheck: true })
    expect(afterBuild.ok).toBe(true)
    const seoWarnings = afterBuild.warnings.filter(w => w.includes('[seo/'))
    expect(seoWarnings.some(w => w.includes('[seo/duplicate-title]') && w.includes('/posts/beta') && w.includes('/posts/alpha'))).toBe(true)
    expect(seoWarnings.some(w => w.includes('[seo/duplicate-description]') && w.includes('/posts/beta') && w.includes('/posts/alpha'))).toBe(true)

    // Verify diagnosticData parses file, line, col cleanly for every SEO warning
    for (const w of seoWarnings) {
      const parsed = diagnosticData(w, 'warning')
      expect(parsed.file).toBeDefined()
      expect(parsed.line).toBeGreaterThanOrEqual(1)
      expect(parsed.col).toBeGreaterThanOrEqual(1)
    }
  })
})

describe('ssr empty data:, icon fallback vs public/favicon.ico (#213)', async () => {
  it('skips injecting <link rel="icon" href="data:,"> when public/favicon.ico exists, and injects it otherwise', async () => {
    const withIcon = makeTemp('prunelle-213-with-icon-')
    mkdirSync(join(withIcon, 'src/routes'), { recursive: true })
    mkdirSync(join(withIcon, 'public'), { recursive: true })
    writeFileSync(join(withIcon, 'public/favicon.ico'), 'ico-bytes')
    writeFileSync(join(withIcon, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }\n`)
    writeFileSync(join(withIcon, 'src/routes/index.tsx'), `
      export default function Home() {
        return <main><h1>Home</h1></main>
      }
    `)
    writeFileSync(join(withIcon, 'src/routes/pre.tsx'), `
      export const prerender = true
      export default function Pre() {
        return <main><h1>Prerendered</h1></main>
      }
    `)
    writeFileSync(join(withIcon, 'src/routes/with-head.tsx'), `
      import { Head } from 'prunelle'
      export default function WithHead() {
        return <main><Head><title>Head Page</title></Head><h1>Head</h1></main>
      }
    `)
    await build({ root: withIcon, minify: false })
    const appWithIcon = await createServer({ root: withIcon })
    try {
      const homeHtml = await (await appWithIcon.handle(new Request('http://localhost/'))).text()
      expect(homeHtml).not.toContain('href="data:,"')
      const preHtml = await (await appWithIcon.handle(new Request('http://localhost/pre'))).text()
      expect(preHtml).not.toContain('href="data:,"')
      const headHtml = await (await appWithIcon.handle(new Request('http://localhost/with-head'))).text()
      expect(headHtml).not.toContain('href="data:,"')
      const icoRes = await appWithIcon.handle(new Request('http://localhost/favicon.ico'))
      expect(icoRes.status).toBe(200)
    }
    finally {
      await appWithIcon.dispose?.()
    }

    const withoutIcon = makeTemp('prunelle-213-without-icon-')
    mkdirSync(join(withoutIcon, 'src/routes'), { recursive: true })
    writeFileSync(join(withoutIcon, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }\n`)
    writeFileSync(join(withoutIcon, 'src/routes/index.tsx'), `
      export default function Home() {
        return <main><h1>Home</h1></main>
      }
    `)
    await build({ root: withoutIcon, minify: false })
    const appWithoutIcon = await createServer({ root: withoutIcon })
    try {
      const homeHtml = await (await appWithoutIcon.handle(new Request('http://localhost/'))).text()
      expect(homeHtml).toContain('<link rel="icon" href="data:,">')
    }
    finally {
      await appWithoutIcon.dispose?.()
    }
  })
})

describe('@prunellejs/seo sitemap URL percent-encoding (#169)', async () => {
  it('percent-encodes spaces, accents, and ampersands in <loc> and hreflang hrefs to match canonical', async () => {
    const baseCtx = {
      root: '/nonexistent',
      outDir: '/nonexistent',
      publicDir: '/nonexistent/public',
      assetPrefix: '/_pru',
      site: 'https://x.com',
      minify: false,
      isStatic: false,
      dev: false,
      publicFiles: [] as readonly string[],
      emitAsset: (name: string) => `/_pru/${name}`,
      provide: () => {},
      setData: () => {},
    }
    const emitted: Record<string, string> = {}
    const plugin = seo({ site: 'https://x.com/' })
    plugin.afterPrerender!({
      ...baseCtx,
      inject: () => undefined,
      routes: [{ path: '/blog/:slug', file: 'a.js', layouts: [], middlewares: [], islandChunks: [], prerendered: { '/blog/café au lait&more': 'x.html' } }],
      emitPublic: (name: string, content: string | Uint8Array) => {
        emitted[name] = typeof content === 'string' ? content : new TextDecoder().decode(content)
        return `/${name}`
      },
    })
    expect(emitted['sitemap.xml']).toContain('<loc>https://x.com/blog/caf%C3%A9%20au%20lait%26more</loc>')

    const localizedEmitted: Record<string, string> = {}
    const localizedPlugin = seo({ site: 'https://x.com/' })
    localizedPlugin.afterPrerender!({
      ...baseCtx,
      inject: <T,>(key: ServiceKey<T>): T | undefined => (Object.is(key, I18N_CONFIG_SERVICE)
        ? ({ locales: ['fr', 'en'], defaultLocale: 'fr', prefixDefault: false } as unknown as T)
        : undefined),
      routes: [{
        path: '/blog/:slug',
        file: 'a.js',
        layouts: [],
        middlewares: [],
        islandChunks: [],
        prerendered: {
          '/blog/café au lait&more': 'fr.html',
          '/en/blog/café au lait&more': 'en.html',
        },
      }],
      emitPublic: (name: string, content: string | Uint8Array) => {
        localizedEmitted[name] = typeof content === 'string' ? content : new TextDecoder().decode(content)
        return `/${name}`
      },
    })
    const xml = localizedEmitted['sitemap.xml']!
    expect(xml).toContain('<loc>https://x.com/blog/caf%C3%A9%20au%20lait%26more</loc>')
    expect(xml).toContain('<loc>https://x.com/en/blog/caf%C3%A9%20au%20lait%26more</loc>')
    expect(xml).toContain('<xhtml:link rel="alternate" hreflang="fr" href="https://x.com/blog/caf%C3%A9%20au%20lait%26more"/>')
    expect(xml).toContain('<xhtml:link rel="alternate" hreflang="en" href="https://x.com/en/blog/caf%C3%A9%20au%20lait%26more"/>')
  })

  it('matches the prerendered page canonical link byte-for-byte in a real build', async () => {
    const dir = makeTemp('prunelle-seo-169-build-')
    linkWorkspacePackages(dir)
    mkdirSync(join(dir, 'src/routes/blog'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      import { seo } from '@prunellejs/seo'
      export default defineConfig({
        site: 'https://x.com',
        compliance: { legalNotice: false },
        plugins: [seo({ name: 'Blog' })],
      })
    `)
    writeFileSync(join(dir, 'src/routes/blog/[slug].tsx'), `
      export const prerender = true
      export function paths() { return ['/blog/café au lait&more'] }
      export default function Post({ params }: { params: { slug: string } }) {
        return <main><h1>{params.slug}</h1></main>
      }
    `)
    await build({ root: dir, site: 'https://x.com', plugins: [seo({ name: 'Blog' })] })
    const sitemap = readFileSync(join(dir, 'dist/public/sitemap.xml'), 'utf8')
    const html = readFileSync(join(dir, 'dist/prerendered/blog/café au lait&more/index.html'), 'utf8')
    const canonical = html.match(/<link rel="canonical" href="([^"]*)">/)?.[1]
    expect(canonical).toBe('https://x.com/blog/caf%C3%A9%20au%20lait%26more')
    expect(sitemap).toContain(`<loc>${canonical}</loc>`)
  })

  it('handles bare % in image path without URIError and rejects .. escaping publicDir (#220)', async () => {
    const dir = makeTemp('prunelle-seo-220-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"name":"app"}\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Head } from 'prunelle'
      export default function Home() {
        return <Head><title>Home</title><meta name="description" content="Home page." /></Head>
      }
    `)

    const runWithPublic = async (image: string) => {
      const warnings: string[] = []
      const plugin = seo({ site: 'https://example.test', image })
      await plugin.check!({
        root: dir,
        routesDir: join(dir, 'src/routes'),
        publicDir: join(dir, 'public'),
        error: () => {},
        warn: msg => warnings.push(msg),
      })
      return warnings
    }

    const barePercent = await runWithPublic('/og-100%.png')
    expect(barePercent.some(w => w.includes('[seo/missing-image-file]'))).toBe(true)

    writeFileSync(join(dir, 'public/og-100%.png'), 'png')
    expect(await runWithPublic('/og-100%.png')).toEqual([])

    const escaped = await runWithPublic('/../package.json')
    expect(escaped.some(w => w.includes('[seo/missing-image-file]'))).toBe(true)
  })
})

describe('@prunellejs/seo check route paths and manifest (#438)', async () => {
  it('names a route by its URL: no (group) folder, [[optional]] as :name?', async () => {
    const dir = makeTemp('prunelle-seo-route-paths-')
    mkdirSync(join(dir, 'src/routes/(marketing)'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/[[lang]]'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/(marketing)/pricing.tsx'), 'export default function P() { return <p>Pricing</p> }\n')
    writeFileSync(join(dir, 'src/routes/[[lang]]/about.tsx'), 'export default function A() { return <p>About</p> }\n')
    const { warnings } = await runSeoCheck(dir, {}, 'https://example.test')
    expect(warnings.some(w => w.includes('[seo/missing-title] route "/pricing" '))).toBe(true)
    expect(warnings.some(w => w.includes('[seo/missing-title] route "/:lang?/about" '))).toBe(true)
  })

  it('reports seo({ manifest }) as an error naming pwa({ manifest }), since the manifest is no longer served', async () => {
    const dir = makeTemp('prunelle-seo-manifest-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    expect((await runSeoCheck(dir, {}, 'https://example.test')).errors).toEqual([])
    const { errors } = await runSeoCheck(dir, { manifest: { name: 'App' } } as never, 'https://example.test')
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('[seo/removed-manifest]')
    expect(errors[0]).toContain('pwa({ manifest })')
  })

  it('warns that seo({ redirects | favicon | fonts }) are no longer read and names the prunelle.config.ts key', async () => {
    const dir = makeTemp('prunelle-seo-moved-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    expect((await runSeoCheck(dir, {}, 'https://example.test')).warnings.some(w => w.includes('[seo/moved-option]'))).toBe(false)
    for (const key of ['redirects', 'favicon', 'fonts']) {
      const { warnings } = await runSeoCheck(dir, { [key]: key === 'favicon' ? 'a.svg' : key === 'fonts' ? [] : {} } as never, 'https://example.test')
      const moved = warnings.filter(w => w.includes('[seo/moved-option]'))
      expect(moved).toHaveLength(1)
      expect(moved[0]).toContain(`seo({ ${key} })`)
      expect(moved[0]).toContain(`defineConfig({ ${key} })`)
    }
  })

  it('points a config message at its key in the seo() call, or at the call when the options live elsewhere (#542)', async () => {
    const dir = makeTemp('prunelle-seo-config-at-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    const at = async (rule: string): Promise<string | undefined> => {
      const { errors, warnings } = await runSeoCheck(dir, { name: 'n'.repeat(70), manifest: { name: 'App' }, fonts: [] } as never, 'https://example.test')
      return [...errors, ...warnings].find(w => w.includes(`[seo/${rule}]`))?.split(/ (?:warning|error):/)[0]
    }

    writeFileSync(join(dir, 'prunelle.config.ts'), [
      'export default defineConfig({',
      '  plugins: [',
      '    pwa({ manifest: { name: \'App\' } }),',
      '    seo({',
      '      description: \'Notes :) and more\',',
      '      name,',
      '      manifest: { name: \'App\' },',
      '      fonts: [],',
      '    }),',
      '  ],',
      '})',
    ].join('\n'))
    expect(await at('long-title')).toBe('prunelle.config.ts:6:7:')
    expect(await at('removed-manifest')).toBe('prunelle.config.ts:7:7:')
    expect(await at('moved-option')).toBe('prunelle.config.ts:8:7:')

    writeFileSync(join(dir, 'prunelle.config.ts'), 'export default defineConfig({\n  plugins: [seo(options), pwa({ manifest: {} })],\n})\n')
    expect(await at('removed-manifest')).toBe('prunelle.config.ts:2:13:')
  })

  it('reads the seo() call from the syntax tree, not a comment or a nested key (#558)', async () => {
    const dir = makeTemp('prunelle-seo-config-ast-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), [
      '// the app\'s seo() lives below',
      'export default defineConfig({',
      '  plugins: [',
      '    seo({',
      '      jsonLd: [{ name: 1, image: 2, description: 3, manifest: 4, fonts: 5 }],',
      '      name,',
      '      description,',
      '      manifest: { name: \'App\' },',
      '      fonts: [],',
      '    }),',
      '  ],',
      '})',
    ].join('\n'))
    const { errors, warnings } = await runSeoCheck(dir, { name: 'n'.repeat(70), description: 'd'.repeat(200), manifest: { name: 'App' }, fonts: [] } as never, 'https://example.test')
    const at = (rule: string): string | undefined => [...errors, ...warnings].find(w => w.includes(`[seo/${rule}]`))?.split(/ (?:warning|error):/)[0]
    expect(at('long-title')).toBe('prunelle.config.ts:6:7:')
    expect(at('long-description')).toBe('prunelle.config.ts:7:7:')
    expect(at('removed-manifest')).toBe('prunelle.config.ts:8:7:')
    expect(at('moved-option')).toBe('prunelle.config.ts:9:7:')
  })
})

describe('seo() in a compiled binary', () => {
  it('keeps oxc-parser, which only its check needs, out of the server bundle, so --compile builds and serves', async () => {
    const root = makeTemp('prunelle-seo-compile-')
    linkWorkspacePackages(root)
    writeFileSync(join(root, 'prunelle.config.ts'), `import { seo } from '@prunellejs/seo'\nexport default { site: 'https://example.com', compliance: { legalNotice: false }, plugins: [seo()] }\n`)
    mkdirSync(join(root, 'src/routes'), { recursive: true })
    writeFileSync(join(root, 'src/routes/index.tsx'), `export default function Home() { return <main><h1>Home</h1></main> }\n`)
    const runDir = makeTemp('prunelle-seo-compile-run-')
    const binPath = join(runDir, 'server-bin')

    await build({ root, compile: binPath })

    expect(readFileSync(join(root, 'dist/server/_entry.js'), 'utf8')).not.toContain('oxc-parser')
    const server = await startCompiled(binPath, runDir)
    try {
      const res = await fetch(`${server.url}/`)
      expect(res.status).toBe(200)
    }
    finally {
      await server.stop()
    }
  }, 60_000)
})
