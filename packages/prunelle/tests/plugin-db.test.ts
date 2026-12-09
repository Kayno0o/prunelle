// @prunellejs/db: queries through Bun.SQL, migrations applied once each, and the personal rows the schema marks exported, erased and purged (#344).

import type { SQL } from 'bun'
import type { Connection } from '../../plugin-db/src/migrations'
import type { ServerPluginAPI } from '../src/plugins/types'
import { afterAll, afterEach, describe, expect, it, jest, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuth, memoryAuthStore } from '../../plugin-auth/src/index'
import { createDb, defineSchema } from '../../plugin-db/src/index'
import { migrate, migrationStatus } from '../../plugin-db/src/migrations'
import { schemaProcessing, schemaWarnings } from '../../plugin-db/src/schema'
import { purgeExpired } from '../../plugin-db/src/user-data'
import { createJobs } from '../../plugin-jobs/src/index'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { scheduleDaily } from '../src/plugins/daily'
import { definePlugin, registerUserDataService, USER_DATA_SERVICE } from '../src/plugins/index'
import { draftPrivacyNotice } from '../src/rgpd/draft'
import { testApp } from '../src/test/index'
import { createServer } from '../src/server/index'
import { dropIsolatedPostgres, ensureIsolatedPostgresUrl, postgresUrl } from './helpers/postgres-auth'
import { linkWorkspacePackages } from './link-workspace'

const DAY = 86_400_000
const dirs: string[] = []
const opened: SQL[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(async sql => sql.close()))
})

afterAll(async () => {
  await dropIsolatedPostgres()
  for (const dir of dirs)
    rmSync(dir, { recursive: true, force: true })
})

/** An app folder with one page and these migrations in db/migrations. */
function appWith(migrations: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-db-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'db/migrations'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')
  for (const [name, text] of Object.entries(migrations))
    writeFileSync(join(dir, 'db/migrations', name), text)
  return dir
}

const NOTES = {
  '001_notes.sql': 'create table notes (id integer primary key, user_id text not null, body text not null, created_at bigint not null);\ncreate index notes_user on notes (user_id);',
  '002_drafts.sql': 'create table drafts (note_id integer references notes (id), user_id text not null, body text not null, saved_at text not null);',
}


const schema = defineSchema({
  notes: { owner: 'user_id', personal: { body: 'le texte des notes' }, purpose: 'Garder les notes que vous écrivez.', retention: { column: 'created_at', days: 30 } },
  drafts: { owner: 'user_id', personal: { body: 'le brouillon en cours' }, purpose: 'Garder un brouillon.', retention: { column: 'saved_at', days: 1 } },
})

function connectionTo(spec: string): Connection {
  const sql = spec.startsWith('postgres') ? new Bun.SQL(spec) : new Bun.SQL({ adapter: 'sqlite', filename: spec })
  opened.push(sql)
  return { sql, kind: spec.startsWith('postgres') ? 'postgres' : 'sqlite' }
}

const backends: [string, (root: string) => Promise<string>][] = [['SQLite', async root => join(root, 'app.db')]]
if (postgresUrl !== '') {
  backends.push(['Postgres', async () => {
    const url = await ensureIsolatedPostgresUrl()
    const sql = new Bun.SQL(url)
    try {
      await sql`drop table if exists prunelle_migrations, notes, drafts, half, after`
    }
    finally {
      await sql.close()
    }
    return url
  }])
}

