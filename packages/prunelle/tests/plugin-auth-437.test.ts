// TOTP confirmation is one write (#443): a failure while storing the recovery codes leaves the enrollment pending.

import type { AuthStore } from '../../plugin-auth/src/index'
import { Database } from 'bun:sqlite'
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { createAuth, generateTotpCode, memoryAuthStore } from '../../plugin-auth/src/index'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres, ensureIsolatedPostgresUrl, postgresAuthStores } from './helpers/postgres-auth'

const { minimalApp } = useTempFixtures('prunelle-auth-437-')
afterAll(dropIsolatedPostgres, 30_000)

const SECRET = 'totp-confirm-437-secret-at-least-32-bytes!!'

async function enrolled(store: AuthStore, breakRecoveryCodes: () => Promise<void> | void): Promise<{ error: unknown, enabled: boolean | undefined }> {
  const auth = createAuth({ store, secret: SECRET, requireEmailVerification: false, totp: true })
  try {
    const user = await auth.createUser({ email: 'alice@example.com', password: 'very-strong-password-123', emailVerified: true })
    const { secret } = await auth.setupTotp(user.id)
    await breakRecoveryCodes()
    const error = await auth.confirmTotp(user.id, generateTotpCode(secret)).catch((e: unknown) => e)
    return { error, enabled: (await store.getTotp!(user.id))?.enabled }
  }
  finally {
    auth.dispose()
  }
}

describe('overlapping servers on one createAuth() (#437)', () => {
  it('keeps the older server\'s store open when a newer one starts, and falls back to it when the newer stops', async () => {
    const root = minimalApp()
    const auth = createAuth({ secret: SECRET, requireEmailVerification: false })
    const closed = spyOn(Database.prototype, 'close')
    const first = await testApp({ root, plugins: [auth], store: 'data/first.db' })
    try {
      // Opens the first server's store, which opens lazily.
      await auth.createUser({ email: 'alice@example.com', password: 'very-strong-password-123', emailVerified: true })
      const second = await testApp({ root, prebuilt: true, plugins: [auth], store: 'data/second.db' })
      // The first server still serves: its store was not closed when the second one took over.
      expect(closed).not.toHaveBeenCalled()
      // Each server closes the store it opened when it stops, and the first one is the one in use again after the second stops.
      await second.app.dispose?.()
      expect(closed).toHaveBeenCalledTimes(1)
      await auth.createUser({ email: 'bob@example.com', password: 'very-strong-password-123', emailVerified: true })
      await first.app.dispose?.()
      expect(closed.mock.calls.length).toBeGreaterThan(1)
    }
    finally {
      closed.mockRestore()
      auth.dispose()
    }
  })
})

describe('confirming TOTP when the recovery codes cannot be stored', () => {
  it('a store without enableTotp writes the codes first, so the enrollment stays pending', async () => {
    const { enableTotp: _, ...base } = memoryAuthStore() as AuthStore & { enableTotp?: unknown }
    const store: AuthStore = { ...base, setRecoveryCodes: () => { throw new Error('codes down') } }
    const { error, enabled } = await enrolled(store, () => undefined)
    expect(error).toBeInstanceOf(Error)
    expect(enabled).toBe(false)
  })

  it('sqliteAuthStore enables and stores the codes in one transaction', async () => {
    const store = sqliteAuthStore(':memory:')
    const { error, enabled } = await enrolled(store, () => {
      store.db.exec('create trigger no_codes before insert on prunelle_auth_recovery_codes begin select raise(abort, \'codes down\'); end')
    })
    expect(error).toBeInstanceOf(Error)
    expect(enabled).toBe(false)
  })

  for (const [label, make] of postgresAuthStores()) {
    it(`${label} enables and stores the codes in one transaction`, async () => {
      const { error, enabled } = await enrolled(make(), async () => {
        const sql = new Bun.SQL(await ensureIsolatedPostgresUrl())
        try {
          await sql.unsafe('create or replace function no_codes() returns trigger as $$ begin raise exception \'codes down\'; end $$ language plpgsql')
          await sql.unsafe('create trigger no_codes before insert on prunelle_auth_recovery_codes for each row execute function no_codes()')
        }
        finally {
          await sql.close()
        }
      })
      expect(error).toBeInstanceOf(Error)
      expect(enabled).toBe(false)
    })
  }
})
