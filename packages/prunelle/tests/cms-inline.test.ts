import type { StandardSchemaV1 } from 'prunelle/server'
import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { definePlugin } from 'prunelle/config'
import { cms } from '../../plugin-cms/src/index'
import { content, defineCollection } from '../../plugin-content/src/index'
import { build } from '../src/build/index'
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

function makePostSchema(): StandardSchemaV1 {
  const jsonSchema = {
    type: 'object',
    properties: {
      title: { type: 'string', title: 'Title', minLength: 3 },
      summary: { type: 'string', title: 'Summary' },
      draft: { type: 'boolean', title: 'Draft', default: false },
      tags: { type: 'array', items: { type: 'string' }, title: 'Tags' },
      author: {
        type: 'object',
        title: 'Author',
        properties: {
          name: { type: 'string', title: 'Author Name' },
        },
        required: ['name'],
      },
    },
    required: ['title'],
  }
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate(raw) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
          return { issues: [{ message: 'frontmatter must be an object' }] }
        const obj = raw as Record<string, unknown>
        const issues: Array<{ message: string, path?: PropertyKey[] }> = []
        if (typeof obj.title !== 'string' || obj.title.trim().length < 3)
          issues.push({ message: 'Title must be at least 3 characters', path: ['title'] })
        if (obj.author !== undefined) {
          const author = obj.author as Record<string, unknown>
          if (typeof author?.name !== 'string' || author.name.trim().length === 0)
            issues.push({ message: 'Author name is required', path: ['author', 'name'] })
        }
        return issues.length > 0 ? { issues } : { value: obj }
      },
      jsonSchema: {
        input: () => jsonSchema,
      },
    } as StandardSchemaV1['~standard'],
  }
}

