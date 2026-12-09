// A user's rows exported and erased by the schema's `owner` columns, and rows past their `retention` deleted.

import type { SQL } from 'bun'
import type { UserDataService } from 'prunelle/config'
import type { Connection } from './migrations'
import type { Schema } from './schema'
import { declaredColumns } from './schema'

const DAY_MS = 86_400_000
const NUMERIC_TYPES = new Set(['bigint', 'integer', 'smallint', 'numeric', 'double precision', 'real'])

const TEXT_TYPES = new Set(['text', 'character varying', 'character'])

function owned(schema: Schema): [table: string, owner: string][] {
  return Object.entries(schema).flatMap(([table, d]) => d.owner === undefined ? [] : [[table, d.owner] as [string, string]])
}

export function userDataService({ sql }: Connection, schema: Schema): UserDataService {
  return {
    async exportUser(userId) {
      const data: Record<string, unknown> = {}
      for (const [table, owner] of owned(schema))
        data[table] = [...await sql`select * from ${sql(table)} where ${sql(owner)} = ${userId}`]
      return data
    },
    async deleteUser(userId) {
      // The tables are erased in the reverse of the schema's order, so a table pointing at an earlier one goes first.
      await sql.begin(async (tx) => {
        for (const [table, owner] of owned(schema).reverse())
          await tx`delete from ${tx(table)} where ${tx(owner)} = ${userId}`
      })
    },
  }
}

// Epoch milliseconds stay above this until 1973, so a smaller number in a retention column is seconds: compared with milliseconds, every such row would count as expired.
const MIN_EPOCH_MS = 1e11

function refuseSeconds(table: string, column: string, seconds: number | string | null | undefined): void {
  if (seconds !== null && seconds !== undefined)
    throw new Error(`prunelle: the db schema keeps the rows of ${table} by ${table}.${column}, which holds ${seconds}, a number of seconds: store milliseconds or a date text, or fix the column in a migration.`)
}

// Postgres compares a time column with a timestamp and a number column with milliseconds; SQLite holds either in any column, so it asks each row.
// The delete itself skips a table that holds seconds, so a row written after a separate check cannot be deleted as expired; the check after it only names the row.
async function olderThan(sql: SQL, kind: Connection['kind'], table: string, column: string, cutoff: number): Promise<number> {
  if (kind === 'sqlite') {
    // A text of digits only is a number kept as text: julianday() would read it as a Julian day.
    const numeric = sql`(typeof(${sql(column)}) in ('integer', 'real') or (typeof(${sql(column)}) = 'text' and ${sql(column)} <> '' and ${sql(column)} not glob '*[^0-9]*'))`
    const seconds = sql`${numeric} and cast(${sql(column)} as real) > 0 and cast(${sql(column)} as real) < ${MIN_EPOCH_MS}`
    const result = await sql`delete from ${sql(table)} where not exists (select 1 from ${sql(table)} where ${seconds}) and case when ${numeric} then cast(${sql(column)} as real) < ${cutoff} when typeof(${sql(column)}) = 'text' then julianday(${sql(column)}) < julianday(${new Date(cutoff).toISOString()}) else ${sql(column)} < ${cutoff} end`
    const [found] = await sql`select min(cast(${sql(column)} as real)) as seconds from ${sql(table)} where ${seconds}` as { seconds: number | null }[]
    refuseSeconds(table, column, found?.seconds)
    return result.count
  }
  const [type] = await sql`select data_type from information_schema.columns where table_schema = current_schema() and table_name = ${table} and column_name = ${column}` as { data_type: string }[]
  if (NUMERIC_TYPES.has(type?.data_type ?? '')) {
    const seconds = sql`${sql(column)} > 0 and ${sql(column)} < ${MIN_EPOCH_MS}`
    const result = await sql`delete from ${sql(table)} where not exists (select 1 from ${sql(table)} where ${seconds}) and ${sql(column)} < ${cutoff}`
    const [found] = await sql`select min(${sql(column)}) as seconds from ${sql(table)} where ${seconds}` as { seconds: number | string | null }[]
    refuseSeconds(table, column, found?.seconds)
    return result.count
  }
  if (TEXT_TYPES.has(type?.data_type ?? '')) {
    // A text of digits is epoch milliseconds, any other text an ISO date that sorts as text; comparing it with a timestamp would not run.
    const digits = sql`${sql(column)} ~ '^[0-9]+$'`
    // Postgres may evaluate the operands of `and` in any order, so the cast sits behind a `case` that only reaches it for digits.
    const asNumber = sql`case when ${digits} then ${sql(column)}::numeric end`
    const seconds = sql`${asNumber} > 0 and ${asNumber} < ${MIN_EPOCH_MS}`
    const result = await sql`delete from ${sql(table)} where not exists (select 1 from ${sql(table)} where ${seconds}) and case when ${digits} then ${sql(column)}::numeric < ${cutoff} else ${sql(column)} < ${new Date(cutoff).toISOString()} end`
    const [found] = await sql`select min(${asNumber}) as seconds from ${sql(table)} where ${seconds}` as { seconds: number | string | null }[]
    refuseSeconds(table, column, found?.seconds)
    return result.count
  }
  const result = await sql`delete from ${sql(table)} where ${sql(column)} < ${new Date(cutoff)}`
  return result.count
}

/** Deletes the rows past their table's retention and returns how many. A table that fails does not stop the others: its error is thrown once every table has run. */
export async function purgeExpired({ sql, kind }: Connection, schema: Schema, now = Date.now()): Promise<number> {
  let deleted = 0
  const failures: Error[] = []
  for (const [table, d] of Object.entries(schema)) {
    if (d.retention === undefined)
      continue
    try {
      deleted += await olderThan(sql, kind, table, d.retention.column, now - d.retention.days * DAY_MS)
    }
    catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }
  }
  if (failures.length === 1)
    throw failures[0]
  if (failures.length > 1)
    throw new AggregateError(failures, failures.map(failure => failure.message).join('\n'))
  return deleted
}

/** Throws on a column the schema names that the migrations did not create, naming it. */
export async function assertDeclaredColumns({ sql, kind }: Connection, schema: Schema): Promise<void> {
  const columns = new Map<string, Set<string>>()
  for (const [table, column] of declaredColumns(schema)) {
    let known = columns.get(table)
    if (known === undefined) {
      // Asked of the catalog: SQLite reads a double-quoted name that matches no column as a string, so a query would not fail.
      const rows: { name: string }[] = kind === 'sqlite'
        ? await sql`select name from pragma_table_info(${table})`
        : await sql`select column_name as name from information_schema.columns where table_schema = current_schema() and table_name = ${table}`
      // SQLite compares names without case; Postgres quotes them, so its names are exact.
      columns.set(table, known = new Set(rows.map(row => kind === 'sqlite' ? row.name.toLowerCase() : row.name)))
    }
    if (!known.has(kind === 'sqlite' ? column.toLowerCase() : column))
      throw new Error(`prunelle: the db schema names ${table}.${column}, which the migrations do not create: add it in a migration, or fix its name in the schema.`)
  }
}
