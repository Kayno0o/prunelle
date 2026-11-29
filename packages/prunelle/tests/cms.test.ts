import type { ContentCollectionDescriptor, ContentCollectionEntrySummary, PrunellePlugin } from 'prunelle/config'
import type { StandardSchemaV1 } from 'prunelle/server'
import { afterAll, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { CONTENT_COLLECTIONS_SERVICE, definePlugin } from 'prunelle/config'
import { formatTagsInput, parseFormSubmission, parseTagsInput, validateSlug } from '../../plugin-cms/src/form-data'
import { INLINE_FORM_JS } from '../../plugin-cms/src/inline-form-js'
import { cms } from '../../plugin-cms/src/index'
import { replaceEntryFile } from '../../plugin-cms/src/write-file'
import { mergeFrontmatterYaml } from '../../plugin-cms/src/yaml-serialize'
import { content, defineCollection } from '../../plugin-content/src/index'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { createServer } from '../src/server/index'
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

function parseTestFrontmatter(raw: string): { data: Record<string, unknown>, body: string } {
  const norm = raw.replace(/\r\n/g, '\n')
  if (!norm.startsWith('---\n'))
    return { data: {}, body: norm }
  const end = norm.indexOf('\n---', 4)
  if (end === -1)
    return { data: {}, body: norm }
  const yaml = norm.slice(4, end)
  const restStart = norm.indexOf('\n', end + 4)
  const body = restStart === -1 ? '' : norm.slice(restStart + 1).replace(/^\n/, '')
  const parsed = yaml.trim() === '' ? {} : Bun.YAML.parse(yaml)
  const data = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {}
  return { data, body }
}

function walkMarkdownFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir))
    return acc
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory())
      walkMarkdownFiles(full, acc)
    else if (entry.name.endsWith('.md'))
      acc.push(full)
  }
  return acc
}

function makeFileCollection(options: {
  name: string
  dir: string
  localized?: boolean
  defaultLocale?: string
  locales?: readonly string[]
  schema?: StandardSchemaV1
}): { descriptor: ContentCollectionDescriptor, clearCount: () => number } {
  let clears = 0
  const localized = options.localized ?? false
  const defaultLocale = options.defaultLocale ?? 'en'

  const readEntries = (locale?: string): ContentCollectionEntrySummary[] => {
    const base = localized ? join(options.dir, locale ?? defaultLocale) : options.dir
    const files = walkMarkdownFiles(base).sort()
    return files.map((file) => {
      const rel = relative(base, file).replaceAll('\\', '/').replace(/\.md$/, '')
      const { data, body } = parseTestFrontmatter(readFileSync(file, 'utf8'))
      return {
        slug: rel,
        locale: localized ? (locale ?? defaultLocale) : undefined,
        file,
        data,
        body,
      }
    })
  }

  const descriptor: ContentCollectionDescriptor = {
    name: options.name,
    dir: options.dir,
    localized,
    defaultLocale,
    locales: options.locales,
    schema: options.schema,
    all: locale => readEntries(locale),
    get: (slug, locale) => readEntries(locale).find(e => e.slug === slug),
    clearCache() {
      clears++
    },
  }
  return { descriptor, clearCount: () => clears }
}

function mockContentPlugin(collections: readonly ContentCollectionDescriptor[]): PrunellePlugin {
  const service = {
    list: () => collections,
    discover: async () => collections,
  }
  return definePlugin({
    name: '@prunellejs/content',
    check(ctx) {
      ctx.provide?.(CONTENT_COLLECTIONS_SERVICE, service)
    },
    build(ctx) {
      ctx.provide(CONTENT_COLLECTIONS_SERVICE, service)
    },
    server(api) {
      api.provide(CONTENT_COLLECTIONS_SERVICE, service)
    },
  })
}

function makeRichSchema(): StandardSchemaV1 {
  const jsonSchema = {
    type: 'object',
    required: ['title', 'status', 'rating'],
    properties: {
      title: { type: 'string', minLength: 2, description: 'Post headline' },
      summary: { type: 'string', contentMediaType: 'text/markdown' },
      date: { type: 'string', format: 'date' },
      publishedAt: { type: 'string', format: 'date-time' },
      contactEmail: { type: 'string', format: 'email' },
      canonicalUrl: { type: 'string', format: 'uri' },
      status: { type: 'string', enum: ['draft', 'review', 'published'] },
      priority: { type: 'integer', enum: [1, 2, 3] },
      featured: { type: 'boolean', default: false },
      rating: { type: 'number', minimum: 0, maximum: 5 },
      views: { type: 'integer', minimum: 0 },
      tags: { type: 'array', items: { type: 'string' } },
      author: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          email: { type: 'string', format: 'email' },
        },
      },
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string' },
            count: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
  }

  return {
    '~standard': {
      version: 1,
      vendor: 'test-json-schema',
      jsonSchema: {
        input: () => jsonSchema,
      },
      validate(raw: unknown) {
        const d = (raw ?? {}) as Record<string, unknown>
        const issues: { message: string, path: { key: string | number }[] }[] = []
        if (typeof d.title !== 'string' || d.title.trim().length < 2)
          issues.push({ message: 'Title must be at least 2 characters', path: [{ key: 'title' }] })
        if (!['draft', 'review', 'published'].includes(String(d.status)))
          issues.push({ message: 'Invalid status', path: [{ key: 'status' }] })
        if (typeof d.rating !== 'number' || !Number.isFinite(d.rating) || d.rating < 0 || d.rating > 5)
          issues.push({ message: 'Rating must be between 0 and 5', path: [{ key: 'rating' }] })
        if (d.author !== undefined) {
          const author = d.author as Record<string, unknown>
          if (typeof author.name !== 'string' || author.name.trim().length === 0)
            issues.push({ message: 'Author name is required', path: [{ key: 'author' }, { key: 'name' }] })
        }
        if (Array.isArray(d.items)) {
          d.items.forEach((item, idx) => {
            const row = (item ?? {}) as Record<string, unknown>
            if (typeof row.title !== 'string' || row.title.trim().length === 0)
              issues.push({ message: 'Row title is required', path: [{ key: 'items' }, { key: idx }, { key: 'title' }] })
          })
        }
        if (issues.length > 0)
          return { issues }
        return { value: d }
      },
    },
  } as unknown as StandardSchemaV1
}

