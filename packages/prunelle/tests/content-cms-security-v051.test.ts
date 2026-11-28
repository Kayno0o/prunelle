import type { ContentCollectionDescriptor, PrunellePlugin } from 'prunelle/config'
import type { StandardSchemaV1 } from 'prunelle/server'
import type { CmsField } from '../../plugin-cms/src/schema'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CONTENT_COLLECTIONS_SERVICE, definePlugin } from 'prunelle/config'
import { applyRowAction, parseFormSubmission, resolveEntryFilePath } from '../../plugin-cms/src/form-data'
import { cms } from '../../plugin-cms/src/index'
import { renderMarkdownPreview, sanitizePreviewHtml } from '../../plugin-cms/src/sanitize'
import { content, defineCollection, renderMarkdown } from '../../plugin-content/src/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function makeSimpleApp(root: string): void {
  mkdirSync(join(root, 'src/routes'), { recursive: true })
  writeFileSync(join(root, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>Home</h1></main> }\n')
}

function postForm(url: string, fields: Record<string, string>, origin = 'http://localhost'): Request {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields))
    form.set(k, v)
  return new Request(url, {
    method: 'POST',
    headers: { origin },
    body: form,
  })
}

function mockContentPlugin(collections: readonly ContentCollectionDescriptor[]): PrunellePlugin {
  const service = {
    list: () => collections,
    discover: async () => collections,
  }
  return definePlugin({
    name: '@prunellejs/content',
    server(api) {
      api.provide(CONTENT_COLLECTIONS_SERVICE, service)
    },
  })
}

describe('#59: @prunellejs/content Markdown XSS & component prop fixes', () => {
  it('blocks XSS via backtick fence with backtick in info string when components are configured', () => {
    const payload = [
      '```foo`bar',
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(2)>',
      '```',
    ].join('\n')

    const rendered = renderMarkdown(payload, {
      components: {
        Badge: ({ label }: { label: string }) => `<span>${label}</span>`,
      },
    })

    expect(rendered.html).not.toContain('<script')
    expect(rendered.html).not.toContain('alert(1)')
    expect(rendered.html).not.toContain('onerror')
  })

  it('blocks XSS via mixed backtick/tilde fence delimiters and preserves valid fences after invalid ones', () => {
    const payload = [
      '`~`js',
      '<script>alert(1)</script>',
      '`~`',
      '',
      '```invalid`info',
      '<svg onload=alert(2)>',
      '',
      '```ts',
      'const el = "<Badge label=\\"inside\\" />"',
      '```',
      '',
      '~~~bash',
      'echo "<Badge label=\\"tilde\\" />"',
      '~~~',
    ].join('\n')

    let badgeCalls = 0
    const rendered = renderMarkdown(payload, {
      components: {
        Badge: ({ label }: { label: string }) => {
          badgeCalls++
          return `<span data-badge="${label}">${label}</span>`
        },
      },
    })

    expect(badgeCalls).toBe(0)
    expect(rendered.html).not.toContain('<script')
    expect(rendered.html).not.toContain('onload')
    expect(rendered.html).toContain('<pre><code class="language-ts">')
    expect(rendered.html).toContain('<pre><code class="language-bash">')
  })

  it('unescapes escaped quotes and backslashes in component string props and ignores inherited component keys', () => {
    const seen: Array<Record<string, unknown>> = []
    const proto = {
      InheritedTag: () => '<div data-inherited="boom"></div>',
    }
    const components = Object.assign(Object.create(proto) as Record<string, (p: Record<string, unknown>) => string>, {
      Note: (props: Record<string, unknown>) => {
        seen.push(props)
        return `<aside data-ok="1">${String(props.title ?? '')}</aside>`
      },
    })

    const rendered = renderMarkdown(
      '<Note title="Say \\"hello\\"" single=\'It\\\'s \\\\ok\' regex="\\d+" />\n\n<InheritedTag />',
      { components },
    )

    expect(seen).toHaveLength(1)
    expect(seen[0]?.title).toBe('Say "hello"')
    expect(seen[0]?.single).toBe('It\'s \\ok')
    expect(seen[0]?.regex).toBe('\\d+')
    expect(rendered.html).not.toContain('data-inherited="boom"')
  })
})

