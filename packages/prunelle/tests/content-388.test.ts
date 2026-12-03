import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { content, defineCollection, renderMarkdown } from '../../plugin-content/src/index'
import { parseLiteralValue } from '../../plugin-content/src/literal'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { createAppContext, runWithAppContext } from '../src/plugins/index'
import { runInRequest } from '../src/server/request-scope'
import { testApp } from '../src/test/index'

const CONTENT_PKG = join(import.meta.dir, '../../plugin-content/src/index.ts')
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

describe('#388 @prunellejs/content — JSON5 literal parser & comment-aware props', () => {
  it('parses JSON5 literals and top-level undefined via Bun.JSON5.parse while rejecting non-literals', () => {
    expect(parseLiteralValue('{ a: 1, b: \'hi\', list: [1, 2,], }')).toEqual({ a: 1, b: 'hi', list: [1, 2] })
    expect(parseLiteralValue('0x10')).toBe(16)
    expect(parseLiteralValue('-.5')).toBe(-0.5)
    expect(parseLiteralValue('true')).toBe(true)
    expect(parseLiteralValue('null')).toBeNull()
    expect(parseLiteralValue('undefined')).toBeUndefined()
    expect(parseLiteralValue('/* lead */ undefined // trail')).toBeUndefined()
    expect(() => parseLiteralValue('undefinedVar')).toThrow()
    expect(() => parseLiteralValue('someVar')).toThrow()
    expect(() => parseLiteralValue('1 + 2')).toThrow()
    expect(() => parseLiteralValue('')).toThrow()
    expect(() => parseLiteralValue('{ a: 1 } extra')).toThrow()
  })

  it('recursively strips __proto__, constructor, and prototype keys from nested objects and arrays', () => {
    const parsed = parseLiteralValue(`{
      __proto__: { polluted: true },
      constructor: { bad: 1 },
      prototype: { bad: 2 },
      ok: 1,
      nested: {
        "__proto__": { deep: true },
        constructor: 'drop',
        prototype: 'drop',
        keep: 'yes',
      },
      arr: [{ __proto__: { arrPolluted: true }, ok: 2 }],
    }`) as Record<string, unknown>

    expect(Object.keys(parsed)).toEqual(['ok', 'nested', 'arr'])
    expect(Object.hasOwn(parsed, '__proto__')).toBe(false)
    expect(Object.hasOwn(parsed, 'constructor')).toBe(false)
    expect(Object.hasOwn(parsed, 'prototype')).toBe(false)
    expect(parsed.nested).toEqual({ keep: 'yes' })
    expect(parsed.arr).toEqual([{ ok: 2 }])
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).deep).toBeUndefined()
    expect(({} as Record<string, unknown>).arrPolluted).toBeUndefined()
  })

  it('handles comments containing closing braces and angle brackets inside component prop expressions', () => {
    let received: Record<string, unknown> | undefined
    const md = `<Widget
  config={{
    /* } > */
    a: 1, // } >
    label: "/* } // >",
  }}
  undef={/* comment */ undefined}
/>`
    renderMarkdown(md, {
      components: {
        Widget: (props: Record<string, unknown>) => {
          received = props
          return '<div>ok</div>'
        },
      },
    })
    expect(received).toEqual({
      config: { a: 1, label: '/* } // >' },
      undef: undefined,
    })
  })
})

