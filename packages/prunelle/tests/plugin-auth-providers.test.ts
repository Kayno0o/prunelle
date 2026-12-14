import type { OAuthProfile } from '../../plugin-auth/src/index'
import { afterAll, expect, spyOn, test } from 'bun:test'
import { oauthProvider } from '../../plugin-auth/src/index'
import { JSON_HEADERS, PASSWORD, securityApp, storeKinds } from './helpers/auth-security'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres } from './helpers/postgres-auth'

const { minimalApp } = useTempFixtures('prunelle-auth-providers-')
afterAll(dropIsolatedPostgres, 30_000)

const tokenServer = Bun.serve({ port: 0, fetch: req => new URL(req.url).pathname === '/token' ? Response.json({ access_token: 'tok' }) : new Response('not found', { status: 404 }) })
afterAll(() => tokenServer.stop(true))

// A provider whose profile is whatever `identity` holds when the callback asks, so one test plays several provider accounts.
const identity: { profile: OAuthProfile } = { profile: { id: 'p-1', email: 'alice@example.com', emailVerified: true } }
const mock = oauthProvider({
  id: 'mock',
  clientId: 'cid',
  clientSecret: 'csec',
  authorizeUrl: `http://127.0.0.1:${tokenServer.port}/auth`,
  tokenUrl: `http://127.0.0.1:${tokenServer.port}/token`,
  scopes: ['email'],
  fetchProfile: async () => identity.profile,
})
const other = oauthProvider({ ...mock, id: 'other' })

// Without a mailer no magic link is sent, so a verified email is no way in.
const noMailer = { sendMail: undefined }

const sessionCookie =(res: Response): string => res.headers.getSetCookie().map(h => h.split(';')[0] ?? '').find(pair => pair.startsWith('pru_session=') && !pair.endsWith('='))!

async function settled<T>(read: () => T[], count: number): Promise<T[]> {
  for (let i = 0; i < 100 && read().length < count; i++)
    await Bun.sleep(5)
  await Bun.sleep(20)
  return read()
}

