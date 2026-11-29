// Regression tests for Milestone 4 server & SSR issues (#240, #176, #175, #174, #173).

import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConsentConfig } from '../src/server/consent'
import { sanitizeMarkdownHtml } from '../src/server/sanitize-html'
import { KEEP_SCROLL_SCRIPT } from '../src/ssr/navigation'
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

describe('#240 throwing error page fallback and duplicate head meta tags', () => {
  it('falls back to parent _error.tsx when a nested _error.tsx throws, then plain HTML if all throw', async () => {
    const root = makeApp('prunelle-240-error-chain-', {
      'src/routes/_layout.tsx': `
        export default function RootLayout({ children }: { children: unknown }) {
          return <div data-layout="root">{children}</div>
        }
      `,
      'src/routes/_error.tsx': `
        export default function RootError({ status }: { status: number }) {
          return <main data-error="root">Root Error {status}</main>
        }
      `,
      'src/routes/deep/_error.tsx': `
        export default function DeepError(): never {
          throw new Error('nested error page exploded')
        }
      `,
      'src/routes/deep/boom.tsx': `
        export default function DeepBoom(): never {
          throw new Error('route exploded')
        }
      `,
    })

    const app = await testApp({ root, onError: () => {} })
    const res = await app.get('/deep/boom')
    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('data-layout="root"')
    expect(html).toContain('data-error="root"')
    expect(html).toContain('Root Error 500')

    // When all error pages throw, falls back to clean minimal HTML instead of plain text
    const allThrowRoot = makeApp('prunelle-240-all-throw-', {
      'src/routes/_error.tsx': `
        export default function RootError(): never {
          throw new Error('root error exploded')
        }
      `,
      'src/routes/deep/_error.tsx': `
        export default function DeepError(): never {
          throw new Error('deep error exploded')
        }
      `,
      'src/routes/deep/boom.tsx': `
        export default function DeepBoom(): never {
          throw new Error('route exploded')
        }
      `,
    })
    const allThrowApp = await testApp({ root: allThrowRoot, onError: () => {} })
    const fallbackRes = await allThrowApp.get('/deep/boom')
    expect(fallbackRes.status).toBe(500)
    expect(fallbackRes.headers.get('content-type')).toContain('text/html')
    const fallbackHtml = await fallbackRes.text()
    expect(fallbackHtml).toContain('<h1>500</h1>')
    expect(fallbackHtml).toContain('Internal Server Error')
  })

  it('deduplicates description, og:*, twitter:* and canonical in <Head> so the innermost wins', async () => {
    const root = makeApp('prunelle-240-head-dedupe-', {
      'src/routes/_layout.tsx': `
        import { Head } from 'prunelle'
        export default function Layout({ children }: { children: unknown }) {
          return (
            <>
              <Head>
                <title>Layout Title</title>
                <meta name="description" content="layout" />
                <meta property="og:title" content="Layout OG" />
                <meta property="og:site_name" content="SiteName" />
                <meta name="twitter:card" content="summary" />
                <link rel="canonical" href="https://example.test/layout" />
              </Head>
              <main>{children}</main>
            </>
          )
        }
      `,
      'src/routes/index.tsx': `
        import { Head } from 'prunelle'
        export default function Home() {
          return (
            <>
              <Head>
                <title>Page Title</title>
                <meta name="description" content="page" />
                <meta property="og:title" content="Page OG" />
                <meta name="twitter:card" content="summary_large_image" />
                <link rel="canonical" href="https://example.test/page" />
              </Head>
              <h1>Hi</h1>
            </>
          )
        }
      `,
    })

    const app = await testApp({ root })
    const html = await (await app.get('/')).text()
    expect(html).toContain('<title>Page Title</title>')
    expect(html).not.toContain('Layout Title')
    expect(html).toContain('content="page"')
    expect(html).not.toContain('content="layout"')
    expect(html).toContain('content="Page OG"')
    expect(html).not.toContain('content="Layout OG"')
    expect(html).toContain('content="SiteName"')
    expect(html).toContain('content="summary_large_image"')
    expect(html).not.toContain('content="summary"')
    expect(html).toContain('href="https://example.test/page"')
    expect(html).not.toContain('href="https://example.test/layout"')
  })
})