describe('#388 @prunellejs/content — fences, components, inline slots, images, and tables', () => {
  const Badge = ({ label }: { label: string }) => `<span class="badge">${label}</span>`
  const Note = ({ children }: { children?: { __html: string } }) => `<aside>${children?.__html ?? ''}</aside>`
  const highlight = (code: string, lang?: string) => `<pre data-lang="${lang ?? 'text'}">${code.replaceAll('<', '&lt;')}</pre>`

  it('supports 1–3 space indented fences, >= closing fence lengths, and unclosed EOF fences', () => {
    // 1-3 space indented fences strip up to indent spaces and protect tags inside
    const indented = [
      '   ```ts',
      '   const a = "<Badge label=\\"nope\\" />"',
      '    const b = 2',
      '   ```',
      '',
      '  ~~~sh',
      '  echo "<Unknown />"',
      '  ~~~~',
    ].join('\n')
    const res = renderMarkdown(indented, { highlight, components: { Badge } })
    expect(res.html).toContain('<pre data-lang="ts">const a = "&lt;Badge label=\\"nope\\" />"\n const b = 2</pre>')
    expect(res.html).toContain('<pre data-lang="sh">echo "&lt;Unknown />"</pre>')

    // Longer closer closes shorter opener; shorter closer does NOT close longer opener
    const lengths = [
      '```js',
      'const short = 1',
      '`````',
      '',
      '````md',
      '```ts',
      '<UnknownInside />',
      '```',
      '````',
    ].join('\n')
    const lenRes = renderMarkdown(lengths, { highlight, components: { Badge } })
    expect(lenRes.html).toContain('<pre data-lang="js">const short = 1</pre>')
    expect(lenRes.html).toContain('<pre data-lang="md">```ts\n&lt;UnknownInside />\n```</pre>')

    // Unclosed EOF fence extends to EOF so components inside never expand or throw
    const unclosed = '```ts\nconst x = <UnknownTag />\n<Badge label="never" />\n'
    let calls = 0
    const unclosedRes = renderMarkdown(unclosed, {
      components: {
        Badge: ({ label }: { label: string }) => {
          calls++
          return `<span>${label}</span>`
        },
      },
    })
    expect(calls).toBe(0)
    expect(unclosedRes.html).toContain('<pre><code class="language-ts">')
    expect(unclosedRes.html).toContain('&lt;UnknownTag /&gt;')
  })

  it('throws a clear error on an unclosed registered component', () => {
    expect(() => renderMarkdown('<Note>\nForgot to close', { components: { Note }, file: 'docs/guide.md' }))
      .toThrow('@prunellejs/content: unclosed component <Note> in "docs/guide.md": add a matching </Note> closing tag, or self-close it as <Note />.')
  })

  it('ignores TypeScript generics in prose without crashing or expanding components', () => {
    const User = ({ children }: { children?: { __html: string } }) => `<div class="user">${children?.__html ?? ''}</div>`
    const md = [
      'Use Array<User>, Record<string, User>, Promise<Response<User>>, and foo_1<Bar> freely.',
      '',
      '<User>Mentions Array<User> inside too.</User>',
      '',
      'Punctuation works: (<Badge label="ok" />) and **<Badge label="bold" />**.',
    ].join('\n')
    const { html } = renderMarkdown(md, { components: { User, Badge } })
    expect(html).toContain('<div class="user"><p>Mentions Array inside too.</p></div>')
    expect(html).toContain('(<span class="badge">ok</span>)')
    expect(html).toContain('<strong><span class="badge">bold</span></strong>')
  })

  it('keeps inline components inside paragraphs while standalone components render as blocks', () => {
    const md = [
      'Before <Badge label="mid" /> after.',
      '',
      '<Badge label="start" /> begins this paragraph.',
      '',
      '<Badge label="a" /> and <Badge label="b" /> together.',
      '',
      '- Item with <Badge label="list" />',
      '',
      '<Note>',
      'Standalone block note.',
      '</Note>',
    ].join('\n')
    const { html } = renderMarkdown(md, { components: { Badge, Note } })
    expect(html).toContain('<p>Before <span class="badge">mid</span> after.</p>')
    expect(html).toContain('<p><span class="badge">start</span> begins this paragraph.</p>')
    expect(html).toContain('<p><span class="badge">a</span> and <span class="badge">b</span> together.</p>')
    expect(html).toContain('<li>Item with <span class="badge">list</span></li>')
    expect(html).toContain('<aside><p>Standalone block note.</p></aside>')
    expect(html).not.toContain('<p><aside>')
  })

  it('shares the image loading counter across nested components in document order', () => {
    const resolveImage = (src: string) => src.startsWith('https:') ? undefined : { src, width: 100, height: 50 }
    const loadings = (md: string): string[] =>
      [...renderMarkdown(md, { resolveImage, components: { Note, Hero: () => '<img src="/custom.svg" class="hero" alt="">' } }).html.matchAll(/<img [^>]*?(?:loading="(\w+)"[^>]*)?>/g)]
        .map(m => m[1] ?? 'none')

    // Image before component is eager; image inside component is lazy
    expect(loadings('![A](/a.png)\n\n<Note>\n![B](/b.png)\n</Note>\n\n![C](/c.png)')).toEqual(['eager', 'lazy', 'lazy'])

    // Image inside first component is eager; image after component is lazy
    expect(loadings('<Note>\n![A](/a.png)\n</Note>\n\n![B](/b.png)')).toEqual(['eager', 'lazy'])

    // Two consecutive components: first image eager, second lazy
    expect(loadings('<Note>\n![A](/a.png)\n</Note>\n\n<Note>\n![B](/b.png)\n</Note>')).toEqual(['eager', 'lazy'])

    // Unresolved image inside component still counts as the first image
    expect(loadings('<Note>\n![A](https://example.com/a.png)\n</Note>\n\n![B](/b.png)')).toEqual(['none', 'lazy'])

    // Custom component <img> is untouched (keeps its own attributes)
    const withCustom = renderMarkdown('<Hero />\n\n![Doc](/doc.png)', {
      resolveImage,
      components: { Hero: () => '<img src="/custom.svg" class="hero" alt="">' },
    }).html
    expect(withCustom).toContain('<img src="/custom.svg" class="hero" alt="">')
    expect(withCustom).toContain('<img src="/doc.png" alt="Doc" width="100" height="50" loading="eager" decoding="async">')
  })

  it('scopes simple GFM tables safely without corrupting attributed, nested, spanned, or already-scoped tables', () => {
    // Attributed raw HTML table stays untouched
    const attributed = renderMarkdown('<table class="pricing"><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Free</td><td>$0</td></tr></tbody></table>').html
    expect(attributed).toContain('<table class="pricing">')
    expect(attributed).toContain('<tr><td>Free</td><td>$0</td></tr>')
    expect(attributed).not.toContain('scope="row"')

    // Already-scoped table stays untouched
    const alreadyScoped = renderMarkdown('<table><thead><tr><th scope="col">ID</th><th scope="col">Name</th></tr></thead><tbody><tr><td>1</td><td>Ada</td></tr></tbody></table>').html
    expect(alreadyScoped).toContain('<tr><td>1</td><td>Ada</td></tr>')
    expect(alreadyScoped).not.toContain('scope="row"')

    // Nested table inside a table is not corrupted
    const nested = renderMarkdown('<table><thead><tr><th>Outer</th><th>Inner</th></tr></thead><tbody><tr><td>A</td><td><table><thead><tr><th>X</th><th>Y</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></td></tr></tbody></table>').html
    expect(nested).not.toContain('scope="row"')

    // Table with rowspan/colspan in tbody does not blindly promote col 1 to th scope="row"
    const spanned = renderMarkdown('<table><thead><tr><th>Group</th><th>Item</th></tr></thead><tbody><tr><td rowspan="2">G1</td><td>One</td></tr><tr><td>Two</td></tr></tbody></table>').html
    expect(spanned).toContain('<th scope="col">Group</th>')
    expect(spanned).toContain('<tr><td>Two</td></tr>')
    expect(spanned).not.toContain('scope="row"')

    // Empty first cell in GFM table stays <td> rather than invalid empty <th scope="row">
    const emptyFirst = renderMarkdown('| Key | Val |\n| --- | --- |\n| | 1 |\n| Name | 2 |\n').html
    expect(emptyFirst).toContain('<tr><td></td><td>1</td></tr>')
    expect(emptyFirst).toContain('<tr><th scope="row">Name</th><td>2</td></tr>')

    // Text inside a cell containing `align="left"` is not mutated
    const codeAlign = renderMarkdown('| Attr | Desc |\n| :--- | --- |\n| `align="left"` | Keep text |\n').html
    expect(codeAlign).toContain('<code>align=&quot;left&quot;</code>')
    expect(codeAlign).toContain('<th scope="row" style="text-align:left"><code>align=&quot;left&quot;</code></th>')
  })
})