function makeSimpleApp(root: string): void {
  mkdirSync(join(root, 'src/routes'), { recursive: true })
  writeFileSync(join(root, 'src/routes/index.tsx'), 'export default function Home() { return <main><h1>Home</h1></main> }\n')
}

function postForm(url: string, fields: Record<string, string | string[]>, origin = 'http://localhost'): Request {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) {
    if (Array.isArray(v)) {
      for (const item of v)
        form.append(k, item)
    }
    else {
      form.set(k, v)
    }
  }
  return new Request(url, {
    method: 'POST',
    headers: { origin },
    body: form,
  })
}

describe('@prunellejs/cms — Schema-driven dev CMS', () => {
  it('lists collections & entries, supports search & localization, renders all field types, creates & edits entries, and handles repeatable rows without JS', async () => {
    const dir = makeTemp('prunelle-cms-full-')
    makeSimpleApp(dir)

    const postsDir = join(dir, 'content/posts')
    mkdirSync(join(postsDir, 'guides'), { recursive: true })
    writeFileSync(join(postsDir, 'hello.md'), `---
title: Hello World
status: published
rating: 4.5
featured: true
date: 2026-11-20
tags:
  - bun
  - prunelle
author:
  name: Ada
  email: ada@example.com
items:
  - title: First item
    count: 1
  - title: Second item
    count: 2
---

Welcome to **Prunelle**.
`)
    writeFileSync(join(postsDir, 'guides/intro.md'), `---
title: Intro Guide
status: draft
rating: 3
---

Nested slug body.
`)

    const docsDir = join(dir, 'content/docs')
    mkdirSync(join(docsDir, 'en'), { recursive: true })
    mkdirSync(join(docsDir, 'fr'), { recursive: true })
    writeFileSync(join(docsDir, 'en/start.md'), '---\ntitle: Getting Started\n---\nEnglish doc.\n')
    writeFileSync(join(docsDir, 'fr/start.md'), '---\ntitle: Démarrer\n---\nDoc en français.\n')

    const postsCol = makeFileCollection({ name: 'posts', dir: postsDir, schema: makeRichSchema() })
    const docsCol = makeFileCollection({ name: 'docs', dir: docsDir, localized: true, defaultLocale: 'en', locales: ['en', 'fr'] })
    const readonlyCol: ContentCollectionDescriptor = {
      name: 'remote',
      localized: false,
      defaultLocale: 'en',
      all: () => [{ slug: 'api-item', data: { title: 'Remote Item' }, body: 'Read only' }],
      get: slug => slug === 'api-item' ? { slug: 'api-item', data: { title: 'Remote Item' }, body: 'Read only' } : undefined,
      clearCache() {},
    }

    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [mockContentPlugin([postsCol.descriptor, docsCol.descriptor, readonlyCol]), cms()],
    })

    // 1. Collection list + RGAA landmarks
    const indexRes = await app.fetch('/_pru/cms')
    expect(indexRes.status).toBe(200)
    const indexHtml = await indexRes.text()
    expect(indexHtml).toContain('data-pru-cms')
    expect(indexHtml).toContain('Skip to main content')
    expect(indexHtml).toContain('<header class="cms-header">')
    expect(indexHtml).toContain('<nav class="cms-nav" aria-label="CMS navigation">')
    expect(indexHtml).toContain('<main id="main"')
    expect(indexHtml).toContain('<h1>Collections</h1>')
    expect(indexHtml).toContain('posts')
    expect(indexHtml).toContain('2 entries')
    expect(indexHtml).toContain('/_pru/cms/posts/new')
    expect(indexHtml).toContain('read-only')

    // 2. CMS assets load cleanly
    const cssRes = await app.fetch('/_pru/cms/_assets/cms.css')
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get('content-type')).toContain('text/css')
    expect(await cssRes.text()).toContain('[data-pru-cms]')

    const jsRes = await app.fetch('/_pru/cms/_assets/cms.js')
    expect(jsRes.status).toBe(200)
    expect(jsRes.headers.get('content-type')).toContain('javascript')

    // 3. Entry list + search filter + localized switch
    const listRes = await app.fetch('/_pru/cms/posts?q=guide')
    expect(listRes.status).toBe(200)
    const listHtml = await listRes.text()
    expect(listHtml).toContain('Intro Guide')
    expect(listHtml).not.toContain('Hello World')

    const frRes = await app.fetch('/_pru/cms/docs?locale=fr')
    expect(frRes.status).toBe(200)
    const frHtml = await frRes.text()
    expect(frHtml).toContain('Démarrer')
    expect(frHtml).not.toContain('Getting Started')

    // 4. Edit page renders every schema field type accurately
    const editRes = await app.fetch('/_pru/cms/posts/hello')
    expect(editRes.status).toBe(200)
    const editHtml = await editRes.text()
    expect(editHtml).toContain('type="text"')
    expect(editHtml).toContain('name="title"')
    expect(editHtml).toContain('value="Hello World"')
    expect(editHtml).toContain('<textarea id="cms-f-summary" name="summary"')
    expect(editHtml).toContain('type="date"')
    expect(editHtml).toContain('type="datetime-local"')
    expect(editHtml).toContain('type="email"')
    expect(editHtml).toContain('type="url"')
    expect(editHtml).toContain('<select id="cms-f-status" name="status"')
    expect(editHtml).toContain('<option value="published" selected>published</option>')
    expect(editHtml).toContain('<select id="cms-f-priority" name="priority"')
    expect(editHtml).toContain('role="switch"')
    expect(editHtml).toContain('data-ui="switch"')
    expect(editHtml).toContain('type="number"')
    expect(editHtml).toContain('step="any"')
    expect(editHtml).toContain('step="1"')
    expect(editHtml).toContain('value="bun, prunelle"')
    expect(editHtml).toContain('<fieldset class="cms-fieldset"')
    expect(editHtml).toContain('<legend>Author</legend>')
    expect(editHtml).toContain('name="author.name"')
    expect(editHtml).toContain('value="Ada"')
    expect(editHtml).toContain('name="items[0].title"')
    expect(editHtml).toContain('value="First item"')
    expect(editHtml).toContain('name="items[1].title"')
    expect(editHtml).toContain('value="Second item"')
    expect(editHtml).toContain('name="__body"')
    expect(editHtml).toContain('Welcome to **Prunelle**.')

    // 5. No-JS repeatable row Add / Remove / Move actions
    const addRowRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/hello', {
      title: 'Hello World',
      status: 'published',
      rating: '4.5',
      '__rows:items': '2',
      'items[0].title': 'First item',
      'items[0].count': '1',
      'items[1].title': 'Second item',
      'items[1].count': '2',
      __body: 'Body stays',
      __cms_action: 'add:items',
    }))
    expect(addRowRes.status).toBe(200)
    const addRowHtml = await addRowRes.text()
    expect(addRowHtml).toContain('name="items[2].title"')
    expect(addRowHtml).toContain('name="__rows:items" value="3"')

    const moveRowRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/hello', {
      title: 'Hello World',
      status: 'published',
      rating: '4.5',
      '__rows:items': '2',
      'items[0].title': 'First item',
      'items[1].title': 'Second item',
      __body: 'Body stays',
      __cms_action: 'up:items:1',
    }))
    expect(moveRowRes.status).toBe(200)
    const moveRowHtml = await moveRowRes.text()
    expect(moveRowHtml).toContain('name="items[0].title" value="Second item"')
    expect(moveRowHtml).toContain('name="items[1].title" value="First item"')

    const removeRowRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/hello', {
      title: 'Hello World',
      status: 'published',
      rating: '4.5',
      '__rows:items': '2',
      'items[0].title': 'First item',
      'items[1].title': 'Second item',
      __body: 'Body stays',
      __cms_action: 'remove:items:0',
    }))
    expect(removeRowRes.status).toBe(200)
    const removeRowHtml = await removeRowRes.text()
    expect(removeRowHtml).toContain('name="__rows:items" value="1"')
    expect(removeRowHtml).toContain('name="items[0].title" value="Second item"')

    // 6. Create new entry -> writes file, clears cache, redirects 303 with ?saved=1
    const createRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', {
      __slug: 'brand-new',
      title: 'Brand New Post',
      summary: 'Short *summary*',
      date: '2026-11-28',
      publishedAt: '2026-11-28T10:30',
      contactEmail: 'team@example.com',
      canonicalUrl: 'https://example.com/brand-new',
      status: 'published',
      priority: '2',
      featured: 'true',
      rating: '4.8',
      views: '42',
      tags: 'cms, dev, bun',
      'author.name': 'Grace',
      'author.email': 'grace@example.com',
      'items[0].title': 'Alpha',
      'items[0].count': '3',
      __body: '# Brand New\n\nWritten from CMS.',
    }))
    expect(createRes.status).toBe(303)
    expect(createRes.headers.get('location')).toBe('/_pru/cms/posts/brand-new?saved=1')
    expect(postsCol.clearCount()).toBe(1)

    const createdFile = join(postsDir, 'brand-new.md')
    expect(existsSync(createdFile)).toBe(true)
    const parsedCreated = parseTestFrontmatter(readFileSync(createdFile, 'utf8'))
    expect(parsedCreated.data).toEqual({
      title: 'Brand New Post',
      summary: 'Short *summary*',
      date: '2026-11-28',
      publishedAt: '2026-11-28T10:30',
      contactEmail: 'team@example.com',
      canonicalUrl: 'https://example.com/brand-new',
      status: 'published',
      priority: 2,
      featured: true,
      rating: 4.8,
      views: 42,
      tags: ['cms', 'dev', 'bun'],
      author: { name: 'Grace', email: 'grace@example.com' },
      items: [{ title: 'Alpha', count: 3 }],
    })
    expect(parsedCreated.body.trim()).toBe('# Brand New\n\nWritten from CMS.')

    // Duplicate slug refused with 422
    const dupRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', {
      __slug: 'brand-new',
      title: 'Duplicate',
      status: 'draft',
      rating: '1',
      __body: 'Should not overwrite',
    }))
    expect(dupRes.status).toBe(422)
    expect(await dupRes.text()).toContain('already exists')

    // 7. Edit nested slug & localized entry
    const nestedEditRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/guides/intro', {
      title: 'Updated Guide',
      status: 'published',
      rating: '5',
      __body: 'Updated nested content.',
    }))
    expect(nestedEditRes.status).toBe(303)
    expect(nestedEditRes.headers.get('location')).toBe('/_pru/cms/posts/guides/intro?saved=1')
    expect(readFileSync(join(postsDir, 'guides/intro.md'), 'utf8')).toContain('Updated Guide')

    const localizedEditRes = await app.fetch(postForm('http://localhost/_pru/cms/docs/start?locale=fr', {
      __locale: 'fr',
      __frontmatter_yaml: 'title: Démarrer Vite',
      __body: 'Contenu mis à jour.',
    }))
    expect(localizedEditRes.status).toBe(303)
    expect(localizedEditRes.headers.get('location')).toBe('/_pru/cms/docs/start?locale=fr&saved=1')
    expect(readFileSync(join(docsDir, 'fr/start.md'), 'utf8')).toContain('Démarrer Vite')

    // 8. Read-only collection refuses POST
    const roRes = await app.fetch(postForm('http://localhost/_pru/cms/remote/new', { __slug: 'x', __body: 'y' }))
    expect(roRes.status).toBe(403)
  })

  it('refuses invalid saves with HTTP 422, preserving submitted values and rendering inline per-field errors', async () => {
    const dir = makeTemp('prunelle-cms-422-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    writeFileSync(join(postsDir, 'existing.md'), '---\ntitle: Original Title\nstatus: draft\nrating: 2\n---\nOriginal body.\n')

    const postsCol = makeFileCollection({ name: 'posts', dir: postsDir, schema: makeRichSchema() })
    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [mockContentPlugin([postsCol.descriptor]), cms()],
    })

    const res = await app.fetch(postForm('http://localhost/_pru/cms/posts/existing', {
      title: 'X',
      status: 'published',
      rating: '99',
      'author.name': '',
      'author.email': 'ada@example.com',
      'items[0].title': '',
      'items[0].count': '2',
      __body: 'Preserved draft body text',
    }))

    expect(res.status).toBe(422)
    const html = await res.text()
    expect(html).toContain('role="alert"')
    expect(html).toContain('Title must be at least 2 characters')
    expect(html).toContain('Rating must be between 0 and 5')
    expect(html).toContain('Author name is required')
    expect(html).toContain('Row title is required')
    expect(html).toContain('aria-invalid="true"')
    expect(html).toContain('aria-describedby=')
    // Submitted values preserved
    expect(html).toContain('value="X"')
    expect(html).toContain('value="99"')
    expect(html).toContain('Preserved draft body text')
    // Disk was NOT modified
    expect(readFileSync(join(postsDir, 'existing.md'), 'utf8')).toContain('Original Title')
  })

  it('enforces guard (false -> 403, Response -> redirect) and CSRF on POST routes', async () => {
    const dir = makeTemp('prunelle-cms-guard-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    const postsCol = makeFileCollection({ name: 'posts', dir: postsDir, schema: makeRichSchema() })

    const app403 = await testApp({
      root: dir,
      dev: true,
      plugins: [
        mockContentPlugin([postsCol.descriptor]),
        cms({ guard: ctx => ctx.request.headers.get('x-admin') === '1' }),
      ],
    })

    expect((await app403.fetch('/_pru/cms')).status).toBe(403)
    expect((await app403.fetch('/_pru/cms/_assets/cms.css')).status).toBe(403)
    expect((await app403.fetch(new Request('http://localhost/_pru/cms', { headers: { 'x-admin': '1' } }))).status).toBe(200)

    // Cross-origin POST is blocked by CSRF before handler
    const csrfRes = await app403.fetch(new Request('http://localhost/_pru/cms/_preview', {
      method: 'POST',
      headers: {
        'x-admin': '1',
        'origin': 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ markdown: '# Hi' }),
    }))
    expect(csrfRes.status).toBe(403)

    // Guard returning a redirect Response
    const appRedirect = await testApp({
      root: dir,
      dev: true,
      plugins: [
        mockContentPlugin([postsCol.descriptor]),
        cms({
          basePath: '/_admin/cms',
          guard: ctx => ctx.redirect('/login', 302),
        }),
      ],
    })
    const redirRes = await appRedirect.fetch('/_admin/cms')
    expect(redirRes.status).toBe(302)
    expect(redirRes.headers.get('location')).toBe('/login')
  })

  it('refuses path traversal in slug and locale (400/403) and never writes outside collection dir', async () => {
    const dir = makeTemp('prunelle-cms-traversal-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(join(postsDir, 'en'), { recursive: true })
    const postsCol = makeFileCollection({
      name: 'posts',
      dir: postsDir,
      localized: true,
      defaultLocale: 'en',
      locales: ['en', 'fr'],
    })

    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [mockContentPlugin([postsCol.descriptor]), cms()],
    })

    for (const badSlug of ['../escape', 'sub/../../escape', '/etc/passwd', 'a\\b', '..']) {
      const res = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', {
        __slug: badSlug,
        __locale: 'en',
        __frontmatter_yaml: 'title: Evil',
        __body: 'boom',
      }))
      expect([400, 403]).toContain(res.status)
    }

    const badLocaleRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', {
      __slug: 'safe',
      __locale: '../../etc',
      __frontmatter_yaml: 'title: Evil',
      __body: 'boom',
    }))
    expect([400, 403]).toContain(badLocaleRes.status)

    const badQueryLocaleRes = await app.fetch('/_pru/cms/posts?locale=../secret')
    expect([400, 403]).toContain(badQueryLocaleRes.status)

    expect(existsSync(join(dir, 'content/escape.md'))).toBe(false)
    expect(existsSync(join(dir, 'escape.md'))).toBe(false)
  })

  it('renders sanitized Markdown previews at POST /_pru/cms/_preview', async () => {
    const dir = makeTemp('prunelle-cms-preview-')
    makeSimpleApp(dir)
    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [mockContentPlugin([]), cms()],
    })

    const res = await app.fetch(new Request('http://localhost/_pru/cms/_preview', {
      method: 'POST',
      headers: {
        'origin': 'http://localhost',
        'content-type': 'application/json',
        'accept': 'text/html',
      },
      body: JSON.stringify({
        markdown: '# Hello\n\n**Bold** and [safe](https://example.com) and [bad](javascript:alert(1))\n\n<script>alert(1)</script><img src="x" onerror="alert(2)">',
      }),
    }))
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('<h1>Hello</h1>')
    expect(html).toContain('<strong>Bold</strong>')
    expect(html).toContain('href="https://example.com"')
    expect(html).not.toContain('<script')
    expect(html).not.toContain('alert(1)')
    expect(html).not.toContain('onerror')
    expect(html).not.toContain('javascript:')
  })

  it('reports missing JSON Schema output and unsupported field constructs in prunelle check', async () => {
    const dir = makeTemp('prunelle-cms-check-')
    makeSimpleApp(dir)
    const cmsImport = join(process.cwd(), 'packages/plugin-cms/src/index.ts')
    const configImport = join(process.cwd(), 'packages/prunelle/src/plugins/public.ts')

    writeFileSync(join(dir, 'prunelle.config.ts'), `
import { CONTENT_COLLECTIONS_SERVICE, defineConfig, definePlugin } from ${JSON.stringify(configImport)}
import { cms } from ${JSON.stringify(cmsImport)}

const noJsonSchema = {
  '~standard': { version: 1, vendor: 'plain', validate: (v: unknown) => ({ value: v }) },
}

const unsupportedFieldsSchema = {
  '~standard': { version: 1, vendor: 'custom', validate: (v: unknown) => ({ value: v }) },
  jsonSchema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      maybeNote: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      mixedUnion: { oneOf: [{ type: 'string' }, { type: 'number' }] },
      matrix: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
      mystery: { description: 'no type or enum' },
      openBag: { type: 'object' },
    },
  },
}

const supportedToJsonSchema = {
  '~standard': { version: 1, vendor: 'custom', validate: (v: unknown) => ({ value: v }) },
  toJSONSchema: () => ({
    type: 'object',
    $defs: { Link: { type: 'string', format: 'uri' } },
    properties: {
      title: { type: 'string' },
      homepage: { $ref: '#/$defs/Link' },
    },
  }),
}

const cols = [
  { name: 'opaque', dir: ${JSON.stringify(join(dir, 'content/opaque'))}, localized: false, defaultLocale: 'en', schema: noJsonSchema, all: () => [], get: () => undefined, clearCache() {} },
  { name: 'broken', dir: ${JSON.stringify(join(dir, 'content/broken'))}, localized: false, defaultLocale: 'en', schema: unsupportedFieldsSchema, all: () => [], get: () => undefined, clearCache() {} },
  { name: 'valid', dir: ${JSON.stringify(join(dir, 'content/valid'))}, localized: false, defaultLocale: 'en', schema: supportedToJsonSchema, all: () => [], get: () => undefined, clearCache() {} },
]

export default defineConfig({
  plugins: [
    definePlugin({
      name: '@prunellejs/content',
      check(ctx) {
        ctx.provide?.(CONTENT_COLLECTIONS_SERVICE, { list: () => cols, discover: async () => cols })
      },
    }),
    cms(),
  ],
})
`)

    const res = await checkProject(dir, { skipTypecheck: true })
    expect(res.ok).toBe(false)
    const joined = res.errors.join('\n')
    expect(joined).toContain('collection "opaque"')
    expect(joined).toContain('JSON Schema')
    expect(joined).toContain('collection "broken" field "mixedUnion"')
    expect(joined).toContain('collection "broken" field "matrix"')
    expect(joined).toContain('collection "broken" field "mystery"')
    expect(joined).toContain('collection "broken" field "openBag"')
    // Supported nullable union and $ref must NOT be flagged
    expect(joined).not.toContain('maybeNote')
    expect(joined).not.toContain('collection "valid"')
  })

  it('mounts nothing when dev is false and emits nothing on --static build with 0 B public page impact', async () => {
    const dir = makeTemp('prunelle-cms-prod-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    writeFileSync(join(postsDir, 'p1.md'), '---\ntitle: Hello\n---\nBody\n')
    const postsCol = makeFileCollection({ name: 'posts', dir: postsDir, schema: makeRichSchema() })

    const plugins = [mockContentPlugin([postsCol.descriptor]), cms()]

    // Production server (dev: false)
    await build({ root: dir, plugins })
    const server = await createServer({ root: dir, dev: false, plugins })
    try {
      expect((await server.handle(new Request('http://localhost/'))).status).toBe(200)
      expect((await server.handle(new Request('http://localhost/_pru/cms'))).status).toBe(404)
      expect((await server.handle(new Request('http://localhost/_pru/cms/posts'))).status).toBe(404)
      expect((await server.handle(new Request('http://localhost/_pru/cms/_assets/cms.css'))).status).toBe(404)
      expect((await server.handle(new Request('http://localhost/_pru/cms/_preview', { method: 'POST', headers: { origin: 'http://localhost' }, body: '{}' }))).status).toBe(404)

      // Public HTML page has zero CMS assets / scripts (exact 0 B difference vs without cms())
      const homeHtml = await (await server.handle(new Request('http://localhost/'))).text()
      expect(homeHtml).not.toContain('cms.css')
      expect(homeHtml).not.toContain('cms.js')
      expect(homeHtml).not.toContain('data-pru-cms')
      expect(homeHtml).not.toContain('type="module"')
      expect(homeHtml).not.toContain('<script src=')
    }
    finally {
      await server.dispose?.()
    }

    // --static build succeeds cleanly and emits zero CMS files (exact 0 B difference vs baseline)
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export const prerender = true\nexport default function Home() { return <main><h1>Home</h1></main> }\n')
    const staticOut = join(dir, 'dist-static')
    const staticBase = join(dir, 'dist-static-base')
    await build({ root: dir, outDir: staticOut, static: true, plugins })
    await build({ root: dir, outDir: staticBase, static: true, plugins: [mockContentPlugin([postsCol.descriptor])] })
    expect(existsSync(join(staticOut, 'index.html'))).toBe(true)
    expect(existsSync(join(staticOut, '_pru/cms'))).toBe(false)
    const staticHtml = readFileSync(join(staticOut, 'index.html'), 'utf8')
    const baselineHtml = readFileSync(join(staticBase, 'index.html'), 'utf8')
    expect(staticHtml).toBe(baselineHtml)
    expect(staticHtml).not.toContain('cms.css')
    expect(staticHtml).not.toContain('cms.js')
  })

  it('integrates end-to-end with real @prunellejs/content defineCollection() and content() plugin', async () => {
    const dir = makeTemp('prunelle-cms-real-content-')
    makeSimpleApp(dir)
    const blogDir = join(dir, 'content/articles')
    mkdirSync(blogDir, { recursive: true })
    writeFileSync(join(blogDir, 'launch.md'), `---
title: Launch Day
status: draft
rating: 5
---

Initial launch post.
`)

    const articles = defineCollection({
      dir: blogDir,
      schema: makeRichSchema(),
    })

    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [content({ collections: [articles] }), cms()],
    })

    const listRes = await app.fetch('/_pru/cms')
    expect(listRes.status).toBe(200)
    expect(await listRes.text()).toContain('articles')

    const editRes = await app.fetch('/_pru/cms/articles/launch')
    expect(editRes.status).toBe(200)
    expect(await editRes.text()).toContain('Launch Day')

    const saveRes = await app.fetch(postForm('http://localhost/_pru/cms/articles/launch', {
      title: 'Launch Day Live',
      status: 'published',
      rating: '5',
      __body: 'Updated via real content plugin.',
    }))
    expect(saveRes.status).toBe(303)
    expect(saveRes.headers.get('location')).toBe('/_pru/cms/articles/launch?saved=1')

    // Cache was cleared so articles.get() reflects the edit immediately
    const updated = articles.get('launch')
    expect(updated?.data).toMatchObject({ title: 'Launch Day Live', status: 'published', rating: 5 })
    expect(updated?.body.trim()).toBe('Updated via real content plugin.')
  })
})

