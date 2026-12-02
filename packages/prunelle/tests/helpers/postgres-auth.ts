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

export const AUTH_TABLES = ['org_invites', 'org_members', 'orgs', 'passkeys', 'recovery_codes', 'totp', 'activity', 'tokens', 'oauth', 'sessions', 'users'].map(name => `prunelle_auth_${name}`)

/** A store on a database emptied first; the store opens and closes its own client. */
export function freshPostgresAuthStore(): AuthStore {
  const clean = new Bun.SQL(postgresUrl)
  const emptied = clean.unsafe(`drop table if exists ${AUTH_TABLES.join(', ')} cascade`).then(async () => clean.close())
  const store = postgresAuthStore(postgresUrl)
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