for (const [name, database] of backends) {
  describe(`migrations on ${name}`, () => {
    it('applies the files in name order, each once, and records them', async () => {
      const root = appWith({ '002_seed.sql': 'insert into notes (id, user_id, body, created_at) values (1, \'u1\', \'first\', 0);', ...NOTES })
      const spec = await database(root)
      const db = connectionTo(spec)
      expect(await migrate(db, join(root, 'db/migrations'), root)).toEqual(['001_notes.sql', '002_drafts.sql', '002_seed.sql'])
      expect(await migrate(db, join(root, 'db/migrations'), root)).toEqual([])
      expect([...await db.sql`select body from notes`]).toEqual([{ body: 'first' }])
    })

    it('keeps nothing of a migration that fails, and stops before the next one', async () => {
      const root = appWith({ '001_notes.sql': NOTES['001_notes.sql'], '002_broken.sql': 'create table half (x text);\ninsert into nowhere values (1);', '003_after.sql': 'create table after (x text);' })
      const db = connectionTo(await database(root))
      await expect(migrate(db, join(root, 'db/migrations'), root)).rejects.toThrow('prunelle: db/migrations/002_broken.sql failed, so nothing of it was applied: ')
      const tables = await db.sql`select name from prunelle_migrations order by name`
      expect([...tables]).toEqual([{ name: '001_notes.sql' }])
      await expect(db.sql`select x from half`).rejects.toThrow()
      await expect(db.sql`select x from after`).rejects.toThrow()
    })

    if (name === 'SQLite') {
      const REBUILD = [
        'pragma foreign_keys = off;',
        'create table notes_new (id integer primary key, user_id text not null, body text not null, created_at bigint not null, pinned integer not null default 0);',
        'insert into notes_new (id, user_id, body, created_at) select id, user_id, body, created_at from notes;',
        'drop table notes;',
        'alter table notes_new rename to notes;',
        'pragma foreign_keys = on;',
      ].join('\n')

      it('rebuilds a table that another one references when the migration turns foreign keys off', async () => {
        const root = appWith({ ...NOTES })
        const db = connectionTo(await database(root))
        await db.sql`pragma foreign_keys = on`
        await migrate(db, join(root, 'db/migrations'), root)
        await db.sql`insert into notes (id, user_id, body, created_at) values (1, 'u1', 'first', 0)`
        await db.sql`insert into drafts (note_id, user_id, body, saved_at) values (1, 'u1', 'draft', 'x')`
        writeFileSync(join(root, 'db/migrations/003_rebuild.sql'), REBUILD)
        expect(await migrate(db, join(root, 'db/migrations'), root)).toEqual(['003_rebuild.sql'])
        expect([...await db.sql`select id, pinned from notes`]).toEqual([{ id: 1, pinned: 0 }])
        expect([...await db.sql`select note_id from drafts`]).toEqual([{ note_id: 1 }])
        expect([...await db.sql`pragma foreign_keys`]).toEqual([{ foreign_keys: 1 }])
        await expect(db.sql`insert into drafts (note_id, user_id, body, saved_at) values (99, 'u1', 'orphan', 'x')`).rejects.toThrow('FOREIGN KEY constraint failed')
      })

      it('fails a rebuild that leaves a broken reference, keeps nothing of it, and turns foreign keys back on', async () => {
        const root = appWith({ ...NOTES })
        const db = connectionTo(await database(root))
        await db.sql`pragma foreign_keys = on`
        await migrate(db, join(root, 'db/migrations'), root)
        await db.sql`insert into notes (id, user_id, body, created_at) values (1, 'u1', 'first', 0)`
        await db.sql`insert into drafts (note_id, user_id, body, saved_at) values (1, 'u1', 'draft', 'x')`
        writeFileSync(join(root, 'db/migrations/003_rebuild.sql'), REBUILD.replace('select id, user_id, body, created_at from notes', 'select id + 1, user_id, body, created_at from notes'))
        await expect(migrate(db, join(root, 'db/migrations'), root)).rejects.toThrow('prunelle: db/migrations/003_rebuild.sql failed, so nothing of it was applied: 1 row of drafts no longer reference a row of notes')
        expect([...await db.sql`select id from notes`]).toEqual([{ id: 1 }])
        expect([...await db.sql`select name from prunelle_migrations order by name`]).toEqual([{ name: '001_notes.sql' }, { name: '002_drafts.sql' }])
        expect([...await db.sql`pragma foreign_keys`]).toEqual([{ foreign_keys: 1 }])
      })

      it('keeps foreign keys on for a migration that names the pragma only in a comment', async () => {
        const root = appWith({ ...NOTES })
        const db = connectionTo(await database(root))
        await db.sql`pragma foreign_keys = on`
        await migrate(db, join(root, 'db/migrations'), root)
        writeFileSync(join(root, 'db/migrations/003_orphan.sql'), '-- no rebuild here, so no pragma foreign_keys = off\n/* pragma foreign_keys = off */\ninsert into drafts (note_id, user_id, body, saved_at) values (99, \'u1\', \'orphan\', \'x\');\n')
        await expect(migrate(db, join(root, 'db/migrations'), root)).rejects.toThrow('FOREIGN KEY constraint failed')
      })
    }

    it('refuses a migration edited after it was applied', async () => {
      const root = appWith(NOTES)
      const db = connectionTo(await database(root))
      await migrate(db, join(root, 'db/migrations'), root)
      writeFileSync(join(root, 'db/migrations/001_notes.sql'), NOTES['001_notes.sql'].replaceAll('\n', '\r\n'))
      expect(await migrate(db, join(root, 'db/migrations'), root)).toEqual([])
      writeFileSync(join(root, 'db/migrations/001_notes.sql'), 'create table notes (id integer primary key);')
      await expect(migrate(db, join(root, 'db/migrations'), root)).rejects.toThrow('prunelle: db/migrations/001_notes.sql changed after it was applied to this database: undo the edit, and write the change as a new migration.')
    })

    it('applies each migration once when two processes start at once', async () => {
      const root = appWith(NOTES)
      const spec = await database(root)
      // Two real processes: Bun's SQLite client waits for a lock on the thread, so two connections in one process would wait on each other.
      writeFileSync(join(root, 'migrate.ts'), [
        `import { migrate } from ${JSON.stringify(join(import.meta.dir, '../../plugin-db/src/migrations'))}`,
        'const spec = process.argv[2]!',
        'const postgres = spec.startsWith(\'postgres\')',
        'const sql = postgres ? new Bun.SQL(spec) : new Bun.SQL({ adapter: \'sqlite\', filename: spec })',
        'if (!postgres) await sql`pragma busy_timeout = 5000`',
        `console.log(JSON.stringify(await migrate({ sql, kind: postgres ? 'postgres' : 'sqlite' }, ${JSON.stringify(join(root, 'db/migrations'))}, ${JSON.stringify(root)})))`,
        'await sql.close()',
      ].join('\n'))
      const run = async (): Promise<string[]> => JSON.parse(await new Response(Bun.spawn(['bun', join(root, 'migrate.ts'), spec], { stdout: 'pipe', stderr: 'inherit' }).stdout).text()) as string[]
      const applied = await Promise.all([run(), run()])
      expect(applied.flat().sort()).toEqual(['001_notes.sql', '002_drafts.sql'])
    })

    it('deletes the rows past their retention, a time kept as milliseconds or as text', async () => {
      const root = appWith(NOTES)
      const db = connectionTo(await database(root))
      await migrate(db, join(root, 'db/migrations'), root)
      const now = Date.UTC(2026, 11, 2, 12)
      await db.sql`insert into notes (id, user_id, body, created_at) values (1, 'u1', 'old', ${now - 30 * DAY - 1}), (2, 'u1', 'kept', ${now - 30 * DAY})`
      await db.sql`insert into drafts (user_id, body, saved_at) values ('u1', 'old', '2026-12-01 11:59:59'), ('u1', 'kept', '2026-12-01T12:00:00.000Z')`
      expect(await purgeExpired(db, schema, now)).toBe(2)
      expect([...await db.sql`select body from notes`]).toEqual([{ body: 'kept' }])
      expect([...await db.sql`select body from drafts`]).toEqual([{ body: 'kept' }])
    })

    it('refuses to purge a retention column that holds epoch seconds, deleting nothing', async () => {
      const root = appWith(NOTES)
      const db = connectionTo(await database(root))
      await migrate(db, join(root, 'db/migrations'), root)
      const now = Date.UTC(2026, 11, 2, 12)
      await db.sql`insert into notes (id, user_id, body, created_at) values (1, 'u1', 'seconds', ${Math.floor(now / 1000)}), (2, 'u1', 'old', ${now - 31 * DAY})`
      await expect(purgeExpired(db, schema, now)).rejects.toThrow('prunelle: the db schema keeps the rows of notes by notes.created_at, which holds 1796212800, a number of seconds: store milliseconds or a date text, or fix the column in a migration.')
      expect([...await db.sql`select body from notes order by id`]).toEqual([{ body: 'seconds' }, { body: 'old' }])
    })

    it('still purges the other tables when one refuses, then reports it (#374)', async () => {
      const root = appWith(NOTES)
      const db = connectionTo(await database(root))
      await migrate(db, join(root, 'db/migrations'), root)
      const now = Date.UTC(2026, 11, 2, 12)
      await db.sql`insert into notes (id, user_id, body, created_at) values (1, 'u1', 'seconds', ${Math.floor(now / 1000)})`
      await db.sql`insert into drafts (user_id, body, saved_at) values ('u1', 'old', '2026-12-01 11:59:59'), ('u1', 'kept', '2026-12-01T12:00:00.000Z')`
      await expect(purgeExpired(db, schema, now)).rejects.toThrow('notes.created_at, which holds 1796212800')
      expect([...await db.sql`select body from notes`]).toEqual([{ body: 'seconds' }])
      expect([...await db.sql`select body from drafts`]).toEqual([{ body: 'kept' }])
    })
  })
}

