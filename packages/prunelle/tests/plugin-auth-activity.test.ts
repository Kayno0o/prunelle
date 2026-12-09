import { afterAll, expect, spyOn, test } from 'bun:test'
import { generateTotpCode } from '../../plugin-auth/src/index'
import type { AuthEvent } from '../../plugin-auth/src/index'
import { JSON_HEADERS, PASSWORD, securityApp, storeKinds } from './helpers/auth-security'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres } from './helpers/postgres-auth'

const { minimalApp } = useTempFixtures('prunelle-auth-activity-')
afterAll(dropIsolatedPostgres, 30_000)

const kindsOf = (events: AuthEvent[]): string[] => events.map(event => event.kind)

async function events(res: Response): Promise<AuthEvent[]> {
  expect(res.status).toBe(200)
  return (await res.json() as { events: AuthEvent[] }).events
}

for (const [label, makeStore] of storeKinds) {
  test(`#471 ${label}: sign-ins and changes to how the account signs in are listed to it, newest first, with their device`, async () => {
    const { app, alice, signIn, close } = await securityApp(minimalApp(), makeStore, { totp: true })
    try {
      await signIn('alice@example.com', 'Agent/1')
      await app.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-strong-password-456' }, JSON_HEADERS)
      const setup = await (await app.post('/auth/totp/setup', {}, JSON_HEADERS)).json() as { secret: string }
      await app.post('/auth/totp/confirm', { code: generateTotpCode(setup.secret) }, JSON_HEADERS)

      const log = await events(await app.get('/auth/me/activity', JSON_HEADERS))
      expect(kindsOf(log)).toEqual(['totp.enabled', 'password.changed', 'signin'])
      expect(log.at(-1)).toMatchObject({ userId: alice.id, kind: 'signin', userAgent: 'Agent/1' })
      expect(log[0]!.at).toBeGreaterThanOrEqual(log.at(-1)!.at)
    }
    finally {
      await close()
    }
  })

  test(`#471 ${label}: an account reads only its own log, an admin any account's, and a signed-out caller nothing`, async () => {
    const { app, alice, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      expect((await app.get('/auth/me/activity', JSON_HEADERS)).status).toBe(401)
      const aliceCookie = (await signIn('alice@example.com')).headers.getSetCookie().map(c => c.split(';')[0]!).find(c => c.startsWith('pru_session='))!
      app.clearCookies()
      expect((await app.fetch(`/auth/admin/users/${alice.id}/activity`, { headers: { ...JSON_HEADERS, cookie: aliceCookie } })).status).toBe(403)

      await signIn('admin@example.com')
      const seen = await events(await app.get(`/auth/admin/users/${alice.id}/activity`, JSON_HEADERS))
      expect(seen).toHaveLength(1)
      expect(seen[0]).toMatchObject({ userId: alice.id, kind: 'signin' })
    }
    finally {
      await close()
    }
  })

  test(`#471 ${label}: the export carries the log, deleting the account erases it, and \`activityLog: false\` keeps none`, async () => {
    const { auth, app, alice, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('alice@example.com')
      const exported = await (await app.get('/auth/me/export', JSON_HEADERS)).json() as { events: AuthEvent[] }
      expect(kindsOf(exported.events)).toEqual(['signin'])
      await auth.deleteUser(alice.id)
      expect(await auth.listEvents(alice.id)).toEqual([])
    }
    finally {
      await close()
    }
    const quiet = await securityApp(minimalApp(), makeStore, { activityLog: false })
    try {
      await quiet.signIn('alice@example.com')
      expect(await quiet.auth.listEvents(quiet.alice.id)).toEqual([])
      expect(((await (await quiet.app.get('/auth/me/export', JSON_HEADERS)).json()) as { events?: unknown }).events).toBeUndefined()
    }
    finally {
      await quiet.close()
    }
  })

  test(`#471 ${label}: events older than the retention (180 days by default, \`retentionDays\` to change it) are pruned`, async () => {
    const { auth, alice, signIn, close } = await securityApp(minimalApp(), makeStore, { activityLog: { retentionDays: 10 } })
    try {
      await signIn('alice@example.com')
      const day = 86_400_000
      let spy = spyOn(Date, 'now').mockReturnValue(Date.now() + 9 * day)
      await auth.pruneExpired()
      spy.mockRestore()
      expect(await auth.listEvents(alice.id)).toHaveLength(1)
      spy = spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * day)
      await auth.pruneExpired()
      spy.mockRestore()
      expect(await auth.listEvents(alice.id)).toEqual([])
    }
    finally {
      await close()
    }
  })
}
