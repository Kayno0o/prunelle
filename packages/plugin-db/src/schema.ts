// What SQL cannot say about the app's tables: which columns are personal and why, whose rows they are, and how long they are kept.

import type { ProcessingDeclaration } from 'prunelle/config'

declare module 'prunelle/config' {
  interface PrunellePluginRules {
    'db/unowned-personal': true
  }
}

export interface TableDeclaration {
  /** The column holding the id of the user a row belongs to: `@prunellejs/auth` exports and erases the user's rows by it. */
  owner?: string | undefined
  /** The columns holding personal data, each with what it holds, in French as the record of processing is: `{ body: 'le texte des notes' }`. */
  personal?: Readonly<Record<string, string>> | undefined
  /** What the personal data is for (la finalité), in French; required with `personal`. */
  purpose?: string | undefined
  /** The name of the processing in the record (default: the table's name). */
  name?: string | undefined
  /** Whose data it is, such as `'les personnes inscrites'` (default, with `owner`: the people who have an account). */
  people?: string | undefined
  /** The RGPD art. 6 basis, such as `'Exécution du contrat (RGPD art. 6.1.b).'`. */
  legalBasis?: string | undefined
  /** Rows whose `column` is older than `days` are deleted every day. The column holds a time: milliseconds or a date text on SQLite, a timestamp or milliseconds on Postgres. */
  retention?: { readonly column: string, readonly days: number } | undefined
}

export type Schema = Readonly<Record<string, TableDeclaration>>

const IDENTIFIER = /^[a-z_]\w*$/i

function assertIdentifier(name: string, what: string): void {
  if (!IDENTIFIER.test(name))
    throw new Error(`prunelle: the db schema names ${what} "${name}", which is not a plain SQL name: use letters, digits and "_", not starting with a digit.`)
}

/** Checks the schema and returns it as it is; `@prunellejs/db` reads it through `createDb({ schema })`. */
export function defineSchema<const S extends Schema>(schema: S): S {
  for (const [table, declaration] of Object.entries(schema)) {
    assertIdentifier(table, 'the table')
    if (declaration.owner !== undefined)
      assertIdentifier(declaration.owner, `the owner column of ${table}`)
    for (const column of Object.keys(declaration.personal ?? {}))
      assertIdentifier(column, `a personal column of ${table}`)
    if (declaration.personal !== undefined && (declaration.purpose ?? '').trim() === '')
      throw new Error(`prunelle: the db schema marks personal columns of ${table} without their \`purpose\`: say in French what the data is for, such as purpose: 'Garder les notes que vous écrivez.'.`)
    const retention = declaration.retention
    if (retention !== undefined) {
      assertIdentifier(retention.column, `the retention column of ${table}`)
      if (!Number.isFinite(retention.days) || retention.days <= 0)
        throw new Error(`prunelle: the db schema keeps the rows of ${table} for ${retention.days} days: give \`retention.days\` a number above 0.`)
    }
  }
  return schema
}

/** The columns `@prunellejs/db` checks exist once the migrations ran, as `table.column`. */
export function declaredColumns(schema: Schema): [table: string, column: string][] {
  return Object.entries(schema).flatMap(([table, d]) => [
    ...d.owner === undefined ? [] : [[table, d.owner] as [string, string]],
    ...Object.keys(d.personal ?? {}).map(column => [table, column] as [string, string]),
    ...d.retention === undefined ? [] : [[table, d.retention.column] as [string, string]],
  ])
}

const days = (n: number): string => new Intl.NumberFormat('fr', { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(n)

function retentionText({ owner, retention }: TableDeclaration): string | undefined {
  const withAccount = owner === undefined ? '' : ', ou avec le compte s\'il est supprimé avant'
  if (retention !== undefined)
    return `${days(retention.days)}, puis effacées automatiquement${withAccount}.`
  return owner === undefined ? undefined : 'Jusqu\'à la suppression du compte.'
}

/** One processing per table holding personal columns, for `prunelle rgpd --draft`. */
export function schemaProcessing(schema: Schema): ProcessingDeclaration[] {
  return Object.entries(schema).filter(([, d]) => d.personal !== undefined).map(([table, d]) => ({
    name: d.name ?? table,
    purpose: d.purpose ?? '',
    people: d.people ?? (d.owner === undefined ? undefined : 'les personnes qui ont un compte'),
    data: Object.values(d.personal ?? {}),
    legalBasis: d.legalBasis,
    retention: retentionText(d),
  }))
}

/** For `prunelle check`: personal rows nothing ever exports, erases or purges. */
export function schemaWarnings(schema: Schema): string[] {
  return Object.entries(schema)
    .filter(([, d]) => d.personal !== undefined && d.owner === undefined && d.retention === undefined)
    .map(([table, d]) => `[db/unowned-personal] ${table} holds personal data (${Object.keys(d.personal ?? {}).join(', ')}) but names no \`owner\` and no \`retention\`, so its rows are never exported, erased or purged: give it the column tying a row to its user, or how many days to keep it.`)
}