function createInlineFixtureApp(options: {
  inline?: boolean | undefined
  guard?: boolean | undefined
  localized?: boolean | undefined
} = {}) {
  const root = makeTemp('prunelle-cms-inline-')
  const contentDir = join(root, 'content', 'posts')
  mkdirSync(options.localized ? join(contentDir, 'fr') : contentDir, { recursive: true })
  if (options.localized)
    mkdirSync(join(contentDir, 'en'), { recursive: true })
  mkdirSync(join(root, 'src', 'routes', 'posts'), { recursive: true })

  const postMd = `---
title: Hello Inline World
summary: Edit this page directly in place without leaving the browser.
draft: false
tags:
  - prunelle
  - cms
author:
  name: Ada Lovelace
---

## Live prose

This paragraph is rendered from **Markdown** and updates as you type.
`
  const secondMd = `---
title: Second Article
summary: Another entry for sidebar ordering checks.
draft: false
---

Body of second article.
`

  const primaryPath = options.localized
    ? join(contentDir, 'fr', 'hello--world.md')
    : join(contentDir, 'hello--world.md')
  const secondPath = options.localized
    ? join(contentDir, 'fr', 'second.md')
    : join(contentDir, 'second.md')
  writeFileSync(primaryPath, postMd)
  writeFileSync(secondPath, secondMd)
  if (options.localized)
    writeFileSync(join(contentDir, 'en', 'hello--world.md'), postMd.replace('Hello Inline World', 'Hello English World'))

  const colPath = join(root, 'src', 'collections.ts')
  const contentImport = join(import.meta.dir, '../../plugin-content/src/index.ts')
  writeFileSync(colPath, `
import { defineCollection } from ${JSON.stringify(contentImport)}

const postSchema = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(raw: unknown) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        return { issues: [{ message: 'frontmatter must be an object' }] }
      const obj = raw as Record<string, unknown>
      const issues: Array<{ message: string, path?: PropertyKey[] }> = []
      if (typeof obj.title !== 'string' || obj.title.trim().length < 3)
        issues.push({ message: 'Title must be at least 3 characters', path: ['title'] })
      if (obj.author !== undefined) {
        const author = obj.author as Record<string, unknown>
        if (typeof author?.name !== 'string' || author.name.trim().length === 0)
          issues.push({ message: 'Author name is required', path: ['author', 'name'] })
      }
      return issues.length > 0 ? { issues } : { value: obj }
    },
    jsonSchema: {
      input: () => ({
        type: 'object',
        properties: {
          title: { type: 'string', title: 'Title', minLength: 3 },
          summary: { type: 'string', title: 'Summary' },
          draft: { type: 'boolean', title: 'Draft', default: false },
          tags: { type: 'array', items: { type: 'string' }, title: 'Tags' },
          author: {
            type: 'object',
            title: 'Author',
            properties: {
              name: { type: 'string', title: 'Author Name' },
            },
            required: ['name'],
          },
        },
        required: ['title'],
      }),
    },
  },
}

export const posts = defineCollection({
  name: 'posts',
  dir: 'content/posts',
  localized: ${Boolean(options.localized)},
  defaultLocale: ${options.localized ? "'fr'" : "'en'"},
  locales: ${options.localized ? "['fr', 'en']" : 'undefined'},
  schema: postSchema as never,
})
`)

  writeFileSync(join(root, 'src', 'routes', '_layout.tsx'), `
export default function Layout({ children }: { children: unknown }) {
  return <div class="shell">{children}</div>
}
`)

  writeFileSync(join(root, 'src', 'routes', 'index.tsx'), `
import { posts } from '../collections'
export default function Home() {
  const all = posts.all()
  return (
    <main>
      <h1>Blog Index</h1>
      <ul>
        {all.map(p => <li><a href={'/posts/' + p.slug}>{p.data.title}</a></li>)}
      </ul>
    </main>
  )
}
`)

  writeFileSync(join(root, 'src', 'routes', 'about.tsx'), `
export default function About() {
  return <main><h1>About Us</h1><p>Static non-content page.</p></main>
}
`)

  writeFileSync(join(root, 'src', 'routes', 'posts', '[slug].tsx'), `
import { posts } from '../../collections'
export const paths = () => posts.paths('/posts')
export default function PostPage({ params }: { params: { slug: string } }) {
  // Call all() first (like a sidebar), then get() for the main post — primary entry must still be first
  const sidebar = posts.all()
  const post = posts.get(params.slug)
  if (!post)
    return <main><h1>Not found</h1></main>
  return (
    <main>
      <article>
        <h1>{post.data.title}</h1>
        <p class="summary">{post.data.summary}</p>
        <p class="author">{post.data.author?.name}</p>
        <div class="prose" innerHTML={post.html} />
      </article>
      <aside>
        <ul>{sidebar.map(item => <li>{item.slug}</li>)}</ul>
      </aside>
    </main>
  )
}
`)

  const authStub = options.guard
    ? [definePlugin({
        name: 'test-auth-stub',
        server(api) {
          api.use((ctx, next) => {
            if (ctx.request.headers.get('x-admin') === '1')
              (ctx.locals as Record<string, unknown>).isAdmin = true
            return next()
          })
        },
      })]
    : []

  const plugins = [
    ...authStub,
    content(),
    cms({
      inline: options.inline,
      ...(options.guard ? { guard: ctx => (ctx.locals as Record<string, unknown>).isAdmin === true } : {}),
    }),
  ]

  return { root, primaryPath, secondPath, plugins }
}