describe('retention delete cannot take a row written after the seconds check (#374)', () => {
  it('keeps an epoch-seconds row that lands right before the delete', async () => {
    const root = appWith(NOTES)
    const db = connectionTo(join(root, 'app.db'))
    await migrate(db, join(root, 'db/migrations'), root)
    const now = Date.UTC(2026, 11, 2, 12)
    await db.sql`insert into notes (id, user_id, body, created_at) values (1, 'u1', 'old', ${now - 31 * DAY})`
    let injected = false
    const racing = new Proxy(db.sql, {
      apply(target, thisArg, args: unknown[]) {
        const first = args[0] as readonly string[]
        if (injected || !Array.isArray(first) || !first.join('').includes('delete from'))
          return Reflect.apply(target, thisArg, args)
        injected = true
        // Whatever the code checked before its delete, a row lands right ahead of it.
        return db.sql`insert into notes (id, user_id, body, created_at) values (2, 'u1', 'seconds', ${Math.floor(now / 1000)})`.then(() => Reflect.apply(target, thisArg, args) as unknown)
      },
    })
    await expect(purgeExpired({ sql: racing, kind: 'sqlite' }, schema, now)).rejects.toThrow('holds 1796212800')
    expect([...await db.sql`select body from notes order by id`]).toEqual([{ body: 'old' }, { body: 'seconds' }])
  })
})