describe('#195 cms slugs, atomic writes, yaml comments and surrogates', () => {
  async function postsApp(prefix: string, files: Record<string, string> = {}) {
    const dir = makeTemp(prefix)
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(postsDir, name), text)
    const col = makeFileCollection({ name: 'posts', dir: postsDir, schema: makeRichSchema() })
    const app = await testApp({ root: dir, dev: true, plugins: [mockContentPlugin([col.descriptor]), cms()] })
    return { app, postsDir }
  }

  const validPost = { status: 'draft', rating: '2', __body: 'Body.' }

  it('accepts the slugs content serves and still refuses the ones that escape', async () => {
    const { app, postsDir } = await postsApp('prunelle-cms-slugs-')
    for (const slug of ['_index', 'café', 'my post', 'a/b c']) {
      const res = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', { __slug: slug, title: 'Hello', ...validPost }))
      expect([slug, res.status]).toEqual([slug, 303])
      expect(existsSync(join(postsDir, `${slug}.md`))).toBe(true)
    }
    const editPage = await app.fetch('/_pru/cms/posts/caf%C3%A9')
    expect(editPage.status).toBe(200)
    const spaced = await app.fetch(postForm('http://localhost/_pru/cms/posts/my%20post', { title: 'Renamed', ...validPost }))
    expect(spaced.status).toBe(303)
    expect(readFileSync(join(postsDir, 'my post.md'), 'utf8')).toContain('Renamed')

    expect(validateSlug('Café Noir.md')).toEqual({ ok: true, slug: 'Café Noir' })
    for (const bad of ['', '/a', 'a/', 'a//b', '.', '..', 'a/../b', '__proto__', 'a/__proto__', 'a\\b', 'a\0b', 'a\nb', 'a\x7Fb', 'a\ud800b'])
      expect([bad, validateSlug(bad).ok]).toEqual([bad, false])
  })

  it('reports a too-long slug as a field error on the slug, not as a symlink refusal', async () => {
    const { app, postsDir } = await postsApp('prunelle-cms-toolong-')
    const longSegment = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', { __slug: 'x'.repeat(300), title: 'Hello', ...validPost }))
    expect(longSegment.status).toBe(422)
    const longHtml = await longSegment.text()
    expect(longHtml).toContain('too long')
    expect(longHtml).toContain('aria-invalid="true"')
    const longPath = await app.fetch(postForm('http://localhost/_pru/cms/posts/new', { __slug: Array.from({ length: 30 }, () => 'y'.repeat(200)).join('/'), title: 'Hello', ...validPost }))
    expect(longPath.status).toBe(422)
    expect(await longPath.text()).toContain('too long')
    expect(readdirSync(postsDir)).toEqual([])
  })

  it('creates exclusively: two simultaneous creates of one slug cannot both succeed', async () => {
    const { app, postsDir } = await postsApp('prunelle-cms-race-')
    const create = (title: string) => app.fetch(postForm('http://localhost/_pru/cms/posts/new', { __slug: 'same', title, ...validPost }))
    const responses = await Promise.all([create('First writer'), create('Second writer')])
    expect(responses.map(r => r.status).sort()).toEqual([303, 422])
    const loser = responses.find(r => r.status === 422)!
    expect(await loser.text()).toContain('already exists')
    const onDisk = readFileSync(join(postsDir, 'same.md'), 'utf8')
    expect(onDisk).toContain(onDisk.includes('First writer') ? 'First writer' : 'Second writer')
  })

  it('updates through a temp file and a rename, keeping a symlinked entry linked', async () => {
    const { app, postsDir } = await postsApp('prunelle-cms-atomic-', {
      'plain.md': '---\ntitle: Plain\nstatus: draft\nrating: 2\n---\nBody.\n',
      'real.md': '---\ntitle: Real\nstatus: draft\nrating: 2\n---\nBody.\n',
    })
    symlinkSync(join(postsDir, 'real.md'), join(postsDir, 'linked.md'))
    chmodSync(join(postsDir, 'plain.md'), 0o640)
    const inoBefore = statSync(join(postsDir, 'plain.md')).ino
    const res = await app.fetch(postForm('http://localhost/_pru/cms/posts/plain', { title: 'Plain 2', ...validPost }))
    expect(res.status).toBe(303)
    expect(statSync(join(postsDir, 'plain.md')).ino).not.toBe(inoBefore)
    expect(statSync(join(postsDir, 'plain.md')).mode & 0o777).toBe(0o640)
    expect(readFileSync(join(postsDir, 'plain.md'), 'utf8')).toContain('Plain 2')

    const linked = await app.fetch(postForm('http://localhost/_pru/cms/posts/linked', { title: 'Via link', ...validPost }))
    expect(linked.status).toBe(303)
    expect(lstatSync(join(postsDir, 'linked.md')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(postsDir, 'real.md'), 'utf8')).toContain('Via link')
    expect(readdirSync(postsDir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('writes an edit for an entry the collection lists without a file', async () => {
    const dir = makeTemp('prunelle-cms-nofile-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    const { descriptor } = makeFileCollection({ name: 'posts', dir: postsDir })
    const virtual = { ...descriptor, get: (slug: string) => ({ slug, data: { title: 'Ghost' }, body: '' }) }
    const app = await testApp({ root: dir, dev: true, plugins: [mockContentPlugin([virtual]), cms()] })
    const res = await app.fetch(postForm('http://localhost/_pru/cms/posts/ghost', { __frontmatter_yaml: 'title: Haunted', __body: 'Boo.' }))
    expect(res.status).toBe(303)
    expect(readFileSync(join(postsDir, 'ghost.md'), 'utf8')).toContain('title: Haunted')
  })

  it('keeps comments, formatting and keys the form does not own when saving', async () => {
    const { app, postsDir } = await postsApp('prunelle-cms-comments-', {
      'note.md': `---
# header comment
title: Original   # keep me
# about status
status: draft
rating: 2
legacy: keep   # not in the schema
author:
  # nested note
  name: Ada
# trailing comment
---

Body.
`,
    })
    const res = await app.fetch(postForm('http://localhost/_pru/cms/posts/note', {
      'title': 'Changed',
      'status': 'draft',
      'rating': '2',
      'author.name': 'Ada',
      '__body': 'Body.',
    }))
    expect(res.status).toBe(303)
    const saved = readFileSync(join(postsDir, 'note.md'), 'utf8')
    expect(saved).toContain('# header comment\ntitle: Changed   # keep me\n# about status\nstatus: draft\nrating: 2\n')
    expect(saved).toContain('legacy: keep   # not in the schema\n')
    expect(saved).toContain('author:\n  # nested note\n  name: Ada\nfeatured: false\n# trailing comment\n---')

    const inline = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
      body: JSON.stringify({ collection: 'posts', slug: 'note', patch: { title: 'Inline edit' } }),
    }))
    expect(inline.status).toBe(200)
    const patched = readFileSync(join(postsDir, 'note.md'), 'utf8')
    expect(patched).toContain('# header comment\ntitle: Inline edit   # keep me\n# about status\n')
    expect(patched).toContain('legacy: keep   # not in the schema\n')
    expect(patched).toContain('  # nested note\n')
  })

  it('removes its temp file when the rename fails', () => {
    const dir = makeTemp('prunelle-cms-tmpclean-')
    mkdirSync(join(dir, 'x.md'))
    expect(() => replaceEntryFile(join(dir, 'x.md'), 'text')).toThrow()
    expect(readdirSync(dir)).toEqual(['x.md'])
  })

  it('refuses a lone surrogate as a field error instead of writing an unreadable file', async () => {
    const { app, postsDir } = await postsApp('prunelle-cms-surrogate-', {
      'ok.md': '---\ntitle: Fine\nstatus: draft\nrating: 2\n---\nBody.\n',
    })
    const before = readFileSync(join(postsDir, 'ok.md'), 'utf8')
    const inline = (body: Record<string, unknown>) => app.fetch(new Request('http://localhost/_pru/cms/_inline', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
      body: JSON.stringify({ collection: 'posts', slug: 'ok', ...body }),
    }))
    const inValue = await inline({ patch: { title: 'a\ud800b' } })
    expect(inValue.status).toBe(422)
    expect(Object.keys(((await inValue.json()) as { errors: Record<string, string> }).errors)).toEqual(['title'])
    const inNested = await inline({ data: { title: 'Fine', status: 'draft', rating: 2, tags: ['ok', 'b\udc00'] } })
    expect(inNested.status).toBe(422)
    expect(Object.keys(((await inNested.json()) as { errors: Record<string, string> }).errors)).toEqual(['tags[1]'])
    const inKey = await inline({ data: { 'title': 'Fine', 'status': 'draft', 'rating': 2, 'k\ud800': 1 } })
    expect(inKey.status).toBe(422)
    expect(readFileSync(join(postsDir, 'ok.md'), 'utf8')).toBe(before)
    // Form posts cannot carry one: multipart and urlencoded decoding already turn it into U+FFFD.
  })
})

