import { afterAll, expect, test } from 'bun:test'
import { generateTotpCode } from '../../plugin-auth/src/index'
import { JSON_HEADERS, PASSWORD, securityApp, storeKinds } from './helpers/auth-security'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres } from './helpers/postgres-auth'

const { minimalApp } = useTempFixtures('prunelle-auth-notices-')
afterAll(dropIsolatedPostgres, 30_000)

// A notice goes out after the answer, so wait for it rather than for the response.
async function settled<T>(read: () => T[], count: number): Promise<T[]> {
  for (let i = 0; i < 100 && read().length < count; i++)
    await Bun.sleep(5)
  await Bun.sleep(20)
  return read()
}

for (const [label, makeStore] of storeKinds) {
  test(`#472 ${label}: a sign-in from a device the account has not used before mails its owner, a known device does not`, async () => {
    const { mails, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('alice@example.com', 'Agent/1')
      await signIn('alice@example.com', 'Agent/1')
      expect(await settled(() => mails, 1)).toEqual([])
      await signIn('alice@example.com', 'Agent/2')
      const sent = await settled(() => mails, 1)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ to: 'alice@example.com', kind: 'new-signin', event: { kind: 'signin', userAgent: 'Agent/2' } })
      expect(sent[0]!.text).toContain('Agent/2')
    }
    finally {
      await close()
    }
  })

  test(`#472 ${label}: the device a notice names is capped and stripped of control characters`, async () => {
    const { mails, signIn, close } = await securityApp(minimalApp(), makeStore)
    try {
      await signIn('alice@example.com', 'Agent/1')
      await signIn('alice@example.com', `Agent/2\u0007${'x'.repeat(500)}`)
      const [sent] = await settled(() => mails, 1)
      expect(sent!.kind).toBe('new-signin')
      expect(sent!.event?.userAgent).toBe(`Agent/2${'x'.repeat(193)}`)
      expect(sent!.text).toContain(`Agent/2${'x'.repeat(193)}`)
      expect(sent!.text).not.toContain('\u0007')
      expect(sent!.text).not.toContain('x'.repeat(194))
    }
    finally {
      await close()
    }
  })

  test(`#472 ${label}: a changed password and an added or removed factor each mail the owner with their own kind`, async () => {
    const { app, mails, signIn, close } = await securityApp(minimalApp(), makeStore, { totp: true })
    try {
      await signIn('alice@example.com')
      await app.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-strong-password-456' }, JSON_HEADERS)
      const setup = await (await app.post('/auth/totp/setup', {}, JSON_HEADERS)).json() as { secret: string }
      await app.post('/auth/totp/confirm', { code: generateTotpCode(setup.secret) }, JSON_HEADERS)
      await app.post('/auth/totp/disable', { code: generateTotpCode(setup.secret, Date.now() + 30_000) }, JSON_HEADERS)
      const sent = await settled(() => mails, 3)
      expect(sent.map(mail => mail.kind).toSorted()).toEqual(['factor-added', 'factor-removed', 'password-changed'])
      expect(sent.every(mail => mail.to === 'alice@example.com')).toBe(true)
    }
    finally {
      await close()
    }
  })

  test(`#472 ${label}: \`securityNotices\` turns kinds off one by one, or all at once`, async () => {
    const some = await securityApp(minimalApp(), makeStore, { securityNotices: { 'new-signin': false } })
    try {
      await some.signIn('alice@example.com', 'Agent/1')
      await some.signIn('alice@example.com', 'Agent/2')
      await some.app.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-strong-password-456' }, JSON_HEADERS)
      expect((await settled(() => some.mails, 1)).map(mail => mail.kind)).toEqual(['password-changed'])
    }
    finally {
      await some.close()
    }
    const none = await securityApp(minimalApp(), makeStore, { securityNotices: false })
    try {
      await none.signIn('alice@example.com', 'Agent/1')
      await none.signIn('alice@example.com', 'Agent/2')
      await none.app.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-strong-password-456' }, JSON_HEADERS)
      expect(await settled(() => none.mails, 1)).toEqual([])
    }
    finally {
      await none.close()
    }
  })
}