describe('#59: @prunellejs/cms preview XSS & numeric entity RangeError fixes', () => {
  it('sanitizes slash-separated attributes and nested tag reconstruction in sanitizePreviewHtml', () => {
    const cases = [
      '<img/src=x/onerror=alert(1)>',
      '<img/src="x"/onerror="alert(1)">',
      '<details/open/ontoggle=alert(1)>hi</details>',
      '<a/href=javascript:alert(1)>click</a>',
      '<a/href="javascript&colon;alert(1)">click</a>',
      '<script/src=x>alert(1)</script/foo>',
      '<svg/onload=alert(1)>',
      '<scr<foo>ipt>alert(1)</scr<foo>ipt>',
      '<!-- comment --!><img/src=x/onerror=alert(1)>',
    ]

    for (const input of cases) {
      const out = sanitizePreviewHtml(input)
      expect(out).not.toMatch(/\bon(?:error|toggle|load)\s*=/i)
      expect(out).not.toContain('alert(')
      expect(out).not.toContain('javascript:')
      expect(out).not.toContain('javascript&colon;')
      expect(out).not.toContain('<script')
      expect(out).not.toContain('<svg')
    }

    expect(sanitizePreviewHtml('<scr<foo>ipt>alert(1)</script>')).not.toContain('<script')

    expect(sanitizePreviewHtml('<img/src="x"/onerror="alert(1)">')).toBe('<img src="x">')
    expect(sanitizePreviewHtml('<details/open/ontoggle=alert(1)>hi</details>')).toBe('<details open>hi</details>')
    expect(sanitizePreviewHtml('<a/href=javascript:alert(1)>click</a>')).toBe('<a>click</a>')

    // Valid safe HTML & self-closing tags remain intact without double-escaping query strings
    expect(sanitizePreviewHtml('<br/>')).toBe('<br />')
    expect(sanitizePreviewHtml('<a href="https://example.com/?a=1&amp;b=2">link</a>')).toBe('<a href="https://example.com/?a=1&amp;b=2">link</a>')
    expect(sanitizePreviewHtml('<details/open>summary</details>')).toBe('<details open>summary</details>')
  })

  it('guards String.fromCodePoint against out-of-range numeric entities without throwing HTTP 500', async () => {
    const dir = makeTemp('prunelle-cms-preview-59-')
    makeSimpleApp(dir)
    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [mockContentPlugin([]), cms()],
    })

    const nastyMd = [
      '<a href="&#99999999;javascript:alert(1)">dec</a>',
      '<a href="&#x110000;javascript:alert(2)">hex</a>',
      '<a href="&#999999999999999999999999;">huge</a>',
      '<div><img/src="x"/onerror="alert(3)"></div>',
    ].join('\n\n')

    expect(() => renderMarkdownPreview(nastyMd)).not.toThrow()
    const direct = renderMarkdownPreview(nastyMd)
    expect(direct).not.toContain('javascript:')
    expect(direct).not.toContain('onerror')
    expect(direct).toContain('<div><img src="x"></div>')

    const res = await app.fetch(new Request('http://localhost/_pru/cms/_preview', {
      method: 'POST',
      headers: {
        'origin': 'http://localhost',
        'content-type': 'application/json',
        'accept': 'text/html',
      },
      body: JSON.stringify({ markdown: nastyMd }),
    }))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('onerror')
  })
})

