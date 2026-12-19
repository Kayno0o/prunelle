import { afterAll, expect, spyOn, test } from 'bun:test'
import type { AuthStore } from '../../plugin-auth/src/index'
import { AuthBanned } from '../../plugin-auth/src/index'
import { JSON_HEADERS, securityApp, storeKinds } from './helpers/auth-security'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres } from './helpers/postgres-auth'

const { minimalApp } = useTempFixtures('prunelle-auth-ban-')
afterAll(dropIsolatedPostgres, 30_000)

const cookieOf = (res: Response): string => res.headers.getSetCookie().map(c => c.split(';')[0]!).find(c => c.startsWith('pru_session='))!

for (const [label, makeStore] of storeKinds) {
  test(`#470 ${label}: an admin bans an account, which loses its sessions and cannot sign in until the ban is lifted`, async () => {
    const { auth, app, alice, admin, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      const aliceCookie = cookieOf(await signIn('alice@example.com'))
      app.clearCookies()
      expect((await app.fetch('/auth/session', { headers: { ...JSON_HEADERS, cookie: aliceCookie } }).then(res => res.json()) as { user: unknown }).user).toMatchObject({ id: alice.id })

      await signIn('admin@example.com')
      const banned = await app.post(`/auth/admin/users/${alice.id}/ban`, { reason: 'spam' }, JSON_HEADERS)
      expect(banned.status).toBe(200)
      expect(await auth.getBan(alice.id)).toMatchObject({ reason: 'spam', by: admin.id })
      app.clearCookies()

      expect((await app.fetch('/auth/session', { headers: { ...JSON_HEADERS, cookie: aliceCookie } }).then(res => res.json()) as { user: unknown }).user).toBeNull()
      const refused = await signIn('alice@example.com')
      expect(refused.status).toBe(403)
      expect(await refused.json()).toMatchObject({ code: 'signin.banned' })
      expect(refused.headers.getSetCookie().some(c => c.startsWith('pru_session=') && !c.startsWith('pru_session=;'))).toBe(false)

      await signIn('admin@example.com')
      expect((await (await app.post(`/auth/admin/users/${alice.id}/unban`, {}, JSON_HEADERS)).json() as { unbanned: boolean }).unbanned).toBe(true)
      app.clearCookies()
      expect((await signIn('alice@example.com')).status).toBe(200)
    }
    finally {
      await close()
    }
  })

  test(`#470 ${label}: no method opens a session for a banned account, and the reason is in its log`, async () => {
    const { auth, app, mails, alice, admin, close } = await securityApp(minimalApp(), makeStore)
    try {
      await auth.banUser(alice.id, { reason: 'chargeback fraud', by: admin.id })
      await app.post('/auth/magic-link', { email: 'alice@example.com' }, JSON_HEADERS)
      const link = new URL(mails.at(-1)!.url)
      const token = link.searchParams.get('token')!
      const viaLink = await app.post('/auth/magic-link/verify', { token }, JSON_HEADERS)
      expect(viaLink.status).toBe(403)
      expect(await viaLink.json()).toMatchObject({ code: 'signin.banned' })
      app.clearCookies()
      await expect(auth.createSessionForUser(alice.id, { request: new Request('http://localhost/'), url: new URL('http://localhost/'), locals: {} } as never)).rejects.toBeInstanceOf(AuthBanned)

      expect(await auth.listEvents(alice.id)).toMatchObject([{ kind: 'account.banned', detail: 'chargeback fraud', actorId: admin.id }])
    }
    finally {
      await close()
    }
  })

  test(`#470 ${label}: a ban with an end date lifts itself, and only an admin can ban, never themselves or with a past date`, async () => {
    const { auth, app, alice, admin, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('alice@example.com')
      expect((await app.post(`/auth/admin/users/${admin.id}/ban`, { reason: 'x' }, JSON_HEADERS)).status).toBe(403)
      app.clearCookies()

      await signIn('admin@example.com')
      expect((await app.post(`/auth/admin/users/${admin.id}/ban`, { reason: 'x' }, JSON_HEADERS)).status).toBe(400)
      expect((await app.post(`/auth/admin/users/${alice.id}/ban`, { reason: 'x', until: '2001-01-01' }, JSON_HEADERS)).status).toBe(400)
      expect((await app.post(`/auth/admin/users/${alice.id}/ban`, { reason: '' }, JSON_HEADERS)).status).toBe(400)
      expect((await app.post('/auth/admin/users/nobody/ban', { reason: 'x' }, JSON_HEADERS)).status).toBe(404)
      const until = Date.now() + 3_600_000
      expect((await app.post(`/auth/admin/users/${alice.id}/ban`, { reason: 'cool off', until: String(until) }, JSON_HEADERS)).status).toBe(200)
      app.clearCookies()

      expect((await signIn('alice@example.com')).status).toBe(403)
      const spy = spyOn(Date, 'now').mockReturnValue(until + 1000)
      try {
        expect(await auth.getBan(alice.id)).toBeUndefined()
        expect((await signIn('alice@example.com')).status).toBe(200)
      }
      finally {
        spy.mockRestore()
      }
    }
    finally {
      await close()
    }
  })

  test(`#546 ${label}: a ban landing while the account signs in leaves it no valid session`, async () => {
    const store = makeStore()
    const reached = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const slow: AuthStore = Object.create(store)
    slow.createSession = async (session) => {
      reached.resolve()
      await release.promise
      return store.createSession(session)
    }
    const { auth, app, alice, admin, signIn, close } = await securityApp(minimalApp(), () => slow)
    try {
      const signingIn = signIn('alice@example.com')
      await reached.promise
      await auth.banUser(alice.id, { reason: 'spam', by: admin.id })
      release.resolve()
      const res = await signingIn
      const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]!).find(c => c.startsWith('pru_session=') && c !== 'pru_session=')
      if (cookie !== undefined)
        expect((await app.fetch('/auth/session', { headers: { ...JSON_HEADERS, cookie } }).then(r => r.json()) as { user: unknown }).user).toBeNull()
      expect(res.status).toBe(403)
    }
    finally {
      await close()
    }
  })

  test(`#545 ${label}: a JSON ban takes a numeric until, and refuses any other type`, async () => {
    const { auth, app, alice, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('admin@example.com')
      const until = Date.now() + 3_600_000
      for (const bad of [true, {}, [1], -1]) {
        const res = await app.post(`/auth/admin/users/${alice.id}/ban`, { reason: 'x', until: bad }, JSON_HEADERS)
        expect(res.status).toBe(400)
      }
      expect((await app.post(`/auth/admin/users/${alice.id}/ban`, { reason: 'cool off', until }, JSON_HEADERS)).status).toBe(200)
      expect(await auth.getBan(alice.id)).toMatchObject({ reason: 'cool off', until })
    }
    finally {
      await close()
    }
  })

  test(`#545 ${label}: a JSON ban with until null has no end, like one without until`, async () => {
    const { auth, app, alice, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('admin@example.com')
      expect((await app.post(`/auth/admin/users/${alice.id}/ban`, { reason: 'spam', until: null }, JSON_HEADERS)).status).toBe(200)
      const ban = await auth.getBan(alice.id)
      expect(ban).toMatchObject({ reason: 'spam' })
      expect(ban?.until).toBeUndefined()
    }
    finally {
      await close()
    }
  })
}
