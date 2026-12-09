// The Postgres rows of the AuthStore contract tests, present only when PRUNELLE_TEST_POSTGRES_URL names a disposable database.

import type { AuthStore } from '../../../plugin-auth/src/index'
import { postgresAuthStore } from '../../../plugin-auth/src/postgres'

/** The tests drop the production table names of auth and jobs, so a database whose name lacks "test" is refused. */
export function disposableDatabaseUrl(url: string): string {
  if (url !== '' && !new URL(url).pathname.slice(1).includes('test'))
    throw new Error(`PRUNELLE_TEST_POSTGRES_URL names a database without "test" in its name: the tests drop prunelle_auth_* and prunelle_jobs tables there, so point it at a disposable database (postgres://.../prunelle_test).`)
  return url
}

export const postgresUrl = disposableDatabaseUrl(process.env.PRUNELLE_TEST_POSTGRES_URL ?? '')

export const AUTH_TABLES = ['org_invites', 'org_members', 'orgs', 'passkeys', 'recovery_codes', 'totp', 'events', 'bans', 'activity', 'tokens', 'oauth', 'sessions', 'users'].map(name => `prunelle_auth_${name}`)

/** Derives a worker-scoped disposable database URL from `baseUrl` so parallel test processes never share tables. */
export function isolatedDatabaseUrl(baseUrl: string, suffix: string): string {
  if (baseUrl === '')
    return ''
  const parsed = new URL(baseUrl)
  const baseName = parsed.pathname.slice(1)
  const clean = suffix.toLowerCase().replace(/[^a-z0-9_]/g, '_')
  parsed.pathname = `/${baseName}_${clean}`
  return parsed.toString()
}

let activeDb: { name: string, url: string, ready: Promise<void> } | undefined
let dbSeq = 0

function clearActiveDb(name: string): void {
  if (activeDb?.name === name)
    activeDb = undefined
}

function currentIsolatedDb(): { name: string, url: string, ready: Promise<void> } {
  if (activeDb !== undefined)
    return activeDb
  const url = isolatedDatabaseUrl(postgresUrl, `p${process.pid}_${++dbSeq}`)
  const name = new URL(url).pathname.slice(1)
  const ready = (async () => {
    const admin = new Bun.SQL(postgresUrl)
    try {
      await admin.unsafe(`create database ${name}`)
    }
    catch (error) {
      clearActiveDb(name)
      throw error
    }
    finally {
      await admin.close()
    }
  })()
  activeDb = { name, url, ready }
  return activeDb
}

/** Creates (once per worker until dropped) and returns an isolated Postgres database URL for the current test file. */
export async function ensureIsolatedPostgresUrl(): Promise<string> {
  if (postgresUrl === '')
    return ''
  const db = currentIsolatedDb()
  await db.ready
  return db.url
}

/** Drops the worker's isolated Postgres database, if one was created. Safe to register in `afterAll`. */
export async function dropIsolatedPostgres(): Promise<void> {
  const db = activeDb
  if (db === undefined)
    return
  activeDb = undefined
  await db.ready
  const admin = new Bun.SQL(postgresUrl)
  try {
    await admin.unsafe(`drop database if exists ${db.name} with (force)`)
  }
  finally {
    await admin.close()
  }
}

/** A store on an isolated database emptied first; the store opens and closes its own client. */
export function freshPostgresAuthStore(): AuthStore {
  const db = currentIsolatedDb()
  const emptied = db.ready.then(async () => {
    const clean = new Bun.SQL(db.url)
    try {
      await clean.unsafe(`drop table if exists ${AUTH_TABLES.join(', ')} cascade`)
    }
    finally {
      await clean.close()
    }
  })
  const store = postgresAuthStore(db.url)
  return new Proxy(store, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key)
      if (typeof value !== 'function')
        return value
      return async (...args: unknown[]) => {
        await emptied
        return (value as (...a: unknown[]) => unknown).apply(target, args)
      }
    },
  })
}

/** `['postgresAuthStore', make]` for a `for (const [label, makeStore] of [...])` list, or nothing without a database. */
export function postgresAuthStores(): ReadonlyArray<readonly ['postgresAuthStore', () => AuthStore]> {
  return postgresUrl === '' ? [] : [['postgresAuthStore', freshPostgresAuthStore]]
}
