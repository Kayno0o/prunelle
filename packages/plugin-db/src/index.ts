// @prunellejs/db: SQL through Bun.SQL on SQLite or Postgres, plain `.sql` migrations, and the personal columns `db/schema.ts` marks exported, erased and purged.

import type { BunPlugin, SQL } from 'bun'
import type { PrunellePlugin } from 'prunelle/config'
import type { SharedStore } from 'prunelle/server'
import type { Connection } from './migrations'
import type { Schema } from './schema'
import { mkdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { definePlugin, JOBS_SERVICE, USER_DATA_SERVICE } from 'prunelle/config'
import { parseStoreSpec, SHARED_STORE } from 'prunelle/server'
import { migrate, migrationStatus, readMigrations } from './migrations'
import { schemaProcessing, schemaWarnings } from './schema'
import { assertDeclaredColumns, purgeExpired, userDataService } from './user-data'

export { defineSchema } from './schema'
export type { Schema, TableDeclaration } from './schema'

export interface DbOptions {
  /** A SQLite file (`'data/app.db'`, resolved against the app root), a `postgres://` URL, or `':memory:'`. Default: the `store` of prunelle.config.ts, else an in-memory SQLite database. */
  url?: string | undefined
  /** The folder of `.sql` migrations, resolved against the app root (default `'db/migrations'`). */
  migrations?: string | undefined
  /** What `defineSchema()` declares: personal columns, owners and retention. */
  schema?: Schema | undefined
}

export interface Db extends PrunellePlugin {
  /** Bun's SQL client on the app's database, once the server runs: `await db.sql\`select * from notes where id = ${id}\``. */
  readonly sql: SQL
}

const DAY_MS = 86_400_000
const EMBEDDED_FILE = join(import.meta.dir, 'embedded.ts')

// A `--compile` binary runs away from the app's folder, so the server build writes the migrations into the module it reads them from: the binary bundles that build, or this module itself when it stayed external.
function embedMigrations(root: string, migrations: string): BunPlugin {
  return {
    name: '@prunellejs/db:migrations',
    setup(b) {
      b.onLoad({ filter: new RegExp(`^${RegExp.escape(EMBEDDED_FILE)}$`) }, () => {
        const dir = resolve(root, migrations)
        return { loader: 'ts', contents: `export const embeddedMigrations = ${JSON.stringify({ [relative(root, dir)]: readMigrations(dir, root) })}` }
      })
    },
  }
}
const MEMORY = ':memory:'

interface Opened extends Connection {
  /** Closes the connection when this plugin opened it, not the store's. */
  readonly close: () => Promise<void>
}

function open(url: string | undefined, root: string, shared: SharedStore | undefined): Opened {
  if (url === undefined && shared !== undefined)
    return { sql: shared.sql, kind: shared.kind, close: async () => undefined }
  const spec = url === MEMORY || url === undefined ? undefined : parseStoreSpec(url, root)
  if (spec?.kind === 'postgres') {
    const sql = new Bun.SQL(spec.url)
    return { sql, kind: 'postgres', close: async () => sql.close() }
  }
  if (spec !== undefined)
    mkdirSync(dirname(spec.file), { recursive: true })
  const sql = new Bun.SQL({ adapter: 'sqlite', filename: spec?.file ?? MEMORY })
  return { sql, kind: 'sqlite', close: async () => sql.close() }
}

async function prepareSqlite({ sql, kind }: Connection, file: boolean): Promise<void> {
  if (kind !== 'sqlite')
    return
  await sql`pragma busy_timeout = 5000`
  // Off by default in SQLite: a `references` in a migration then holds as it does on Postgres.
  await sql`pragma foreign_keys = on`
  if (file)
    await sql`pragma journal_mode = wal`
}

// `db.sql` is reached at module level, long before the server opens the database: each use goes to the connection open now.
function sqlOf(current: () => Connection | undefined): SQL {
  const connection = (): SQL => {
    const opened = current()
    if (opened === undefined)
      throw new Error('prunelle: db.sql ran while the app\'s server was not running, so no database is open: query it from an action, a route, load() or a job.')
    return opened.sql
  }
  return new Proxy(() => undefined, {
    apply: (_, __, args: unknown[]) => Reflect.apply(connection() as unknown as (...a: unknown[]) => unknown, undefined, args),
    get: (_, key) => {
      // An inspection (console.log, a test's equality) reads symbols: it gets nothing rather than a throw.
      if (typeof key === 'symbol' && current() === undefined)
        return undefined
      const sql = connection()
      const value: unknown = Reflect.get(sql, key)
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(sql) : value
    },
  }) as unknown as SQL
}

function runCommand(options: DbOptions, migrations: string): (args: string[], root: string, app: { store: string | undefined }) => Promise<void> {
  return async ([action, ...rest], root, app) => {
    if ((action !== 'migrate' && action !== 'status') || rest.length > 0)
      throw new Error('prunelle: usage: prunelle db migrate (applies the pending migrations) or prunelle db status (lists them).')
    const url = options.url ?? app.store
    if (url === undefined || url === MEMORY)
      throw new Error('prunelle: the database is in memory, so each start migrates its own: set `store: \'data/app.db\'` in prunelle.config.ts, or `createDb({ url })`.')
    const connection = open(url, root, undefined)
    const dir = resolve(root, migrations)
    try {
      if (action === 'migrate') {
        const applied = await migrate(connection, dir, root)
        console.log(applied.length === 0 ? 'Nothing to apply.' : applied.map(name => `applied  ${name}`).join('\n'))
        return
      }
      const status = await migrationStatus(connection, dir, root)
      console.log([...status.applied.map(name => `applied  ${name}`), ...status.pending.map(m => `pending  ${m.name}`)].join('\n') || 'No migrations.')
    }
    finally {
      await connection.close()
    }
  }
}

/** The plugin (register it in prunelle.config.ts) and the handle routes query through `db.sql`. */
export function createDb(options: DbOptions = {}): Db {
  const schema = options.schema ?? {}
  const migrations = options.migrations ?? 'db/migrations'
  let current: Opened | undefined

  const plugin = definePlugin({
    name: '@prunellejs/db',
    enforce: 'pre',
    after: ['@prunellejs/jobs'],
    processing: schemaProcessing(schema),
    watchPaths: [migrations],
    bunPlugins: ({ root, target }) => target === 'client' ? [] : [embedMigrations(root, migrations)],
    commands: { db: runCommand(options, migrations) },
    requires: ctx => (options.url ?? ctx.store) === undefined || options.url === MEMORY
      ? ['the database is in memory and lost on restart: set `store: \'data/app.db\'` in prunelle.config.ts, or `createDb({ url: \'data/app.db\' })`.']
      : [],
    check(ctx) {
      for (const warning of schemaWarnings(schema))
        ctx.warn(warning)
    },
    async server(api) {
      const connection = open(options.url, api.root, api.inject(SHARED_STORE))
      await prepareSqlite(connection, options.url !== undefined && options.url !== MEMORY)
      await migrate(connection, resolve(api.root, migrations), api.root)
      await assertDeclaredColumns(connection, schema)
      current = connection
      api.provide(USER_DATA_SERVICE, userDataService(connection, schema))

      let timer: ReturnType<typeof setInterval> | undefined
      if (Object.values(schema).some(d => d.retention !== undefined)) {
        const purge = (): Promise<number> => purgeExpired(connection, schema)
        const jobs = api.inject(JOBS_SERVICE)
        if (jobs?.schedule !== undefined) {
          jobs.schedule('prunelle-db-retention', '0 3 * * *', async () => {
            await purge()
          })
        }
        else {
          // Without @prunellejs/jobs each process purges on its own: at start, then every day.
          const purgeLogged = (): void => void purge().catch((error: unknown) => console.error('prunelle: @prunellejs/db could not delete the rows past their retention; it tries again tomorrow.', error))
          purgeLogged()
          timer = setInterval(purgeLogged, DAY_MS)
          timer.unref()
        }
      }

      api.onShutdown(async () => {
        clearInterval(timer)
        if (current === connection)
          current = undefined
        await connection.close()
      })
    },
  })

  return Object.assign(plugin, { sql: sqlOf(() => current) })
}
