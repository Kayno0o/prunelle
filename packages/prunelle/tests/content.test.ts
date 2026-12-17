import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { content, defineCollection, parseFrontmatter, renderMarkdown, renderRss } from '../../plugin-content/src/index'
import { alternateLinks, formatDate, formatNumber, i18n, localizePath } from '../../plugin-i18n/src/index'
import { images, shareCard } from '../../plugin-images/src/plugin'
import { build } from '../src/build/index'
import { sanitizeMarkdownHtml } from '../src/server/sanitize-html'
import { devServer } from '../src/dev/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('@prunellejs/content — Zero-dependency Bun.markdown collections & RSS', () => {
  it('parses YAML frontmatter, renders GFM with unique heading IDs, TOC, and reading time', () => {
    const raw = `---
title: "Hello Prunelle"
date: 2026-11-23
draft: false
tags:
  - bun
  - tsx
---
# Intro

Welcome to **Prunelle**.

## Why Signals?

Fast fine-grained updates.

## Why Signals?

Duplicate headings get disambiguated IDs.
`
    const { data, body } = parseFrontmatter(raw)
    expect(data).toEqual({
      title: 'Hello Prunelle',
      date: '2026-11-23',
      draft: false,
      tags: ['bun', 'tsx'],
    })

    const rendered = renderMarkdown(body)
    expect(rendered.html).toContain('<h1 id="intro">Intro</h1>')
    expect(rendered.html).toContain('<h2 id="why-signals">Why Signals?</h2>')
    expect(rendered.html).toContain('<h2 id="why-signals-1">Why Signals?</h2>')
    expect(rendered.html).toContain('<strong>Prunelle</strong>')
    expect(rendered.headings).toEqual([
      { level: 1, id: 'intro', text: 'Intro' },
      { level: 2, id: 'why-signals', text: 'Why Signals?' },
      { level: 2, id: 'why-signals-1', text: 'Why Signals?' },
    ])
    expect(rendered.readingMinutes).toBe(1)
  })

  it('gives Markdown tables scoped column and row headers and CSS alignment instead of align (#325, RGAA 5.6, 5.7, 10.1)', () => {
    const { html } = renderMarkdown('| Framework | JS |\n| :--- | ---: |\n| **Prunelle** | 4 KB |\n| Astro | 9 KB |\n\n| Only |\n| --- |\n| one |\n')
    expect(html).toBe([
      '<table>',
      '<thead>',
      '<tr><th scope="col" style="text-align:left">Framework</th><th scope="col" style="text-align:right">JS</th></tr>',
      '</thead>',
      '<tbody>',
      '<tr><th scope="row" style="text-align:left"><strong>Prunelle</strong></th><td style="text-align:right">4 KB</td></tr>',
      '<tr><th scope="row" style="text-align:left">Astro</th><td style="text-align:right">9 KB</td></tr>',
      '</tbody>',
      '</table>',
      '<table>',
      '<thead>',
      '<tr><th scope="col">Only</th></tr>',
      '</thead>',
      '<tbody>',
      '<tr><td>one</td></tr>',
      '</tbody>',
      '</table>',
      '',
    ].join('\n'))
  })

  it('validates frontmatter with Standard Schema, filters drafts, prerenders 0 KB JS blog pages, and emits /rss.xml', async () => {
    const dir = makeTemp('prunelle-content-')
    const contentDir = join(dir, 'content/posts')
    mkdirSync(contentDir, { recursive: true })
    mkdirSync(join(dir, 'src/routes/blog'), { recursive: true })

    writeFileSync(join(contentDir, 'first.md'), `---
title: First Post
date: 2026-11-20
description: Introducing Prunelle
tags: [release, bun]
---
## Overview

Zero JS static blog post.
`)

    writeFileSync(join(contentDir, 'second.md'), `---
title: Second Post
date: 2026-11-23
description: Faster than ever
tags: [perf]
---
## Numbers

18ms builds.
`)

    writeFileSync(join(contentDir, 'secret-draft.md'), `---
title: Unfinished Draft
date: 2026-11-24
draft: true
---
Hidden from production.
`)

    const postSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate(raw: unknown) {
          const d = (raw ?? {}) as Record<string, unknown>
          if (typeof d.title !== 'string' || !d.title)
            return { issues: [{ message: 'title is required' }] }
          return {
            value: {
              title: d.title,
              date: String(d.date ?? ''),
              description: typeof d.description === 'string' ? d.description : '',
              draft: d.draft === true,
              tags: Array.isArray(d.tags) ? d.tags.map(String) : [],
            },
          }
        },
      },
    }

    const posts = defineCollection({ dir: contentDir, schema: postSchema })
    expect(posts.all().map(p => p.slug)).toEqual(['second', 'first']) // newest first, draft excluded
    expect(posts.byTag('bun').map(p => p.slug)).toEqual(['first'])
    expect(posts.paths('/blog')).toEqual(['/blog/second', '/blog/first'])

    // get() never leaves the collection folder, whatever the slug or locale
    writeFileSync(join(dir, 'content/outside.md'), '---\ntitle: Outside\n---\nPrivate.\n')
    mkdirSync(join(contentDir, 'nested'))
    writeFileSync(join(contentDir, 'nested/deep.md'), '---\ntitle: Deep\n---\nNested.\n')
    posts.clearCache()
    expect(posts.get('../outside')).toBeUndefined()
    expect(posts.get('nested/../../outside')).toBeUndefined()
    expect(posts.get('nested/deep')?.data.title).toBe('Deep')
    rmSync(join(contentDir, 'nested'), { recursive: true, force: true })
    posts.clearCache()
    const localizedPosts = defineCollection({ dir: contentDir, localized: true })
    expect(localizedPosts.get('outside', '..')).toBeUndefined()
    expect(localizedPosts.all('..')).toEqual([])

    // Expose collection path to route files
    const contentPkg = join(import.meta.dir, '../../plugin-content/src/index.ts')
    writeFileSync(join(dir, 'src/posts.ts'), `
      import { defineCollection } from ${JSON.stringify(contentPkg)}
      export const posts = defineCollection<{ title: string, date: string, description: string }>({
        dir: ${JSON.stringify(contentDir)},
      })
    `)

    writeFileSync(join(dir, 'src/routes/blog/[slug].tsx'), `
      import { Head } from 'prunelle'
      import { posts } from '../../posts'

      export const prerender = true
      export function paths() { return posts.paths('/blog') }

      export default async function PostPage({ params }: { params: { slug: string } }) {
        const post = posts.get(params.slug)!
        return (
          <article>
            <Head><title>{post.data.title}</title></Head>
            <h1>{post.data.title}</h1>
            <div innerHTML={post.html} />
          </article>
        )
      }
    `)

    const plugin = content({
      feeds: [{
        path: '/rss.xml',
        title: 'Prunelle Blog',
        description: 'Updates',
        site: 'https://prunelle.dev',
        linkPrefix: '/blog',
        collection: posts,
      }],
    })

    const manifest = await build({ root: dir, plugins: [plugin], static: true })
    // 0 KB JS for the entire static blog, and no server/ folder left in dist/!
    expect(manifest.runtimeScript).toBeUndefined()
    expect(existsSync(join(dir, 'dist/server'))).toBe(false)
    expect(existsSync(join(dir, 'dist/rss.xml'))).toBe(true)

    const rss = readFileSync(join(dir, 'dist/rss.xml'), 'utf8')
    expect(rss).toContain('<title>Second Post</title>')
    expect(rss).toContain('<link>https://prunelle.dev/blog/second</link>')
    expect(rss).not.toContain('Unfinished Draft')

    const app = await testApp({ root: dir, plugins: [plugin], prebuilt: true })
    const res = await app.get('/blog/second')
    expect(res.status).toBe(200)
    const html = await res.text()
    // The speculation rules are data, not JS.
    expect(html.replace(/<script type="speculationrules">[\s\S]*?<\/script>/, '')).not.toContain('<script')
    expect(html).toContain('<h2 id="numbers">Numbers</h2>')

    const rssRes = await app.get('/rss.xml')
    expect(rssRes.status).toBe(200)
    expect(await rssRes.text()).toContain('<title>First Post</title>')
  })

  it('supports nested YAML frontmatter, Shiki-style highlight hook, MDX-lite embedded components, localized prerendering, and shareCard()', async () => {
    const dir = makeTemp('prunelle-content-adv-')
    const enDir = join(dir, 'content/posts/en')
    const frDir = join(dir, 'content/posts/fr')
    mkdirSync(enDir, { recursive: true })
    mkdirSync(frDir, { recursive: true })
    mkdirSync(join(dir, 'src/routes/posts'), { recursive: true })

    // 1. Nested YAML + custom highlight + embedded self-closing & paired components
    const md = `---
title: "Five frameworks"
date: 2026-10-19
social:
  x: "Short post"
  reddit:
    title: "Long title"
    subreddits: [webdev, bun]
---
## Benchmarks

<BarChart
  title="Build time"
  rows={[
    {"label": "Prunelle", "value": 18.8},
    {"label": "Astro", "value": 1190}
  ]}
/>

<Note tone="warning">
Watch out for **hydration**!
</Note>

\`\`\`ts
const tag = '<BarChart title="inside code fence" />'
\`\`\`
`
    const { data, body } = parseFrontmatter(md)
    expect((data.social as { reddit: { subreddits: string[] } }).reddit.subreddits).toEqual(['webdev', 'bun'])

    const rendered = renderMarkdown(body, {
      highlight: (code, lang) => `<pre data-lang="${lang ?? 'text'}"><code>${code.replaceAll('<', '&lt;')}</code></pre>`,
      components: {
        BarChart: ({ title, rows }: { title: string, rows: Array<{ label: string, value: number }> }) =>
          `<figure data-chart="${title}">${rows.map(r => `<span>${r.label}:${r.value}</span>`).join('')}</figure>`,
        Note: ({ tone, children }: { tone: string, children: { __html: string } }) =>
          `<aside data-note="${tone}">${children.__html}</aside>`,
      },
    })
    expect(rendered.html).toContain('<figure data-chart="Build time"><span>Prunelle:18.8</span><span>Astro:1190</span></figure>')
    expect(rendered.html).toContain('<aside data-note="warning"><p>Watch out for <strong>hydration</strong>!</p></aside>')
    expect(rendered.html).toContain('<pre data-lang="ts"><code>const tag = \'&lt;BarChart title="inside code fence" />\'</code></pre>')

    // 1b. Nested components wrapping fenced code blocks, headingLinks, locale forwarding, and resolveImage
    const nested = renderMarkdown(
      `## Code Tabs\n\n![Demo](./img/demo.png)\n\n<Tabs>\n<Tab label="Prunelle">\n\n\`\`\`prunelle\nh1 Hello\n\`\`\`\n\n</Tab>\n</Tabs>\n`,
      {
        headingLinks: true,
        locale: 'fr',
        highlight: (code, lang) => `<pre data-lang="${lang}"><code>${code}</code></pre>`,
        resolveImage: src => ({ src: src.replace('./img/', '/img/'), width: 800, height: 450, srcset: '/img/demo-640w.webp 640w' }),
        components: {
          Tabs: ({ children }: { children: { __html: string } }) => `<div class="tabs">${children.__html}</div>`,
          Tab: ({ label, locale, children }: { label: string, locale: string, children: { __html: string } }) =>
            `<section data-tab="${label}" data-locale="${locale}">${children.__html}</section>`,
        },
      },
    )
    expect(nested.html).toContain('<h2 id="code-tabs"><a href="#code-tabs">Code Tabs</a></h2>')
    expect(nested.html).toContain('<img src="/img/demo.png" alt="Demo" srcset="/img/demo-640w.webp 640w" width="800" height="450" loading="eager" decoding="async">')
    expect(nested.html).toContain('<section data-tab="Prunelle" data-locale="fr"><pre data-lang="prunelle"><code>h1 Hello</code></pre></section>')

    // 2. i18n helpers
    expect(localizePath('/posts/hello', 'fr', 'en', ['en', 'fr'])).toBe('/fr/posts/hello')
    expect(localizePath('/fr/posts/hello', 'en', 'en', ['en', 'fr'])).toBe('/posts/hello')
    expect(alternateLinks('/posts/hello', { site: 'https://log.kaynooo.fr', locales: ['en', 'fr'], defaultLocale: 'en' })).toEqual([
      { locale: 'en', href: 'https://log.kaynooo.fr/posts/hello' },
      { locale: 'fr', href: 'https://log.kaynooo.fr/fr/posts/hello' },
    ])
    expect(formatNumber(1234.5, 'en-US')).toContain('1,234.5')
    expect(formatDate('2026-11-23', 'en-US', { year: 'numeric' })).toBe('2026')

    // 3. Localized static export + shareCard() OG image generation
    writeFileSync(join(enDir, 'hello.md'), `---
title: Hello English
date: 2026-11-20
---
English content.
`)
    writeFileSync(join(frDir, 'hello.md'), `---
title: Bonjour Francais
date: 2026-11-20
---
Contenu francais.
`)

    const contentPkg = join(import.meta.dir, '../../plugin-content/src/index.ts')
    const imagesPkg = join(import.meta.dir, '../../plugin-images/src/plugin.ts')
    writeFileSync(join(dir, 'src/posts.ts'), `
      import { defineCollection } from ${JSON.stringify(contentPkg)}
      export const posts = defineCollection<{ title: string }>({
        dir: ${JSON.stringify(join(dir, 'content/posts'))},
        localized: true,
        defaultLocale: 'en',
      })
    `)
    writeFileSync(join(dir, 'src/routes/posts/[slug].tsx'), `
      import { Head } from 'prunelle'
      import { shareCard } from ${JSON.stringify(imagesPkg)}
      import { posts } from '../../posts'

      export const prerender = true
      export function paths() { return posts.paths('/posts', 'en') }

      export default async function Post({ params, locals }: { params: { slug: string }, locals: { locale?: string } }) {
        const loc = locals.locale ?? 'en'
        const post = posts.get(params.slug, loc)!
        const og = shareCard({ title: post.data.title, badge: 'devlog' })
        return (
          <article>
            <Head>
              <title>{post.data.title}</title>
              <meta property="og:image" content={og} />
            </Head>
            <h1>{post.data.title}</h1>
            <div innerHTML={post.html} />
          </article>
        )
      }
    `)

    const plugins = [
      i18n({ locales: ['en', 'fr'], defaultLocale: 'en', site: 'https://log.kaynooo.fr' }),
      images({ card: { site: 'https://log.kaynooo.fr', background: '#090c13', color: '#dbe0ea' } }),
    ]

    const manifest = await build({ root: dir, plugins, static: true })
    expect(manifest.runtimeScript).toBeUndefined() // 0 KB JS!
    // Both /posts/hello and /fr/posts/hello statically exported directly into dist/!
    const enHtmlPath = join(dir, 'dist/posts/hello/index.html')
    const frHtmlPath = join(dir, 'dist/fr/posts/hello/index.html')
    expect(existsSync(join(dir, 'dist/server'))).toBe(false)
    expect(existsSync(enHtmlPath)).toBe(true)
    expect(existsSync(frHtmlPath)).toBe(true)

    const enHtml = readFileSync(enHtmlPath, 'utf8')
    const frHtml = readFileSync(frHtmlPath, 'utf8')
    expect(enHtml).toContain('<html lang="en">')
    expect(enHtml).toContain('<h1>Hello English</h1>')
    expect(enHtml).toContain('hreflang="fr" href="https://log.kaynooo.fr/fr/posts/hello"')
    expect(frHtml).toContain('<html lang="fr">')
    expect(frHtml).toContain('<h1>Bonjour Francais</h1>')

    // OG shareCard file exists in dist/og/!
    const ogMatch = enHtml.match(/https:\/\/log\.kaynooo\.fr(\/og\/[^"]+)/)
    expect(ogMatch).not.toBeNull()
    expect(existsSync(join(dir, 'dist', ogMatch![1]!))).toBe(true)
  })

  it('#3516: supports lazy render() without content/meta split and auto-wires @prunellejs/images for relative Markdown images', async () => {
    const dir = makeTemp('prunelle-content-3516-')
    const imgDir = join(dir, 'src/content/posts/img')
    mkdirSync(imgDir, { recursive: true })
    mkdirSync(join(dir, 'src/routes/posts'), { recursive: true })

    // Valid 1x1 PNG
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    writeFileSync(join(imgDir, 'chart.png'), pngBytes)
    writeFileSync(join(dir, 'src/content/posts/hello.md'), `---
title: Auto Images & Single Collection
date: 2026-11-24
---
## Overview

![Chart](./img/chart.png)

<Badge label="fast" />
`)

    // 1. Unit check: lazy render() is NOT called on metadata operations, throws clearly if html read early, runs once on entry.render()
    let renderLoaderCalls = 0
    const col = defineCollection({
      dir: join(dir, 'src/content/posts'),
      render: async () => {
        renderLoaderCalls++
        return {
          components: {
            Badge: ({ label }: { label: string }) => `<span data-badge="${label}">${label}</span>`,
          },
        }
      },
    })

    expect(col.paths('/posts')).toEqual(['/posts/hello'])
    expect(col.all().length).toBe(1)
    expect(renderLoaderCalls).toBe(0)

    const e = col.get('hello')!
    expect(() => e.html).toThrow(/await entry\.render\(\)/)
    const rendered = await e.render()
    expect(renderLoaderCalls).toBe(1)
    expect(rendered.html).toContain('<span data-badge="fast">fast</span>')
    // Cached synchronously afterwards
    expect(e.html).toContain('<span data-badge="fast">fast</span>')
    expect(e.headings).toEqual([{ level: 2, id: 'overview', text: 'Overview' }])
    await e.render()
    expect(renderLoaderCalls).toBe(1)

    // 2. Full build check: single src/content.ts imported by prunelle.config.ts + routes, auto-wired @prunellejs/images with zero resolveImage boilerplate
    const contentPkg = join(import.meta.dir, '../../plugin-content/src/index.ts')
    const imagesPkg = join(import.meta.dir, '../../plugin-images/src/plugin.ts')

    writeFileSync(join(dir, 'src/Badge.tsx'), `
      export function Badge({ label }: { label: string }) {
        return <span class="badge">{label}</span>
      }
    `)
    writeFileSync(join(dir, 'src/content.ts'), `
      import { defineCollection } from ${JSON.stringify(contentPkg)}
      export const posts = defineCollection<{ title: string }>({
        dir: 'src/content/posts',
        render: async () => {
          const { Badge } = await import('./Badge')
          return { components: { Badge } }
        },
      })
    `)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { content } from ${JSON.stringify(contentPkg)}
      import { images } from ${JSON.stringify(imagesPkg)}
      import { posts } from './src/content'

      export default {
        plugins: [
          images({ widths: [640], formats: ['webp'], quality: 80 }),
          content({
            feeds: [{
              path: '/rss.xml',
              title: 'Auto Feed',
              description: 'Single collection',
              site: 'https://example.com',
              collection: posts,
              linkPrefix: '/posts',
            }],
          }),
        ],
      }
    `)
    writeFileSync(join(dir, 'src/routes/posts/[slug].tsx'), `
      import { posts } from '../../content'
      export const prerender = true
      export function paths() { return posts.paths('/posts') }
      export async function load({ params }: { params: { slug: string } }) {
        const post = posts.get(params.slug)!
        await post.render()
        return { post }
      }
      export default function PostPage({ data }: { data: { post: { data: { title: string }, html: string } } }) {
        return <article><h1>{data.post.data.title}</h1><div innerHTML={data.post.html} /></article>
      }
    `)

    const manifest = await build({ root: dir, static: true })
    expect(manifest.runtimeScript).toBeUndefined()
    expect(existsSync(join(dir, 'dist/server'))).toBe(false)
    const html = readFileSync(join(dir, 'dist/posts/hello/index.html'), 'utf8')
    expect(html).toContain('<span class="badge">fast</span>')
    // Relative ./img/chart.png was automatically optimized into /img/chart-... without any resolveImage code!
    const imgMatch = html.match(/src="(\/img\/chart-[^"]+)"/)
    expect(imgMatch).not.toBeNull()
    expect(existsSync(join(dir, 'dist', imgMatch![1]!))).toBe(true)
    expect(readFileSync(join(dir, 'dist/rss.xml'), 'utf8')).toContain('<title>Auto Images &amp; Single Collection</title>')
  })

  it('#3554: prunelle check validates frontmatter with file:line and content() auto-watches registered collections', async () => {
    const dir = makeTemp('prunelle-content-check-')
    mkdirSync(join(dir, 'src/content/posts'), { recursive: true })
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/content/posts/good.md'), '---\ntitle: Good Post\ndate: 2026-01-01\n---\nHello\n')
    writeFileSync(join(dir, 'src/content/posts/bad.md'), '---\ntitle: ""\ndate: not-a-date\n---\nBroken\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')

    const contentPkg = join(import.meta.dir, '../../plugin-content/src/index.ts')
    writeFileSync(join(dir, 'src/collections.ts'), `
      import { defineCollection } from ${JSON.stringify(contentPkg)}
      const schema = {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate(raw: unknown) {
            const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
            const issues: Array<{ message: string, path: string[] }> = []
            if (typeof o.title !== 'string' || o.title.trim().length === 0)
              issues.push({ message: 'title is required', path: ['title'] })
            if (typeof o.date !== 'string' || !/^\\d{4}-\\d{2}-\\d{2}$/.test(o.date))
              issues.push({ message: 'date must be YYYY-MM-DD', path: ['date'] })
            if (issues.length > 0)
              return { issues }
            return { value: { title: o.title, date: o.date } }
          },
        },
      }
      export const posts = defineCollection({ dir: 'src/content/posts', schema })
    `)

    // Notice prunelle.config.ts passes content() with NO collections list and NO import of src/collections.ts!
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { content } from ${JSON.stringify(contentPkg)}
      export default { plugins: [content()] }
    `)

    const { checkProject } = await import('../src/cli/check')
    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.ok).toBe(false)
    expect(checked.errors).toContain('src/content/posts/bad.md:2:1: error: @prunellejs/content: title: title is required')
    expect(checked.errors).toContain('src/content/posts/bad.md:3:1: error: @prunellejs/content: date: date must be YYYY-MM-DD')

    // Auto-registration: watchPaths includes the collection directory without listing it in content()
    const plugin = content()
    const watched = typeof plugin.watchPaths === 'function' ? plugin.watchPaths(dir) : []
    expect(watched).toContain(join(dir, 'src/content/posts'))
  })

  it('#47: includes drafts by default in dev and testApp({ dev: true }), hides them in build/RSS and with includeDrafts: false', async () => {
    const dir = makeTemp('prunelle-content-drafts-')
    const contentDir = join(dir, 'content/posts')
    mkdirSync(contentDir, { recursive: true })
    mkdirSync(join(dir, 'src/routes/blog'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/strict'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/always'), { recursive: true })

    writeFileSync(join(contentDir, 'published.md'), `---
title: Published Post
date: 2026-11-20
---
Live content.
`)
    writeFileSync(join(contentDir, 'wip.md'), `---
title: Draft Post
date: 2026-11-25
draft: true
---
Work in progress.
`)

    const contentPkg = join(import.meta.dir, '../../plugin-content/src/index.ts')
    writeFileSync(join(dir, 'src/posts.ts'), `
      import { defineCollection } from ${JSON.stringify(contentPkg)}
      export const posts = defineCollection<{ title: string, date: string, draft?: boolean }>({
        dir: ${JSON.stringify(contentDir)},
      })
      export const strictPosts = defineCollection<{ title: string, date: string, draft?: boolean }>({
        dir: ${JSON.stringify(contentDir)},
        includeDrafts: false,
      })
      export const alwaysDraftPosts = defineCollection<{ title: string, date: string, draft?: boolean }>({
        dir: ${JSON.stringify(contentDir)},
        includeDrafts: true,
      })
    `)

    writeFileSync(join(dir, 'src/routes/blog/index.tsx'), `
      import { posts } from '../../posts'
      export default function BlogIndex() {
        return <ul>{posts.all().map(p => <li>{p.data.title}</li>)}</ul>
      }
    `)
    writeFileSync(join(dir, 'src/routes/blog/[slug].tsx'), `
      import { notFound } from 'prunelle/server'
      import { posts } from '../../posts'
      export const prerender = true
      export function paths() { return posts.paths('/blog') }
      export function load({ params }: { params: { slug: string } }) {
        const post = posts.get(params.slug)
        if (!post) return notFound()
        return { title: post.data.title, html: post.html }
      }
      export default function BlogPost({ data }: { data: { title: string, html: string } }) {
        return <article><h1>{data.title}</h1><div innerHTML={data.html} /></article>
      }
    `)
    writeFileSync(join(dir, 'src/routes/strict/index.tsx'), `
      import { strictPosts } from '../../posts'
      export default function StrictIndex() {
        return <ul>{strictPosts.all().map(p => <li>{p.data.title}</li>)}</ul>
      }
    `)
    writeFileSync(join(dir, 'src/routes/strict/[slug].tsx'), `
      import { notFound } from 'prunelle/server'
      import { strictPosts } from '../../posts'
      export const prerender = true
      export function paths() { return strictPosts.paths('/strict') }
      export function load({ params }: { params: { slug: string } }) {
        const post = strictPosts.get(params.slug)
        if (!post) return notFound()
        return { title: post.data.title }
      }
      export default function StrictPost({ data }: { data: { title: string } }) {
        return <h1>{data.title}</h1>
      }
    `)
    writeFileSync(join(dir, 'src/routes/always/index.tsx'), `
      import { alwaysDraftPosts } from '../../posts'
      export default function AlwaysIndex() {
        return <ul>{alwaysDraftPosts.all().map(p => <li>{p.data.title}</li>)}</ul>
      }
    `)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { content } from ${JSON.stringify(contentPkg)}
      import { posts } from './src/posts'
      export default {
        site: 'https://prunelle.dev',
        plugins: [
          content({
            feeds: [{
              path: '/rss.xml',
              title: 'Draft Test Blog',
              description: 'Feed',
              linkPrefix: '/blog',
              collection: posts,
            }],
          }),
        ],
      }
    `)

    // 1. prunelle dev lists & serves drafts by default, omits them from RSS, and honors includeDrafts: false
    const dev = await devServer({ root: dir, port: 0 })
    try {
      const listHtml = await (await fetch(`${dev.url}/blog`)).text()
      expect(listHtml).toContain('Published Post')
      expect(listHtml).toContain('Draft Post')

      const draftRes = await fetch(`${dev.url}/blog/wip`)
      expect(draftRes.status).toBe(200)
      expect(await draftRes.text()).toContain('Draft Post')

      const devRss = await (await fetch(`${dev.url}/rss.xml`)).text()
      expect(devRss).toContain('<title>Published Post</title>')
      expect(devRss).not.toContain('Draft Post')

      const strictList = await (await fetch(`${dev.url}/strict`)).text()
      expect(strictList).toContain('Published Post')
      expect(strictList).not.toContain('Draft Post')
      expect((await fetch(`${dev.url}/strict/wip`)).status).toBe(404)
    }
    finally {
      await dev.stop()
    }

    // 2. testApp({ dev: true }) lists & serves drafts by default, omits from RSS, honors includeDrafts: false
    const devApp = await testApp({ root: dir, dev: true })
    const devAppList = await (await devApp.get('/blog')).text()
    expect(devAppList).toContain('Published Post')
    expect(devAppList).toContain('Draft Post')
    const devAppDraft = await devApp.get('/blog/wip')
    expect(devAppDraft.status).toBe(200)
    expect(await devAppDraft.text()).toContain('Draft Post')
    const devAppRss = await (await devApp.get('/rss.xml')).text()
    expect(devAppRss).toContain('<title>Published Post</title>')
    expect(devAppRss).not.toContain('Draft Post')
    expect(await (await devApp.get('/strict')).text()).not.toContain('Draft Post')
    expect((await devApp.get('/strict/wip')).status).toBe(404)

    // 3. Production testApp({ dev: false }) hides drafts by default, still honors explicit includeDrafts: true
    const prodApp = await testApp({ root: dir, dev: false })
    const prodList = await (await prodApp.get('/blog')).text()
    expect(prodList).toContain('Published Post')
    expect(prodList).not.toContain('Draft Post')
    expect((await prodApp.get('/blog/wip')).status).toBe(404)
    const prodRss = await (await prodApp.get('/rss.xml')).text()
    expect(prodRss).toContain('<title>Published Post</title>')
    expect(prodRss).not.toContain('Draft Post')
    const alwaysList = await (await prodApp.get('/always')).text()
    expect(alwaysList).toContain('Published Post')
    expect(alwaysList).toContain('Draft Post')

    // 4. prunelle build leaves drafts out of static output and emitted RSS
    await build({ root: dir, static: true })
    expect(existsSync(join(dir, 'dist/blog/published/index.html'))).toBe(true)
    expect(existsSync(join(dir, 'dist/blog/wip/index.html'))).toBe(false)
    const builtRss = readFileSync(join(dir, 'dist/rss.xml'), 'utf8')
    expect(builtRss).toContain('<title>Published Post</title>')
    expect(builtRss).not.toContain('Draft Post')

    // 5. renderRss directly omits draft entries even when the collection has includeDrafts: true
    const directWithDrafts = defineCollection({ dir: contentDir, includeDrafts: true })
    expect(directWithDrafts.all().map(p => p.slug)).toContain('wip')
    const directRss = renderRss({
      title: 'Direct',
      description: 'Feed',
      site: 'https://prunelle.dev',
      linkPrefix: '/blog',
      collection: directWithDrafts,
    })
    expect(directRss).toContain('<title>Published Post</title>')
    expect(directRss).not.toContain('Draft Post')
  })

  it('#48: serves localized /fr/rss.xml separately from /rss.xml on a running server with @prunellejs/i18n', async () => {
    const dir = makeTemp('prunelle-content-rss-i18n-')
    const enDir = join(dir, 'content/posts/en')
    const frDir = join(dir, 'content/posts/fr')
    mkdirSync(enDir, { recursive: true })
    mkdirSync(frDir, { recursive: true })
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(enDir, 'hello.md'), `---
title: Hello English
date: 2026-11-20
description: English summary
---
English body.
`)
    writeFileSync(join(frDir, 'hello.md'), `---
title: Bonjour Francais
date: 2026-11-20
description: Resume francais
---
Contenu francais.
`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')

    const posts = defineCollection({
      dir: join(dir, 'content/posts'),
      localized: true,
      defaultLocale: 'en',
    })

    // 1. Both /rss.xml (en) and /fr/rss.xml (fr) registered with i18n active
    // dev: true keeps the live routes, which a production server replaces with the built files (#223).
    const app = await testApp({
      root: dir,
      dev: true,
      site: 'https://example.com',
      plugins: [
        i18n({ locales: ['en', 'fr'], defaultLocale: 'en', site: 'https://example.com' }),
        content({
          feeds: [
            {
              path: '/rss.xml',
              title: 'Blog EN',
              description: 'English feed',
              linkPrefix: '/posts',
              locale: 'en',
              collection: posts,
            },
            {
              path: '/fr/rss.xml',
              title: 'Blog FR',
              description: 'Flux francais',
              linkPrefix: '/fr/posts',
              locale: 'fr',
              collection: posts,
            },
          ],
        }),
      ],
    })

    const frRes = await app.get('/fr/rss.xml')
    expect(frRes.status).toBe(200)
    expect(frRes.headers.get('content-type')).toContain('application/rss+xml')
    const frXml = await frRes.text()
    expect(frXml).toContain('<description>Flux francais</description>')
    expect(frXml).toContain('<title>Bonjour Francais</title>')
    expect(frXml).toContain('<link>https://example.com/fr/posts/hello</link>')
    expect(frXml).not.toContain('Hello English')
    expect(frXml).not.toContain('English feed')

    const enRes = await app.get('/rss.xml')
    expect(enRes.status).toBe(200)
    const enXml = await enRes.text()
    expect(enXml).toContain('<description>English feed</description>')
    expect(enXml).toContain('<title>Hello English</title>')
    expect(enXml).toContain('<link>https://example.com/posts/hello</link>')
    expect(enXml).not.toContain('Bonjour Francais')
    expect(enXml).not.toContain('Flux francais')

    // Wrong method on the raw-matched localized plugin route still returns 405
    const badMethod = await app.post('/fr/rss.xml')
    expect(badMethod.status).toBe(405)

    // Unprefixed plugin routes (e.g. /_i18n/locales) still work under /fr/ via rewrite fallback
    const localesRes = await app.get('/fr/_i18n/locales')
    expect(localesRes.status).toBe(200)
    expect(await localesRes.json()).toEqual({ locales: ['en', 'fr'], defaultLocale: 'en', current: 'fr' })

    // 2. Single feed with no locale prefix while i18n is enabled
    const singleFeedApp = await testApp({
      root: dir,
      site: 'https://example.com',
      plugins: [
        i18n({ locales: ['en', 'fr'], defaultLocale: 'en', site: 'https://example.com' }),
        content({
          feeds: [{
            path: '/rss.xml',
            title: 'Single Blog',
            description: 'Single feed',
            linkPrefix: '/posts',
            locale: 'en',
            collection: posts,
          }],
        }),
      ],
    })
    const singleRes = await singleFeedApp.get('/rss.xml')
    expect(singleRes.status).toBe(200)
    const singleXml = await singleRes.text()
    expect(singleXml).toContain('<description>Single feed</description>')
    expect(singleXml).toContain('<title>Hello English</title>')
  })
})

void shareCard

describe('#128 the first Markdown image loads eagerly', () => {
  const resolveImage = (src: string) => src.startsWith('https:') ? undefined : { src, width: 10, height: 10 }
  const loadings = (markdown: string, resolve: typeof resolveImage | ((src: string) => { src: string, loading: 'lazy' }) = resolveImage): string[] =>
    [...renderMarkdown(markdown, { resolveImage: resolve }).html.matchAll(/<img [^>]*?(?:loading="(\w+)"[^>]*)?>/g)].map(m => m[1] ?? 'none')

  it('the first image is eager and the next ones lazy', () => {
    expect(loadings('![A](/a.png)\n\n![B](/b.png)\n\n![C](/c.png)')).toEqual(['eager', 'lazy', 'lazy'])
  })

  it('an image the resolver leaves alone still counts as the first', () => {
    expect(loadings('![A](https://example.com/a.png)\n\n![B](/b.png)')).toEqual(['none', 'lazy'])
  })

  it('a loading the resolver gives wins', () => {
    expect(loadings('![A](/a.png)', src => ({ src, loading: 'lazy' }))).toEqual(['lazy'])
  })
})

describe('#147 hostile Markdown renders in linear time', () => {
  const timed = <T>(run: () => T): [number, T] => {
    const start = performance.now()
    const result = run()
    return [performance.now() - start, result]
  }
  const Note = ({ children }: { children?: { __html: string } }) => `<aside>${children?.__html ?? ''}</aside>`
  const code = (src: string, lang?: string) => `<pre data-lang="${lang ?? 'text'}">${src}</pre>`

  it('unclosed fences are looked for once, and each fence closes only on its own length', () => {
    const [ms] = timed(() => renderMarkdown('```a\n'.repeat(30_000), { highlight: code }))
    expect(ms).toBeLessThan(500)
    const html = (md: string) => renderMarkdown(md, { highlight: code }).html
    expect(html('````md\n```js\nx\n```\n````\n\n~~~\nb\n~~~ \n')).toBe('<pre data-lang="md">```js\nx\n```</pre>\n<pre data-lang="text">b</pre>\n')
    expect(html('```js\r\nx\r\n```\r\n')).toBe('<pre data-lang="js">x\r</pre>\n')
    expect(html('~~~~\nlong\n~~~\n')).toBe('<pre data-lang="text">long\n~~~</pre>\n')
  })

  it('unclosed components and tags with no end are scanned once, and pairs after them still match', () => {
    const [unclosedMs] = timed(() => expect(() => renderMarkdown('<Note>\n'.repeat(15_000), { components: { Note } })).toThrow('unclosed component <Note>'))
    expect(unclosedMs).toBeLessThan(500)
    const [openMs] = timed(() => renderMarkdown('<Note a\n'.repeat(20_000), { components: { Note } }))
    expect(openMs).toBeLessThan(500)
    const [bracesMs] = timed(() => renderMarkdown('<Note {'.repeat(20_000), { components: { Note } }))
    expect(bracesMs).toBeLessThan(500)
    const html = renderMarkdown('<Note>inner <Note>deep</Note></Note>\n\n<Note "\n\n<Note>last</Note>', { components: { Note } }).html
    expect(html).toBe('<aside><p>inner <aside><p>deep</p></aside></p></aside>\n<p>&lt;Note &quot;</p>\n<aside><p>last</p></aside>\n')
  })

  it('the sanitizer skips an unclosed script once', () => {
    const [ms, html] = timed(() => sanitizeMarkdownHtml(`<p>a</p><script>${'</script '.repeat(60_000)}`))
    expect(ms).toBeLessThan(500)
    expect(html).toBe('<p>a</p>')
  })

  it('#392 the sanitizer closes the allowed tags left open, inner ones first', () => {
    expect(sanitizeMarkdownHtml('<div class="fixed inset-0 z-50">overlay')).toBe('<div class="fixed inset-0 z-50">overlay</div>')
    expect(sanitizeMarkdownHtml('<div><span>x')).toBe('<div><span>x</span></div>')
    expect(sanitizeMarkdownHtml('<details><summary>s</summary>x')).toBe('<details><summary>s</summary>x</details>')
    expect(sanitizeMarkdownHtml('<table><tr><td>cell')).toBe('<table><tr><td>cell</td></tr></table>')
    expect(sanitizeMarkdownHtml('<ul><li><div>item')).toBe('<ul><li><div>item</div></li></ul>')
    expect(sanitizeMarkdownHtml('<div><span>x</div>after')).toBe('<div><span>x</span></div>after')
    expect(renderMarkdown('<div class="hidden">overlay', {}).html.trimEnd()).toEndWith('</div>')
  })
})