describe('retention on a SQLite text column (#419)', () => {
  const now = Date.UTC(2026, 11, 2, 12)

  it('purges epoch milliseconds kept as text like any other time, and keeps a recent one', async () => {
    const root = appWith(NOTES)
    const db = connectionTo(join(root, 'app.db'))
    await migrate(db, join(root, 'db/migrations'), root)
    await db.sql`insert into drafts (user_id, body, saved_at) values ('u1', 'digits-old', '1000000000001'), ('u1', 'iso-old', '2020-01-01T00:00:00Z'), ('u1', 'digits-new', ${String(now)})`
    expect(await purgeExpired(db, schema, now)).toBe(2)
    expect([...await db.sql`select body from drafts`]).toEqual([{ body: 'digits-new' }])
  })

  it('refuses epoch seconds kept as text, deleting nothing', async () => {
    const root = appWith(NOTES)
    const db = connectionTo(join(root, 'app.db'))
    await migrate(db, join(root, 'db/migrations'), root)
    await db.sql`insert into drafts (user_id, body, saved_at) values ('u1', 'seconds', '1796212800'), ('u1', 'iso-old', '2020-01-01T00:00:00Z')`
    await expect(purgeExpired(db, schema, now)).rejects.toThrow('which holds 1796212800, a number of seconds')
    expect([...await db.sql`select body from drafts order by body`]).toEqual([{ body: 'iso-old' }, { body: 'seconds' }])
  })

  it('compares the schema\'s column names without case, as SQLite does', async () => {
    const root = appWith({ '001_notes.sql': 'create table Notes (UserId text not null, CreatedAt bigint not null);' })
    const db = createDb({ schema: defineSchema({ notes: { owner: 'userid', retention: { column: 'createdat', days: 1 } } }) })
    await using _app = await testApp({ root, plugins: [db] })
  })
})

it('waits on SQLite for a process applying a migration, then finds it applied', async () => {
  const root = appWith(NOTES)
  const file = join(root, 'app.db')
  const db = connectionTo(file)
  await db.sql`pragma journal_mode = wal`
  await db.sql`pragma busy_timeout = 5000`
  await migrationStatus(db, join(root, 'db/migrations'), root)
  // The other process applies 001 and holds its transaction open a while; it has to be a process, as Bun's SQLite client waits for a lock on the thread.
  writeFileSync(join(root, 'hold.ts'), [
    `import { readMigrations } from ${JSON.stringify(join(import.meta.dir, '../../plugin-db/src/migrations'))}`,
    `const sql = new Bun.SQL({ adapter: 'sqlite', filename: ${JSON.stringify(file)} })`,
    `const [first] = readMigrations(${JSON.stringify(join(root, 'db/migrations'))}, ${JSON.stringify(root)})`,
    'await sql.begin(\'immediate\', async (tx) => {',
    '  await tx.unsafe(first!.text)',
    '  await tx`insert into prunelle_migrations (name, checksum, applied_at) values (${first!.name}, ${first!.checksum}, 0)`',
    '  console.log(\'holding\')',
    '  await Bun.sleep(300)',
    '})',
  ].join('\n'))
  const holder = Bun.spawn(['bun', join(root, 'hold.ts')], { stdout: 'pipe', stderr: 'inherit' })
  const reader = holder.stdout.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('holding\n')
  expect(await migrate(db, join(root, 'db/migrations'), root)).toEqual(['002_drafts.sql'])
  expect(await holder.exited).toBe(0)
})