describe('#224 a production server does not load the CMS editor', () => {
  it('imports no handler, page or editor script outside dev', () => {
    const entry = join(import.meta.dir, '../../plugin-cms/src/index.ts')
    const script = `const { cms } = await import(${JSON.stringify(entry)})
await cms().server({ dev: false })
console.log(JSON.stringify(Object.keys(require.cache).filter(k => k.includes('/plugin-cms/src/')).map(k => k.slice(k.lastIndexOf('/') + 1))))`
    const run = Bun.spawnSync(['bun', '-e', script], { cwd: join(import.meta.dir, '../../..') })
    const loaded = JSON.parse(run.stdout.toString()) as string[]
    expect(loaded).toContain('index.ts')
    for (const editor of ['handlers.ts', 'inline-handlers.ts', 'form-data.ts', 'render.ts', 'assets.ts', 'yaml-serialize.ts'])
      expect(loaded).not.toContain(editor)
  })
})

describe('#290 mergeFrontmatterYaml Unicode keys, comment-only frontmatter and Dates', () => {
  it('preserves unquoted non-ASCII keys and escaped single-quoted keys without deleting or duplicating them', () => {
    const source = `---
title: Old
café: oui   # keep non-ascii
日本語: 1
'it''s': fine
items:
- name: Keep sequence
---

Body.
`
    // Editing only owned `title` must preserve unquoted Unicode and single-quoted siblings
    const edited = mergeFrontmatterYaml(source, { title: 'New' }, new Set(['title']))
    expect(edited).toBeDefined()
    expect(edited).toContain('title: New\n')
    expect(edited).toContain('café: oui   # keep non-ascii\n')
    expect(edited).toContain('日本語: 1\n')
    expect(edited).toContain('\'it\'\'s\': fine\n')
    expect(edited).toContain('items:\n- name: Keep sequence')

    // Merging full data must not duplicate existing Unicode or escaped single-quoted keys
    const unchanged = mergeFrontmatterYaml(
      source,
      { title: 'Old', 'café': 'oui', '日本語': 1, 'it\'s': 'fine', 'items': [{ name: 'Keep sequence' }] },
      undefined,
    )
    expect(unchanged).toBeDefined()
    expect(unchanged!.match(/café/g)).toHaveLength(1)
    expect(unchanged!.match(/日本語/g)).toHaveLength(1)
    expect(unchanged!.match(/it''s/g)).toHaveLength(1)
    expect(unchanged).not.toContain('"café"')
    expect(unchanged).not.toContain('"it\'s"')
    expect(Bun.YAML.parse(unchanged!)).toEqual({
      'title': 'Old',
      'café': 'oui',
      '日本語': 1,
      'it\'s': 'fine',
      'items': [{ name: 'Keep sequence' }],
    })
  })

  it('preserves comments in comment-only frontmatter while still rejecting non-mapping null scalars', () => {
    const commentOnly = '---\n# header comment\n# second line\n---\n\nBody.\n'
    const merged = mergeFrontmatterYaml(commentOnly, { title: 'Hello' }, undefined)
    expect(merged).toBeDefined()
    expect(merged).toContain('# header comment')
    expect(merged).toContain('# second line')
    expect(merged).toContain('title: Hello')
    expect(Bun.YAML.parse(merged!)).toEqual({ title: 'Hello' })

    // Explicit `null` scalar is not a comment-only mapping and must fall back cleanly
    expect(mergeFrontmatterYaml('---\nnull\n---\n', { title: 'Hello' }, undefined)).toBeUndefined()
  })

  it('keeps original line and trailing comment for unchanged Date fields', () => {
    const source = `---
title: Old
publishedAt: 2025-01-15   # launch day
updatedAt: "2025-01-15T10:20:30.000Z"   # exact iso
---

Body.
`
    const merged = mergeFrontmatterYaml(
      source,
      {
        title: 'New',
        publishedAt: new Date('2025-01-15T00:00:00.000Z'),
        updatedAt: new Date('2025-01-15T10:20:30.000Z'),
      },
      new Set(['title', 'publishedAt', 'updatedAt']),
    )
    expect(merged).toBeDefined()
    expect(merged).toContain('title: New\n')
    expect(merged).toContain('publishedAt: 2025-01-15   # launch day\n')
    expect(merged).toContain('updatedAt: "2025-01-15T10:20:30.000Z"   # exact iso')

    // Changed Date updates properly without losing trailing comment on plain line
    const changed = mergeFrontmatterYaml(
      source,
      {
        title: 'New',
        publishedAt: new Date('2025-02-01T00:00:00.000Z'),
        updatedAt: new Date('2025-01-15T10:20:30.000Z'),
      },
      new Set(['title', 'publishedAt', 'updatedAt']),
    )
    expect(changed).toContain('publishedAt: "2025-02-01T00:00:00.000Z"   # launch day\n')
  })
})

