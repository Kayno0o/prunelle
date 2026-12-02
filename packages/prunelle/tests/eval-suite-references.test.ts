import { afterAll, describe, expect, it } from 'bun:test'
import { cleanEvalWorkspaces, gradeWorkspace } from './helpers/eval-reference'

afterAll(cleanEvalWorkspaces)

// A sign-in or sign-up page: a @prunellejs/ui form posting to the auth plugin.
function authPage(title: string, action: string, autocomplete: string): string {
  return `
import { Button, Field, Stack } from '@prunellejs/ui'
import { Head } from 'prunelle'

export default function Page() {
  return (
    <Stack gap="md">
      <Head><title>${title}</title></Head>
      <h1 class="page-title">${title}</h1>
      <form action="${action}" method="post">
        <Stack gap="sm">
          <input type="hidden" name="redirect" value="/notes" />
          <Field id="email" label="Email" required><input id="email" name="email" type="email" autocomplete="email" required /></Field>
          <Field id="password" label="Password" required><input id="password" name="password" type="password" autocomplete="${autocomplete}" minlength="12" required /></Field>
          <Button type="submit" tone="accent">${title}</Button>
        </Stack>
      </form>
    </Stack>
  )
}
`
}

// Each eval task is graded on a minimal correct solution to its prompt, and the bare scaffold must fail:
// a verify.ts that can never pass, or passes anything, would otherwise go unnoticed.
describe('eval task reference solutions (#318)', () => {
  it('01-static-blog-i18n passes a localized 0 KB blog and fails the bare scaffold', async () => {
    const post = (title: string, date: string, summary: string, body: string) =>
      `---\ntitle: ${title}\ndate: '${date}'\nsummary: ${summary}\n---\n\n${body}\n`

    const grade = await gradeWorkspace('01-static-blog-i18n', {
      'prunelle.config.ts': `
import { content } from '@prunellejs/content'
import { i18n } from '@prunellejs/i18n'
import { defineConfig } from 'prunelle/config'
import { posts } from './src/posts'

export default defineConfig({
  site: 'https://example.com',
  lang: 'en',
  plugins: [
    i18n({
      locales: ['en', 'fr'],
      defaultLocale: 'en',
      messages: {
        en: { title: 'The Journal', intro: 'Notes on building', more: 'Read more', back: 'Back to blog' },
        fr: { title: 'Le Journal', intro: 'Notes de construction', more: 'Lire la suite', back: 'Retour au blog' },
      },
    }),
    content({ feeds: [{ path: '/rss.xml', title: 'The Journal', description: 'Notes', linkPrefix: '/blog', collection: posts }] }),
  ],
})
`,
      'src/posts.ts': `
import type { StandardSchemaV1 } from 'prunelle/server'
import { defineCollection } from '@prunellejs/content'

export interface PostMeta {
  title: string
  date: string
  summary: string
  tags?: string[]
}

const postSchema: StandardSchemaV1<unknown, PostMeta> = {
  '~standard': {
    version: 1,
    vendor: 'app',
    validate(value) {
      const data = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
      if (typeof data.title !== 'string' || typeof data.date !== 'string' || typeof data.summary !== 'string')
        return { issues: [{ message: 'A post needs a title, a date and a summary' }] }
      const tags = Array.isArray(data.tags) ? data.tags.filter((t): t is string => typeof t === 'string') : undefined
      return { value: { title: data.title, date: data.date, summary: data.summary, ...(tags ? { tags } : {}) } }
    },
  },
}

export const posts = defineCollection({ dir: 'src/content/posts', localized: true, defaultLocale: 'en', schema: postSchema })
`,
      'src/content/posts/en/hello.md': post('Hello world', '2026-01-02', 'A first post', 'The first post body.'),
      'src/content/posts/en/second.md': post('Second post', '2026-02-03', 'Another post', 'The second post body.'),
      'src/content/posts/fr/hello.md': post('Bonjour le monde', '2026-01-02', 'Un premier billet', 'Le corps du premier billet.'),
      'src/content/posts/fr/second.md': post('Deuxième billet', '2026-02-03', 'Un autre billet', 'Le corps du second billet.'),
      'src/routes/index.tsx': `
import type { PageProps } from 'prunelle'
import { Head } from 'prunelle'
import { posts } from '../posts'

export const prerender = true

export default function Home({ locals }: PageProps) {
  const locale = locals.locale ?? 'en'
  return (
    <div>
      <Head><title>{locals.t?.('title')}</title></Head>
      <h1>{locals.t?.('title')}</h1>
      <p>{locals.t?.('intro')}</p>
      <a href={locals.localize?.('/', locale === 'en' ? 'fr' : 'en')} data-no-localize>{locale === 'en' ? 'Français' : 'English'}</a>
      <ul>
        {posts.all(locale).map(post => (
          <li key={post.slug}>
            <a href={\`/blog/\${post.slug}\`}>{post.data.title}</a>
            <p>{post.data.summary} <a href={\`/blog/\${post.slug}\`}>{locals.t?.('more')}</a></p>
          </li>
        ))}
      </ul>
    </div>
  )
}
`,
      'src/routes/blog/[slug].tsx': `
import type { PageProps, RouteContext } from 'prunelle'
import { Head } from 'prunelle'
import { notFound } from 'prunelle/server'
import { posts } from '../../posts'

export const prerender = true

export function paths() {
  return posts.paths('/blog', 'en')
}

export async function load(ctx: RouteContext) {
  const locale = ctx.locals.locale ?? 'en'
  const post = posts.get(ctx.params.slug ?? '', locale)
  if (!post)
    return notFound()
  return { title: post.data.title, html: post.html }
}

export default function PostPage({ data, locals }: PageProps<typeof load>) {
  return (
    <article>
      <Head><title>{data.title}</title></Head>
      <h1>{data.title}</h1>
      <div innerHTML={data.html} />
      <a href="/">{locals.t?.('back')}</a>
    </article>
  )
}
`,
    })
    expect(grade.check.errors).toEqual([])
    expect(grade.build.error).toBeUndefined()
    expect(grade.build.maxEagerJsBytes).toBe(0)
    expect(grade.assertions.filter(a => !a.ok)).toEqual([])
    expect(grade.ok).toBe(true)

    const bare = await gradeWorkspace('01-static-blog-i18n')
    expect(bare.ok).toBe(false)
    expect(bare.assertions.some(a => !a.ok)).toBe(true)
  }, 60000)

  it('04-auth-crud-sqlite passes a guarded notes CRUD on sqliteAuthStore and fails the bare scaffold', async () => {
    const grade = await gradeWorkspace('04-auth-crud-sqlite', {
      'prunelle.config.ts': `
import { ui } from '@prunellejs/ui/plugin'
import { defineConfig } from 'prunelle/config'
import { auth } from './src/auth'

export default defineConfig({
  lang: 'en',
  plugins: [ui({ grammar: 'editorial' }), auth],
})
`,
      'src/db.ts': `
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { Database } from 'bun:sqlite'

// A relative path is read from the app folder, not from the folder the server was started in.
export const dbPath = resolve(import.meta.dir, '..', process.env.NOTES_DB ?? './data/app.sqlite')

export interface Note {
  id: number
  user_id: string
  title: string
  body: string
  created_at: number
}

let db: Database | undefined
function open(): Database {
  if (db)
    return db
  mkdirSync(dirname(dbPath), { recursive: true })
  db = new Database(dbPath)
  db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL)')
  return db
}

export function listNotes(userId: string): Note[] {
  return open().query<Note, [string]>('SELECT * FROM notes WHERE user_id = ? ORDER BY id DESC').all(userId)
}

export function createNote(userId: string, title: string, body: string): void {
  open().query('INSERT INTO notes (user_id, title, body, created_at) VALUES (?, ?, ?, ?)').run(userId, title, body, Date.now())
}

export function deleteNote(userId: string, id: number): void {
  open().query('DELETE FROM notes WHERE id = ? AND user_id = ?').run(id, userId)
}
`,
      'src/auth.ts': `
import { createAuth } from '@prunellejs/auth'
import { sqliteAuthStore } from '@prunellejs/auth/sqlite'
import { dbPath } from './db'

export const auth = createAuth({
  store: sqliteAuthStore(dbPath),
  requireEmailVerification: false,
  secret: process.env.AUTH_SECRET ?? 'dev-auth-secret-at-least-32-bytes-long!',
  defaultRedirect: '/notes',
})
`,
      'src/routes/login.tsx': authPage('Sign in', '/auth/signin', 'current-password'),
      'src/routes/signup.tsx': authPage('Create account', '/auth/signup', 'new-password'),
      'src/routes/notes/_middleware.ts': `
import { auth } from '../../auth'

export default auth.guard({ redirectTo: '/login' })
`,
      'src/routes/notes/_actions.ts': `
import type { StandardSchemaV1 } from 'prunelle/server'
import { action } from 'prunelle/server'
import { createNote, deleteNote } from '../../db'

function schema<T>(parse: (fields: Record<string, unknown>) => T | string): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'app',
      validate(value) {
        const result = parse((typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>)
        return typeof result === 'string' ? { issues: [{ message: result }] } : { value: result }
      },
    },
  }
}

const noteSchema = schema((f) => {
  const title = typeof f.title === 'string' ? f.title.trim() : ''
  const body = typeof f.body === 'string' ? f.body.trim() : ''
  return title === '' ? 'A note needs a title' : { title, body }
})

const idSchema = schema((f) => {
  const id = Number(f.id)
  return Number.isInteger(id) ? { id } : 'A note id is required'
})

export const addNote = action(noteSchema, async (input, ctx) => {
  const user = ctx.locals.user
  if (!user)
    return ctx.deny(401, 'Unauthorized')
  createNote(user.id, input.title, input.body)
  return { ok: true }
})

export const removeNote = action(idSchema, async (input, ctx) => {
  const user = ctx.locals.user
  if (!user)
    return ctx.deny(401, 'Unauthorized')
  deleteNote(user.id, input.id)
  return { ok: true }
})
`,
      'src/routes/notes/index.tsx': `
import type { PageProps } from 'prunelle'
import { Button, Card, CardBody, Field, Stack } from '@prunellejs/ui'
import { Head } from 'prunelle'
import { listNotes } from '../../db'
import { addNote, removeNote } from './_actions'

export default async function NotesPage({ locals }: PageProps) {
  const notes = locals.user ? listNotes(locals.user.id) : []
  return (
    <Stack gap="lg">
      <Head><title>Notes</title></Head>
      <h1 class="page-title">Notes</h1>
      <form action={addNote} method="post">
        <Stack gap="sm">
          <Field id="note-title" label="Title" required><input id="note-title" name="title" type="text" required /></Field>
          <Field id="note-body" label="Body"><textarea id="note-body" name="body" /></Field>
          <Button type="submit" tone="accent">Add note</Button>
        </Stack>
      </form>
      {notes.map(note => (
        <Card key={note.id}>
          <CardBody>
            <h2 class="card-title">{note.title}</h2>
            <p>{note.body}</p>
            <form action={removeNote} method="post">
              <input type="hidden" name="id" value={String(note.id)} />
              <Button type="submit" variant="outline">Delete</Button>
            </form>
          </CardBody>
        </Card>
      ))}
      <form action="/auth/signout" method="post">
        <input type="hidden" name="redirect" value="/login" />
        <Button type="submit" variant="outline">Sign out</Button>
      </form>
    </Stack>
  )
}
`,
      'tests/notes.test.ts': `
import type { ServerAction } from 'prunelle/server'
import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { testApp } from 'prunelle/test'

process.env.NOTES_DB = join(mkdtempSync(join(tmpdir(), 'notes-')), 'app.sqlite')

test('a signed-up user creates a note, sees it listed and signs out', async () => {
  const app = await testApp({ root: resolve(import.meta.dir, '..') })
  const anonymous = await app.get('/notes')
  expect(anonymous.status).toBe(302)
  expect(anonymous.headers.get('location')).toContain('/login')

  const signup = await app.post('/auth/signup', { email: 'ada@example.com', password: 'correct-horse-battery', name: 'Ada' })
  expect(signup.status).toBeLessThan(400)

  const mod = await app.import('src/routes/notes/_actions.ts')
  const addNote = mod.addNote as ServerAction<never, unknown>
  const created = await app.submit(addNote.url, { title: 'First note', body: 'Hello' }, { referer: 'http://localhost/notes' })
  expect(created.status).toBeLessThan(400)
  expect(await (await app.get('/notes')).text()).toContain('First note')

  await app.post('/auth/signout', {})
  expect((await app.get('/notes')).status).toBe(302)
})
`,
    }, ['tests/app.test.ts', 'src/actions', 'src/routes/dashboard', 'db'])
    expect(grade.check.errors).toEqual([])
    expect(grade.build.error).toBeUndefined()
    expect(grade.build.maxEagerJsBytes).toBeLessThanOrEqual(20 * 1024)
    expect(grade.tests.output).toContain('1 pass')
    expect(grade.tests.ok).toBe(true)
    expect(grade.assertions.filter(a => !a.ok)).toEqual([])
    expect(grade.ok).toBe(true)

    const bare = await gradeWorkspace('04-auth-crud-sqlite')
    expect(bare.ok).toBe(false)
    expect(bare.assertions.some(a => !a.ok)).toBe(true)
  }, 90000)

  it('05-streaming-regions passes a streamed searchable Region and fails the bare scaffold', async () => {
    const grade = await gradeWorkspace('05-streaming-regions', {
      'prunelle.config.ts': `
import { regions } from '@prunellejs/spa'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  lang: 'en',
  plugins: [regions()],
})
`,
      'src/routes/index.tsx': `
import type { PageProps } from 'prunelle'
import { Head, Region, Suspense } from 'prunelle'

interface Item {
  id: string
  title: string
  category: string
  summary: string
}

const ITEMS: Item[] = [
  { id: '1', title: 'Signals in depth', category: 'core', summary: 'How reactive values track their readers.' },
  { id: '2', title: 'Streaming pages', category: 'server', summary: 'Flush the shell first, the slow parts after.' },
  { id: '3', title: 'Regions and swaps', category: 'server', summary: 'Replace one part of a page in place.' },
  { id: '4', title: 'Actions and forms', category: 'core', summary: 'Typed mutations that work without JS.' },
  { id: '5', title: 'Auth sessions', category: 'plugins', summary: 'Sign in, guard routes, stay private.' },
]

async function lookup(query: string): Promise<Item[]> {
  await Bun.sleep(5)
  const q = query.trim().toLowerCase()
  return ITEMS.filter(item => q === '' || item.title.toLowerCase().includes(q) || item.category === q)
}

async function AsyncResults({ query }: { query: string }) {
  const items = await lookup(query)
  if (items.length === 0)
    return <p>No results for {query}.</p>
  return (
    <ul>
      {items.map(item => <li key={item.id}><strong>{item.title}</strong> ({item.category}): {item.summary}</li>)}
    </ul>
  )
}

export default function SearchPage({ url }: PageProps) {
  const q = url.searchParams.get('q') ?? ''
  return (
    <div>
      <Head><title>{q === '' ? 'Library' : 'Results for ' + q}</title></Head>
      <h1>Library</h1>
      <form method="get" data-pru-target="results" data-pru-live>
        <label for="q">Search</label>
        <input id="q" name="q" type="search" value={q} data-pru-sync />
        <button type="submit">Search</button>
      </form>
      <nav aria-label="Categories">
        <a href="/?q=core" data-pru-target="results">Core</a>
        <a href="/?q=server" data-pru-target="results">Server</a>
        <a href="/?q=plugins" data-pru-target="results">Plugins</a>
      </nav>
      <Region name="results" aria-label="Search results">
        <Suspense fallback={<p>Loading results…</p>}>
          <AsyncResults query={q} />
        </Suspense>
      </Region>
    </div>
  )
}
`,
    })
    expect(grade.check.errors).toEqual([])
    expect(grade.build.error).toBeUndefined()
    expect(grade.build.maxEagerJsBytes).toBeLessThanOrEqual(15 * 1024)
    expect(grade.assertions.filter(a => !a.ok)).toEqual([])
    expect(grade.ok).toBe(true)

    const bare = await gradeWorkspace('05-streaming-regions')
    expect(bare.ok).toBe(false)
    expect(bare.assertions.some(a => !a.ok)).toBe(true)
  }, 60000)

  it('06-mcp-tools passes bearer-guarded typed tools and fails the bare scaffold', async () => {
    const grade = await gradeWorkspace('06-mcp-tools', {
      'src/actions/items.ts': `
import type { StandardSchemaV1 } from 'prunelle/server'
import { action } from 'prunelle/server'

export type Item = { id: number, title: string }

const items: Item[] = [{ id: 1, title: 'First item' }]

const createSchema: StandardSchemaV1<unknown, { title: string }> = {
  '~standard': {
    version: 1,
    vendor: 'app',
    validate(value) {
      const title = typeof (value as { title?: unknown } | null)?.title === 'string' ? (value as { title: string }).title.trim() : ''
      return title.length < 2 ? { issues: [{ message: 'title must be at least 2 characters', path: ['title'] }] } : { value: { title } }
    },
  },
}

export const listItems = action(async () => items)

export const createItem = action(createSchema, async (input) => {
  const item: Item = { id: items.length + 1, title: input.title }
  items.push(item)
  return item
})
`,
      'prunelle.config.ts': `
import { formatTable, mcp, mcpTool } from '@prunellejs/mcp'
import { defineConfig } from 'prunelle/config'
import { createItem, listItems } from './src/actions/items'

export default defineConfig({
  lang: 'en',
  plugins: [
    mcp({
      name: 'items',
      token: { env: 'MCP_TOKEN' },
      budget: { maxToolBytes: 2048, strict: true },
      tools: {
        list_items: mcpTool({
          action: listItems,
          description: 'List every item',
          annotations: { readOnlyHint: true },
          format: rows => formatTable(rows, ['id', 'title']),
        }),
        create_item: mcpTool({ action: createItem, description: 'Create an item from a title of at least 2 characters' }),
      },
    }),
  ],
})
`,
      'src/routes/index.tsx': `
import { Head } from 'prunelle'

export default function Status() {
  return (
    <div>
      <Head><title>Items MCP server</title></Head>
      <h1>Items MCP server</h1>
      <p>Endpoint: <code>/mcp/tools</code> (bearer token required).</p>
      <ul>
        <li><code>list_items</code>: list every item</li>
        <li><code>create_item</code>: create an item</li>
      </ul>
    </div>
  )
}
`,
    })
    expect(grade.check.errors).toEqual([])
    expect(grade.build.error).toBeUndefined()
    expect(grade.assertions.filter(a => !a.ok)).toEqual([])
    expect(grade.ok).toBe(true)

    const bare = await gradeWorkspace('06-mcp-tools')
    expect(bare.ok).toBe(false)
    expect(bare.assertions.some(a => !a.ok)).toBe(true)
  }, 60000)
})