describe('createDb in the app', () => {
  it('queries the store prunelle.config.ts names, migrated at start, through db.sql in a route', async () => {
    const root = appWith(NOTES)
    writeFileSync(join(root, 'src/routes/count.ts'), 'import { db } from \'../db\'\nexport async function GET() { const [row] = await db.sql`select count(*) as n from notes`; return Response.json(row) }\n')
    const db = createDb({ schema })
    writeFileSync(join(root, 'src/db.ts'), 'export const db = globalThis.testDb\n')
    ;(globalThis as { testDb?: unknown }).testDb = db
    const closed = 'prunelle: db.sql ran while the app\'s server was not running, so no database is open: query it from an action, a route, load() or a job.'
    expect(() => db.sql`select 1`).toThrow(closed)
    // Inspecting it (console.log, a test's equality) reads symbols, and gets an answer rather than that throw.
    expect(Object.prototype.toString.call(db.sql)).toBe('[object Function]')
    const app = await testApp({ root, plugins: [db], store: 'data/app.db' })
    await db.sql`insert into notes (user_id, body, created_at) values ('u1', 'one', 0)`
    expect(await (await app.get('/count')).json()).toEqual({ n: 1 })
    const store = new Bun.SQL({ adapter: 'sqlite', filename: join(root, 'data/app.db') })
    opened.push(store)
    expect([...await store`select name from prunelle_migrations order by name`]).toEqual([{ name: '001_notes.sql' }, { name: '002_drafts.sql' }])
    await app[Symbol.asyncDispose]()
    expect(() => db.sql`select 1`).toThrow(closed)
  })

  it('refuses to start when the schema names a column the migrations do not create', async () => {
    const root = appWith(NOTES)
    const typo = createDb({ schema: defineSchema({ notes: { owner: 'userid' } }) })
    await expect(testApp({ root, plugins: [typo] })).rejects.toThrow('prunelle: the db schema names notes.userid, which the migrations do not create: add it in a migration, or fix its name in the schema.')
    const kept = createDb({ schema: defineSchema({ notes: { retention: { column: 'createdat', days: 1 } } }) })
    await expect(testApp({ root, plugins: [kept] })).rejects.toThrow('prunelle: the db schema names notes.createdat, which the migrations do not create')
  })

  it('adds a user\'s rows to auth\'s export, and erases them with the account, leaving other users\' rows', async () => {
    const root = appWith({ ...NOTES, '003_visits.sql': 'create table visits (at bigint not null);' })
    const db = createDb({ schema: defineSchema({ ...schema, visits: { retention: { column: 'at', days: 1 } } }) })
    const auth = createAuth({ store: memoryAuthStore(), secret: 'plugin-db-account-secret-32-bytes!!', requireEmailVerification: false, pruneIntervalMs: false })
    await using _app = await testApp({ root, plugins: [auth, db] })
    try {
      const ada = await auth.createUser({ email: 'ada@example.com', password: 'correct horse battery', emailVerified: true })
      await db.sql`insert into notes (id, user_id, body, created_at) values (1, ${ada.id}, 'mine', 5), (2, 'other', 'theirs', 6)`
      await db.sql`insert into drafts (note_id, user_id, body, saved_at) values (1, ${ada.id}, 'draft', 'x')`
      await expect(db.sql`insert into drafts (note_id, user_id, body, saved_at) values (99, ${ada.id}, 'draft', 'x')`).rejects.toThrow('FOREIGN KEY constraint failed')
      const dump = await auth.exportUser(ada.id)
      expect(dump?.data).toEqual({
        notes: [{ id: 1, user_id: ada.id, body: 'mine', created_at: 5 }],
        drafts: [{ note_id: 1, user_id: ada.id, body: 'draft', saved_at: 'x' }],
      })
      await auth.deleteUser(ada.id)
      expect([...await db.sql`select body from notes`]).toEqual([{ body: 'theirs' }])
      expect([...await db.sql`select body from drafts`]).toEqual([])
    }
    finally {
      auth.dispose()
    }
  })

  it('purges past retention on the jobs schedule at 03:00, in one process', async () => {
    const root = appWith(NOTES)
    const db = createDb({ schema })
    const jobs = createJobs()
    await using _app = await testApp({ root, plugins: [jobs, db] })
    await db.sql`insert into notes (user_id, body, created_at) values ('u1', 'old', 0)`
    expect(await jobs.runDueSchedules(Date.UTC(2026, 11, 2, 2, 59))).toBe(0)
    expect(await jobs.runDueSchedules(Date.UTC(2026, 11, 2, 3))).toBe(1)
    expect([...await db.sql`select body from notes`]).toEqual([])
  })

  it('without @prunellejs/jobs, runs a daily chore a minute after start, then every day, until shutdown', () => {
    const shutdowns: Array<() => void> = []
    const api = { inject: () => undefined, onShutdown: (fn: () => void) => shutdowns.push(fn) } as unknown as ServerPluginAPI
    let runs = 0
    jest.useFakeTimers()
    try {
      scheduleDaily(api, 'chore', '0 3 * * *', async () => runs++, 'failed')
      jest.advanceTimersByTime(59_999)
      expect(runs).toBe(0)
      jest.advanceTimersByTime(1)
      expect(runs).toBe(1)
      jest.advanceTimersByTime(DAY - 1)
      expect(runs).toBe(1)
      jest.advanceTimersByTime(1)
      expect(runs).toBe(2)
      shutdowns.forEach(fn => fn())
      jest.advanceTimersByTime(DAY)
      expect(runs).toBe(2)
    }
    finally {
      jest.useRealTimers()
    }
  })

  it('leaves the rows past their retention alone when prunelle check loads the plugin', async () => {
    const root = appWith(NOTES)
    const file = join(root, 'app.db')
    const seed = connectionTo(file)
    await migrate(seed, join(root, 'db/migrations'), root)
    await seed.sql`insert into notes (user_id, body, created_at) values ('u1', 'old', 0)`
    ;(globalThis as { checkedDb?: unknown }).checkedDb = createDb({ url: file, schema })
    writeFileSync(join(root, 'prunelle.config.ts'), 'export default { plugins: [(globalThis as any).checkedDb] }\n')
    await checkProject(root, { skipTypecheck: true })
    await Bun.sleep(50)
    expect([...await seed.sql`select body from notes`]).toEqual([{ body: 'old' }])
  })

  it('migrates and lists through `prunelle db`, on the store or the url', async () => {
    const root = appWith(NOTES)
    const log = spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      const run = createDb().commands!.db!
      await run(['status'], root, { store: 'data/app.db' })
      await run(['migrate'], root, { store: 'data/app.db' })
      await run(['migrate'], root, { store: 'data/app.db' })
      await run(['status'], root, { store: 'data/app.db' })
      expect(log.mock.calls.map(call => call[0] as string)).toEqual([
        'pending  001_notes.sql\npending  002_drafts.sql',
        'applied  001_notes.sql\napplied  002_drafts.sql',
        'Nothing to apply.',
        'applied  001_notes.sql\napplied  002_drafts.sql',
      ])
      await expect(run(['migrate'], root, { store: undefined })).rejects.toThrow('prunelle: the database is in memory, so each start migrates its own')
      await expect(createDb({ url: ':memory:' }).commands!.db!(['migrate'], root, { store: 'data/app.db' })).rejects.toThrow('prunelle: the database is in memory')
      await expect(run(['up'], root, { store: 'data/app.db' })).rejects.toThrow('prunelle: usage: prunelle db migrate')
      await expect(run(['migrate', 'now'], root, { store: 'data/app.db' })).rejects.toThrow('prunelle: usage: prunelle db migrate')
    }
    finally {
      log.mockRestore()
    }
  })

  it('refuses a production start on an in-memory database', async () => {
    expect(await createDb().requires!({ root: '/app', site: undefined, consentCategories: [] })).toEqual(['the database is in memory and lost on restart: set `store: \'data/app.db\'` in prunelle.config.ts, or `createDb({ url: \'data/app.db\' })`.'])
    expect(await createDb().requires!({ root: '/app', site: undefined, consentCategories: [], store: 'data/app.db' })).toEqual([])
    expect(await createDb({ url: 'data/app.db' }).requires!({ root: '/app', site: undefined, consentCategories: [] })).toEqual([])
    expect(await createDb({ url: ':memory:' }).requires!({ root: '/app', site: undefined, consentCategories: [], store: 'data/app.db' })).toHaveLength(1)
  })

  it('enables WAL on SQLite when sharing prunelle.config.ts store (#387)', async () => {
    const root = appWith(NOTES)
    const sharedDb = createDb({ schema })
    // With routeCache disabled, nothing else touches SHARED_STORE before @prunellejs/db queries it.
    await using _sharedApp = await testApp({ root, plugins: [sharedDb], store: 'data/app.db', routeCache: false })
    expect([...await sharedDb.sql`pragma journal_mode`]).toEqual([{ journal_mode: 'wal' }])

    const memDb = createDb({ schema })
    await using _memApp = await testApp({ root: appWith(NOTES), plugins: [memDb] })
    expect([...await memDb.sql`pragma journal_mode`]).toEqual([{ journal_mode: 'memory' }])
  })

  it('applies SQLite pragmas (WAL, foreign_keys, busy_timeout) in prunelle db migrate (#387)', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      // foreign_keys + WAL
      const rootFk = appWith({
        ...NOTES,
        '003_orphan.sql': 'insert into drafts (note_id, user_id, body, saved_at) values (99, \'u1\', \'orphan\', \'x\');',
      })
      const runFk = createDb().commands!.db!
      await expect(runFk(['migrate'], rootFk, { store: 'data/app.db' })).rejects.toThrow('FOREIGN KEY constraint failed')
      const fkConn = connectionTo(join(rootFk, 'data/app.db'))
      expect([...await fkConn.sql`pragma journal_mode`]).toEqual([{ journal_mode: 'wal' }])

      // busy_timeout against a live writer holding a transaction
      const rootBusy = appWith(NOTES)
      const busyFile = join(rootBusy, 'data/app.db')
      mkdirSync(join(rootBusy, 'data'), { recursive: true })
      const seed = connectionTo(busyFile)
      await seed.sql`pragma journal_mode = wal`
      writeFileSync(join(rootBusy, 'hold-cli.ts'), [
        `const sql = new Bun.SQL({ adapter: 'sqlite', filename: ${JSON.stringify(busyFile)} })`,
        'await sql.begin(\'immediate\', async (tx) => {',
        '  await tx`create table if not exists lock_probe (id integer)`',
        '  console.log(\'holding\')',
        '  await Bun.sleep(250)',
        '})',
        'await sql.close()',
      ].join('\n'))
      const holder = Bun.spawn(['bun', join(rootBusy, 'hold-cli.ts')], { stdout: 'pipe', stderr: 'inherit' })
      const reader = holder.stdout.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('holding\n')
      await createDb().commands!.db!(['migrate'], rootBusy, { store: 'data/app.db' })
      expect(await holder.exited).toBe(0)
      expect([...await seed.sql`select name from prunelle_migrations order by name`]).toEqual([
        { name: '001_notes.sql' },
        { name: '002_drafts.sql' },
      ])
    }
    finally {
      log.mockRestore()
    }
  })

  it('registers a /_pru/health check that reports healthy and detects a dead database (#387)', async () => {
    const root = appWith(NOTES)
    const db = createDb({ schema })
    await using app = await testApp({ root, plugins: [db], store: 'data/app.db' })
    const okRes = await app.get('/_pru/health')
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ ok: true, checks: { '@prunellejs/db': { ok: true } } })

    const errSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const deadRoot = appWith(NOTES)
      const deadDb = createDb({ url: join(deadRoot, 'dead.db'), schema })
      await using deadApp = await testApp({ root: deadRoot, plugins: [deadDb] })
      await deadDb.sql.close()
      const badRes = await deadApp.get('/_pru/health')
      expect(badRes.status).toBe(503)
      const body = await badRes.json() as { ok: boolean, checks: Record<string, { ok: boolean, error?: string }> }
      expect(body.ok).toBe(false)
      expect(body.checks['@prunellejs/db']?.ok).toBe(false)
    }
    finally {
      errSpy.mockRestore()
    }
  })

  it('composes USER_DATA_SERVICE with peer plugins via registerUserDataService (#387)', async () => {
    const root = appWith(NOTES)
    const erased: string[] = []
    const peer = definePlugin({
      name: 'peer-files',
      enforce: 'pre',
      server(api) {
        registerUserDataService(api, {
          async exportUser(userId) {
            return { uploads: [`${userId}/avatar.png`] }
          },
          async deleteUser(userId) {
            erased.push(userId)
          },
        })
      },
    })
    const db = createDb({ schema })
    const auth = createAuth({ store: memoryAuthStore(), secret: 'plugin-db-compose-secret-32-bytes!!', requireEmailVerification: false, pruneIntervalMs: false })
    await using _app = await testApp({ root, plugins: [auth, peer, db] })
    try {
      const ada = await auth.createUser({ email: 'ada@example.com', password: 'correct horse battery', emailVerified: true })
      await db.sql`insert into notes (id, user_id, body, created_at) values (1, ${ada.id}, 'mine', 5)`
      const dump = await auth.exportUser(ada.id)
      expect(dump?.data).toEqual({
        uploads: [`${ada.id}/avatar.png`],
        notes: [{ id: 1, user_id: ada.id, body: 'mine', created_at: 5 }],
        drafts: [],
      })
      await auth.deleteUser(ada.id)
      expect(erased).toEqual([ada.id])
      expect([...await db.sql`select body from notes`]).toEqual([])
    }
    finally {
      auth.dispose()
    }

    // Verify db.server uses registerUserDataService (not raw api.provide) even against a plain single-slot service map.
    const services = new Map<string, unknown>()
    const shutdowns: Array<() => void | Promise<void>> = []
    const plainApi = {
      root: appWith(NOTES),
      provide(key: { name: string }, value: unknown) { services.set(key.name, value) },
      inject(key: { name: string }) { return services.get(key.name) },
      healthCheck() {},
      onShutdown(fn: () => void | Promise<void>) { shutdowns.push(fn) },
    } as unknown as ServerPluginAPI
    const plainDeleted: string[] = []
    plainApi.provide(USER_DATA_SERVICE, {
      async exportUser(userId) { return { peer: [userId] } },
      async deleteUser(userId) { plainDeleted.push(userId) },
    })
    const standalone = createDb({ schema })
    await standalone.server!(plainApi)
    try {
      const merged = plainApi.inject(USER_DATA_SERVICE)!
      expect(await merged.exportUser('u1')).toEqual({ peer: ['u1'], notes: [], drafts: [] })
      await merged.deleteUser('u1')
      expect(plainDeleted).toEqual(['u1'])
    }
    finally {
      for (const fn of shutdowns)
        await fn()
    }
  })
})

