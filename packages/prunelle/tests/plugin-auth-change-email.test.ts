import { afterAll, expect, spyOn, test } from 'bun:test'
import { JSON_HEADERS, PASSWORD, securityApp, storeKinds } from './helpers/auth-security'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres } from './helpers/postgres-auth'

const { minimalApp } = useTempFixtures('prunelle-auth-change-email-')
afterAll(dropIsolatedPostgres, 30_000)

// A mail goes out after the answer, so wait for it rather than for the response.
async function settled<T>(read: () => T[], count: number): Promise<T[]> {
  for (let i = 0; i < 100 && read().length < count; i++)
    await Bun.sleep(5)
  await Bun.sleep(20)
  return read()
}

const sessionCookie = (res: Response): string => res.headers.getSetCookie().map(h => h.split(';')[0] ?? '').find(pair => pair.startsWith('pru_session=') && !pair.endsWith('='))!
const tokenOf = (url: string): string => new URL(url).searchParams.get('token')!

for (const [label, makeStore] of storeKinds) {
  async function asked(options: Parameters<typeof securityApp>[2] = {}) {
    const ctx = await securityApp(minimalApp(), makeStore, options)
    await ctx.signIn('alice@example.com')
    const request = (email: string, extra: Record<string, string> = {}) => ctx.app.post('/auth/change-email', { email, ...extra }, JSON_HEADERS)
    const sessionOf = async (cookie: string) => ((await (await ctx.app.fetch('/auth/session', { headers: { cookie, accept: 'application/json' } })).json()) as { user: { email: string } | null }).user
    return { ...ctx, request, sessionOf }
  }

  test(`#474 ${label}: the link goes to the new address, changes nothing until opened, and then moves the account, mails the old address and logs it`, async () => {
    const { auth, app, alice, mails, request, close } = await asked()
    try {
      const res = await request('Alice.New@Example.com')
      expect(res.status).toBe(200)
      const [link] = await settled(() => mails.filter(mail => mail.kind === 'change-email'), 1)
      expect(link).toMatchObject({ to: 'alice.new@example.com', kind: 'change-email' })
      expect((await auth.store.getUserById(alice.id))!.email).toBe('alice@example.com')

      const page = await (await app.get(new URL(link!.url).pathname + new URL(link!.url).search)).text()
      expect(page).toContain('<form method="post">')
      expect((await auth.store.getUserById(alice.id))!.email).toBe('alice@example.com')

      const confirmed = await app.post('/auth/change-email/confirm', { token: tokenOf(link!.url) }, JSON_HEADERS)
      expect(confirmed.status).toBe(200)
      const after = (await auth.store.getUserById(alice.id))!
      expect([after.email, after.emailVerified]).toEqual(['alice.new@example.com', true])

      const notice = (await settled(() => mails.filter(mail => mail.kind === 'email-changed'), 1))[0]
      expect(notice).toMatchObject({ to: 'alice@example.com', event: { kind: 'email.changed', userId: alice.id } })
      expect((await auth.listEvents(alice.id, { kind: 'email.changed' }))).toHaveLength(1)
      expect((await app.post('/auth/signin', { email: 'alice.new@example.com', password: PASSWORD }, JSON_HEADERS)).status).toBe(200)
      expect((await app.post('/auth/signin', { email: 'alice@example.com', password: PASSWORD }, JSON_HEADERS)).status).toBe(401)
    }
    finally {
      await close()
    }
  })

  test(`#474 ${label}: a link works once, and an expired one does not`, async () => {
    const { app, mails, request, close } = await asked()
    try {
      await request('first@example.com')
      const first = (await settled(() => mails.filter(mail => mail.kind === 'change-email'), 1))[0]!
      expect((await app.post('/auth/change-email/confirm', { token: tokenOf(first.url) }, JSON_HEADERS)).status).toBe(200)
      expect((await app.post('/auth/change-email/confirm', { token: tokenOf(first.url) }, JSON_HEADERS)).status).toBe(400)

      await request('second@example.com')
      const second = (await settled(() => mails.filter(mail => mail.kind === 'change-email'), 2))[1]!
      const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000)
      try {
        expect((await app.post('/auth/change-email/confirm', { token: tokenOf(second.url) }, JSON_HEADERS)).status).toBe(400)
      }
      finally {
        clock.mockRestore()
      }
    }
    finally {
      await close()
    }
  })

  test(`#474 ${label}: a newer link replaces the older one`, async () => {
    const { app, mails, request, close } = await asked()
    try {
      await request('first@example.com')
      await request('second@example.com')
      const [older, newer] = await settled(() => mails.filter(mail => mail.kind === 'change-email'), 2)
      expect((await app.post('/auth/change-email/confirm', { token: tokenOf(older!.url) }, JSON_HEADERS)).status).toBe(400)
      expect((await app.post('/auth/change-email/confirm', { token: tokenOf(newer!.url) }, JSON_HEADERS)).status).toBe(200)
    }
    finally {
      await close()
    }
  })

  test(`#474 ${label}: an address another account holds is answered like a free one and gets no mail, and one taken before the link is opened refuses it`, async () => {
    const { auth, app, mails, request, close } = await asked()
    try {
      const taken = await request('admin@example.com')
      const free = await request('free@example.com')
      expect([taken.status, await taken.json()]).toEqual([free.status, await free.json()])
      const sent = await settled(() => mails.filter(mail => mail.kind === 'change-email'), 1)
      expect(sent.map(mail => mail.to)).toEqual(['free@example.com'])

      await auth.createUser({ email: 'free@example.com', password: PASSWORD, emailVerified: true })
      expect((await app.post('/auth/change-email/confirm', { token: tokenOf(sent[0]!.url) }, JSON_HEADERS)).status).toBe(400)
      expect((await auth.store.getUserByEmail('alice@example.com'))).toBeDefined()
    }
    finally {
      await close()
    }
  })

  test(`#474 ${label}: the address must be valid and differ from the current one`, async () => {
    const { request, mails, close } = await asked()
    try {
      expect((await request('not-an-address')).status).toBe(400)
      const same = await request('ALICE@example.com')
      expect([same.status, ((await same.json()) as { code: string }).code]).toEqual([400, 'account.email-unchanged'])
      expect(await settled(() => mails.filter(mail => mail.kind === 'change-email'), 1)).toEqual([])
    }
    finally {
      await close()
    }
  })

  test(`#474 ${label}: a signed-out visitor and a stale session without proof are refused, and \`stepUp\` lets the password prove the request`, async () => {
    const { app, request, close } = await asked({ stepUp: true })
    try {
      const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
      try {
        const stale = await request('new@example.com')
        expect([stale.status, ((await stale.json()) as { code: string }).code]).toEqual([403, 'reauth-required'])
        expect((await request('new@example.com', { currentPassword: 'wrong-wrong-wrong-1' })).status).toBe(401)
        expect((await request('new@example.com', { currentPassword: PASSWORD })).status).toBe(200)
      }
      finally {
        clock.mockRestore()
      }
      app.clearCookies()
      expect((await request('new@example.com')).status).toBe(401)
    }
    finally {
      await close()
    }
  })

  test(`#474 ${label}: the other sessions end and the one that confirms carries on`, async () => {
    const { app, mails, request, signIn, sessionOf, close } = await asked()
    try {
      const other = sessionCookie(await signIn('alice@example.com', 'Agent/other'))
      app.clearCookies()
      const mine = sessionCookie(await signIn('alice@example.com', 'Agent/mine'))
      expect((await sessionOf(mine))?.email).toBe('alice@example.com')
      expect((await sessionOf(other))?.email).toBe('alice@example.com')

      await request('moved@example.com')
      const link = (await settled(() => mails.filter(mail => mail.kind === 'change-email'), 1))[0]!
      const confirmed = await app.post('/auth/change-email/confirm', { token: tokenOf(link.url) }, JSON_HEADERS)
      expect(await sessionOf(other)).toBeNull()
      expect(await sessionOf(mine)).toBeNull()
      expect((await sessionOf(sessionCookie(confirmed)))?.email).toBe('moved@example.com')
    }
    finally {
      await close()
    }
  })

  test(`#474 ${label}: a link opened in another browser names the address and waits for confirmation`, async () => {
    const { app, mails, request, auth, alice, close } = await asked()
    try {
      await request('phone@example.com')
      const link = (await settled(() => mails.filter(mail => mail.kind === 'change-email'), 1))[0]!
      const path = new URL(link.url).pathname + new URL(link.url).search
      app.clearCookies()
      expect(await (await app.get(path)).text()).toContain('phone@example.com')
      const unconfirmed = await app.post('/auth/change-email/confirm', { token: tokenOf(link.url) }, JSON_HEADERS)
      expect([unconfirmed.status, ((await unconfirmed.json()) as { code: string }).code]).toEqual([409, 'link.other-browser'])
      expect((await auth.store.getUserById(alice.id))!.email).toBe('alice@example.com')
      expect((await app.post('/auth/change-email/confirm', { token: tokenOf(link.url), confirm: 'other-browser' }, JSON_HEADERS)).status).toBe(200)
      expect((await auth.store.getUserById(alice.id))!.email).toBe('phone@example.com')
    }
    finally {
      await close()
    }
  })

  test(`#474 ${label}: a password change ends the pending link, and a form goes back with a notice`, async () => {
    const { app, mails, request, close } = await asked()
    try {
      await request('late@example.com')
      const link = (await settled(() => mails.filter(mail => mail.kind === 'change-email'), 1))[0]!
      await app.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-strong-password-456' }, JSON_HEADERS)
      expect((await app.post('/auth/change-email/confirm', { token: tokenOf(link.url) }, JSON_HEADERS)).status).toBe(400)

      const form = await app.submit('/auth/change-email', { email: 'form@example.com' }, { referer: 'http://localhost/account' })
      expect([form.status, form.headers.get('location')]).toEqual([303, '/account?notice=account.email-change-sent'])
    }
    finally {
      await close()
    }
  })
}