describe('#168 cms preserves tags containing commas across save', () => {
  it('round-trips tags containing commas, quotes and surrounding spaces without splitting', async () => {
    const dir = makeTemp('prunelle-cms-tags-comma-')
    makeSimpleApp(dir)
    const postsDir = join(dir, 'content/posts')
    mkdirSync(postsDir, { recursive: true })
    const originalTags = ['Paris, France', 'bun', 'say "hi"', ' padded ']
    writeFileSync(join(postsDir, 'trip.md'), `---
title: Road Trip
status: published
rating: 5
tags:
  - "Paris, France"
  - bun
  - 'say "hi"'
  - " padded "
---

Body.
`)

    const postsCol = makeFileCollection({ name: 'posts', dir: postsDir, schema: makeRichSchema() })
    const app = await testApp({
      root: dir,
      dev: true,
      plugins: [mockContentPlugin([postsCol.descriptor]), cms()],
    })

    // Load the editor page and extract the exact value rendered for the `tags` input
    const getRes = await app.fetch('/_pru/cms/posts/trip')
    expect(getRes.status).toBe(200)
    const html = await getRes.text()
    const match = html.match(/name="tags"\s+value="([^"]*)"/)
    expect(match).not.toBeNull()
    const renderedTagsValue = match![1]!
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', '\'')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')

    // Save the form without editing the tags field
    const postRes = await app.fetch(postForm('http://localhost/_pru/cms/posts/trip', {
      title: 'Road Trip',
      status: 'published',
      rating: '5',
      tags: renderedTagsValue,
      __body: 'Body.',
    }))
    expect(postRes.status).toBe(303)

    const saved = parseTestFrontmatter(readFileSync(join(postsDir, 'trip.md'), 'utf8'))
    expect(saved.data.tags).toEqual(originalTags)
  })

  it('formats and parses plain, quoted, escaped-quote, and mixed tags consistently in server and inline JS', () => {
    const cases: string[][] = [
      ['bun', 'prunelle'],
      ['Paris, France'],
      ['Paris, France', 'Lyon, France', 'bun'],
      ['say "hi"', '"quoted"', 'a, "b"'],
      [' leading', 'trailing ', '  both  '],
    ]
    const tagsField = [{ key: 'tags', path: 'tags', kind: 'tags' as const, label: 'Tags', required: false, nullable: false }]
    const inlineHelpers = new Function(`${INLINE_FORM_JS}\nreturn { formatTagsValue, parseTagsValue }`)() as {
      formatTagsValue: (v: unknown) => string
      parseTagsValue: (s: string) => string[]
    }

    for (const tags of cases) {
      const formatted = formatTagsInput(tags)
      expect(parseTagsInput(formatted)).toEqual(tags)
      const fd = new FormData()
      fd.append('tags', formatted)
      expect(parseFormSubmission(fd, tagsField)).toEqual({ tags })
      expect(inlineHelpers.formatTagsValue(tags)).toBe(formatted)
      expect(inlineHelpers.parseTagsValue(formatted)).toEqual(tags)
    }

    // Plain hand-typed input with unquoted commas, newlines, and embedded quotes stays intuitive
    expect(parseTagsInput('cms, dev, bun')).toEqual(['cms', 'dev', 'bun'])
    expect(parseTagsInput('10" screen, wood')).toEqual(['10" screen', 'wood'])
    expect(parseTagsInput('a\nb\r\nc')).toEqual(['a', 'b', 'c'])
    expect(inlineHelpers.parseTagsValue('10" screen, wood')).toEqual(['10" screen', 'wood'])
  })
})