describe('a compiled binary (#370)', () => {
  /** An app on NOTES whose prunelle.config.ts registers the db plugin on `sql/migrations`. */
  function configuredApp(): string {
    const root = appWith(NOTES)
    linkWorkspacePackages(root)
    renameSync(join(root, 'db'), join(root, 'sql'))
    writeFileSync(join(root, 'prunelle.config.ts'), `import { createDb } from '@prunellejs/db'\nimport { defineConfig } from 'prunelle/config'\nexport default defineConfig({ lang: 'en', compliance: { legalNotice: false }, store: 'data/app.db', plugins: [createDb({ migrations: 'sql/migrations' })] })\n`)
    return root
  }

  it('reads the folder on disk when it is there, so a migration added after the build applies at the next start', async () => {
    const root = configuredApp()
    await build({ root })
    writeFileSync(join(root, 'sql/migrations/003_tags.sql'), 'create table tags (name text primary key);')
    const server = await createServer({ root })
    try {
      const store = new Bun.SQL({ adapter: 'sqlite', filename: join(root, 'data/app.db') })
      opened.push(store)
      expect([...await store`select name from prunelle_migrations order by name`]).toEqual([{ name: '001_notes.sql' }, { name: '002_drafts.sql' }, { name: '003_tags.sql' }])
    }
    finally {
      await server.dispose?.()
    }
  })

  it('applies the migrations it carries, started from a folder holding none', async () => {
    const root = configuredApp()
    const elsewhere = mkdtempSync(join(tmpdir(), 'prunelle-db-bin-'))
    dirs.push(elsewhere)
    await build({ root, compile: join(elsewhere, 'server') })
    rmSync(join(root, 'sql'), { recursive: true })

    const proc = Bun.spawn([join(elsewhere, 'server')], { cwd: elsewhere, env: { ...process.env, PORT: '0' }, stdout: 'pipe', stderr: 'pipe' })
    try {
      let out = ''
      for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
        out += chunk
        if (out.includes('listening on'))
          break
      }
      if (!out.includes('listening on'))
        throw new Error(`the binary exited: ${await new Response(proc.stderr).text()}`)
      const store = new Bun.SQL({ adapter: 'sqlite', filename: join(elsewhere, 'data/app.db') })
      opened.push(store)
      expect([...await store`select name from prunelle_migrations order by name`]).toEqual([{ name: '001_notes.sql' }, { name: '002_drafts.sql' }])
    }
    finally {
      proc.kill()
      await proc.exited
    }
  }, 60_000)
})