describe('#193 frontmatter: an empty block, and errors that name the file and the field', () => {
  const titleSchema = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: (raw: unknown) => typeof (raw as { title?: unknown }).title === 'string'
        ? { value: raw }
        : { issues: [{ message: 'Expected a string', path: [{ key: 'seo' }, 'title'] }] },
    },
  }

  it('reads an empty frontmatter block', () => {
    expect(parseFrontmatter('---\n---\n\nBody')).toEqual({ data: {}, body: '\nBody' })
    expect(parseFrontmatter('---\r\n---\r\nBody')).toEqual({ data: {}, body: 'Body' })
    expect(parseFrontmatter('---\ntitle: a\n---  \nBody')).toEqual({ data: { title: 'a' }, body: 'Body' })
  })

  it('a YAML or schema error at runtime names the file, and the schema error its field', () => {
    const dir = makeTemp('prunelle-frontmatter-')
    writeFileSync(join(dir, 'broken.md'), '---\ntitle: [unclosed\n---\nBody\n')
    expect(() => defineCollection({ dir }).get('broken')).toThrow(`@prunellejs/content: invalid YAML frontmatter in "${join(dir, 'broken.md')}": `)
    writeFileSync(join(dir, 'untitled.md'), '---\nseo: {}\n---\nBody\n')
    expect(() => defineCollection({ dir, schema: titleSchema }).get('untitled')).toThrow(`@prunellejs/content: invalid frontmatter in "${join(dir, 'untitled.md')}": seo.title: Expected a string`)
  })
})

