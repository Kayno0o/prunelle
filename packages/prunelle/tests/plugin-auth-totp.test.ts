import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuth, generateTotpCode, memoryAuthStore, oauthProvider } from '../../plugin-auth/src/index'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { postgresAuthStores } from './helpers/postgres-auth'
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
    ...postgresAuthStores().map(([name, make]) => [name, () => ({ store: make(), db: undefined })] as const),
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

  test('magic link (JSON & form) and OAuth callbacks enforce TOTP 2FA when enabled, leaving non-2FA accounts unchanged (#237)', async () => {
    const appDir = join(TMP, 'totp-all-paths-237')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')

    let oauthEmail = 'alice@example.com'
    let oauthId = 'oauth-alice'
    const mockOAuth = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/authorize') {
          const cb = new URL(url.searchParams.get('redirect_uri')!)
          cb.searchParams.set('code', 'code-237')
          cb.searchParams.set('state', url.searchParams.get('state') ?? '')
          return Response.redirect(cb.toString(), 302)
        }
        if (url.pathname === '/token')
          return Response.json({ access_token: 'tok-237' })
        return new Response('not found', { status: 404 })
      },
    })
    const oauthOrigin = `http://127.0.0.1:${mockOAuth.port}`
    const makeProvider = (id: string) => oauthProvider({
      id,
      clientId: 'cid',
      clientSecret: 'csec',
      authorizeUrl: `${oauthOrigin}/authorize`,
      tokenUrl: `${oauthOrigin}/token`,
      scopes: ['email'],
      fetchProfile: async () => ({ id: `${id}-${oauthId}`, email: oauthEmail, emailVerified: true }),
    })

    const auth = createAuth({
      store: memoryAuthStore(),
      secret: 'totp-all-paths-237-secret-at-least-32b!',
      requireEmailVerification: false,
      rateLimit: false,
      totp: true,
      providers: [makeProvider('github'), makeProvider('google'), makeProvider('discord')],
    })
    const origin = 'http://localhost'
    const app = await testApp({ root: appDir, plugins: [auth] })
    try {
      const alice = await auth.createUser({ email: 'alice@example.com', password: 'longpassword123', emailVerified: true })
      await auth.createUser({ email: 'plain@example.com', password: 'longpassword123', emailVerified: true })
      const setup = await auth.setupTotp(alice.id)
      const { recoveryCodes } = await auth.confirmTotp(alice.id, generateTotpCode(setup.secret))

      // 1. Magic link (JSON) with TOTP enabled -> 200 twoFactorRequired, pru_session_2fa only, no pru_session
      const mlUrl1 = await auth.sendMagicLink('alice@example.com', origin, '/dashboard')
      const mlJson = await app.fetch('/auth/magic-link/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json', 'origin': origin },
        body: JSON.stringify({ token: new URL(mlUrl1).searchParams.get('token'), redirect: '/dashboard' }),
      })
      expect(mlJson.status).toBe(200)
      expect(extractCookie(mlJson, 'pru_session')).toBeUndefined()
      const mlPending1 = extractCookie(mlJson, 'pru_session_2fa')
      expect(mlPending1).toBeDefined()
      expect(await mlJson.json()).toEqual({ ok: true, twoFactorRequired: true, methods: ['totp'], userId: alice.id })

      // Completing 2FA with next TOTP code opens session
      const nextCode = generateTotpCode(setup.secret, Date.now() + 30_000)
      const mlComplete1 = await app.fetch('/auth/totp/verify', {
        method: 'POST',
        headers: { 'cookie': mlPending1!, 'content-type': 'application/json', 'accept': 'application/json', 'origin': origin },
        body: JSON.stringify({ code: nextCode }),
      })
      expect(mlComplete1.status).toBe(200)
      expect(extractCookie(mlComplete1, 'pru_session')).toBeDefined()

      // 2. Magic link (HTML form) with TOTP enabled -> 303 redirect to /auth/totp/verify?next=... with pru_session_2fa
      const mlUrl2 = await auth.sendMagicLink('alice@example.com', origin, '/billing')
      const mlForm = await app.fetch('/auth/magic-link/verify', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept': 'text/html', 'origin': origin },
        body: new URLSearchParams({ token: new URL(mlUrl2).searchParams.get('token')!, redirect: '/billing' }).toString(),
      })
      expect(mlForm.status).toBe(303)
      expect(mlForm.headers.get('location')).toBe('/auth/totp/verify?next=%2Fbilling')
      expect(extractCookie(mlForm, 'pru_session')).toBeUndefined()
      const mlPending2 = extractCookie(mlForm, 'pru_session_2fa')
      expect(mlPending2).toBeDefined()

      // Completing form 2FA with recovery code opens session and redirects to /billing
      const mlComplete2 = await app.fetch('/auth/totp/verify', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'cookie': mlPending2!, 'content-type': 'application/x-www-form-urlencoded', 'accept': 'text/html', 'origin': origin },
        body: new URLSearchParams({ code: recoveryCodes[0]! }).toString(),
      })
      expect(mlComplete2.status).toBe(303)
      expect(mlComplete2.headers.get('location')).toBe('/billing')
      expect(extractCookie(mlComplete2, 'pru_session')).toBeDefined()

      // 3. Magic link for user WITHOUT 2FA opens session directly (unchanged)
      const mlPlainUrl = await auth.sendMagicLink('plain@example.com', origin)
      const mlPlain = await app.fetch('/auth/magic-link/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json', 'origin': origin },
        body: JSON.stringify({ token: new URL(mlPlainUrl).searchParams.get('token') }),
      })
      expect(mlPlain.status).toBe(200)
      expect(extractCookie(mlPlain, 'pru_session')).toBeDefined()
      expect(extractCookie(mlPlain, 'pru_session_2fa')).toBeUndefined()

      // 4. Every OAuth provider callback for Alice (TOTP enabled) challenges for 2FA instead of opening a session
      for (const [idx, providerId] of (['github', 'google', 'discord'] as const).entries()) {
        app.clearCookies()
        oauthEmail = 'alice@example.com'
        oauthId = 'oauth-alice'
        const start = await app.get(`/auth/oauth/${providerId}?redirect=/app`)
        expect(start.status).toBe(302)
        const cb = new URL((await fetch(start.headers.get('location')!, { redirect: 'manual' })).headers.get('location')!)
        const cbRes = await app.get(cb.pathname + cb.search, { accept: 'text/html' })
        expect(cbRes.status).toBe(302)
        expect(cbRes.headers.get('location')).toBe('/auth/totp/verify?next=%2Fapp')
        expect(extractCookie(cbRes, 'pru_session')).toBeUndefined()
        const oauthPending = extractCookie(cbRes, 'pru_session_2fa')
        expect(oauthPending).toBeDefined()

        // Complete OAuth 2FA with a recovery code
        const complete = await app.fetch('/auth/totp/verify', {
          method: 'POST',
          headers: { 'cookie': oauthPending!, 'content-type': 'application/json', 'accept': 'application/json', 'origin': origin },
          body: JSON.stringify({ code: recoveryCodes[idx + 1]! }),
        })
        expect(complete.status).toBe(200)
        expect(extractCookie(complete, 'pru_session')).toBeDefined()
      }

      // 5. OAuth callback for user WITHOUT 2FA opens session directly (unchanged)
      app.clearCookies()
      oauthEmail = 'plain@example.com'
      oauthId = 'oauth-plain'
      const plainStart = await app.get('/auth/oauth/github?redirect=/home')
      const plainCb = new URL((await fetch(plainStart.headers.get('location')!, { redirect: 'manual' })).headers.get('location')!)
      const plainCbRes = await app.get(plainCb.pathname + plainCb.search, { accept: 'text/html' })
      expect(plainCbRes.status).toBe(302)
      expect(plainCbRes.headers.get('location')).toBe('/home')
      expect(extractCookie(plainCbRes, 'pru_session')).toBeDefined()
      expect(extractCookie(plainCbRes, 'pru_session_2fa')).toBeUndefined()
    }
    finally {
      mockOAuth.stop(true)
      await app.dispose()
      auth.dispose()
    }
  })
})

