import { expect, spyOn, test } from 'bun:test'
import { createAuth, generateTotpCode } from '../../plugin-auth/src/index'
import { registerPasskey } from '../../plugin-auth/src/passkey-client'
import { exportUserDataZip, userDataZipResponse } from '../src/server/user-data-export'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { minimalApp } = useTempFixtures('prunelle-auth-step-up-')

const PASSWORD = 'strong-password-alice-123'

function sessionCookie(res: Response): string {
  const pair = res.headers.getSetCookie().map(h => h.split(';')[0] ?? '').find(p => p.startsWith('pru_session='))
  if (pair === undefined)
    throw new Error('no session cookie')
  return pair
}

async function signedInApp(options: { stepUp?: boolean, rateLimit?: { twoFactorFailuresPerAccount: number } | false, totp?: boolean, sessionTtlSeconds?: number, absoluteTtlSeconds?: number }) {
  const auth = createAuth({ secret: 'step-up-476-secret-at-least-32-bytes-long!', requireEmailVerification: false, totp: options.totp ?? false, passkeys: true, rateLimit: options.rateLimit ?? false, ...(options.stepUp !== undefined ? { stepUp: options.stepUp } : {}), ...(options.sessionTtlSeconds !== undefined ? { sessionTtlSeconds: options.sessionTtlSeconds } : {}), ...(options.absoluteTtlSeconds !== undefined ? { absoluteTtlSeconds: options.absoluteTtlSeconds } : {}) })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  const alice = await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
  const cookie = sessionCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: PASSWORD }))
  app.clearCookies()
  const post = (path: string, body: Record<string, unknown> = {}, as = cookie) => app.fetch(path, { method: 'POST', headers: { cookie: as, 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }, body: JSON.stringify(body) })
  // Runs `fn` with the clock 11 minutes on, so the session opened above is past `FRESH_SIGNIN_MS`.
  const stale = async <T>(fn: (now: number) => Promise<T>): Promise<T> => {
    const spy = spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60_000)
    try {
      return await fn(Date.now())
    }
    finally {
      spy.mockRestore()
    }
  }
  const enrolTotp = async () => {
    const { secret } = await (await post('/auth/totp/setup')).json() as { secret: string }
    const confirmed = await post('/auth/totp/confirm', { code: generateTotpCode(secret) })
    return { secret, recoveryCodes: (await confirmed.json() as { recoveryCodes: string[] }).recoveryCodes, cookie: sessionCookie(confirmed) }
  }
  return { auth, app, alice, cookie, post, stale, enrolTotp }
}

