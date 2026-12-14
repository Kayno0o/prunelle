import { afterAll, expect, spyOn, test } from 'bun:test'
import type { RequestContext } from 'prunelle/server'
import type { AuthStore } from '../../plugin-auth/src/index'
import { sha256Hex } from '../../plugin-auth/src/crypto'
import { memoryAuthStore } from '../../plugin-auth/src/index'
import { createSessionManager } from '../../plugin-auth/src/session'
import { JSON_HEADERS, securityApp, storeKinds } from './helpers/auth-security'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres } from './helpers/postgres-auth'

const { minimalApp } = useTempFixtures('prunelle-auth-act-as-')
afterAll(dropIsolatedPostgres, 30_000)

interface SessionAnswer { user: { id: string } | null, session: { id: string, expiresAt: number, impersonatorId?: string } | null }

for (const [label, makeStore] of storeKinds) {
  test(`#469 ${label}: an admin acts as an account and stops; the session carries who started it, and both steps are logged`, async () => {
    const { auth, app, alice, admin, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('admin@example.com')
      const started = await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)
      expect(started.status).toBe(200)
      const acting = await (await app.get('/auth/session', JSON_HEADERS)).json() as SessionAnswer
      expect(acting.user?.id).toBe(alice.id)
      expect(acting.session?.impersonatorId).toBe(admin.id)
      expect(acting.session!.expiresAt - Date.now()).toBeLessThanOrEqual(3_600_000)

      const stopped = await app.post('/auth/admin/stop-acting', {}, JSON_HEADERS)
      expect(stopped.status).toBe(200)
      const back = await (await app.get('/auth/session', JSON_HEADERS)).json() as SessionAnswer
      expect(back.user?.id).toBe(admin.id)
      expect(back.session?.impersonatorId).toBeUndefined()

      expect((await auth.listEvents(alice.id)).map(({ kind, actorId }) => ({ kind, actorId })).toReversed()).toEqual([
        { kind: 'act-as.started', actorId: admin.id },
        { kind: 'act-as.stopped', actorId: admin.id },
      ])
      expect((await auth.listEvents(admin.id)).map(event => event.kind)).toEqual(['act-as.stopped', 'act-as.started', 'signin'])
    }
    finally {
      await close()
    }
  })

  test(`#547 ${label}: an act-as session ends when its admin is banned or loses the admin role`, async () => {
    const { auth, app, alice, admin, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      const resolved = async (): Promise<string | undefined> => ((await (await app.get('/auth/session', JSON_HEADERS)).json()) as SessionAnswer).user?.id
      await signIn('admin@example.com')
      await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)
      expect(await resolved()).toBe(alice.id)
      await auth.store.updateUser(admin.id, { roles: ['user'] })
      expect(await resolved()).toBeUndefined()
      await auth.store.updateUser(admin.id, { roles: ['admin'] })

      app.clearCookies()
      await signIn('admin@example.com')
      await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)
      expect(await resolved()).toBe(alice.id)
      await auth.banUser(admin.id, { reason: 'compromised' })
      expect(await resolved()).toBeUndefined()
    }
    finally {
      await close()
    }
  })

  test(`#469 ${label}: an admin's visit as an account is not the owner's activity, and keeps its deletion warning`, async () => {
    const { auth, app, alice, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      const before = (await auth.store.listInactiveUsers!(Date.now() + 1_000)).find(user => user.id === alice.id)!
      const warnedAt = before.activeAt + 5
      await auth.store.markInactivityWarned!(alice.id, warnedAt)
      await signIn('admin@example.com')
      expect((await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)).status).toBe(200)
      // Renewing the act-as session is not activity either.
      const cookie = await app.get('/auth/session', JSON_HEADERS)
      expect(cookie.status).toBe(200)

      const after = (await auth.store.listInactiveUsers!(Date.now() + 1_000)).find(user => user.id === alice.id)!
      expect(after).toMatchObject({ activeAt: before.activeAt, warnedAt })
    }
    finally {
      await close()
    }
  })

  test(`#469 ${label}: sensitive changes are refused while acting, and allowed again after`, async () => {
    const { app, alice, signIn, close } = await securityApp(minimalApp(), makeStore, { totp: true })
    try {
      await signIn('admin@example.com')
      await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)
      for (const [path, body] of [
        ['/auth/me/export', {}],
        ['/auth/me/delete', {}],
        ['/auth/change-password', { currentPassword: 'whatever-at-all-12345', newPassword: 'another-strong-password-456' }],
        ['/auth/totp/setup', {}],
      ] as const) {
        const res = await app.post(path, body, JSON_HEADERS)
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ code: 'acting-as' })
      }
      await app.post('/auth/admin/stop-acting', {}, JSON_HEADERS)
      expect((await app.post('/auth/me/export', {}, JSON_HEADERS)).status).toBe(200)
    }
    finally {
      await close()
    }
  })

  test(`#563 ${label}: organization changes are refused while acting, and allowed again after`, async () => {
    const { auth, app, alice, signIn, close } = await securityApp(minimalApp(), makeStore, { orgs: true })
    try {
      const org = await auth.createOrg(alice.id, { name: 'Acme' })
      await signIn('admin@example.com')
      await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)
      for (const [path, body] of [
        ['/auth/orgs', { name: 'Made while acting' }],
        ['/auth/orgs/invite', { orgId: org.id, email: 'bob@example.com' }],
        ['/auth/orgs/invite/accept', { token: 'whatever' }],
        ['/auth/orgs/member/role', { orgId: org.id, userId: alice.id, role: 'member' }],
        ['/auth/orgs/member/remove', { orgId: org.id }],
      ] as const) {
        const res = await app.post(path, body, JSON_HEADERS)
        expect(res.status).toBe(403)
        expect(await res.json()).toMatchObject({ code: 'acting-as' })
      }
      expect(await auth.listUserOrgs(alice.id)).toHaveLength(1)
      await app.post('/auth/admin/stop-acting', {}, JSON_HEADERS)
      expect((await app.post('/auth/orgs', { name: 'Made after' }, JSON_HEADERS)).status).toBe(201)
    }
    finally {
      await close()
    }
  })

  test(`#469 ${label}: only an admin acts, never as an admin or as themselves, and an acting session does not nest or use admin routes`, async () => {
    const { app, alice, admin, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('alice@example.com')
      expect((await app.post(`/auth/admin/users/${admin.id}/act-as`, {}, JSON_HEADERS)).status).toBe(403)
      expect((await app.post('/auth/admin/stop-acting', {}, JSON_HEADERS)).status).toBe(409)
      app.clearCookies()

      await signIn('admin@example.com')
      expect((await app.post(`/auth/admin/users/${admin.id}/act-as`, {}, JSON_HEADERS)).status).toBe(400)
      expect((await app.post('/auth/admin/users/nobody/act-as', {}, JSON_HEADERS)).status).toBe(404)
      await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)
      expect((await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)).status).toBe(403)
      expect((await app.post(`/auth/admin/users/${admin.id}/ban`, { reason: 'x' }, JSON_HEADERS)).status).toBe(403)
    }
    finally {
      await close()
    }
  })

  test(`#469 ${label}: stopping acting does not make the admin's session fresh again`, async () => {
    const { app, alice, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('admin@example.com')
      expect((await app.post('/auth/me/export', {}, JSON_HEADERS)).status).toBe(200)
      await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)
      const spy = spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
      try {
        expect((await app.post('/auth/admin/stop-acting', {}, JSON_HEADERS)).status).toBe(200)
        const refused = await app.post('/auth/me/export', {}, JSON_HEADERS)
        expect(refused.status).toBe(403)
        expect(await refused.json()).toMatchObject({ code: 'reauth-required' })
      }
      finally {
        spy.mockRestore()
      }
    }
    finally {
      await close()
    }
  })
}

