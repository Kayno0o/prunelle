import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuth, generateTotpCode, memoryAuthStore } from '../../plugin-auth/src/index'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { testApp } from '../src/test/index'

const TMP = join(tmpdir(), `prunelle-auth-totp-${Date.now()}`)

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true })
})

function extractCookie(res: Response, name: string): string | undefined {
  for (const h of res.headers.getSetCookie()) {
    const pair = h.split(';')[0] ?? ''
    if (pair.startsWith(`${name}=`))
      return pair
  }
  return undefined
}

describe('@prunellejs/auth — TOTP Second Factor & Recovery Codes (#16)', () => {
  test('RFC 6238 SHA-1 TOTP test vectors match exact 6-digit outputs', () => {
    // ASCII "12345678901234567890" encoded in RFC 4648 base32
    const rfcSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
    expect(generateTotpCode(rfcSecret, 59 * 1000)).toBe('287082')
    expect(generateTotpCode(rfcSecret, 1111111109 * 1000)).toBe('081804')
    expect(generateTotpCode(rfcSecret, 1234567890 * 1000)).toBe('005924')
  })

  for (const [label, makeStore] of [
    ['memoryAuthStore', () => ({ store: memoryAuthStore(), db: undefined })],
    ['sqliteAuthStore', () => {
      const s = sqliteAuthStore(':memory:')
      return { store: s, db: s.db }
    }],
  ] as const) {
    test(`${label}: setup, encrypted storage, confirm, JSON & zero-JS form 2FA sign-in, replay protection, recovery codes, disable, and RGPD export/delete`, async () => {
      const appDir = join(TMP, `totp-${label}`)
      const routesDir = join(appDir, 'src', 'routes')
      mkdirSync(routesDir, { recursive: true })
      writeFileSync(join(routesDir, 'index.tsx'), 'export default function Home() { return <main>ok</main> }')

      const { store, db } = makeStore()
      const auth = createAuth({
        store,
        secret: 'totp-test-secret-must-be-at-least-32-bytes!',
        requireEmailVerification: false,
        rateLimit: { max: 100, windowMs: 60_000 },
        totp: { issuer: 'PrunelleTest' },
      })

      const origin = 'http://localhost'
      const app = await testApp({ root: appDir, plugins: [auth] })
      try {
        const user = await auth.createUser({
          email: 'alice@example.com',
          password: 'very-strong-password-123',
          emailVerified: true,
        })

        // Initial sign-in (no TOTP yet) opens a full session directly
        const login1 = await app.post('/auth/signin', {
          email: 'alice@example.com',
          password: 'very-strong-password-123',
        })
        expect(login1.status).toBe(200)
        const sessionCookie1 = extractCookie(login1, 'pru_session')
        expect(sessionCookie1).toBeDefined()

        // 1. Setup TOTP (authenticated)
        const setupRes = await app.fetch('/auth/totp/setup', {
          method: 'POST',
          headers: {
            'cookie': sessionCookie1!,
            'accept': 'application/json',
            'content-type': 'application/json',
            'origin': origin,
          },
          body: '{}',
        })
        expect(setupRes.status).toBe(200)
        const setupJson = await setupRes.json() as { ok: boolean, secret: string, otpauthUrl: string }
        expect(setupJson.ok).toBe(true)
        expect(setupJson.secret).toMatch(/^[A-Z2-7]{32}$/)
        expect(setupJson.otpauthUrl).toContain('otpauth://totp/PrunelleTest:')
        expect(setupJson.otpauthUrl).toContain(`secret=${setupJson.secret}`)
        expect(setupJson.otpauthUrl).toContain('issuer=PrunelleTest')

        // Verify raw secret is NEVER stored plaintext in store / SQLite
        const storedTotp = await store.getTotp!(user.id)
        expect(storedTotp).toBeDefined()
        expect(storedTotp!.enabled).toBe(false)
        expect(storedTotp!.encryptedSecret.startsWith('v1.')).toBe(true)
        expect(storedTotp!.encryptedSecret).not.toContain(setupJson.secret)
        if (db) {
          const row = db.query<{ encrypted_secret: string }, [string]>('SELECT encrypted_secret FROM prunelle_auth_totp WHERE user_id = ?').get(user.id)
          expect(row?.encrypted_secret).not.toContain(setupJson.secret)
        }

        // 2. Confirm with wrong code is rejected
        const badConfirm = await app.fetch('/auth/totp/confirm', {
          method: 'POST',
          headers: {
            'cookie': sessionCookie1!,
            'accept': 'application/json',
            'content-type': 'application/json',
            'origin': origin,
          },
          body: JSON.stringify({ code: '000000' }),
        })
        expect(badConfirm.status).toBe(400)

        // 3. Confirm with valid TOTP code enables TOTP and returns 10 recovery codes
        const confirmCode = generateTotpCode(setupJson.secret)
        const confirmRes = await app.fetch('/auth/totp/confirm', {
          method: 'POST',
          headers: {
            'cookie': sessionCookie1!,
            'accept': 'application/json',
            'content-type': 'application/json',
            'origin': origin,
          },
          body: JSON.stringify({ code: confirmCode }),
        })
        expect(confirmRes.status).toBe(200)
        const confirmJson = await confirmRes.json() as { ok: boolean, enabled: boolean, recoveryCodes: string[] }
        expect(confirmJson.enabled).toBe(true)
        expect(confirmJson.recoveryCodes).toHaveLength(10)
        for (const rc of confirmJson.recoveryCodes)
          expect(rc).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)

        // Replay of the exact confirmation TOTP code within the same 30s step MUST be rejected
        const replayCheck = await auth.verifyTotp(user.id, confirmCode)
        expect(replayCheck.valid).toBe(false)

        // 4. JSON sign-in with TOTP enabled issues pending 2FA cookie and NO session cookie
        const jsonSignin = await app.post('/auth/signin', {
          email: 'alice@example.com',
          password: 'very-strong-password-123',
        })
        expect(jsonSignin.status).toBe(200)
        const jsonSigninBody = await jsonSignin.json() as { ok: boolean, twoFactorRequired: boolean, methods: string[], userId: string }
        expect(jsonSigninBody).toEqual({
          ok: true,
          twoFactorRequired: true,
          methods: ['totp'],
          userId: user.id,
        })
        expect(extractCookie(jsonSignin, 'pru_session')).toBeUndefined()
        const pendingCookie = extractCookie(jsonSignin, 'pru_session_2fa')
        expect(pendingCookie).toBeDefined()

        // Pending 2FA cookie alone does NOT authenticate /auth/session
        const unauthSession = await app.fetch('/auth/session', { headers: { cookie: pendingCookie! } })
        expect((await unauthSession.json() as { user: unknown }).user).toBeNull()

        // 5. Verify 2FA with next-step TOTP code (+30s window) opens full session
        const nextStepCode = generateTotpCode(setupJson.secret, Date.now() + 30_000)
        const verifyRes = await app.fetch('/auth/totp/verify', {
          method: 'POST',
          headers: {
            'cookie': pendingCookie!,
            'accept': 'application/json',
            'content-type': 'application/json',
            'origin': origin,
          },
          body: JSON.stringify({ code: nextStepCode }),
        })
        expect(verifyRes.status).toBe(200)
        const verifyJson = await verifyRes.json() as { ok: boolean, user: { email: string }, usedRecoveryCode: boolean }
        expect(verifyJson.user.email).toBe('alice@example.com')
        expect(verifyJson.usedRecoveryCode).toBe(false)
        const verifiedSessionCookie = extractCookie(verifyRes, 'pru_session')
        expect(verifiedSessionCookie).toBeDefined()

        // 6. Zero-JS HTML form flow + single-use recovery code!
        const formSignin = await app.fetch('/auth/signin', {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'accept': 'text/html',
            'origin': origin,
          },
          body: new URLSearchParams({
            email: 'alice@example.com',
            password: 'very-strong-password-123',
            next: '/account',
          }).toString(),
        })
        expect(formSignin.status).toBe(303)
        expect(formSignin.headers.get('location')).toBe('/auth/totp/verify?next=%2Faccount')
        const formPendingCookie = extractCookie(formSignin, 'pru_session_2fa')
        expect(formPendingCookie).toBeDefined()

        // GET /auth/totp/verify serves zero-JS HTML form
        const verifyPage = await app.fetch('/auth/totp/verify?next=%2Faccount', {
          headers: { cookie: formPendingCookie!, accept: 'text/html' },
        })
        expect(verifyPage.status).toBe(200)
        const verifyHtml = await verifyPage.text()
        expect(verifyHtml).toContain('<form method="post"')
        expect(verifyHtml).not.toContain('<script')
        expect(verifyHtml).not.toContain('<style')
        // The page sends its address to its own form post, which goes back to it on a wrong code.
        expect(verifyHtml).toContain('<meta name="referrer" content="same-origin">')
        expect(verifyHtml).not.toContain('role="alert"')
        const wrongCode = await app.fetch('/auth/totp/verify', {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'cookie': formPendingCookie!,
            'content-type': 'application/x-www-form-urlencoded',
            'accept': 'text/html',
            'origin': origin,
            'referer': `${origin}/auth/totp/verify?next=%2Faccount`,
          },
          body: new URLSearchParams({ code: 'not-a-code', redirect: '/account' }).toString(),
        })
        expect(wrongCode.status).toBe(303)
        expect(wrongCode.headers.get('location')).toBe('/auth/totp/verify?next=%2Faccount&error=totp.invalid-code')
        const retryHtml = await (await app.fetch(wrongCode.headers.get('location')!, { headers: { cookie: formPendingCookie!, accept: 'text/html' } })).text()
        expect(retryHtml).toContain('aria-invalid="true" aria-describedby="code-error"')
        expect(retryHtml).toContain('<p id="code-error" role="alert">Invalid verification code</p>')

        // Submit recovery code via HTML form POST
        const recoveryCode = confirmJson.recoveryCodes[0]!
        const formVerify = await app.fetch('/auth/totp/verify', {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'cookie': formPendingCookie!,
            'content-type': 'application/x-www-form-urlencoded',
            'accept': 'text/html',
            'origin': origin,
          },
          body: new URLSearchParams({ code: recoveryCode, redirect: '/account' }).toString(),
        })
        expect(formVerify.status).toBe(303)
        expect(formVerify.headers.get('location')).toBe('/account')
        const formSessionCookie = extractCookie(formVerify, 'pru_session')
        expect(formSessionCookie).toBeDefined()

        // Reusing the same recovery code MUST fail
        const reuseRecovery = await auth.verifyTotp(user.id, recoveryCode)
        expect(reuseRecovery.valid).toBe(false)

        // 7. RGPD exportUser includes TOTP metadata without secrets and counts remaining recovery codes (9)
        const exported = await auth.exportUser(user.id)
        expect(exported).not.toBeNull()
        expect(exported!.totp).toEqual({
          enabled: true,
          createdAt: storedTotp!.createdAt,
          recoveryCodesRemaining: 9,
        })
        expect(JSON.stringify(exported)).not.toContain(setupJson.secret)
        expect(JSON.stringify(exported)).not.toContain(confirmJson.recoveryCodes[1]!)

        // Regenerate recovery codes replaces old ones
        const freshCodes = await auth.regenerateRecoveryCodes(user.id)
        expect(freshCodes).toHaveLength(10)
        expect((await auth.verifyTotp(user.id, confirmJson.recoveryCodes[1]!)).valid).toBe(false)

        // 8. Disable TOTP via HTTP POST using a fresh recovery code
        const badDisable = await app.fetch('/auth/totp/disable', {
          method: 'POST',
          headers: {
            'cookie': formSessionCookie!,
            'accept': 'application/json',
            'content-type': 'application/json',
            'origin': origin,
          },
          body: JSON.stringify({ code: 'WRONG-CODE' }),
        })
        expect(badDisable.status).toBe(401)

        const disableRes = await app.fetch('/auth/totp/disable', {
          method: 'POST',
          headers: {
            'cookie': formSessionCookie!,
            'accept': 'application/json',
            'content-type': 'application/json',
            'origin': origin,
          },
          body: JSON.stringify({ code: freshCodes[0]! }),
        })
        expect(disableRes.status).toBe(200)
        expect((await disableRes.json() as { enabled: boolean }).enabled).toBe(false)

        // Sign-in now opens session directly again
        const postDisableSignin = await app.post('/auth/signin', {
          email: 'alice@example.com',
          password: 'very-strong-password-123',
        })
        expect(postDisableSignin.status).toBe(200)
        const postDisableBody = await postDisableSignin.json() as { user?: { email: string }, twoFactorRequired?: boolean }
        expect(postDisableBody.twoFactorRequired).toBeUndefined()
        expect(postDisableBody.user?.email).toBe('alice@example.com')

        // Re-enable briefly to verify deleteUser cascades TOTP & recovery codes
        const setup2 = await auth.setupTotp(user.id)
        await auth.confirmTotp(user.id, generateTotpCode(setup2.secret))
        await auth.deleteUser(user.id)
        expect(await store.getTotp!(user.id)).toBeUndefined()
        expect(await store.listRecoveryCodes!(user.id)).toEqual([])
      }
      finally {
        await app.dispose()
        auth.dispose()
      }
    })
  }

  for (const kind of ['memory', 'sqlite'] as const) {
    test(`${kind}: concurrent verifyTotp accepts a code only once and does not undo concurrent deleteTotp (#150)`, async () => {
      const store = kind === 'memory'
        ? memoryAuthStore()
        : sqliteAuthStore(join(TMP, `totp-race-${kind}.sqlite`))
      const auth = createAuth({
        store,
        secret: 'totp-race-test-secret-at-least-32-bytes!',
        requireEmailVerification: false,
      })
      try {
        const u = await auth.createUser({ email: 'race@example.com', password: 'longpassword123', emailVerified: true })
        const s = await auth.setupTotp(u.id)
        await auth.confirmTotp(u.id, generateTotpCode(s.secret))

        // 1. Concurrent verifications of the same code: exactly 1 valid, 2 refused
        const nextCode = generateTotpCode(s.secret, Date.now() + 30_000)
        const results = await Promise.all([1, 2, 3].map(() => auth.verifyTotp(u.id, nextCode)))
        expect(results.filter(r => r.valid)).toHaveLength(1)
        expect(results.filter(r => !r.valid)).toHaveLength(2)

        // 2. Concurrent deleteTotp during verifyTotp must not be undone by a stale write-back
        const u2 = await auth.createUser({ email: 'delrace@example.com', password: 'longpassword123', emailVerified: true })
        const s2 = await auth.setupTotp(u2.id)
        await auth.confirmTotp(u2.id, generateTotpCode(s2.secret))
        const nextCode2 = generateTotpCode(s2.secret, Date.now() + 30_000)

        const verifyPromise = auth.verifyTotp(u2.id, nextCode2)
        // deleteTotp executes synchronously while verifyTotp is awaiting decryptSecret()
        await store.deleteTotp!(u2.id)
        const verifyRes = await verifyPromise
        expect(verifyRes.valid).toBe(false)
        expect(await store.getTotp!(u2.id)).toBeUndefined()
      }
      finally {
        auth.dispose()
      }
    })
  }
})
