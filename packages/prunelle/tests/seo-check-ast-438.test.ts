import { describe, expect, it } from 'bun:test'
import { checkProject } from '../src/cli/check'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeApp } = useTempFixtures()

const CONFIG = `import { defineConfig } from 'prunelle/config'
import { seo } from '@prunellejs/seo'
export default defineConfig({ site: 'https://example.test', compliance: { legalNotice: false }, plugins: [seo({ image: '/og.png', description: 'Site description.' })] })
`

async function seoWarnings(files: Record<string, string>): Promise<string[]> {
  const dir = makeApp({ 'prunelle.config.ts': CONFIG, 'public/og.png': 'png', ...files })
  linkWorkspacePackages(dir)
  const { warnings } = await checkProject(dir, { skipTypecheck: true })
  return warnings.filter(w => w.includes('[seo/'))
}

describe('seo check reads routes with oxc-parser (#438)', () => {
  it('is not fooled by a JSX apostrophe: a commented-out <Head> after <p>Don\'t</p> is no title', async () => {
    const warnings = await seoWarnings({
      'src/routes/index.tsx': `export default function Home() {
  return (
    <main>
      <p>Don't</p>
      {/* <Head><title>Old</title></Head> */}
    </main>
  )
}
`,
    })
    expect(warnings.some(w => w.includes('[seo/missing-title] route "/" '))).toBe(true)
  })

  it('keeps the title of a <Head> that sits after a JSX apostrophe', async () => {
    const warnings = await seoWarnings({
      'src/routes/index.tsx': `import { Head } from 'prunelle'
export default function Home() {
  return <main><p>It's here</p><Head><title>Home</title></Head></main>
}
`,
    })
    expect(warnings.filter(w => w.includes('[seo/missing-title]'))).toEqual([])
  })

  it('follows a <PageMeta /> helper that sets the <Head>, a title it takes as a prop included', async () => {
    const warnings = await seoWarnings({
      'src/components/PageMeta.tsx': `import { Head } from 'prunelle'
export default function PageMeta({ title }: { title: string }) {
  return <Head><title>{title}</title></Head>
}
`,
      'src/components/seo/index.tsx': `import { Head } from 'prunelle'
export function Meta() {
  return <Head><title>From a barrel</title></Head>
}
`,
      'src/routes/index.tsx': `import PageMeta from '../components/PageMeta'
export default function Home() { return <><PageMeta title="Home" /><h1>Home</h1></> }
`,
      'src/routes/about.tsx': `import * as Seo from '../components/seo'
export default function About() { return <><Seo.Meta /><h1>About</h1></> }
`,
      'src/routes/bare.tsx': 'export default function Bare() { return <h1>Bare</h1> }\n',
    })
    const missing = warnings.filter(w => w.includes('[seo/missing-title]'))
    expect(missing).toHaveLength(1)
    expect(missing[0]).toContain('route "/bare"')
  })

  it('follows a <PageMeta /> helper imported through a tsconfig path alias', async () => {
    const warnings = await seoWarnings({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '~/*': ['src/*'] } } }),
      'src/components/PageMeta.tsx': `import { Head } from 'prunelle'
export function PageMeta() { return <Head><title>Aliased</title></Head> }
`,
      'src/routes/index.tsx': `import { PageMeta } from '~/components/PageMeta'
export default function Home() { return <><PageMeta /><h1>Home</h1></> }
`,
    })
    expect(warnings.filter(w => w.includes('[seo/missing-title]'))).toEqual([])
  })

  it('follows a helper a layout renders, and names routes without their (group) folders', async () => {
    const warnings = await seoWarnings({
      'src/components/PageMeta.tsx': `import { Head } from 'prunelle'
export function PageMeta() { return <Head><title>Shop</title><meta name="description" content="Shop pages." /></Head> }
`,
      'src/routes/(shop)/_layout.tsx': `import type { PrunelleChild } from 'prunelle'
import { PageMeta } from '../../components/PageMeta'
export default function Layout({ children }: { children: PrunelleChild }) { return <><PageMeta />{children}</> }
`,
      'src/routes/(shop)/cart.tsx': 'export default function Cart() { return <h1>Cart</h1> }\n',
    })
    expect(warnings.filter(w => w.includes('[seo/missing-title]') || w.includes('[seo/missing-description]'))).toEqual([])
  })

  it('reads a title built from a conditional and entities inside <Head>', async () => {
    const warnings = await seoWarnings({
      'src/routes/index.tsx': `import { Head } from 'prunelle'
export default function Home({ draft }: { draft?: boolean }) {
  return <Head>{draft ? <title>Draft &amp; more</title> : <title>Home</title>}</Head>
}
`,
    })
    expect(warnings.filter(w => w.includes('[seo/missing-title]'))).toEqual([])
    expect(warnings.some(w => w.includes('seo/duplicate-title'))).toBe(false)
  })
})
