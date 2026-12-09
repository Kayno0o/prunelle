// Findings of the independent review of @prunellejs/auth (0.11.6): each test names its finding.

import { describe, expect, test } from 'bun:test'
import { createAuth, generateTotpCode, memoryAuthStore } from '../../plugin-auth/src/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { minimalApp } = useTempFixtures('prunelle-auth-review-')
const SECRET = 'review-secret-must-be-at-least-32-bytes!!'
const json = { accept: 'application/json' }

function tokenOf(url: string): string {
  return new URL(url, 'http://localhost').searchParams.get('token')!
}

describe('H1: claiming an unverified account clears the squatter second factors', () => {
  async function squat(requireEmailVerification: boolean) {
    const store = memoryAuthStore()
    const mails: Array<{ url: string, kind: string }> = []
    const auth = createAuth({ store, secret: SECRET, site: 'http://localhost', requireEmailVerification, totp: true, passkeys: true, rateLimit: false, sendMail: (m) => { mails.push({ url: m.url, kind: m.kind }) } })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    const up = await app.post('/auth/signup', { email: 'victim@example.com', password: 'attacker-password-123' }, json)
    expect(up.status).toBe(requireEmailVerification ? 202 : 201)
    const user = (await store.getUserByEmail('victim@example.com'))!
    const setup = await auth.setupTotp(user.id)
    await auth.confirmTotp(user.id, generateTotpCode(setup.secret))
    await store.createPasskey!({ id: 'attacker-cred', userId: user.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
    expect(await store.getTotp!(user.id)).toBeDefined()
    return { store, auth, app, user, mails }
  }

  async function expectCleared(store: ReturnType<typeof memoryAuthStore>, userId: string) {
    expect(await store.getTotp!(userId)).toBeUndefined()
    expect(await store.listRecoveryCodes!(userId)).toEqual([])
    expect(await store.listPasskeys!(userId)).toEqual([])
  }

  test('a magic link', async () => {
    const { store, auth, app, user, mails } = await squat(false)
    await auth.sendMagicLink('victim@example.com', 'http://localhost')
    const res = await app.post('/auth/magic-link/verify', { token: tokenOf(mails.at(-1)!.url) }, json)
    expect(((await res.json()) as { twoFactorRequired?: boolean }).twoFactorRequired).toBeUndefined()
    await expectCleared(store, user.id)
  })

  test('a verify-email link', async () => {
    const { store, auth, app, user } = await squat(true)
    const url = await auth.sendVerificationEmail('victim@example.com', 'http://localhost')
    const res = await app.post('/auth/verify-email', { token: tokenOf(url) }, json)
    expect(res.status).toBe(200)
    await expectCleared(store, user.id)
  })

  test('a re-register of the address', async () => {
    const { store, app, user } = await squat(true)
    await app.post('/auth/signup', { email: 'victim@example.com', password: 'another-password-123' }, json)
    await expectCleared(store, user.id)
  })

  test('a password reset', async () => {
    const { store, auth, app, user } = await squat(true)
    const url = await auth.requestPasswordReset('victim@example.com', 'http://localhost')
    const res = await app.post('/auth/reset-password', { token: tokenOf(url!), password: 'brand-new-password-123' }, json)
    expect(res.status).toBe(200)
    await expectCleared(store, user.id)
  })
})