describe('#388 @prunellejs/content — loader caching, offline check, and file-collection get("")', () => {
  const inRequest = <T>(fn: () => Promise<T>): Promise<T> => runInRequest({ ctx: {} as never, actions: {} as never }, fn)

  it('does not poison runtime requests with stale buildCache after a build on the same root/outDir', async () => {
    const dir = makeTemp('prunelle-388-cache-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')

    let rev = 1
    const col = defineCollection({
      name: 'live-after-build',
      async load() {
        return [{ slug: 'post', data: { title: `Rev ${rev}` } }]
      },
    })

    const outDir = join(dir, 'dist')
    const buildAppCtx = createAppContext({ root: dir, outDir, publicDir: join(outDir, 'public'), assetPrefix: '/_pru', dev: false })
    // Simulate build-time paths() populating buildCache + lastBuildCtx
    await runWithAppContext(buildAppCtx, async () => {
      expect((await col.get('post'))?.data.title).toBe('Rev 1')
    })

    // Simulate runtime server for the SAME root & outDir (no CONTENT_PRERENDER_SERVICE)
    const runtimeAppCtx = createAppContext({ root: dir, outDir, publicDir: join(outDir, 'public'), assetPrefix: '/_pru', dev: false })
    rev = 2
    await runWithAppContext(runtimeAppCtx, async () => {
      expect((await inRequest(() => col.get('post')))?.data.title).toBe('Rev 2')
      rev = 3
      expect((await inRequest(() => col.get('post')))?.data.title).toBe('Rev 3')
    })

    // Also verify end-to-end build() -> testApp({ prebuilt: true }) on the same root & outDir
    let feedVersion = 1
    const cms = defineCollection({
      name: 'e2e-cms',
      async load() {
        return [{ slug: 'hello', data: { title: `Feed v${feedVersion}`, date: '2026-01-01' } }]
      },
    })
    const plugin = content({
      feeds: [{ path: '/rss.xml', title: 'T', description: 'D', site: 'https://example.com', collection: cms }],
    })
    await build({ root: dir, plugins: [plugin] })
    feedVersion = 2
    const app = await testApp({ root: dir, plugins: [plugin], prebuilt: true })
    expect(await (await app.get('/rss.xml')).text()).toContain('<title>Feed v2</title>')
  })

  it('warns instead of failing prunelle check when a loader hits a network/offline error, while keeping non-network errors as errors', async () => {
    const dir = makeTemp('prunelle-388-offline-check-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    writeFileSync(join(dir, 'src/cms.ts'), `
      import { defineCollection } from ${JSON.stringify(CONTENT_PKG)}
      export const offlineCms = defineCollection({
        name: 'offline-cms',
        async load() {
          const err = new TypeError('ECONNREFUSED: Unable to connect') as TypeError & { code?: string }
          err.code = 'ECONNREFUSED'
          throw err
        },
      })
      export const dnsCms = defineCollection({
        name: 'dns-cms',
        async load() {
          throw new Error('getaddrinfo ENOTFOUND cms.example.invalid')
        },
      })
    `)
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { content } from ${JSON.stringify(CONTENT_PKG)}
      export default { plugins: [content()] }
    `)

    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.ok).toBe(true)
    expect(checked.errors).toEqual([])
    expect(checked.warnings.some(w => w.includes('skipped check for collection "offline-cms"'))).toBe(true)
    expect(checked.warnings.some(w => w.includes('skipped check for collection "dns-cms"'))).toBe(true)

    // Non-network loader error still fails prunelle check
    const dir2 = makeTemp('prunelle-388-bug-check-')
    mkdirSync(join(dir2, 'src/routes'), { recursive: true })
    writeFileSync(join(dir2, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    writeFileSync(join(dir2, 'src/cms.ts'), `
      import { defineCollection } from ${JSON.stringify(CONTENT_PKG)}
      export const brokenCms = defineCollection({
        name: 'broken-cms',
        async load() {
          throw new Error('CMS returned HTTP 401 Unauthorized')
        },
      })
    `)
    writeFileSync(join(dir2, 'prunelle.config.ts'), `
      import { content } from ${JSON.stringify(CONTENT_PKG)}
      export default { plugins: [content()] }
    `)
    const checked2 = await checkProject(dir2, { skipTypecheck: true })
    expect(checked2.ok).toBe(false)
    expect(checked2.errors.some(e => e.includes('collection "broken-cms" loader failed: CMS returned HTTP 401 Unauthorized'))).toBe(true)
  })

  it('returns undefined for col.get("") / col.get("/") / col.get(".") instead of resolving index.md under key ""', () => {
    const dir = makeTemp('prunelle-388-empty-slug-')
    mkdirSync(join(dir, 'guides'), { recursive: true })
    writeFileSync(join(dir, 'index.md'), '---\ntitle: Home Doc\n---\nWelcome.\n')
    writeFileSync(join(dir, 'guides/index.md'), '---\ntitle: Guides\n---\nGuides.\n')

    const col = defineCollection({ dir })
    // Before all() scan
    expect(col.get('')).toBeUndefined()
    expect(col.get('/')).toBeUndefined()
    expect(col.get('.')).toBeUndefined()
    expect(col.get('./')).toBeUndefined()
    expect(col.get('index')?.slug).toBe('index')
    expect(col.get('index')?.data.title).toBe('Home Doc')
    expect(col.get('guides')?.slug).toBe('guides')
    expect(col.get('guides')?.data.title).toBe('Guides')

    // After all() scan
    expect(col.all().map(e => e.slug).sort()).toEqual(['guides', 'index'])
    expect(col.get('')).toBeUndefined()
    expect(col.get('/')).toBeUndefined()
    expect(col.get('.')).toBeUndefined()
    expect(col.get('index')?.data.title).toBe('Home Doc')
    expect(col.get('guides')?.data.title).toBe('Guides')
  })
})