test('a signed auth cookie of another kind is refused as the pending 2FA cookie, with a 401 (#313)', async () => {
  const appDir = join(TMP, 'cookie-purpose-313')
  mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
  writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
  const secret = 'cookie-purpose-313-secret-at-least-32-bytes!'
  const auth = createAuth({ secret, requireEmailVerification: false, rateLimit: false, totp: true })
  const app = await testApp({ root: appDir, plugins: [auth] })
  try {
    // A passkey 2FA challenge cookie as signed before the purpose binding: it carries a userId and an exp, as the pending 2FA cookie does.
    const encoded = Buffer.from(JSON.stringify({ challenge: 'c', purpose: '2fa', userId: 'u1', exp: Date.now() + 60_000 })).toString('base64url')
    const forged = `${encoded}.${new Bun.CryptoHasher('sha256', secret).update(encoded).digest().toString('base64url')}`
    expect((await app.fetch('/auth/totp/verify', { headers: { cookie: `pru_session_2fa=${forged}`, accept: 'application/json' } })).status).toBe(401)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('a recovery code cannot be checked against a leaked record without the app secret, and codes stored before still work (#313)', async () => {
  const store = memoryAuthStore()
  const auth = createAuth({ secret: 'recovery-313-secret-at-least-32-bytes-long!', store, requireEmailVerification: false, rateLimit: false })
  try {
    const user = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
    const { secret } = await auth.setupTotp(user.id)
    const { recoveryCodes } = await auth.confirmTotp(user.id, generateTotpCode(secret))
    const records = await store.listRecoveryCodes!(user.id)
    const leakedCheck = (code: string) => records.some(r => r.codeHash === new Bun.CryptoHasher('sha256').update(`${r.salt}:${code.replace('-', '')}`).digest('hex'))
    expect(recoveryCodes.some(leakedCheck)).toBe(false)
    expect(await auth.verifyTotp(user.id, recoveryCodes[0]!)).toEqual({ valid: true, method: 'recovery' })

    const legacySalt = 'legacysalt'
    await store.setRecoveryCodes!(user.id, [{ id: 'legacy', userId: user.id, salt: legacySalt, codeHash: new Bun.CryptoHasher('sha256').update(`${legacySalt}:ABCD2345`).digest('hex'), createdAt: Date.now() }])
    expect(await auth.verifyTotp(user.id, 'abcd-2345')).toEqual({ valid: true, method: 'recovery' })
  }
  finally {
    auth.dispose()
  }
})

test('adding or removing a factor needs a fresh sign-in and signs out the other sessions; recovery codes regenerate over HTTP (#313)', async () => {
  const appDir = join(TMP, 'fresh-factor-313')
  mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
  writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
  const auth = createAuth({ secret: 'fresh-factor-313-secret-at-least-32-bytes!', requireEmailVerification: false, rateLimit: false, totp: true, passkeys: true })
  const app = await testApp({ root: appDir, plugins: [auth] })
  const realNow = Date.now()
  try {
    const alice = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
    const signIn = async () => {
      const cookie = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' }), 'pru_session')!
      app.clearCookies()
      return cookie
    }
    const here = await signIn()
    const elsewhere = await signIn()
    const post = (path: string, cookie: string, body: Record<string, unknown> = {}) => app.fetch(path, { method: 'POST', headers: { cookie, 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }, body: JSON.stringify(body) })

    const { secret } = await (await post('/auth/totp/setup', here)).json() as { secret: string }
    const confirmed = await post('/auth/totp/confirm', here, { code: generateTotpCode(secret) })
    expect(confirmed.status).toBe(200)
    const { recoveryCodes } = await confirmed.json() as { recoveryCodes: string[] }
    const current = extractCookie(confirmed, 'pru_session')!
    expect((await post('/auth/totp/setup', elsewhere)).status).toBe(401)

    const stale = spyOn(Date, 'now').mockReturnValue(realNow + 11 * 60_000)
    try {
      for (const path of ['/auth/totp/disable', '/auth/totp/recovery-codes', '/auth/passkeys/register/options', '/auth/passkeys/delete']) {
        const res = await post(path, current, { code: recoveryCodes[0], credentialId: 'x' })
        expect([path, res.status, (await res.json() as { code?: string }).code]).toEqual([path, 403, 'reauth-required'])
      }
    }
    finally {
      stale.mockRestore()
    }

    const regenerated = await post('/auth/totp/recovery-codes', current)
    expect(regenerated.status).toBe(200)
    const fresh = (await regenerated.json() as { recoveryCodes: string[] }).recoveryCodes
    expect(fresh).toHaveLength(recoveryCodes.length)
    expect(fresh).not.toContain(recoveryCodes[0])
    expect((await auth.verifyTotp(alice.id, recoveryCodes[0]!)).valid).toBe(false)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#313 wrong second-factor codes are limited per account across addresses, and the pending cookie dies past the limit', async () => {
  const appDir = join(TMP, 'code-limit-313')
  mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
  writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
  const auth = createAuth({ secret: 'code-limit-313-secret-at-least-32-bytes!!', requireEmailVerification: false, trustProxy: true, totp: true, passkeys: true, rateLimit: { max: 100, windowMs: 60_000, twoFactorFailuresPerAccount: 3 } })
  const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })
  try {
    await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
    const post = (path: string, cookie: string, body: Record<string, unknown>, ip: string) => app.fetch(path, { method: 'POST', headers: { cookie, 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost', 'x-forwarded-for': ip }, body: JSON.stringify(body) })
    const session = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' }), 'pru_session')!
    app.clearCookies()
    const { secret } = await (await post('/auth/totp/setup', session, {}, '10.0.0.1')).json() as { secret: string }
    expect((await post('/auth/totp/confirm', session, { code: generateTotpCode(secret) }, '10.0.0.1')).status).toBe(200)

    const reachTwoFactor = async (ip: string) => {
      const res = await app.fetch('/auth/signin', { method: 'POST', headers: { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost', 'x-forwarded-for': ip }, body: JSON.stringify({ email: 'alice@example.com', password: 'strong-password-alice-123' }) })
      app.clearCookies()
      return extractCookie(res, 'pru_session_2fa')!
    }
    const pending = await reachTwoFactor('10.1.0.1')
    expect(pending).toBeDefined()
    expect((await post('/auth/totp/verify', pending, { code: '000000' }, '10.2.0.1')).status).toBe(401)
    expect((await post('/auth/totp/verify', pending, { code: 'aaaa-bbbb' }, '10.2.0.2')).status).toBe(401)
    const last = await post('/auth/totp/verify', pending, { code: '000001' }, '10.2.0.3')
    expect(last.status).toBe(429)
    expect(last.headers.get('retry-after')).not.toBeNull()
    expect(extractCookie(last, 'pru_session_2fa')).toBe('pru_session_2fa=')

    // A fresh sign-in from yet another address reaches 2FA, but even the right code is refused while the account is locked.
    const again = await reachTwoFactor('10.3.0.1')
    const right = await post('/auth/totp/verify', again, { code: generateTotpCode(secret) }, '10.3.0.2')
    expect(right.status).toBe(429)
    expect(extractCookie(right, 'pru_session')).toBeUndefined()
    expect((await post('/auth/passkeys/2fa/verify', again, {}, '10.3.0.3')).status).toBe(429)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})