for (const [label, makeStore] of storeKinds) {
  async function setup(options: Parameters<typeof securityApp>[2] = {}) {
    const ctx = await securityApp(minimalApp(), makeStore, { providers: [mock, other], passkeys: true, ...options })
    // The cookie jar holds the browser's session and its OAuth state cookie; `as` is the provider account the callback finds.
    const finish = async (path: string, as: OAuthProfile, headers: Record<string, string> = {}) => {
      identity.profile = as
      const start = await ctx.app.get(path, headers)
      if (start.status !== 302)
        return start
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!
      const providerId = path.split('/')[3]!
      return ctx.app.get(`/auth/oauth/${providerId}/callback?code=c1&state=${state}`, headers)
    }
    const link = (as: OAuthProfile, provider = 'mock') => finish(`/auth/oauth/${provider}/link`, as)
    const signInWith = (as: OAuthProfile, provider = 'mock') => finish(`/auth/oauth/${provider}`, as)
    const links = async (userId: string) => (await ctx.auth.store.listOAuthAccounts!(userId)).map(l => `${l.provider}:${l.providerAccountId}`)
    const sessionOf = async (cookie: string) => ((await (await ctx.app.fetch('/auth/session', { headers: { cookie, accept: 'application/json' } })).json()) as { user: { email: string } | null }).user
    return { ...ctx, link, signInWith, links, sessionOf }
  }
  const aliceP1: OAuthProfile = { id: 'p-1', email: 'alice@example.com', emailVerified: true }

  test(`#475 ${label}: a signed-in account links a provider through the OAuth flow, logs it, mails the owner, ends its other sessions, and the provider then signs it in`, async () => {
    const { auth, app, alice, mails, signIn, link, signInWith, links, sessionOf, close } = await setup()
    try {
      const otherSession = sessionCookie(await signIn('alice@example.com', 'Agent/other'))
      app.clearCookies()
      await signIn('alice@example.com', 'Agent/mine')
      const start = await app.get('/auth/oauth/mock/link')
      const authorize = new URL(start.headers.get('location')!)
      expect([start.status, authorize.searchParams.get('state')?.length, authorize.searchParams.get('code_challenge_method')]).toEqual([302, 32, 'S256'])

      const done = await link(aliceP1)
      expect([done.status, done.headers.get('location')]).toEqual([302, '/?notice=account.oauth-linked'])
      expect(await links(alice.id)).toEqual(['mock:p-1'])
      expect(await auth.listEvents(alice.id, { kind: 'oauth.linked' })).toMatchObject([{ detail: 'mock' }])
      expect((await settled(() => mails.filter(mail => mail.kind === 'factor-added'), 1))[0]).toMatchObject({ to: 'alice@example.com', event: { kind: 'oauth.linked' } })
      expect(await sessionOf(otherSession)).toBeNull()

      app.clearCookies()
      const signedIn = await signInWith(aliceP1)
      expect(signedIn.status).toBe(302)
      expect((await sessionOf(sessionCookie(signedIn)))?.email).toBe('alice@example.com')
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: a provider account another account holds is refused, and so is a second account of a provider already linked`, async () => {
    const { auth, alice, admin, signIn, link, links, close } = await setup()
    try {
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-admin', userId: admin.id, createdAt: Date.now() })
      await signIn('alice@example.com')
      const taken = await link({ id: 'p-admin', email: 'admin@example.com', emailVerified: true })
      expect(taken.headers.get('location')).toBe('/?error=account.oauth-already-linked')
      expect(await links(alice.id)).toEqual([])
      expect(await links(admin.id)).toEqual(['mock:p-admin'])

      expect((await link(aliceP1)).headers.get('location')).toBe('/?notice=account.oauth-linked')
      const second = await link({ id: 'p-2', email: 'alice@example.com', emailVerified: true })
      expect(second.headers.get('location')).toBe('/?error=account.oauth-provider-linked')
      expect(await links(alice.id)).toEqual(['mock:p-1'])
      // Linking the same account again changes nothing.
      expect((await link(aliceP1)).headers.get('location')).toBe('/?notice=account.oauth-linked')
      expect(await auth.listEvents(alice.id, { kind: 'oauth.linked' })).toHaveLength(1)
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: the flow links only for the account that began it, only while it is signed in, and a signed-out visitor cannot begin it`, async () => {
    const { auth, app, alice, admin, signIn, links, close } = await setup()
    try {
      expect((await app.get('/auth/oauth/mock/link')).status).toBe(401)

      await signIn('alice@example.com')
      identity.profile = aliceP1
      const start = await app.get('/auth/oauth/mock/link')
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!
      // Another account signs in on the same browser before the callback.
      await signIn('admin@example.com')
      const swapped = await app.get(`/auth/oauth/mock/callback?code=c1&state=${state}`)
      expect(swapped.headers.get('location')).toBe('/?error=account.reauth-required')
      expect([await links(alice.id), await links(admin.id)]).toEqual([[], []])

      // A wrong state is refused like a sign-in's.
      await signIn('alice@example.com')
      await app.get('/auth/oauth/mock/link')
      expect((await app.get('/auth/oauth/mock/callback?code=c1&state=forged')).status).toBe(400)
      expect(await auth.listEvents(alice.id, { kind: 'oauth.linked' })).toEqual([])
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: a stale session cannot begin a link without proof, and \`stepUp\` lets its password prove it`, async () => {
    const { app, signIn, close } = await setup({ stepUp: true })
    try {
      await signIn('alice@example.com')
      const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
      try {
        const refused = await app.get('/auth/oauth/mock/link', JSON_HEADERS)
        expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([403, 'reauth-required'])
        expect((await app.post('/auth/oauth/mock/link', { currentPassword: 'wrong-wrong-wrong-1' }, JSON_HEADERS)).status).toBe(401)
        expect((await app.post('/auth/oauth/mock/link', { currentPassword: PASSWORD }, { accept: 'text/html', origin: 'http://localhost' })).status).toBe(302)
      }
      finally {
        clock.mockRestore()
      }
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: an account lists its providers and unlinks one while it keeps another way in`, async () => {
    const { auth, app, alice, mails, signIn, link, links, close } = await setup()
    try {
      await signIn('alice@example.com')
      await link(aliceP1)
      const listed = await app.get('/auth/me/providers', JSON_HEADERS)
      expect(await listed.json()).toMatchObject({ ok: true, providers: [{ provider: 'mock' }] })
      expect(JSON.stringify(await (await app.get('/auth/me/providers', JSON_HEADERS)).json())).not.toContain('p-1')

      const unlinked = await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)
      expect(unlinked.status).toBe(200)
      expect(await links(alice.id)).toEqual([])
      expect(await auth.listEvents(alice.id, { kind: 'oauth.unlinked' })).toMatchObject([{ detail: 'mock' }])
      expect((await settled(() => mails.filter(mail => mail.kind === 'factor-removed'), 1))[0]).toMatchObject({ to: 'alice@example.com' })
      expect((await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)).status).toBe(404)
      app.clearCookies()
      expect((await app.get('/auth/me/providers', JSON_HEADERS)).status).toBe(401)
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: the last way to sign in is never unlinked, and another provider or a passkey keeps one`, async () => {
    const { auth, app, signInWith, link, links, close } = await setup(noMailer)
    try {
      const user = await auth.createUser({ email: 'oauth@example.com', emailVerified: true })
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-9', userId: user.id, createdAt: Date.now() })
      const viaProvider: OAuthProfile = { id: 'p-9', email: 'oauth@example.com', emailVerified: true }
      await signInWith(viaProvider)

      const refused = await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([409, 'account.last-signin-method'])
      expect(await links(user.id)).toEqual(['mock:p-9'])

      // A second provider is another way in.
      await link({ id: 'o-1', email: 'oauth@example.com', emailVerified: true }, 'other')
      expect((await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)).status).toBe(200)
      expect((await app.post('/auth/oauth/other/unlink', {}, JSON_HEADERS)).status).toBe(409)
      expect(await links(user.id)).toEqual(['other:o-1'])

      // So is a passkey.
      await auth.store.createPasskey!({ id: 'cred-1', userId: user.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
      expect((await app.post('/auth/oauth/other/unlink', {}, JSON_HEADERS)).status).toBe(200)
      expect(await links(user.id)).toEqual([])
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: a verified email is a way in while a mailer sends magic links, so the last provider or passkey may go; an unverified one is not`, async () => {
    const { auth, app, signInWith, links, close } = await setup()
    try {
      const user = await auth.createUser({ email: 'oauth@example.com', emailVerified: true })
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-9', userId: user.id, createdAt: Date.now() })
      await auth.store.createPasskey!({ id: 'cred-1', userId: user.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
      await signInWith({ id: 'p-9', email: 'oauth@example.com', emailVerified: true })
      expect((await app.post('/auth/passkeys/delete', { id: 'cred-1' }, JSON_HEADERS)).status).toBe(200)
      expect((await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)).status).toBe(200)
      expect(await links(user.id)).toEqual([])

      app.clearCookies()
      const unverified = await auth.createUser({ email: 'unverified@example.com', emailVerified: false })
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-8', userId: unverified.id, createdAt: Date.now() })
      await auth.store.createPasskey!({ id: 'cred-8', userId: unverified.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
      await signInWith({ id: 'p-8', email: 'unverified@example.com', emailVerified: false })
      expect((await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)).status).toBe(200)
      expect((await app.post('/auth/passkeys/delete', { id: 'cred-8' }, JSON_HEADERS)).status).toBe(409)
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: two unlinks sent together cannot each pass the last-way-in check and leave the account with none`, async () => {
    const { auth, app, signInWith, links, close } = await setup(noMailer)
    try {
      const user = await auth.createUser({ email: 'oauth@example.com', emailVerified: true })
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-9', userId: user.id, createdAt: Date.now() })
      await auth.store.linkOAuthAccount({ provider: 'other', providerAccountId: 'o-9', userId: user.id, createdAt: Date.now() + 1 })
      await signInWith({ id: 'p-9', email: 'oauth@example.com', emailVerified: true })

      const answers = await Promise.all([app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS), app.post('/auth/oauth/other/unlink', {}, JSON_HEADERS)])
      expect(answers.map(res => res.status).sort()).toEqual([200, 409])
      expect(await links(user.id)).toHaveLength(1)
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: the last passkey of an account with no password and no provider is not removed`, async () => {
    const { auth, app, signInWith, links, close } = await setup(noMailer)
    try {
      const user = await auth.createUser({ email: 'oauth@example.com', emailVerified: true })
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-9', userId: user.id, createdAt: Date.now() })
      await signInWith({ id: 'p-9', email: 'oauth@example.com', emailVerified: true })
      await auth.store.createPasskey!({ id: 'cred-1', userId: user.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
      expect((await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)).status).toBe(200)

      const refused = await app.post('/auth/passkeys/delete', { id: 'cred-1' }, JSON_HEADERS)
      expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([409, 'account.last-signin-method'])
      expect(await auth.store.listPasskeys!(user.id)).toHaveLength(1)
      expect(await links(user.id)).toEqual([])

      // A second passkey makes the first removable.
      await auth.store.createPasskey!({ id: 'cred-2', userId: user.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
      expect((await app.post('/auth/passkeys/delete', { id: 'cred-1' }, JSON_HEADERS)).status).toBe(200)
      expect((await app.post('/auth/passkeys/delete', { id: 'cred-9' }, JSON_HEADERS)).status).toBe(404)
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: a passkey removal and a provider unlink sent together leave the account one way in`, async () => {
    const { auth, app, signInWith, links, close } = await setup(noMailer)
    try {
      const user = await auth.createUser({ email: 'oauth@example.com', emailVerified: true })
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-9', userId: user.id, createdAt: Date.now() })
      await auth.store.createPasskey!({ id: 'cred-1', userId: user.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
      await signInWith({ id: 'p-9', email: 'oauth@example.com', emailVerified: true })

      const answers = await Promise.all([app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS), app.post('/auth/passkeys/delete', { id: 'cred-1' }, JSON_HEADERS)])
      expect(answers.map(res => res.status).sort()).toEqual([200, 409])
      expect((await links(user.id)).length + (await auth.store.listPasskeys!(user.id)).length).toBe(1)
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: an account made through a provider sets its first password, once, and then signs in with it`, async () => {
    const { auth, app, signInWith, close } = await setup()
    try {
      const user = await auth.createUser({ email: 'oauth@example.com', emailVerified: true })
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-9', userId: user.id, createdAt: Date.now() })
      await signInWith({ id: 'p-9', email: 'oauth@example.com', emailVerified: true })

      expect((await app.post('/auth/set-password', { password: 'short' }, JSON_HEADERS)).status).toBe(400)
      expect((await app.post('/auth/set-password', { password: PASSWORD }, JSON_HEADERS)).status).toBe(200)
      expect((await app.post('/auth/set-password', { password: 'another-strong-password-456' }, JSON_HEADERS)).status).toBe(409)
      expect((await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)).status).toBe(200)
      app.clearCookies()
      expect((await app.post('/auth/signin', { email: 'oauth@example.com', password: PASSWORD }, JSON_HEADERS)).status).toBe(200)
      expect(await auth.listEvents(user.id, { kind: 'password.changed' })).toHaveLength(1)
    }
    finally {
      await close()
    }
  })

  test(`#557 ${label}: a first provider sign-in that links by verified email logs it and mails the owner, as an explicit link does`, async () => {
    const { auth, alice, mails, signInWith, links, close } = await setup()
    try {
      expect((await signInWith(aliceP1)).status).toBe(302)
      expect(await links(alice.id)).toEqual(['mock:p-1'])
      expect(await auth.listEvents(alice.id, { kind: 'oauth.linked' })).toMatchObject([{ detail: 'mock' }])
      expect((await settled(() => mails.filter(mail => mail.kind === 'factor-added'), 1))[0]).toMatchObject({ to: 'alice@example.com', event: { kind: 'oauth.linked' } })
      await signInWith(aliceP1)
      expect(await auth.listEvents(alice.id, { kind: 'oauth.linked' })).toHaveLength(1)
    }
    finally {
      await close()
    }
  })

  test(`#557 ${label}: two set-password sent together set one password and refuse the other`, async () => {
    const { auth, app, signInWith, close } = await setup()
    try {
      const user = await auth.createUser({ email: 'oauth@example.com', emailVerified: true })
      await auth.store.linkOAuthAccount({ provider: 'mock', providerAccountId: 'p-9', userId: user.id, createdAt: Date.now() })
      await signInWith({ id: 'p-9', email: 'oauth@example.com', emailVerified: true })

      const answers = await Promise.all([app.post('/auth/set-password', { password: PASSWORD }, JSON_HEADERS), app.post('/auth/set-password', { password: 'another-strong-password-456' }, JSON_HEADERS)])
      expect(answers.map(res => res.status).sort()).toEqual([200, 409])
    }
    finally {
      await close()
    }
  })

  test(`#475 ${label}: unlinking and setting a password are proven by the sign-in check`, async () => {
    const { app, signIn, link, close } = await setup({ stepUp: true })
    try {
      await signIn('alice@example.com')
      await link(aliceP1)
      const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
      try {
        expect((await app.post('/auth/oauth/mock/unlink', {}, JSON_HEADERS)).status).toBe(403)
        expect((await app.post('/auth/oauth/mock/unlink', { currentPassword: 'wrong-wrong-wrong-1' }, JSON_HEADERS)).status).toBe(401)
        expect((await app.post('/auth/oauth/mock/unlink', { currentPassword: PASSWORD }, JSON_HEADERS)).status).toBe(200)
      }
      finally {
        clock.mockRestore()
      }
      app.clearCookies()
      expect((await app.post('/auth/set-password', { password: PASSWORD }, JSON_HEADERS)).status).toBe(401)
    }
    finally {
      await close()
    }
  })
}