describe('#194 RSS feeds stay valid XML', () => {
  it('drops the characters XML forbids from a feed and escapes the rest', () => {
    const dir = makeTemp('prunelle-rss-xml-')
    writeFileSync(join(dir, 'post.md'), '---\ntitle: Post\n---\nBody\n')
    const forbidden = `\0\x08\v\f\x1B${String.fromCharCode(0xFFFE, 0xFFFF, 0xD800)}`
    const xml = renderRss({
      title: `Feed${forbidden}`,
      description: 'Posts',
      site: 'https://prunelle.dev',
      collection: defineCollection({ dir }),
      mapItem: () => ({ title: `A${forbidden}B\t\n\r😀 & <b> "q" 's'`, description: `D${forbidden}`, link: `https://prunelle.dev/p${forbidden}` }),
    })
    expect(xml).toContain('<title>Feed</title>')
    expect(xml).toContain('<item><title>AB\t\n\r😀 &amp; &lt;b&gt; &quot;q&quot; &apos;s&apos;</title><link>https://prunelle.dev/p</link><guid>https://prunelle.dev/p</guid><description>D</description></item>')
  })
})

describe('#223 content reads what it can trust, and says what it drops', () => {
  const Note = (props: Record<string, unknown>): string =>
    `<i data-keys="${Object.keys(props).join(',')}" data-injected="${String(props.injected)}"></i>`

  it('serves the prebuilt rss.xml of a file-backed feed instead of a live route', async () => {
    const dir = makeTemp('prunelle-rss-prebuilt-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'content/posts'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
    writeFileSync(join(dir, 'content/posts/a.md'), '---\ntitle: Alpha\ndate: 2026-11-01\n---\nBody\n')
    const posts = defineCollection({ dir: join(dir, 'content/posts') })
    const plugin = content({ feeds: [{ path: '/rss.xml', title: 'T', description: 'D', site: 'https://prunelle.dev', collection: posts }] })

    await build({ root: dir, plugins: [plugin] })
    expect(readFileSync(join(dir, 'dist/public/rss.xml'), 'utf8')).toContain('<title>Alpha</title>')
    writeFileSync(join(dir, 'dist/public/rss.xml'), '<rss>prebuilt marker</rss>')

    const prebuilt = await testApp({ root: dir, plugins: [plugin], prebuilt: true })
    expect(await (await prebuilt.get('/rss.xml')).text()).toBe('<rss>prebuilt marker</rss>')
    const live = await testApp({ root: dir, plugins: [plugin] })
    expect(await (await live.get('/rss.xml')).text()).toContain('<title>Alpha</title>')

    // dev keeps the live route: an entry added after the build shows at once
    const devApp = await testApp({ root: dir, plugins: [plugin], dev: true })
    writeFileSync(join(dir, 'content/posts/b.md'), '---\ntitle: Beta\ndate: 2026-11-02\n---\nBody\n')
    expect(await (await devApp.get('/rss.xml')).text()).toContain('<title>Beta</title>')
  })

  it('answers a slug missing from a scanned collection without probing the disk again', () => {
    const dir = makeTemp('prunelle-collection-trust-')
    writeFileSync(join(dir, 'a.md'), '---\ntitle: A\n---\nBody\n')
    const posts = defineCollection({ dir })
    expect(posts.all().map(e => e.slug)).toEqual(['a'])
    expect(posts.get('late')).toBeUndefined()
    writeFileSync(join(dir, 'late.md'), '---\ntitle: Late\n---\nBody\n')
    expect(posts.get('late')).toBeUndefined()
    expect(posts.get('a')?.data).toEqual({ title: 'A' })
  })

  it('refuses a prototype key as a component prop however it is written', () => {
    const html = renderMarkdown('<Note tone="a" __proto__={{ injected: "yes" }} constructor={1} prototype />', { components: { Note } }).html
    expect(html).toContain('data-keys="tone"')
    expect(html).toContain('data-injected="undefined"')
  })

  it('throws on a non-literal component prop, naming the file and the prop', () => {
    expect(() => renderMarkdown('<Note tone={someVar} />', { components: { Note }, file: '/site/post.md' }))
      .toThrow('@prunellejs/content: the prop "tone" of <Note> in "/site/post.md" is not a literal')
    expect(renderMarkdown('<Note tone={"ok"} count={[1, 2]} />', { components: { Note }, file: '/site/post.md' }).html).toContain('data-keys="tone,count"')
  })

  it('throws on an unknown component tag, naming the file, the tag and the registered components', () => {
    expect(() => renderMarkdown('Hello\n\n<Foo />\n', { components: { Note, Badge: Note }, file: '/site/post.md' }))
      .toThrow('@prunellejs/content: unknown component <Foo> in "/site/post.md": registered components are Note, Badge')
    expect(renderMarkdown('A `<Foo />` span and <b>html</b>\n\n```\n<Foo />\n```\n', { components: { Note } }).html).toContain('<b>html</b>')
  })
})

describe('#410 a code span ends with its paragraph', () => {
  const Note = () => '<aside data-keys="">NOTE</aside>'

  it('expands a component between two stray backticks in different paragraphs', () => {
    const html = renderMarkdown('Use the ` key here.\n\n<Note />\n\nAnd the ` key there.\n', { components: { Note } }).html
    expect(html).toContain('data-keys=')
    expect(html).toContain('And the ` key there.')
  })

  it('still skips a component inside a code span, one line break included', () => {
    expect(renderMarkdown('Write `<Note />` here\nand `a <Note\n/>` there', { components: { Note } }).html).not.toContain('data-keys=')
  })
})

describe('#300 findTagEnd stays linear on repeated unclosed tags with escaped quotes', () => {
  const Card = ({ label, children }: { label?: string, children?: { __html: string } }) =>
    `<section data-label="${label ?? ''}">${children?.__html ?? ''}</section>`

  it('parses repeated unclosed tags with escaped quotes in linear time', () => {
    // About 20 ms per quote now and 6 s for the quadratic scan it replaced, so a loaded machine tips neither side of 1 s (#513).
    for (const q of ['"', '\'', '`']) {
      const md = `<Card a=${q} ${`<Card \\${q}`.repeat(16000)}`
      const start = performance.now()
      renderMarkdown(md, { components: { Card } })
      const elapsed = performance.now() - start
      expect(elapsed).toBeLessThan(1000)
    }
  })

  it('still expands valid components with escaped quotes inside props', () => {
    const html = renderMarkdown('<Card label="a \\"quoted\\" tag">ok</Card>\n\n<Card label=\'b \\\'single\\\'\' />', { components: { Card } }).html
    expect(html).toContain('<section data-label="a "quoted" tag"><p>ok</p></section>')
    expect(html).toContain('<section data-label="b \'single\'"></section>')
  })
})

describe('#167 leading UTF-8 BOM is stripped before frontmatter parsing', () => {
  it('parses frontmatter and strips the BOM from files saved with a UTF-8 BOM', () => {
    expect(parseFrontmatter('\uFEFF---\ntitle: a\n---\nbody')).toEqual({ data: { title: 'a' }, body: 'body' })
    expect(parseFrontmatter('\uFEFF---\r\ntitle: a\r\n---\r\nbody')).toEqual({ data: { title: 'a' }, body: 'body' })
    expect(parseFrontmatter('\uFEFF---\n---\nBody')).toEqual({ data: {}, body: 'Body' })
    expect(parseFrontmatter('\uFEFF# Heading\n')).toEqual({ data: {}, body: '# Heading\n' })
  })

  it('loads and validates BOM-prefixed markdown files in a file collection', async () => {
    const dir = makeTemp('prunelle-content-bom-')
    mkdirSync(join(dir, 'content/posts'), { recursive: true })
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
    writeFileSync(join(dir, 'content/posts/bom.md'), '\uFEFF---\r\ntitle: From Windows\r\n---\r\nHello BOM.\r\n')
    writeFileSync(join(dir, 'content/posts/bad.md'), '\uFEFF---\ntitle: 123\n---\nInvalid.\n')

    const titleSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: (raw: unknown) => typeof (raw as { title?: unknown }).title === 'string'
          ? { value: raw as { title: string } }
          : { issues: [{ message: 'Expected a string', path: ['title'] }] },
      },
    }

    const posts = defineCollection({ dir: join(dir, 'content/posts'), schema: titleSchema })
    const entry = posts.get('bom')
    expect(entry?.data).toEqual({ title: 'From Windows' })
    expect(entry?.body).toBe('Hello BOM.\n')

    const errors: string[] = []
    await content({ collections: [posts] }).check!({
      root: dir,
      files: [],
      error: (msg: string) => errors.push(msg),
      warn() {},
    } as never)
    expect(errors.some(e => e.includes('bom.md'))).toBe(false)
    expect(errors).toContain('content/posts/bad.md:2:1: error: @prunellejs/content: title: Expected a string')
  })
})

