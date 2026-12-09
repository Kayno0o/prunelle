// Applies the `.sql` files of the migrations folder in name order, each once, in a transaction of its own, and records them in `prunelle_migrations`.

import type { SQL } from 'bun'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { embeddedMigrations } from './embedded'

export interface Connection {
  readonly sql: SQL
  readonly kind: 'sqlite' | 'postgres'
}

export interface Migration {
  readonly name: string
  readonly text: string
  readonly checksum: string
}

export interface MigrationStatus {
  readonly applied: readonly string[]
  readonly pending: readonly Migration[]
}

const TABLE = 'create table if not exists prunelle_migrations (name text primary key, checksum text not null, applied_at bigint not null)'

/** The folder's migrations, or the ones a `--compile` binary carries for it when the folder is not beside the binary. */
export function readMigrations(dir: string, root: string): readonly Migration[] {
  if (!existsSync(dir))
    return embeddedMigrations[relative(root, dir)] ?? []
  return readdirSync(dir).filter(name => name.endsWith('.sql')).sort().map((name) => {
    // A checkout that turns line endings into CRLF does not count as an edit.
    const text = readFileSync(join(dir, name), 'utf8').replaceAll('\r\n', '\n')
    return { name, text, checksum: new Bun.CryptoHasher('sha256').update(text).digest('hex') }
  })
}

async function appliedChecksums(sql: SQL): Promise<Map<string, string>> {
  const rows: { name: string, checksum: string }[] = await sql`select name, checksum from prunelle_migrations`
  return new Map(rows.map(row => [row.name, row.checksum]))
}

function pendingOf(migrations: readonly Migration[], applied: ReadonlyMap<string, string>, dir: string, root: string): Migration[] {
  for (const migration of migrations) {
    const checksum = applied.get(migration.name)
    if (checksum !== undefined && checksum !== migration.checksum)
      throw new Error(`prunelle: ${relative(root, join(dir, migration.name))} changed after it was applied to this database: undo the edit, and write the change as a new migration.`)
  }
  return migrations.filter(migration => !applied.has(migration.name))
}

const LOCK = 'select pg_advisory_xact_lock(hashtext(\'prunelle_migrations\'))'

export async function migrationStatus({ sql, kind }: Connection, dir: string, root: string): Promise<MigrationStatus> {
  // Two Postgres processes creating the table at once collide in its catalog: the lock lets one create it while the other waits.
  if (kind === 'postgres') {
    await sql.begin(async (tx) => {
      await tx.unsafe(LOCK)
      await tx.unsafe(TABLE)
    })
  }
  else {
    await sql.unsafe(TABLE)
  }
  const migrations = readMigrations(dir, root)
  const applied = await appliedChecksums(sql)
  return { applied: migrations.filter(m => applied.has(m.name)).map(m => m.name), pending: pendingOf(migrations, applied, dir, root) }
}

/** Applies the pending migrations and returns their names; a process starting beside this one waits for it, then finds them applied. */
export async function migrate(connection: Connection, dir: string, root: string): Promise<string[]> {
  const { sql, kind } = connection
  const { pending } = await migrationStatus(connection, dir, root)
  const applied: string[] = []
  for (const migration of pending) {
    const rebuild = kind === 'sqlite' && FOREIGN_KEYS_OFF_RE.test(migration.text.replace(SQL_COMMENT_RE, ' '))
    // SQLite takes the write lock at BEGIN IMMEDIATE, Postgres an advisory lock: both before reading what another process applied meanwhile.
    const run = async (tx: SQL): Promise<void> => {
      if (kind === 'postgres')
        await tx.unsafe(LOCK)
      if (pendingOf([migration], await appliedChecksums(tx), dir, root).length === 0)
        return
      try {
        await tx.unsafe(migration.text)
        if (rebuild)
          await assertNoBrokenReferences(tx)
      }
      catch (error) {
        throw new Error(`prunelle: ${relative(root, join(dir, migration.name))} failed, so nothing of it was applied: ${(error as Error).message}`, { cause: error })
      }
      await tx`insert into prunelle_migrations (name, checksum, applied_at) values (${migration.name}, ${migration.checksum}, ${Date.now()})`
      applied.push(migration.name)
    }
    if (rebuild)
      await withForeignKeysOff(sql, async () => sql.begin('immediate', run))
    else
      await (kind === 'sqlite' ? sql.begin('immediate', run) : sql.begin(run))
  }
  return applied
}

// `pragma foreign_keys = off` does nothing inside a transaction, so a table rebuild has to start with the keys already off.
const FOREIGN_KEYS_OFF_RE = /\bpragma\s+foreign_keys\s*=\s*(?:off|0|false|no)\b/i
// A pragma named in a `--` or `/* */` comment turns nothing off.
const SQL_COMMENT_RE = /--[^\n]*|\/\*[\s\S]*?\*\//g

async function withForeignKeysOff(sql: SQL, run: () => Promise<unknown>): Promise<void> {
  const [before] = await sql`pragma foreign_keys` as { foreign_keys: number }[]
  await sql`pragma foreign_keys = off`
  try {
    await run()
  }
  finally {
    if (before?.foreign_keys === 1)
      await sql`pragma foreign_keys = on`
  }
}

async function assertNoBrokenReferences(tx: SQL): Promise<void> {
  const broken: { table: string, parent: string }[] = await tx`pragma foreign_key_check`
  if (broken.length > 0)
    throw new Error(`${broken.length} row${broken.length === 1 ? '' : 's'} of ${[...new Set(broken.map(row => row.table))].join(', ')} no longer reference a row of ${[...new Set(broken.map(row => row.parent))].join(', ')} (PRAGMA foreign_key_check): keep the referenced rows, or fix the referencing ones in the same migration.`)
}
