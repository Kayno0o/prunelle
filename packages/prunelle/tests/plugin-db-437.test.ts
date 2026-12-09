// @prunellejs/db across several handles and overlapping servers (#437), and a Postgres text retention column (#443).

import type { BunPlugin } from 'bun'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, defineSchema } from '../../plugin-db/src/index'
import { purgeExpired } from '../../plugin-db/src/user-data'
import { testApp } from '../src/test/index'
import { ensureIsolatedPostgresUrl, postgresUrl } from './helpers/postgres-auth'

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs)
    rmSync(dir, { recursive: true, force: true })
})

function appWith(migrations: Record<string, Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-db-437-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')
  for (const [folder, files] of Object.entries(migrations)) {
    mkdirSync(join(dir, folder), { recursive: true })
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(dir, folder, name), text)
  }
  return dir
}

describe('several createDb() in one app embed every folder', () => {
  it('each plugin writes the migrations of all the instances, whichever one wins the module', () => {
    const root = appWith({ 'db/a': { '001_a.sql': 'create table a (x text);' }, 'db/b': { '001_b.sql': 'create table b (x text);' } })
    const plugins = ['db/a', 'db/b'].map(migrations => (createDb({ migrations }).bunPlugins as unknown as (info: unknown) => BunPlugin[])({ root, target: 'server' }))
    for (const [plugin] of plugins) {
      let load: (() => { contents: string }) | undefined
      plugin!.setup({ onLoad: (_filter: unknown, callback: () => { contents: string }) => { load = callback } } as never)
      const contents = load!().contents
      expect(contents).toContain('db/a')
      expect(contents).toContain('db/b')
      expect(contents).toContain('create table b')
    }
  })
})

describe('a server of createDb() that fails to start', () => {
  it('closes the connection it opened', async () => {
    const root = appWith({ 'db/migrations': { '001_notes.sql': 'create table notes (id integer primary key);' } })
    const file = join(root, 'data/app.db')
    const db = createDb({ url: file, schema: defineSchema({ notes: { owner: 'missing_column' } }) })
    await expect(testApp({ root, plugins: [db] })).rejects.toThrow('missing_column')
    // The descriptors of this process: one still pointing at the database file is a connection nobody closed.
    const held = readdirSync('/proc/self/fd').filter((fd) => {
      try {
        return readlinkSync(join('/proc/self/fd', fd)).startsWith(file)
      }
      catch {
        return false
      }
    })
    expect(held).toEqual([])
  })
})

describe('overlapping servers on one createDb()', () => {
  it('keeps db.sql on the newest running server when an older one stops, and on the older when the newer stops', async () => {
    const root = appWith({ 'db/migrations': { '001_notes.sql': 'create table notes (id integer primary key);' } })
    const db = createDb()
    const first = await testApp({ root, plugins: [db] })
    const second = await testApp({ root, prebuilt: true, plugins: [db] })
    await first.app.dispose?.()
    expect([...await db.sql`select 1 as one`]).toEqual([{ one: 1 }])
    const third = await testApp({ root, prebuilt: true, plugins: [db] })
    await third.app.dispose?.()
    expect([...await db.sql`select 1 as one`]).toEqual([{ one: 1 }])
    await second.app.dispose?.()
    expect(() => db.sql`select 1`).toThrow('no database is open')
  })
})

describe.skipIf(postgresUrl === '')('retention on a Postgres text column (#443)', () => {
  it('purges ISO dates and epoch milliseconds kept as text, keeping the recent ones', async () => {
    const now = Date.UTC(2026, 11, 2, 12)
    const sql = new Bun.SQL(await ensureIsolatedPostgresUrl())
    try {
      for (const type of ['text', 'varchar(40)']) {
        await sql`drop table if exists drafts_text`
        await sql.unsafe(`create table drafts_text (body text, saved_at ${type})`)
        await sql`insert into drafts_text values ('iso-old', '2020-01-01T00:00:00Z'), ('iso-new', '2026-12-02T00:00:00Z'), ('ms-old', '1000000000001'), ('ms-new', ${String(now)})`
        expect(await purgeExpired({ sql, kind: 'postgres' }, defineSchema({ drafts_text: { retention: { column: 'saved_at', days: 1 } } }), now)).toBe(2)
        expect([...await sql`select body from drafts_text order by body`]).toEqual([{ body: 'iso-new' }, { body: 'ms-new' }])
      }
    }
    finally {
      await sql`drop table if exists drafts_text`
      await sql.close()
    }
  })
})
