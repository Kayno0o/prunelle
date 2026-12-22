// testApp() gives each app a store of its own instead of the database `prunelle dev` uses (#532).

import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createDb } from '../../plugin-db/src/index'
import { SHARED_STORE } from '../src/server/shared-store'
import { definePlugin } from '../src/plugins/index'
import { testApp } from '../src/test/index'
import { linkWorkspacePackages } from './link-workspace'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs)
    rmSync(dir, { recursive: true, force: true })
})

// A notes table made by a migration, and `POST /add` inserting a row.
function fixture(config: string): { root: string, db: ReturnType<typeof createDb> } {
  const root = mkdtempSync(join(tmpdir(), 'prunelle-test-store-'))
  dirs.push(root)
  linkWorkspacePackages(root)
  mkdirSync(join(root, 'src/routes'), { recursive: true })
  mkdirSync(join(root, 'db/migrations'), { recursive: true })
  writeFileSync(join(root, 'db/migrations/001_notes.sql'), 'create table notes (body text not null);')
  writeFileSync(join(root, 'prunelle.config.ts'), `import { defineConfig } from 'prunelle/config'\nexport default defineConfig({ lang: 'en', compliance: { legalNotice: false }, ${config} })\n`)
  writeFileSync(join(root, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')
  writeFileSync(join(root, 'src/db.ts'), 'export const db = globalThis.testStoreDb\n')
  writeFileSync(join(root, 'src/routes/add.ts'), 'import { db } from \'../db\'\nexport async function POST(ctx) { await db.sql`insert into notes (body) values (${await ctx.request.text()})`; return ctx.json({ ok: true }) }\nexport async function GET(ctx) { const [row] = await db.sql`select count(*) as n from notes`; return ctx.json(row) }\n')
  const db = createDb()
  ;(globalThis as { testStoreDb?: unknown }).testStoreDb = db
  return { root, db }
}

const add = async (app: Awaited<ReturnType<typeof testApp>>, body: string): Promise<void> => {
  await app.fetch('/add', { method: 'POST', body, headers: { origin: 'http://localhost' } })
}
const count = async (app: Awaited<ReturnType<typeof testApp>>): Promise<number> => ((await (await app.get('/add')).json()) as { n: number }).n

describe('testApp() and the store prunelle.config.ts names (#532)', () => {
  it('leaves the dev database untouched and starts each app empty, migrated, on a file removed with it', async () => {
    const { root, db } = fixture('store: \'data/app.db\'')
    const first = await testApp({ root, plugins: [db] })
    await add(first, 'one')
    await add(first, 'two')
    expect(await count(first)).toBe(2)
    const file = (first.app.inject?.(SHARED_STORE))?.file
    expect(file).toBeDefined()
    expect(file).not.toBe(join(root, 'data/app.db'))
    expect(existsSync(file!)).toBe(true)
    await first.dispose()
    expect(existsSync(file!)).toBe(false)
    expect(existsSync(join(root, 'data/app.db'))).toBe(false)
    const second = await testApp({ root, plugins: [db] })
    expect(await count(second)).toBe(0)
    await add(second, 'three')
    await second.dispose()
    await using third = await testApp({ root, plugins: [db] })
    expect(await count(third)).toBe(0)
  })

  it('uses the file `testApp({ store })` names', async () => {
    const { root, db } = fixture('store: \'data/app.db\'')
    await using app = await testApp({ root, plugins: [db], store: 'data/test.db' })
    await add(app, 'kept')
    expect(existsSync(join(root, 'data/test.db'))).toBe(true)
    expect(existsSync(join(root, 'data/app.db'))).toBe(false)
  })

  it('accepts `testApp({ store: \':memory:\' })` and keeps its data for the life of the app', async () => {
    const { root, db } = fixture('')
    const app = await testApp({ root, plugins: [db], store: ':memory:' })
    await add(app, 'one')
    expect(await count(app)).toBe(1)
    expect(await count(app)).toBe(1)
    await app.dispose()
    expect(existsSync(join(root, 'data'))).toBe(false)
    await using next = await testApp({ root, plugins: [db], store: ':memory:' })
    expect(await count(next)).toBe(0)
  })

  it('leaves a postgres:// store as the app\'s choice and names no file for it', async () => {
    const { root } = fixture('store: \'postgres://nobody@127.0.0.1:1/none\'')
    let seen: string | undefined
    const probe = definePlugin({ name: 'probe', server(api) { seen = api.config?.store as string | undefined } })
    // The server is never reached: the plugin runs before the first query, and nothing connects until then.
    const app = await testApp({ root, plugins: [probe] })
    expect(seen).toBe('postgres://nobody@127.0.0.1:1/none')
    await app.dispose()
  })

  it('removes its temp stores when the app fails to start', async () => {
    const { root } = fixture('store: \'data/app.db\'')
    let tempStore: string | undefined
    const broken = definePlugin({
      name: 'broken',
      server(api) {
        tempStore = api.config?.store as string | undefined
        throw new Error('prunelle: broken on purpose')
      },
    })
    await expect(testApp({ root, plugins: [broken] })).rejects.toThrow('broken on purpose')
    expect(tempStore).toContain('prunelle-test-db-')
    expect(existsSync(dirname(tempStore!))).toBe(false)
  })
})