test('#547 an act-as session on a store whose lookups answer with promises checks its admin once per request', async () => {
  const base = memoryAuthStore()
  const lookups: string[] = []
  const slow: AuthStore = Object.create(base)
  const getUserById = base.getUserById.bind(base)
  const getBan = base.getBan!.bind(base)
  slow.getUserById = (id: string) => {
    lookups.push(`user:${id}`)
    return Promise.resolve(getUserById(id))
  }
  slow.getBan = (id: string) => {
    lookups.push(`ban:${id}`)
    return Promise.resolve(getBan(id))
  }
  const now = Date.now()
  for (const id of ['u-admin', 'u-alice'])
    await base.createUser({ id, email: `${id}@example.com`, roles: [id === 'u-admin' ? 'admin' : 'user'], emailVerified: true, createdAt: now, updatedAt: now })
  await base.createSession({ id: sha256Hex('act-as-token'), userId: 'u-alice', expiresAt: now + 3_600_000, createdAt: now, impersonatorId: 'u-admin' })
  const sessions = createSessionManager({
    store: slow,
    cookieName: 'pru_session',
    sessionTtlMs: 7 * 86_400_000,
    absoluteTtlMs: undefined,
    renewalIntervalMs: 60_000,
    storeIp: false,
    storeUserAgent: false,
    getTrustProxy: () => false,
    isSecureCookie: () => false,
    isAdmin: user => user.roles.includes('admin'),
  })
  const ctx = { request: new Request('http://localhost/'), url: new URL('http://localhost/'), locals: {}, cookies: new Bun.CookieMap('pru_session=act-as-token') } as unknown as RequestContext
  const pending = sessions.prepareRequest(ctx)
  expect(pending).toBeDefined()
  await pending
  expect((await sessions.resolve(ctx))?.user.id).toBe('u-alice')
  expect(lookups.filter(l => l === 'user:u-admin')).toHaveLength(1)
  expect(lookups.filter(l => l === 'ban:u-admin')).toHaveLength(1)
})

test('#469 a store that does not keep impersonatorId refuses to act as an account, and leaves no ordinary session for it', async () => {
  const store = memoryAuthStore()
  const createSession = store.createSession.bind(store)
  store.createSession = ({ impersonatorId: _dropped, ...session }) => createSession(session)
  const { app, alice, signIn, close } = await securityApp(minimalApp(), () => store)
  try {
    await signIn('admin@example.com')
    const started = await app.post(`/auth/admin/users/${alice.id}/act-as`, {}, JSON_HEADERS)
    expect(started.status).toBe(500)
    const after = await (await app.get('/auth/session', JSON_HEADERS)).json() as SessionAnswer
    expect(after.user?.id).not.toBe(alice.id)
  }
  finally {
    await close()
  }
})

for (const [label, makeStore] of storeKinds) {
  test(`#469 ${label}: a session opened with an earlier sign-in time, as acting gives, never moves the account's last activity back`, async () => {
    const store = makeStore()
    const day = 86_400_000
    const now = Date.now()
    await store.createUser({ id: 'u-act', email: 'act@example.com', roles: ['user'], emailVerified: true, createdAt: now - 30 * day, updatedAt: now - 30 * day })
    await store.createSession({ id: 'recent', userId: 'u-act', expiresAt: now + day, createdAt: now - day })
    await store.deleteSession('recent')
    await store.createSession({ id: 'acting', userId: 'u-act', expiresAt: now + day, createdAt: now - 20 * day, impersonatorId: 'u-admin' })
    expect((await store.listInactiveUsers!(now - 5 * day)).map(u => u.id)).not.toContain('u-act')
  })
}