describe('#182 content: transitive sort, unique Unicode heading ids, raw image src & title, RSS encoding, exact frontmatter closer', () => {
  it('sorts entries transitively with newest dated first and undated entries last regardless of input order', async () => {
    const permutations = [
      [
        { slug: 'z', data: { date: '2026-05-01' } },
        { slug: 'm', data: {} },
        { slug: 'a', data: { date: '2026-01-01' } },
      ],
      [
        { slug: 'a', data: { date: '2026-01-01' } },
        { slug: 'm', data: {} },
        { slug: 'z', data: { date: '2026-05-01' } },
      ],
      [
        { slug: 'm', data: {} },
        { slug: 'a', data: { date: '2026-01-01' } },
        { slug: 'z', data: { date: '2026-05-01' } },
        { slug: 'b', data: {} },
      ],
    ]
    const first = await defineCollection({ name: 'p1', load: async () => permutations[0]! }).all()
    const second = await defineCollection({ name: 'p2', load: async () => permutations[1]! }).all()
    const third = await defineCollection({ name: 'p3', load: async () => permutations[2]! }).all()
    expect(first.map(e => e.slug)).toEqual(['z', 'a', 'm'])
    expect(second.map(e => e.slug)).toEqual(['z', 'a', 'm'])
    expect(third.map(e => e.slug)).toEqual(['z', 'a', 'b', 'm'])
  })

  it('produces unique heading IDs without collisions, keeps non-Latin scripts, and shares IDs across component children', () => {
    const colliding = renderMarkdown('## A\n\n## A\n\n## A 1\n\n## A 1\n')
    const ids1 = colliding.headings.map(h => h.id)
    expect(new Set(ids1).size).toBe(ids1.length)
    expect(ids1).toEqual(['a', 'a-1', 'a-1-1', 'a-1-2'])

    const reverseColliding = renderMarkdown('## A 1\n\n## A\n\n## A\n')
    const ids2 = reverseColliding.headings.map(h => h.id)
    expect(new Set(ids2).size).toBe(ids2.length)
    expect(ids2).toEqual(['a-1', 'a', 'a-2'])

    const unicode = renderMarkdown('## Привет\n\n## 日本語\n\n## 한글 제목\n\n## Café résumé\n\n## ???\n', { headingLinks: true })
    expect(unicode.headings.map(h => h.id)).toEqual(['привет', '日本語', '한글-제목', 'cafe-resume', 'section'])
    expect(unicode.html).toContain('<h2 id="привет"><a href="#привет">Привет</a></h2>')
    expect(unicode.html).toContain('<h2 id="日本語"><a href="#日本語">日本語</a></h2>')

    const Note = ({ children }: { children: { __html: string } }) => `<aside>${children.__html}</aside>`
    const withComponents = renderMarkdown('## Intro\n\n<Note>\n## Intro\n</Note>\n\n## Intro\n', { components: { Note } })
    expect(withComponents.headings.map(h => h.id)).toEqual(['intro', 'intro-1', 'intro-2'])
    expect(withComponents.html).toContain('<h2 id="intro">Intro</h2>')
    expect(withComponents.html).toContain('<aside><h2 id="intro-1">Intro</h2></aside>')
    expect(withComponents.html).toContain('<h2 id="intro-2">Intro</h2>')
  })

  it('passes HTML-unescaped image src to resolveImage and preserves the title attribute', () => {
    const seenSrcs: string[] = []
    const rendered = renderMarkdown(
      '![i](a.png?x=1&y=2 "T")\n\n![second](b.png?a=1&b=2 "Tom & Jerry")',
      {
        resolveImage: (src) => {
          seenSrcs.push(src)
          return src
        },
      },
    )
    expect(seenSrcs).toEqual(['a.png?x=1&y=2', 'b.png?a=1&b=2'])
    expect(rendered.html).toContain('src="a.png?x=1&amp;y=2"')
    expect(rendered.html).not.toContain('&amp;amp;')
    expect(rendered.html).toContain('title="T"')
    expect(rendered.html).toContain('title="Tom &amp; Jerry"')
  })

  it('percent-encodes RSS item links and guids for slugs with spaces and non-ASCII characters', () => {
    const dir = makeTemp('prunelle-rss-encode-')
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(join(dir, 'café au lait.md'), '---\ntitle: Café\ndate: 2026-05-01\n---\nBody\n')
    writeFileSync(join(dir, 'nested/a & b.md'), '---\ntitle: Nested\ndate: 2026-04-01\n---\nBody\n')
    const col = defineCollection({ dir })
    const xml = renderRss({
      title: 'Blog',
      description: 'Posts',
      site: 'https://x.com/base',
      linkPrefix: '/blog',
      collection: col,
    })
    expect(xml).toContain('<link>https://x.com/base/blog/caf%C3%A9%20au%20lait</link>')
    expect(xml).toContain('<guid>https://x.com/base/blog/caf%C3%A9%20au%20lait</guid>')
    expect(xml).toContain('<link>https://x.com/base/blog/nested/a%20%26%20b</link>')
    expect(xml).toContain('<guid>https://x.com/base/blog/nested/a%20%26%20b</guid>')
  })

  it('only closes frontmatter on an exact --- line, never ---body or ----', () => {
    expect(parseFrontmatter('---\ntitle: a\n---body\nmore')).toEqual({
      data: {},
      body: '---\ntitle: a\n---body\nmore',
    })
    expect(parseFrontmatter('---\ntitle: a\n----\nmore')).toEqual({
      data: {},
      body: '---\ntitle: a\n----\nmore',
    })
    expect(parseFrontmatter('---\ntitle: a\nnote: |\n  ---body\n  ----\n---\nactual body')).toEqual({
      data: { title: 'a', note: '---body\n----\n' },
      body: 'actual body',
    })
  })

  it('defineCollection({ linkPrefix }) populates col.linkPrefix, entry.url, col.paths(), RSS default links, and CONTENT_COLLECTIONS_SERVICE (#543)', async () => {
    const dir = makeTemp('prunelle-content-linkprefix-')
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
    writeFileSync(join(postsDir, 'hello.md'), '---\ntitle: Hello\ndate: 2026-05-01\n---\nBody\n')

    const blog = defineCollection({ dir: postsDir, linkPrefix: '/blog/' })
    expect(blog.linkPrefix).toBe('/blog')
    expect(blog.all()[0]!.url).toBe('/blog/hello')
    expect(blog.get('hello')!.url).toBe('/blog/hello')
    expect(blog.paths()).toEqual(['/blog/hello'])
    expect(blog.paths('/custom')).toEqual(['/custom/hello'])

    const inheritedXml = renderRss({
      title: 'Blog',
      description: 'Posts',
      site: 'https://example.com',
      collection: blog,
    })
    expect(inheritedXml).toContain('<link>https://example.com/blog/hello</link>')

    const overriddenXml = renderRss({
      title: 'Blog FR',
      description: 'Posts',
      site: 'https://example.com',
      linkPrefix: '/fr/blog',
      collection: blog,
    })
    expect(overriddenXml).toContain('<link>https://example.com/fr/blog/hello</link>')

    const rootCol = defineCollection({ dir: postsDir, linkPrefix: '/' })
    expect(rootCol.linkPrefix).toBe('/')
    expect(rootCol.get('hello')!.url).toBe('/hello')
    expect(rootCol.paths()).toEqual(['/hello'])
    expect(renderRss({ title: 'Root', description: 'Root', site: 'https://example.com', collection: rootCol })).toContain('<link>https://example.com/hello</link>')

    const bareCol = defineCollection({ dir: postsDir })
    expect(bareCol.linkPrefix).toBeUndefined()
    expect(bareCol.get('hello')!.url).toBeUndefined()
    expect(bareCol.paths()).toEqual(['/hello'])

    // CONTENT_COLLECTIONS_SERVICE surfaces linkPrefix from defineCollection even without an RSS feed.
    const { CONTENT_COLLECTIONS_SERVICE, definePlugin } = await import('prunelle/config')
    let observedPrefix: string | undefined
    const observer = definePlugin({
      name: 'test-linkprefix-observer',
      after: ['@prunellejs/content'],
      async server(api) {
        const svc = api.inject(CONTENT_COLLECTIONS_SERVICE)
        const list = await svc?.list(api.root)
        observedPrefix = list?.find(d => d.name === 'posts')?.linkPrefix
      },
    })
    const app = await testApp({ root: dir, plugins: [content({ collections: [blog] }), observer] })
    try {
      expect(observedPrefix).toBe('/blog')
    }
    finally {
      await app.app.dispose?.()
    }
  })
})