test('#476 without `stepUp`, a stale session is refused whatever password or code it sends', async () => {
  const { auth, app, post, stale } = await signedInApp({})
  try {
    await stale(async () => {
      const res = await post('/auth/me/export', { currentPassword: PASSWORD })
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ code: 'reauth-required' })
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#476 with `stepUp`, a stale session proves itself with the current password sent with the change', async () => {
  const { auth, app, post, stale, alice } = await signedInApp({ stepUp: true })
  try {
    await stale(async () => {
      const none = await post('/auth/me/export')
      expect(none.status).toBe(403)
      expect(await none.json()).toMatchObject({ code: 'reauth-required', methods: ['currentPassword'] })
      expect((await post('/auth/me/export', { currentPassword: 'not-the-password-at-all' })).status).toBe(401)
      const exported = await post('/auth/me/export', { currentPassword: PASSWORD })
      expect(exported.status).toBe(200)
      expect(await exported.json()).toMatchObject({ user: { id: alice.id } })
      expect((await post('/auth/passkeys/register/options', { currentPassword: PASSWORD })).status).toBe(200)
    })
    // A fresh session still needs nothing sent.
    expect((await post('/auth/me/export')).status).toBe(200)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#476 wrong passwords sent to prove a change count in the account\'s failure limits', async () => {
  const { auth, app, post, stale } = await signedInApp({ stepUp: true, rateLimit: { twoFactorFailuresPerAccount: 3 } })
  try {
    await stale(async () => {
      const statuses: number[] = []
      for (let i = 0; i < 12; i++)
        statuses.push((await post('/auth/me/export', { currentPassword: 'not-the-password-at-all' })).status)
      expect(statuses.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 401))
      expect(statuses.slice(10)).toEqual([429, 429])
      // Locked: even the right password is refused until the window passes.
      expect((await post('/auth/me/export', { currentPassword: PASSWORD })).status).toBe(429)
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#476 with TOTP, a stale session is proven by a current code or recovery code, wrong codes count, and a password alone never replaces the code the second-factor routes ask for', async () => {
  const { auth, app, post, stale, enrolTotp } = await signedInApp({ stepUp: true, totp: true, rateLimit: { twoFactorFailuresPerAccount: 3 } })
  try {
    const { secret, recoveryCodes, cookie } = await enrolTotp()
    await stale(async (now) => {
      expect((await post('/auth/me/export', {}, cookie)).status).toBe(403)
      expect((await post('/auth/me/export', { code: '000000' }, cookie)).status).toBe(401)
      expect((await post('/auth/me/export', { code: recoveryCodes[0] }, cookie)).status).toBe(200)
      // A recovery code is spent by the proof.
      expect((await post('/auth/me/export', { code: recoveryCodes[0] }, cookie)).status).toBe(401)

      // The recovery-codes route asks for the code whatever else proves the session.
      expect((await post('/auth/totp/recovery-codes', { currentPassword: PASSWORD }, cookie)).status).toBe(400)
      const regenerated = await post('/auth/totp/recovery-codes', { code: generateTotpCode(secret, now) }, cookie)
      expect(regenerated.status).toBe(200)

      // Two wrong codes above plus this one reach the limit of 3.
      expect((await post('/auth/me/export', { code: '111111' }, cookie)).status).toBe(429)
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#476 the code `/totp/disable` asks for also proves a stale session when `stepUp` is on', async () => {
  const { auth, app, post, stale, enrolTotp } = await signedInApp({ stepUp: true, totp: true })
  try {
    const { recoveryCodes, cookie } = await enrolTotp()
    await stale(async () => {
      expect((await post('/auth/totp/disable', { code: '000000' }, cookie)).status).toBe(401)
      expect((await post('/auth/totp/disable', { code: recoveryCodes[0] }, cookie)).status).toBe(200)
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

// Runs the browser helper against the real routes with a stand-in authenticator, and answers the status of each request it made.
async function registerPasskeyAs(app: Awaited<ReturnType<typeof testApp>>, cookie: string, proof: { code?: string, currentPassword?: string }): Promise<{ statuses: number[], error: string }> {
  const statuses: number[] = []
  const bridge = async (url: RequestInfo | URL, init?: RequestInit) => {
    const res = await app.fetch(String(url), { ...init, headers: { ...init?.headers as Record<string, string>, cookie, origin: 'http://localhost' } })
    statuses.push(res.status)
    return res
  }
  const globals = globalThis as Record<string, unknown>
  const saved = { window: globals.window, PublicKeyCredential: globals.PublicKeyCredential, credentials: Object.getOwnPropertyDescriptor(navigator, 'credentials') }
  const buffer = (): ArrayBuffer => new Uint8Array([1, 2, 3, 4]).buffer
  Object.assign(globals, { window: globals, PublicKeyCredential: class {} })
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: { get: async () => null, create: async () => ({ id: 'AQIDBA', rawId: buffer(), response: { clientDataJSON: buffer(), attestationObject: buffer() } }) },
  })
  try {
    await registerPasskey({ fetch: bridge as typeof fetch, ...proof })
    return { statuses, error: '' }
  }
  catch (err) {
    return { statuses, error: err instanceof Error ? err.message : String(err) }
  }
  finally {
    Object.assign(globals, { window: saved.window, PublicKeyCredential: saved.PublicKeyCredential })
    if (saved.credentials)
      Object.defineProperty(navigator, 'credentials', saved.credentials)
    else
      delete (navigator as unknown as Record<string, unknown>).credentials
  }
}

test('#476 registerPasskey() sends the current password with both calls, so a stale session with `stepUp` can add a passkey', async () => {
  const { auth, app, cookie, stale } = await signedInApp({ stepUp: true })
  try {
    await stale(async () => {
      // The stand-in's attestation is refused, but only once the proof has passed.
      const { statuses } = await registerPasskeyAs(app, cookie, { currentPassword: PASSWORD })
      expect(statuses).toEqual([200, 400])
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#544 a factor change keeps the sign-in time of the session it replaces, so it is not fresh again', async () => {
  const { auth, app, post, stale } = await signedInApp({ stepUp: true })
  try {
    await stale(async () => {
      expect((await post('/auth/me/export')).status).toBe(403)
      const changed = await post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-strong-password-456' })
      expect(changed.status).toBe(200)
      expect((await post('/auth/me/export', {}, sessionCookie(changed))).status).toBe(403)
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#544 a factor change does not extend the absolute session lifetime, which still counts from the original sign-in', async () => {
  const { auth, app, post } = await signedInApp({ stepUp: true, sessionTtlSeconds: 3600, absoluteTtlSeconds: 3600 })
  const at = async <T>(minutes: number, fn: () => Promise<T>): Promise<T> => {
    const spy = spyOn(Date, 'now').mockReturnValue(Date.now() + minutes * 60_000)
    try {
      return await fn()
    }
    finally {
      spy.mockRestore()
    }
  }
  try {
    const renewed = await at(30, async () => {
      const changed = await post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'another-strong-password-456' })
      expect(changed.status).toBe(200)
      return sessionCookie(changed)
    })
    await at(61, async () => {
      const answer = await (await app.fetch('/auth/session', { headers: { cookie: renewed, accept: 'application/json' } })).json() as { user: unknown }
      expect(answer.user).toBeNull()
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#476 registerPasskey() sends a TOTP code with both calls, and the options call does not spend it', async () => {
  const { auth, app, stale, enrolTotp } = await signedInApp({ stepUp: true, totp: true })
  try {
    const { secret, cookie } = await enrolTotp()
    await stale(async (now) => {
      const { statuses } = await registerPasskeyAs(app, cookie, { code: generateTotpCode(secret, now) })
      expect(statuses).toEqual([200, 400])
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('RGPD Article 20 ZIP export builds a valid archive and sanitizes traversal file names', async () => {
  const bytes = await exportUserDataZip(
    {
      account: { id: 'u1', email: 'alice@example.com' },
      sessions: [{ id: 's1' }],
      data: { orders: [{ id: 'o1', total: 42 }] },
    },
    {
      files: {
        '../escape.txt': 'nope',
        'receipts/2026.txt': 'ok',
      },
    },
  )
  // PKZIP local file header signature (PK\x03\x04)
  expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([0x50, 0x4B, 0x03, 0x04])
  const entries = await new Bun.Archive(bytes).files()
  expect([...entries.keys()].sort()).toEqual([
    'README.txt',
    'account.json',
    'data/orders.json',
    'files/escape.txt',
    'files/receipts/2026.txt',
    'sessions.json',
  ])
  expect(JSON.parse(await entries.get('account.json')!.text())).toEqual({
    account: { id: 'u1', email: 'alice@example.com' },
    sessions: [{ id: 's1' }],
    data: { orders: [{ id: 'o1', total: 42 }] },
  })
  expect(JSON.parse(await entries.get('data/orders.json')!.text())).toEqual([{ id: 'o1', total: 42 }])
  expect(await entries.get('files/receipts/2026.txt')!.text()).toBe('ok')

  const res = await userDataZipResponse({ account: { id: 'u1' } }, { filename: 'my-data.zip' })
  expect(res.headers.get('content-type')).toBe('application/zip')
  expect(res.headers.get('content-disposition')).toBe('attachment; filename="my-data.zip"')
  expect(res.headers.get('cache-control')).toBe('no-store')
})

test('auth /auth/me/export serves a ZIP via ?format=zip or Accept: application/zip while keeping JSON default and stepUp enforcement', async () => {
  const { auth, app, alice, cookie, stale } = await signedInApp({ stepUp: true })
  try {
    const directZip = await auth.exportUserZip(alice.id)
    expect(directZip).not.toBeNull()
    const directFiles = await new Bun.Archive(directZip!).files()
    expect(JSON.parse(await directFiles.get('user.json')!.text())).toMatchObject({ email: 'alice@example.com' })
    expect(JSON.parse(await directFiles.get('account.json')!.text())).toMatchObject({ user: { email: 'alice@example.com' } })

    const jsonRes = await app.fetch('/auth/me/export', { headers: { cookie, accept: 'application/json' } })
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.headers.get('content-type')).toContain('application/json')

    const queryZipRes = await app.fetch('/auth/me/export?format=zip', { headers: { cookie } })
    expect(queryZipRes.status).toBe(200)
    expect(queryZipRes.headers.get('content-type')).toBe('application/zip')
    expect(queryZipRes.headers.get('content-disposition')).toBe('attachment; filename="account.zip"')
    const queryFiles = await new Bun.Archive(new Uint8Array(await queryZipRes.arrayBuffer())).files()
    expect(JSON.parse(await queryFiles.get('user.json')!.text())).toMatchObject({ email: 'alice@example.com' })

    const acceptZipRes = await app.fetch('/auth/me/export', { headers: { cookie, accept: 'application/zip' } })
    expect(acceptZipRes.status).toBe(200)
    expect(acceptZipRes.headers.get('content-type')).toBe('application/zip')

    await stale(async () => {
      const blocked = await app.fetch('/auth/me/export?format=zip', { headers: { cookie, accept: 'application/json' } })
      expect(blocked.status).toBe(403)
    })
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})