describe('#59: @prunellejs/cms prototype pollution, symlink escape & optional boolean objects', () => {
  it('blocks __proto__, constructor, and prototype in applyRowAction and inline PATCH', async () => {
    const data: Record<string, unknown> = {}
    applyRowAction(data, { op: 'add', path: '__proto__.polluted59' })
    applyRowAction(data, { op: 'add', path: 'constructor.prototype.polluted59' })
    applyRowAction(data, { op: 'add', path: 'nested.__proto__.polluted59' })

    expect(({} as Record<string, unknown>).polluted59).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('polluted59')

    const dir = makeTemp('prunelle-cms-proto-59-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    writeFileSync(join(postsDir, 'hello.md'), '---\ntitle: Hello\n---\nBody\n')

    const posts = defineCollection({ name: 'posts', dir: postsDir })
    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [content({ collections: [posts] }), cms()],
    })

    for (const badPath of ['__proto__.polluted59', 'constructor.prototype.polluted59', 'a.prototype.b']) {
      const res = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({ collection: 'posts', slug: 'hello', patch: { [badPath]: 'yes' } }),
      }))
      expect(res.status).toBe(400)
    }

    // Nested forbidden keys inside JSON `data` or `patch` values are stripped safely
    const dataRes = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
      body: '{"collection":"posts","slug":"hello","data":{"title":"Safe","__proto__":{"polluted59":true}}}',
    }))
    expect(dataRes.status).toBe(200)
    expect(({} as Record<string, unknown>).polluted59).toBeUndefined()
  })

  it('refuses live, dangling, chained, and directory symlinks escaping col.dir in resolveEntryFilePath and routes', async () => {
    const dir = makeTemp('prunelle-cms-symlink-59-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    const outsideDir = join(dir, 'outside')
    mkdirSync(postsDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const outsideLive = join(outsideDir, 'secret.md')
    const outsideDangling = join(outsideDir, 'created-via-dangling.md')
    const outsideChained = join(outsideDir, 'created-via-chain.md')
    const outsideSubDir = join(outsideDir, 'nonexistent-subdir')
    writeFileSync(outsideLive, '---\ntitle: Secret\n---\nDo not overwrite.\n')
    writeFileSync(join(postsDir, 'legit.md'), '---\ntitle: Legit\n---\nSafe body.\n')

    symlinkSync(outsideLive, join(postsDir, 'live-escape.md'))
    symlinkSync(outsideDangling, join(postsDir, 'dangling-escape.md'))
    symlinkSync(outsideChained, join(postsDir, 'hop2.md'))
    symlinkSync('./hop2.md', join(postsDir, 'hop1.md'))
    symlinkSync(outsideSubDir, join(postsDir, 'dangling-dir'))
    symlinkSync('./legit.md', join(postsDir, 'safe-alias.md'))

    const col: ContentCollectionDescriptor = {
      name: 'posts',
      dir: postsDir,
      localized: false,
      defaultLocale: 'en',
      all: () => [],
      get: slug => slug === 'live-escape'
        ? { slug: 'live-escape', file: join(postsDir, 'live-escape.md'), data: { title: 'Secret' }, body: 'Secret' }
        : undefined,
      clearCache() {},
    }

    const liveRes = resolveEntryFilePath(col, 'live-escape', undefined, join(postsDir, 'live-escape.md'))
    expect(liveRes.ok).toBe(false)
    if (!liveRes.ok)
      expect(liveRes.status).toBe(403)

    const danglingRes = resolveEntryFilePath(col, 'dangling-escape', undefined)
    expect(danglingRes.ok).toBe(false)
    if (!danglingRes.ok)
      expect(danglingRes.status).toBe(403)

    const chainRes = resolveEntryFilePath(col, 'hop1', undefined)
    expect(chainRes.ok).toBe(false)
    if (!chainRes.ok)
      expect(chainRes.status).toBe(403)

    const dirRes = resolveEntryFilePath(col, 'dangling-dir/post', undefined)
    expect(dirRes.ok).toBe(false)
    if (!dirRes.ok)
      expect(dirRes.status).toBe(403)

    const safeAliasRes = resolveEntryFilePath(col, 'safe-alias', undefined, join(postsDir, 'safe-alias.md'))
    expect(safeAliasRes.ok).toBe(true)

    // End-to-end HTTP routes refuse creating/editing/reading through escaping symlinks
    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [mockContentPlugin([col]), cms()],
    })

    const createDanglingRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', {
      __slug: 'dangling-escape',
      __frontmatter_yaml: 'title: Pwned',
      __body: 'Should never be written',
    }))
    expect(createDanglingRes.status).toBe(403)
    expect(existsSync(outsideDangling)).toBe(false)

    const editLiveRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/live-escape', {
      __frontmatter_yaml: 'title: Overwritten',
      __body: 'Nope',
    }))
    expect(editLiveRes.status).toBe(403)
    expect(readFileSync(outsideLive, 'utf8')).toContain('Do not overwrite.')

    const getLiveRes = await app.fetch('/_pru/cms/posts/live-escape')
    expect(getLiveRes.status).toBe(403)

    const inlineGetRes = await app.fetch('/_pru/cms/_entry?collection=posts&slug=live-escape')
    expect(inlineGetRes.status).toBe(403)

    const inlinePatchRes = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
      body: JSON.stringify({ collection: 'posts', slug: 'live-escape', patch: { title: 'Overwritten' } }),
    }))
    expect(inlinePatchRes.status).toBe(403)
    expect(readFileSync(outsideLive, 'utf8')).toContain('Do not overwrite.')
  })

  it('omits untouched optional nested objects containing a boolean field so required sibling validation passes', async () => {
    const fields: readonly CmsField[] = [
      { key: 'title', path: 'title', label: 'Title', kind: 'text', required: true, nullable: false },
      { key: 'featured', path: 'featured', label: 'Featured', kind: 'boolean', required: false, nullable: false },
      {
        key: 'seo',
        path: 'seo',
        label: 'SEO',
        kind: 'object',
        required: false,
        nullable: false,
        fields: [
          { key: 'title', path: 'seo.title', label: 'SEO Title', kind: 'text', required: true, nullable: false },
          { key: 'noIndex', path: 'seo.noIndex', label: 'No index', kind: 'boolean', required: false, nullable: false },
        ],
      },
      {
        key: 'meta',
        path: 'meta',
        label: 'Meta',
        kind: 'object',
        required: true,
        nullable: false,
        fields: [
          { key: 'published', path: 'meta.published', label: 'Published', kind: 'boolean', required: false, nullable: false },
        ],
      },
    ]

    // 1. Untouched optional `seo` (omitted completely) -> omitted; top-level & required object booleans still default to false
    const omittedForm = new FormData()
    omittedForm.set('title', 'Post')
    expect(parseFormSubmission(omittedForm, fields)).toEqual({
      title: 'Post',
      featured: false,
      meta: { published: false },
    })

    // 2. Untouched optional `seo` submitted by a real browser (empty text input + unchecked checkbox) -> still omitted
    const browserEmptyForm = new FormData()
    browserEmptyForm.set('title', 'Post')
    browserEmptyForm.set('seo.title', '')
    expect(parseFormSubmission(browserEmptyForm, fields)).toEqual({
      title: 'Post',
      featured: false,
      meta: { published: false },
    })

    // 3. Touched optional `seo` with text filled & boolean unchecked -> preserves noIndex: false
    const filledSiblingForm = new FormData()
    filledSiblingForm.set('title', 'Post')
    filledSiblingForm.set('seo.title', 'Custom SEO')
    expect(parseFormSubmission(filledSiblingForm, fields)).toEqual({
      title: 'Post',
      featured: false,
      seo: { title: 'Custom SEO', noIndex: false },
      meta: { published: false },
    })

    // 4. Touched optional `seo` with boolean checked & sibling empty -> emits seo so required sibling validation catches it
    const checkedBoolForm = new FormData()
    checkedBoolForm.set('title', 'Post')
    checkedBoolForm.set('seo.title', '')
    checkedBoolForm.set('seo.noIndex', 'true')
    expect(parseFormSubmission(checkedBoolForm, fields)).toEqual({
      title: 'Post',
      featured: false,
      seo: { title: '', noIndex: true },
      meta: { published: false },
    })

    // 5. End-to-end CMS form save with optional `seo` object containing a boolean + required title
    const dir = makeTemp('prunelle-cms-opt-bool-59-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })

    const schema: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'test',
        jsonSchema: {
          input: () => ({
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string' },
              seo: {
                type: 'object',
                required: ['title'],
                properties: {
                  title: { type: 'string' },
                  noIndex: { type: 'boolean', default: false },
                },
              },
            },
          }),
        },
        validate(raw: unknown) {
          const d = (raw ?? {}) as Record<string, unknown>
          const issues: Array<{ message: string, path: Array<{ key: string }> }> = []
          if (typeof d.title !== 'string' || d.title.trim().length === 0)
            issues.push({ message: 'Title is required', path: [{ key: 'title' }] })
          if (d.seo !== undefined) {
            const seo = d.seo as Record<string, unknown>
            if (typeof seo.title !== 'string' || seo.title.trim().length === 0)
              issues.push({ message: 'SEO title is required', path: [{ key: 'seo' }, { key: 'title' }] })
          }
          return issues.length > 0 ? { issues } : { value: d }
        },
      },
    } as unknown as StandardSchemaV1

    const posts = defineCollection({ name: 'posts', dir: postsDir, schema })
    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [content({ collections: [posts] }), cms()],
    })

    // Submitting with untouched optional `seo` succeeds (303) instead of 422!
    const okRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', {
      __slug: 'no-seo',
      title: 'Hello World',
      'seo.title': '',
      __body: 'Body text',
    }))
    expect(okRes.status).toBe(303)
    const savedMd = readFileSync(join(postsDir, 'no-seo.md'), 'utf8')
    expect(savedMd).not.toContain('noIndex:')

    // Checking `seo.noIndex` without `seo.title` properly returns 422
    const errRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', {
      __slug: 'bad-seo',
      title: 'Hello World',
      'seo.title': '',
      'seo.noIndex': 'true',
      __body: 'Body text',
    }))
    expect(errRes.status).toBe(422)
    expect(await errRes.text()).toContain('SEO title is required')
  })
})