describe('@prunellejs/cms — In-page editing (dev-only)', () => {
  it('auto-tracks dev content reads, orders .get() before .all(), emits safe comment anchors, and skips non-content pages', async () => {
    const { root, plugins } = createInlineFixtureApp()
    const app = await testApp({ root, dev: true, plugins })
    try {
      const postRes = await app.get('/posts/hello--world')
      expect(postRes.status).toBe(200)
      const postHtml = await postRes.text()

      // Injects meta config and same-origin module script (zero inline script)
      expect(postHtml).toContain('<meta name="pru-cms-config" content="')
      expect(postHtml).toContain('<script type="module" src="/_pru/cms/_assets/inline.js" defer></script>')

      // Parses meta config and verifies primary .get() entry comes BEFORE .all() entries
      const metaMatch = /<meta name="pru-cms-config" content="([^"]+)"/.exec(postHtml)
      expect(metaMatch).not.toBeNull()
      const decoded = metaMatch![1]!.replaceAll('&quot;', '"').replaceAll('&amp;', '&')
      const cfg = JSON.parse(decoded) as { basePath: string, entries: Array<{ collection: string, slug: string }> }
      expect(cfg.basePath).toBe('/_pru/cms')
      expect(cfg.entries[0]).toEqual({ collection: 'posts', slug: 'hello--world' })
      expect(cfg.entries.some(e => e.slug === 'second')).toBe(true)

      // HTML comment anchor escapes `--` as `%2D%2D` so comments remain valid HTML5
      expect(postHtml).toContain('<!--pru-cms:posts:hello%2D%2Dworld::%5F%5Fbody-->'.replace('%5F%5Fbody', '__body'))
      expect(postHtml).toContain('<!--/pru-cms-->')
      expect(postHtml).not.toContain('<!--pru-cms:posts:hello--world')

      // Non-content page gets ZERO CMS markup or scripts
      const aboutRes = await app.get('/about')
      expect(aboutRes.status).toBe(200)
      const aboutHtml = await aboutRes.text()
      expect(aboutHtml).not.toContain('pru-cms-config')
      expect(aboutHtml).not.toContain('/_pru/cms/_assets/inline.js')
      expect(aboutHtml).not.toContain('<!--pru-cms:')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('respects cms({ inline: false }), guard gating via ctx.locals, and ships 0 B in production & --static', async () => {
    // 1. inline: false disables overlay injection, body anchors, and inline endpoints
    const disabled = createInlineFixtureApp({ inline: false })
    const disabledApp = await testApp({ root: disabled.root, dev: true, plugins: disabled.plugins })
    try {
      const html = await (await disabledApp.get('/posts/hello--world')).text()
      expect(html).not.toContain('pru-cms-config')
      expect(html).not.toContain('inline.js')
      expect(html).not.toContain('<!--pru-cms:')
      expect((await disabledApp.get('/_pru/cms/_entry?collection=posts&slug=hello--world')).status).toBe(404)
      expect((await disabledApp.get('/_pru/cms/_assets/inline.js')).status).toBe(404)
    }
    finally {
      await disabledApp.app.dispose?.()
    }

    // 2. guard gates both page overlay injection and JSON endpoints (reading ctx.locals set by auth middleware)
    const guarded = createInlineFixtureApp({ guard: true })
    const guardedApp = await testApp({ root: guarded.root, dev: true, plugins: guarded.plugins })
    try {
      const anonHtml = await (await guardedApp.get('/posts/hello--world')).text()
      expect(anonHtml).not.toContain('pru-cms-config')
      expect(anonHtml).not.toContain('inline.js')
      expect((await guardedApp.get('/_pru/cms/_entry?collection=posts&slug=hello--world')).status).toBe(403)

      const adminRes = await guardedApp.fetch(new Request('http://localhost/posts/hello--world', {
        headers: { 'x-admin': '1' },
      }))
      const adminHtml = await adminRes.text()
      expect(adminHtml).toContain('pru-cms-config')
      expect(adminHtml).toContain('/_pru/cms/_assets/inline.js')

      const entryRes = await guardedApp.fetch(new Request('http://localhost/_pru/cms/_entry?collection=posts&slug=hello--world', {
        headers: { 'x-admin': '1' },
      }))
      expect(entryRes.status).toBe(200)
    }
    finally {
      await guardedApp.app.dispose?.()
    }

    // 3. Production (dev: false) and --static build emit 0 B of CMS code, anchors, or routes
    const prod = createInlineFixtureApp()
    const staticDir = join(prod.root, 'dist-static')
    await build({
      root: prod.root,
      outDir: staticDir,
      static: true,
      dev: false,
      plugins: prod.plugins,
    })
    expect(existsSync(join(staticDir, '_pru', 'cms'))).toBe(false)
    const staticPostHtml = readFileSync(join(staticDir, 'posts', 'hello--world', 'index.html'), 'utf8')
    expect(staticPostHtml).toContain('Hello Inline World')
    expect(staticPostHtml).not.toContain('pru-cms-config')
    expect(staticPostHtml).not.toContain('inline.js')
    expect(staticPostHtml).not.toContain('<!--pru-cms:')

    const prodDist = join(prod.root, 'dist-prod')
    await build({ root: prod.root, outDir: prodDist, dev: false, plugins: prod.plugins })
    const prodServer = await createServer({ root: prod.root, outDir: prodDist, dev: false, plugins: prod.plugins })
    try {
      const prodHtml = await (await prodServer.handle(new Request('http://localhost/posts/hello--world'))).text()
      expect(prodHtml).not.toContain('pru-cms-config')
      expect(prodHtml).not.toContain('inline.js')
      expect(prodHtml).not.toContain('<!--pru-cms:')
      expect((await prodServer.handle(new Request('http://localhost/_pru/cms/_entry?collection=posts&slug=hello--world'))).status).toBe(404)
    }
    finally {
      await prodServer.dispose?.()
    }
  })

  it('serves /_entry JSON and validates/writes PATCH /_inline with dotted patches, 422 errors, CSRF, and safety checks', async () => {
    const { root, primaryPath, plugins } = createInlineFixtureApp({ localized: true })
    const app = await testApp({ root, dev: true, plugins })
    try {
      const entryRes = await app.get('/_pru/cms/_entry?collection=posts&slug=hello--world&locale=fr')
      expect(entryRes.status).toBe(200)
      const entryJson = await entryRes.json() as {
        ok: boolean
        collection: string
        slug: string
        locale: string
        editUrl: string
        fields: Array<{ key: string }>
        data: Record<string, unknown>
        body: string
      }
      expect(entryJson.ok).toBe(true)
      expect(entryJson.collection).toBe('posts')
      expect(entryJson.slug).toBe('hello--world')
      expect(entryJson.locale).toBe('fr')
      expect(entryJson.editUrl).toBe('/_pru/cms/posts/hello--world?locale=fr')
      expect(entryJson.fields.map(f => f.key)).toContain('title')
      expect(entryJson.data.title).toBe('Hello Inline World')

      // CSRF blocks cross-origin PATCH
      const crossOrigin = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'origin': 'https://evil.example',
        },
        body: JSON.stringify({ collection: 'posts', slug: 'hello--world', locale: 'fr', patch: { title: 'Hacked' } }),
      }))
      expect(crossOrigin.status).toBe(403)

      // Prototype-pollution patch path rejected with 400
      const protoRes = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({ collection: 'posts', slug: 'hello--world', locale: 'fr', patch: { '__proto__.polluted': 'yes' } }),
      }))
      expect(protoRes.status).toBe(400)

      // Invalid schema value returns 422 and leaves file untouched
      const beforeDisk = readFileSync(primaryPath, 'utf8')
      const invalidRes = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({ collection: 'posts', slug: 'hello--world', locale: 'fr', patch: { title: 'No' } }),
      }))
      expect(invalidRes.status).toBe(422)
      const invalidJson = await invalidRes.json() as { ok: boolean, errors: Record<string, string> }
      expect(invalidJson.ok).toBe(false)
      expect(invalidJson.errors.title).toContain('at least 3 characters')
      expect(readFileSync(primaryPath, 'utf8')).toBe(beforeDisk)

      // Valid dotted patch updates nested author.name + title on disk and refreshes rendered page
      const patchRes = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({
          collection: 'posts',
          slug: 'hello--world',
          locale: 'fr',
          patch: { 'title': 'Edited Inline Title', 'author.name': 'Grace Hopper' },
        }),
      }))
      expect(patchRes.status).toBe(200)
      const patchJson = await patchRes.json() as { ok: boolean, data: { title: string, author: { name: string } } }
      expect(patchJson.ok).toBe(true)
      expect(patchJson.data.title).toBe('Edited Inline Title')
      expect(patchJson.data.author.name).toBe('Grace Hopper')

      const updatedDisk = readFileSync(primaryPath, 'utf8')
      expect(updatedDisk).toContain('title: Edited Inline Title')
      expect(updatedDisk).toContain('name: Grace Hopper')
      expect(updatedDisk).toContain('## Live prose')

      // Full drawer save updates body and returns sanitized previewHtml
      const bodyRes = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({
          collection: 'posts',
          slug: 'hello--world',
          locale: 'fr',
          body: '## Fresh Heading\n\nUpdated body content <script>alert(1)</script>.',
        }),
      }))
      expect(bodyRes.status).toBe(200)
      const bodyJson = await bodyRes.json() as { ok: boolean, previewHtml: string }
      expect(bodyJson.ok).toBe(true)
      expect(bodyJson.previewHtml).toContain('Fresh Heading')
      expect(bodyJson.previewHtml).not.toContain('<script>')
      expect(readFileSync(primaryPath, 'utf8')).toContain('## Fresh Heading')

      // Re-fetching the rendered page reflects the saved changes immediately (cache invalidated)
      const reRendered = await (await app.get('/posts/hello--world')).text()
      expect(reRendered).toContain('Edited Inline Title')
      expect(reRendered).toContain('Grace Hopper')
      expect(reRendered).toContain('Fresh Heading')
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('refuses read-only loader collections cleanly on /_entry and /_inline', async () => {
    const root = makeTemp('prunelle-cms-readonly-')
    mkdirSync(join(root, 'src', 'routes'), { recursive: true })
    writeFileSync(join(root, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main><h1>Hi</h1></main> }')

    const remoteCol = defineCollection({
      name: 'remote',
      schema: makePostSchema(),
      load: () => [{ slug: 'item', data: { title: 'Remote Item' }, body: 'Remote body' }],
    })
    const app = await testApp({
      root,
      dev: true,
      plugins: [content({ collections: [remoteCol] }), cms()],
    })
    try {
      expect((await app.get('/_pru/cms/_entry?collection=remote&slug=item')).status).toBe(403)
      const res = await app.fetch(new Request('http://localhost/_pru/cms/_inline', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({ collection: 'remote', slug: 'item', patch: { title: 'New' } }),
      }))
      expect(res.status).toBe(403)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('edits title inline and live-previews + saves Markdown body in real Chromium with zero CSP/console errors', async () => {
    const { root, primaryPath, plugins } = createInlineFixtureApp()
    const outDir = join(root, '.dist-dev')
    await build({ root, outDir, dev: true, prerender: false, minify: false, plugins })
    const serverApp = await createServer({ root, outDir, dev: true, compress: false, plugins })
    const http = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: req => serverApp.handle(req),
    })

    const executablePath = [process.env.BUN_CHROME_PATH, chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/google-chrome']
      .find((p): p is string => typeof p === 'string' && p.length > 0 && existsSync(p))
    const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
    const errors: string[] = []
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      page.on('response', (res) => {
        if (res.status() >= 400 && !res.url().endsWith('/favicon.ico') && res.status() !== 422)
          errors.push(`http ${res.status()}: ${res.url()}`)
      })
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          const text = msg.text()
          if (!text.startsWith('Failed to load resource'))
            errors.push(`console.error: ${text}`)
        }
      })
      page.on('pageerror', err => errors.push(`pageerror: ${err.message}`))

      await page.goto(`http://127.0.0.1:${http.port}/posts/hello--world`, { waitUntil: 'networkidle' })

      // Overlay host and floating bar exist inside Shadow DOM
      const overlay = page.locator('pru-cms-overlay')
      await overlay.waitFor({ state: 'attached' })
      await page.locator('pru-cms-overlay >> button:has-text("Edit on page")').click()

      // Highlight boxes appear for Title, Summary, Author Name, and Markdown body
      const titleBox = page.locator('pru-cms-overlay >> button[aria-label="Edit Title inline"]')
      await titleBox.waitFor({ state: 'visible' })
      const bodyBox = page.locator('pru-cms-overlay >> button[aria-label="Edit Markdown body in drawer"]')
      await bodyBox.waitFor({ state: 'visible' })

      // 1. Click Title highlight -> test inline 422 validation error, then save valid title
      await titleBox.click()
      await page.locator('h1[data-pru-cms-editing="true"]').waitFor({ state: 'visible' })
      await page.locator('h1').evaluate((node) => {
        node.textContent = 'No'
        node.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await page.locator('pru-cms-overlay >> .pru-inline-bar button:has-text("Save")').click()
      const inlineErr = page.locator('pru-cms-overlay >> .pru-inline-bar .pru-err')
      await inlineErr.waitFor({ state: 'visible' })
      expect(await inlineErr.textContent()).toContain('at least 3 characters')

      // Now enter a valid title and save
      await page.locator('h1').evaluate((node) => {
        node.textContent = 'Edited Directly On Page'
        node.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await page.locator('pru-cms-overlay >> .pru-inline-bar button:has-text("Save")').click()
      await page.locator('pru-cms-overlay >> .pru-toast:has-text("Saved to working tree.")').waitFor({ state: 'visible' })
      expect(readFileSync(primaryPath, 'utf8')).toContain('title: Edited Directly On Page')

      // 2. Click Markdown body highlight -> opens drawer to Markdown tab, live-updates real page prose, saves to disk
      await page.locator('pru-cms-overlay >> button[aria-label="Edit Markdown body in drawer"]').click()
      const mdTextarea = page.locator('pru-cms-overlay >> textarea#pru-drawer-body')
      await mdTextarea.waitFor({ state: 'visible' })
      await mdTextarea.fill('## Instant Live Preview\n\nTyped straight into the docked drawer.')

      // Actual page prose updates live BEFORE clicking Save
      await page.waitForFunction(() => document.querySelector('.prose')?.textContent?.includes('Instant Live Preview'))
      expect(readFileSync(primaryPath, 'utf8')).not.toContain('Instant Live Preview')

      // Click Save changes -> writes .md file to disk
      await page.locator('pru-cms-overlay >> .pru-drawer-foot button:has-text("Save changes")').click()
      await page.waitForFunction(() => {
        const host = document.querySelector('pru-cms-overlay')
        const btn = host?.shadowRoot?.querySelector('.pru-drawer-foot button.pru-btn-primary') as HTMLButtonElement | null
        return btn?.disabled === true
      })
      expect(readFileSync(primaryPath, 'utf8')).toContain('## Instant Live Preview')

      // 3. Switch to Frontmatter tab in drawer -> editing Summary live-updates page DOM, Revert restores it
      await page.locator('pru-cms-overlay >> button[role="tab"]:has-text("Frontmatter")').click()
      const summaryInput = page.locator('pru-cms-overlay >> input#pru-f-summary')
      await summaryInput.waitFor({ state: 'visible' })
      await summaryInput.fill('Temporary preview summary')
      expect(await page.locator('.summary').textContent()).toBe('Temporary preview summary')
      await page.locator('pru-cms-overlay >> .pru-drawer-foot button:has-text("Revert")').click()
      expect(await page.locator('.summary').textContent()).toBe('Edit this page directly in place without leaving the browser.')

      expect(errors).toEqual([])
    }
    finally {
      await browser.close()
      http.stop(true)
      await serverApp.dispose?.()
    }
  }, 20000)
})