describe('#176 streamed <Suspense> <Head> warning and data-pru-keep-scroll', () => {
  it('warns naming the component when <Head> renders inside a streamed <Suspense> child', async () => {
    const root = makeApp('prunelle-176-head-suspense-', {
      'src/routes/_layout.tsx': `
        import { Head } from 'prunelle'
        export default function Layout({ children }: { children: unknown }) {
          return <><Head><title>Layout Title</title></Head><main>{children}</main></>
        }
      `,
      'src/routes/index.tsx': `
        import { Head, Suspense } from 'prunelle'
        async function LateSection() {
          await Bun.sleep(10)
          return <><Head><title>Late</title></Head><p>streamed</p></>
        }
        export default function Page() {
          return <Suspense fallback={<p>loading</p>}><LateSection /></Suspense>
        }
      `,
    })

    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = await testApp({ root })
      const html = await (await app.get('/')).text()
      expect(html).toContain('streamed')
      const headWarns = warn.mock.calls.map(c => String(c[0])).filter(m => m.includes('<Head>') && m.includes('<Suspense>'))
      expect(headWarns).toHaveLength(1)
      expect(headWarns[0]).toContain('LateSection')
    }
    finally {
      warn.mockRestore()
    }
  })

  it('emits the keep-scroll script on streamed <Suspense> pages when data-pru-keep-scroll is only inside a streamed chunk', async () => {
    const root = makeApp('prunelle-176-keep-scroll-suspense-', {
      'src/routes/index.tsx': `
        import { Suspense } from 'prunelle'
        async function ScrollPanel() {
          await Bun.sleep(5)
          return <div data-pru-keep-scroll="feed"><p>item</p></div>
        }
        export default function Page() {
          return <main><Suspense fallback={<p>loading</p>}><ScrollPanel /></Suspense></main>
        }
      `,
    })

    const app = await testApp({ root })
    const res = await app.get('/')
    const html = await res.text()
    expect(html).toContain('data-pru-keep-scroll="feed"')
    expect(html).toContain(`<script>${KEEP_SCROLL_SCRIPT}</script></body>`)
  })
})

describe('#175 reserved consent category names and HTML sanitizer closing tags / stray <', () => {
  it('refuses consent categories named redirect, action, or categories in normalizeConsentConfig', () => {
    expect(() => normalizeConsentConfig({ categories: ['analytics', 'redirect'] })).toThrow(/^prunelle: .*redirect/)
    expect(() => normalizeConsentConfig({ categories: ['analytics', 'action'] })).toThrow(/^prunelle: .*action/)
    expect(() => normalizeConsentConfig({ categories: ['categories'] })).toThrow(/^prunelle: .*categories/)
    expect(() => normalizeConsentConfig({ categories: { analytics: 'Analytics', redirect: 'Redirect' } })).toThrow(/^prunelle: .*redirect/)
  })

  it('drops unopened closing tags and escapes stray < that do not start a tag', () => {
    expect(sanitizeMarkdownHtml('x</div></main></section><p>y</p>')).toBe('x<p>y</p>')
    expect(sanitizeMarkdownHtml('<div><p>ok</p></div></div>')).toBe('<div><p>ok</p></div>')
    expect(sanitizeMarkdownHtml('<p>a <3 b</p><p>c > d</p>')).toBe('<p>a &lt;3 b</p><p>c > d</p>')
    expect(sanitizeMarkdownHtml('<p>x < y and z <= 5</p>')).toBe('<p>x &lt; y and z &lt;= 5</p>')
    expect(sanitizeMarkdownHtml('trailing <unclosed')).toBe('trailing &lt;unclosed')
  })
})