describe('the db schema', () => {
  it('refuses personal columns without a purpose, a name SQL cannot hold, and a retention of no days', () => {
    expect(() => defineSchema({ notes: { personal: { body: 'le texte' } } })).toThrow('prunelle: the db schema marks personal columns of notes without their `purpose`')
    expect(() => defineSchema({ notes: { personal: { body: 'le texte' }, purpose: ' ' } })).toThrow('without their `purpose`')
    expect(() => defineSchema({ 'notes; drop': {} })).toThrow('prunelle: the db schema names the table "notes; drop", which is not a plain SQL name')
    expect(() => defineSchema({ notes: { owner: 'user id' } })).toThrow('the owner column of notes "user id"')
    expect(() => defineSchema({ notes: { personal: { '1body': 'x' }, purpose: 'p' } })).toThrow('a personal column of notes "1body"')
    expect(() => defineSchema({ notes: { retention: { column: 'at', days: 0 } } })).toThrow('prunelle: the db schema keeps the rows of notes for 0 days: give `retention.days` a number above 0.')
    expect(() => defineSchema({ notes: { retention: { column: 'at-x', days: 1 } } })).toThrow('the retention column of notes "at-x"')
  })

  it('declares one processing per table holding personal columns, for the record', () => {
    expect(schemaProcessing(defineSchema({
      ...schema,
      contacts: { personal: { email: 'adresse e-mail', message: 'le message' }, purpose: 'Répondre aux messages.', name: 'Contact', people: 'les personnes qui écrivent', legalBasis: 'Intérêt légitime (RGPD art. 6.1.f).' },
      settings: { owner: 'user_id' },
    }))).toEqual([
      { name: 'notes', purpose: 'Garder les notes que vous écrivez.', people: 'les personnes qui ont un compte', data: ['le texte des notes'], legalBasis: undefined, retention: '30\u00A0jours, puis effacées automatiquement, ou avec le compte s\'il est supprimé avant.' },
      { name: 'drafts', purpose: 'Garder un brouillon.', people: 'les personnes qui ont un compte', data: ['le brouillon en cours'], legalBasis: undefined, retention: '1\u00A0jour, puis effacées automatiquement, ou avec le compte s\'il est supprimé avant.' },
      { name: 'Contact', purpose: 'Répondre aux messages.', people: 'les personnes qui écrivent', data: ['adresse e-mail', 'le message'], legalBasis: 'Intérêt légitime (RGPD art. 6.1.f).', retention: undefined },
    ])
    expect(schemaProcessing(defineSchema({ notes: { owner: 'user_id', personal: { body: 'le texte' }, purpose: 'p' } }))[0]!.retention).toBe('Jusqu\'à la suppression du compte.')
  })

  it('leaves whose data it is to the publisher when no owner tells', () => {
    const { register } = draftPrivacyNotice({ root: appWith(), write: false, processing: schemaProcessing(defineSchema({ contacts: { personal: { email: 'adresse e-mail' }, purpose: 'Répondre.' } })) })
    expect(register.content).toContain('Personnes concernées : [à compléter : personnes concernées]')
  })

  it('warns in prunelle check about personal rows nothing exports, erases or purges', () => {
    expect(schemaWarnings(defineSchema({
      contacts: { personal: { email: 'adresse e-mail', message: 'le message' }, purpose: 'Répondre.' },
      notes: { personal: { body: 'x' }, purpose: 'p', owner: 'user_id' },
      logs: { personal: { ip: 'adresse IP' }, purpose: 'p', retention: { column: 'at', days: 7 } },
    }))).toEqual(['[db/unowned-personal] contacts holds personal data (email, message) but names no `owner` and no `retention`, so its rows are never exported, erased or purged: give it the column tying a row to its user, or how many days to keep it.'])
  })
})
