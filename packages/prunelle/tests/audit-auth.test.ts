import type { AuthStore } from '../../plugin-auth/src/store'
import { describe, expect, setSystemTime, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { Window } from 'happy-dom'
import { isValidEmail } from '../../plugin-auth/src/http'
import { createAuth, discord, generateTotpCode, github, google, memoryAuthStore, oauthProvider } from '../../plugin-auth/src/index'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { isKeptInMemory } from '../../plugin-auth/src/store'
import { scaffoldProject } from '../src/cli/new'
import { createAppContext, runWithAppContext } from '../src/plugins/context'
import { createRateLimitStore } from '../src/server/rate-limit'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { makeTemp, makeApp, minimalApp } = useTempFixtures('prunelle-audit-auth-')

interface ConfirmForm { method: string | null, action: string | null, fields: Record<string, string>, buttons: number, scripts: number, styles: number }

// Reads the one form a mailed link's confirm page shows, as a browser parses it, and counts what a strict CSP would block.
async function readConfirmForm(res: Response): Promise<ConfirmForm> {
  const win = new Window()
  try {
    const doc = new win.DOMParser().parseFromString(await res.text(), 'text/html')
    const formEl = doc.querySelector('form')!
    const fields: Record<string, string> = {}
    for (const input of doc.querySelectorAll('input[type="hidden"]'))
      fields[input.getAttribute('name')!] = input.getAttribute('value')!
    return {
      method: formEl.getAttribute('method'),
      action: formEl.getAttribute('action'),
      fields,
      buttons: doc.querySelectorAll('button').length,
      scripts: doc.querySelectorAll('script').length,
      styles: doc.querySelectorAll('style, [style]').length,
    }
  }
  finally {
    await win.happyDOM.close()
  }
}

// Posts a confirm page's form back to the link it was opened from, as a browser without JS would.
function submitConfirmForm(app: Awaited<ReturnType<typeof testApp>>, link: string, form: ConfirmForm): Promise<Response> {
  const body = new FormData()
  for (const [name, value] of Object.entries(form.fields))
    body.append(name, value)
  const url = new URL(link)
  return app.post(url.pathname + url.search, body)
}

describe('Audit #3526 Batch 4 — Auth, Scaffold & RGPD', () => {
  describe('Box 11: Sign-up does not open a session before email verification', () => {
    test('POST /auth/signup creates unverified user without session, rejects signin until verified, opens session on GET /auth/verify-email', async () => {
      const appDir = minimalApp()
      const mailed: Array<{ to: string, kind: string, url: string }> = []
      const auth = createAuth({
        secret: 'audit-box11-secret-32-bytes-minimum!!',
        site: 'https://app.example',
        sendMail: (m) => {
          mailed.push({ to: m.to, kind: m.kind, url: m.url })
        },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        const signupRes = await app.post('/auth/signup', {
          email: 'Alice@Example.com',
          password: 'strong-password-123',
          name: 'Alice',
          redirect: '/welcome',
        })
        expect(signupRes.status).toBe(202)
        const signupBody = await signupRes.json() as {
          ok: boolean
          verificationRequired?: boolean
          user?: { email: string, emailVerified: boolean, passwordHash?: string }
        }
        expect(signupBody.ok).toBe(true)
        expect(signupBody.verificationRequired).toBe(true)
        expect(signupBody.user).toBeUndefined()
        const storedAlice = await auth.store.getUserByEmail('alice@example.com')
        expect(storedAlice?.email).toBe('alice@example.com')
        expect(storedAlice?.emailVerified).toBe(false)
        // No session cookie was set
        expect(app.cookies.has('pru_session')).toBe(false)
        // Only the cookie that ties the mailed link to this browser.
        expect(signupRes.headers.getSetCookie().map(cookie => cookie.split('=')[0])).toEqual(['pru_session_link'])

        // Session endpoint reports unauthenticated
        const sessBefore = await (await app.get('/auth/session')).json() as { user: unknown }
        expect(sessBefore.user).toBeNull()

        // Verification mail was sent using configured `site`
        expect(mailed.length).toBe(1)
        expect(mailed[0]!.to).toBe('alice@example.com')
        expect(mailed[0]!.kind).toBe('verify-email')
        expect(mailed[0]!.url).toMatch(/^https:\/\/app\.example\/auth\/verify-email\?token=/)

        // Sign-in with wrong password still returns 401 (no account status leak on bad password)
        const badPass = await app.post('/auth/signin', { email: 'alice@example.com', password: 'wrong-password' })
        expect(badPass.status).toBe(401)

        // Sign-in with right password refuses unverified account with 403 and no cookie
        const unverifiedSignin = await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-123' })
        expect(unverifiedSignin.status).toBe(403)
        expect(app.cookies.has('pru_session')).toBe(false)

        // Opening the verification link (twice, as a mail scanner then the person would) only shows a confirm page
        const verifyUrl = new URL(mailed[0]!.url)
        await app.get(verifyUrl.pathname + verifyUrl.search)
        const page = await app.get(verifyUrl.pathname + verifyUrl.search)
        expect(page.status).toBe(200)
        expect(app.cookies.has('pru_session')).toBe(false)
        const form = await readConfirmForm(page)

        // Its button verifies the email and opens a session
        const verifyRes = await submitConfirmForm(app, mailed[0]!.url, form)
        expect(verifyRes.status).toBe(303)
        expect(verifyRes.headers.get('location')).toBe('/welcome')
        expect(app.cookies.has('pru_session')).toBe(true)

        const sessAfter = await (await app.get('/auth/session')).json() as { user: { email: string, emailVerified: boolean } }
        expect(sessAfter.user.email).toBe('alice@example.com')
        expect(sessAfter.user.emailVerified).toBe(true)

        // Replaying the verification token fails
        app.clearCookies()
        const replay = await submitConfirmForm(app, mailed[0]!.url, form)
        expect(replay.status).toBe(400)
        expect(app.cookies.has('pru_session')).toBe(false)

        // Sign-in now succeeds for the verified account
        const verifiedSignin = await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-123' })
        expect(verifiedSignin.status).toBe(200)
        expect(app.cookies.has('pru_session')).toBe(true)
      }
      finally {
        auth.dispose()
      }
    })

    test('POST /auth/verify-email verifies token and returns 200 JSON with session cookie', async () => {
      const appDir = minimalApp()
      let sentUrl = ''
      const auth = createAuth({
        secret: 'audit-box11-post-secret-32-bytes-min!',
        sendMail: (m) => { sentUrl = m.url },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        const signupRes = await app.post('/auth/signup', { email: 'bob@example.com', password: 'password1234' })
        expect(signupRes.status).toBe(202)
        expect(app.cookies.has('pru_session')).toBe(false)

        const token = new URL(sentUrl).searchParams.get('token')!
        const verifyRes = await app.post('/auth/verify-email', { token })
        expect(verifyRes.status).toBe(200)
        const body = await verifyRes.json() as { ok: boolean, user: { email: string, emailVerified: boolean } }
        expect(body.ok).toBe(true)
        expect(body.user.email).toBe('bob@example.com')
        expect(body.user.emailVerified).toBe(true)
        expect(app.cookies.has('pru_session')).toBe(true)
      }
      finally {
        auth.dispose()
      }
    })

    test('opening a magic link twice leaves it valid; its page posts once without JS, inline script or style (#3656)', async () => {
      const appDir = minimalApp()
      const mailed: string[] = []
      const auth = createAuth({
        secret: 'audit-3656-magic-secret-32-bytes-min!',
        site: 'https://app.example',
        sendMail: (m) => { mailed.push(m.url) },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        await app.post('/auth/magic-link', { email: 'carol@example.com', redirect: '/inbox' })
        const link = new URL(mailed[0]!)

        await app.get(link.pathname + link.search)
        const page = await app.get(link.pathname + link.search)
        expect(page.status).toBe(200)
        expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
        expect(page.headers.get('cache-control')).toBe('no-store')
        expect(app.cookies.has('pru_session')).toBe(false)
        expect(await auth.store.getUserByEmail('carol@example.com')).toBeUndefined()

        const form = await readConfirmForm(page)
        expect(form).toEqual({
          method: 'post',
          action: null,
          fields: { token: link.searchParams.get('token')!, redirect: '/inbox' },
          buttons: 1,
          scripts: 0,
          styles: 0,
        })

        const signin = await submitConfirmForm(app, mailed[0]!, form)
        expect(signin.status).toBe(303)
        expect(signin.headers.get('location')).toBe('/inbox')
        expect(app.cookies.has('pru_session')).toBe(true)
        expect((await auth.store.getUserByEmail('carol@example.com'))?.emailVerified).toBe(true)

        // The same browser, signed out: the link is spent.
        app.cookies.delete('pru_session')
        const replay = await submitConfirmForm(app, mailed[0]!, form)
        expect(replay.status).toBe(400)
        expect(app.cookies.has('pru_session')).toBe(false)
      }
      finally {
        auth.dispose()
      }
    })

    test('a mailed link page escapes the redirect it carries, and its POST refuses an open redirect (#3656)', async () => {
      const appDir = minimalApp()
      const mailed: string[] = []
      const auth = createAuth({
        secret: 'audit-3656-escape-secret-32-bytes-mn!',
        site: 'https://app.example',
        sendMail: (m) => { mailed.push(m.url) },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        const page = await app.get(`/auth/magic-link/verify?token=t&redirect=${encodeURIComponent('/a?x="><script>alert(1)</script>')}`)
        const form = await readConfirmForm(page)
        expect(form.scripts).toBe(0)
        expect(form.fields).toEqual({ token: 't', redirect: '/a?x="><script>alert(1)</script>' })

        await app.post('/auth/magic-link', { email: 'dave@example.com' })
        const tampered = new URL(mailed[0]!)
        tampered.searchParams.set('redirect', '//evil.example')
        const signin = await submitConfirmForm(app, tampered.href, await readConfirmForm(await app.get(tampered.pathname + tampered.search)))
        expect(signin.status).toBe(303)
        expect(signin.headers.get('location')).toBe('/')
      }
      finally {
        auth.dispose()
      }
    })

    test('POST /auth/signup refuses to mail verification link on foreign Host when `site` is unset', async () => {
      const appDir = minimalApp()
      const mailed: string[] = []
      const auth = createAuth({
        secret: 'audit-box11-host-secret-32-bytes-min!',
        sendMail: (m) => { mailed.push(m.url) },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        const res = await app.post(
          'http://evil.example/auth/signup',
          { email: 'victim@example.com', password: 'password1234' },
          { origin: 'http://evil.example' },
        )
        expect(res.status).toBe(500)
        expect(mailed.length).toBe(0)
        expect(await auth.store.getUserByEmail('victim@example.com')).toBeUndefined()
      }
      finally {
        auth.dispose()
      }
    })

    test('requireEmailVerification: false explicitly opts in to immediate session on signup', async () => {
      const appDir = minimalApp()
      const auth = createAuth({
        secret: 'audit-box11-optout-secret-32-bytes!!',
        requireEmailVerification: false,
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        const res = await app.post('/auth/signup', { email: 'optout@example.com', password: 'password1234' })
        expect(res.status).toBe(201)
        expect(app.cookies.has('pru_session')).toBe(true)
      }
      finally {
        auth.dispose()
      }
    })
  })

  describe('Box 12: Production refuses missing/short auth secret & app scaffold drops insecure defaults', () => {
    test('refuses an empty secret at once, and a missing or short one in production through requires and at first use (#140)', async () => {
      const prevEnv = process.env.NODE_ENV
      const prevSecret = process.env.AUTH_SECRET
      const ctx = { root: makeTemp('box12-'), site: undefined, consentCategories: [] }
      const secretLines = async (auth: ReturnType<typeof createAuth>): Promise<string[]> => (await auth.requires!(ctx)).filter(line => line.includes('`secret`'))
      try {
        process.env.NODE_ENV = 'development'
        delete process.env.AUTH_SECRET
        expect(() => createAuth({ secret: '' })).toThrow('prunelle: @prunellejs/auth `secret` is empty')
        expect(() => createAuth({ secret: '   ' })).toThrow('prunelle: @prunellejs/auth `secret` is empty')
        // The key made at start stays the same for the process, so a seed encrypted at setup decrypts at confirm.
        const ephemeral = createAuth()
        await ephemeral.store.createUser({ id: 'u0', email: 'u0@example.com', roles: ['user'], emailVerified: true, createdAt: 0, updatedAt: 0 })
        const seed = (await ephemeral.setupTotp('u0')).secret
        // A second handle, as `prunelle dev` makes when it reloads prunelle.config.ts, derives the same key from startSecret() (#437).
        const reloaded = createAuth({ store: ephemeral.store })
        expect((await reloaded.confirmTotp('u0', generateTotpCode(seed))).enabled).toBe(true)
        ephemeral.dispose()

        process.env.NODE_ENV = 'production'
        expect(() => createAuth({ secret: '' })).toThrow('prunelle: @prunellejs/auth `secret` is empty')
        const missing = createAuth()
        expect(await secretLines(missing)).toEqual(['no `secret`, so TOTP seeds are encrypted, and the two-factor, passkey and OAuth cookies signed, with a key made at each start, and after a restart no one with two-factor sign-in can sign in: set `AUTH_SECRET` to 32 random bytes or more (`openssl rand -base64 32`), or pass `secret` to `createAuth()`.'])
        await missing.store.createUser({ id: 'u1', email: 'u1@example.com', roles: ['user'], emailVerified: true, createdAt: 0, updatedAt: 0 })
        await expect(missing.setupTotp('u1')).rejects.toThrow('prunelle: @prunellejs/auth: no `secret`')
        missing.dispose()

        const short = createAuth({ secret: 'a'.repeat(31) })
        expect(await secretLines(short)).toEqual(['`secret` is 31 bytes, too short to resist guessing: give it 32 random bytes or more (`openssl rand -base64 32`).'])
        short.dispose()
        expect(await secretLines(createAuth({ secret: 'a'.repeat(32) }))).toEqual([])

        process.env.AUTH_SECRET = '   '
        expect((await secretLines(createAuth()))[0]).toStartWith('no `secret`, so TOTP seeds')
        process.env.AUTH_SECRET = 'short-env-secret'
        expect(await secretLines(createAuth())).toEqual(['`secret` is 16 bytes, too short to resist guessing: give it 32 random bytes or more (`openssl rand -base64 32`).'])
        process.env.AUTH_SECRET = 'b'.repeat(32)
        const fromEnv = createAuth()
        expect(await secretLines(fromEnv)).toEqual([])
        await fromEnv.store.createUser({ id: 'u2', email: 'u2@example.com', roles: ['user'], emailVerified: true, createdAt: 0, updatedAt: 0 })
        expect((await fromEnv.setupTotp('u2')).secret).toMatch(/^[A-Z2-7]+$/)
        fromEnv.dispose()
      }
      finally {
        if (prevEnv === undefined)
          delete process.env.NODE_ENV
        else
          process.env.NODE_ENV = prevEnv
        if (prevSecret === undefined)
          delete process.env.AUTH_SECRET
        else
          process.env.AUTH_SECRET = prevSecret
      }
    })

    test('app scaffold drops fallback secret and :memory: store and includes .env.example', () => {
      const dir = join(makeTemp('scaffold-'), 'scaffold-app')
      const result = scaffoldProject(dir, { template: 'app' })
      const authTs = readFileSync(join(dir, 'src', 'auth.ts'), 'utf8')
      expect(authTs).not.toContain('dev-secret-change-in-production')
      expect(authTs).not.toContain(':memory:')
      expect(authTs).toContain('AUTH_SECRET')
      expect(authTs).toContain('app.db')
      expect(result.files).toContain('.env.example')
      const envExample = readFileSync(join(dir, '.env.example'), 'utf8')
      expect(envExample).toContain('AUTH_SECRET=')
    })
  })

  describe('Box 13: Auth rate limit keys on real client IP + email, covers verify & OAuth, evicts expired keys', () => {
    test('ignores spoofed X-Forwarded-For by default and prefers ctx.ip when populated by server', async () => {
      const appDir = minimalApp()
      const auth = createAuth({
        secret: 'audit-box13-secret-32-bytes-minimum!!',
        rateLimit: { max: 2, windowMs: 60_000 },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        // Different spoofed X-Forwarded-For headers must NOT bypass rate limiting when trustProxy is false
        const r1 = await app.post('/auth/signin', { email: 'a1@example.com', password: 'x' }, { 'x-forwarded-for': '1.1.1.1' })
        const r2 = await app.post('/auth/signin', { email: 'a2@example.com', password: 'x' }, { 'x-forwarded-for': '2.2.2.2' })
        const r3 = await app.post('/auth/signin', { email: 'a3@example.com', password: 'x' }, { 'x-forwarded-for': '3.3.3.3' })
        expect(r1.status).toBe(401)
        expect(r2.status).toBe(401)
        expect(r3.status).toBe(429)
        expect(r3.headers.get('retry-after')).toBe('60')
      }
      finally {
        auth.dispose()
      }

      // When Prunelle server populates ctx.ip, plugin-auth uses ctx.ip and ignores spoofed X-Forwarded-For even if trustProxy is true
      let currentIp = '203.0.113.10'
      const authCtxIp = createAuth({
        secret: 'audit-box13-ctxip-secret-32-bytes-min!',
        trustProxy: true,
        rateLimit: { max: 1, windowMs: 60_000 },
      })
      try {
        const injectIpPlugin = {
          name: 'test-inject-ip',
          server(api: { use: (mw: (ctx: Record<string, unknown>, next: () => Promise<Response>) => Promise<Response>) => void }) {
            api.use(async (ctx, next) => {
              ctx.ip = currentIp
              return next()
            })
          },
        }
        const app2 = await testApp({ root: appDir, plugins: [injectIpPlugin as never, authCtxIp] })
        const a1 = await app2.post('/auth/signin', { email: 'p1@example.com', password: 'x' }, { 'x-forwarded-for': '198.51.100.1' })
        const a2 = await app2.post('/auth/signin', { email: 'p2@example.com', password: 'x' }, { 'x-forwarded-for': '198.51.100.2' })
        expect(a1.status).toBe(401)
        expect(a2.status).toBe(429) // Same ctx.ip despite different X-Forwarded-For!

        currentIp = '203.0.113.11'
        const a3 = await app2.post('/auth/signin', { email: 'p3@example.com', password: 'x' }, { 'x-forwarded-for': '198.51.100.1' })
        expect(a3.status).toBe(401) // New ctx.ip gets its own bucket!

        // Two addresses of one IPv6 /64 are one client
        currentIp = '2001:db8:1:2::a'
        expect((await app2.post('/auth/signin', { email: 'p4@example.com', password: 'x' })).status).toBe(401)
        currentIp = '2001:db8:1:2:ffff::b'
        expect((await app2.post('/auth/signin', { email: 'p5@example.com', password: 'x' })).status).toBe(429)
      }
      finally {
        authCtxIp.dispose()
      }
    })

    test('limits the mails sent to one normalized address across distinct client IPs (trustProxy: true)', async () => {
      const appDir = minimalApp()
      const auth = createAuth({
        secret: 'audit-box13-email-secret-32-bytes-min!',
        trustProxy: true,
        rateLimit: { max: 2, windowMs: 60_000, mailsPerAddress: 2 },
      })
      try {
        const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })

        // Magic-link: distinct IPs, same email -> blocked on 3rd attempt
        const m1 = await app.post('/auth/magic-link', { email: 'Flood@Example.com' }, { 'x-forwarded-for': '10.1.0.1' })
        const m2 = await app.post('/auth/magic-link', { email: 'flood@example.com' }, { 'x-forwarded-for': '10.1.0.2' })
        const m3 = await app.post('/auth/magic-link', { email: 'flood@example.com' }, { 'x-forwarded-for': '10.1.0.3' })
        expect(m1.status).toBe(200)
        expect(m2.status).toBe(200)
        expect(m3.status).toBe(429)

        // Sign-up: distinct IPs, same email -> blocked on 3rd valid attempt
        const u1 = await app.post('/auth/signup', { email: 'Dup@Example.com', password: 'password1234' }, { 'x-forwarded-for': '10.2.0.1' })
        const u2 = await app.post('/auth/signup', { email: 'dup@example.com', password: 'password1234' }, { 'x-forwarded-for': '10.2.0.2' })
        const u3 = await app.post('/auth/signup', { email: 'dup@example.com', password: 'password1234' }, { 'x-forwarded-for': '10.2.0.3' })
        expect(u1.status).toBe(202)
        expect(u2.status).toBe(202)
        expect(u3.status).toBe(429)

        // Reverse-proxy Origin verification works when trustProxy: true
        const proxied = await app.post('/auth/signup', { email: 'proxied@example.com', password: 'password1234' }, {
          'origin': 'https://app.example',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'app.example',
          'x-forwarded-for': '10.3.0.1',
        })
        expect(proxied.status).toBe(202)
      }
      finally {
        auth.dispose()
      }
    })

    test('sends at most 3 mails to one address by default, whatever max allows', async () => {
      const appDir = minimalApp()
      const auth = createAuth({ secret: 'audit-box13-mail-default-secret-32-b!', trustProxy: true, rateLimit: { max: 100 } })
      try {
        const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })
        const statuses = [
          (await app.post('/auth/magic-link', { email: 'mailbox@example.com' }, { 'x-forwarded-for': '10.4.0.1' })).status,
          (await app.post('/auth/magic-link', { email: 'mailbox@example.com' }, { 'x-forwarded-for': '10.4.0.2' })).status,
          (await app.post('/auth/magic-link', { email: 'mailbox@example.com' }, { 'x-forwarded-for': '10.4.0.3' })).status,
          (await app.post('/auth/magic-link', { email: 'mailbox@example.com' }, { 'x-forwarded-for': '10.4.0.4' })).status,
        ]
        expect(statuses).toEqual([200, 200, 200, 429])
      }
      finally {
        auth.dispose()
      }
    })

    test('refuses an account past its wrong passwords across addresses, counting no right one', async () => {
      const appDir = minimalApp()
      const auth = createAuth({
        secret: 'audit-box13-failures-secret-32-bytes!',
        trustProxy: true,
        rateLimit: { max: 2, windowMs: 60_000, failuresPerAccount: 2 },
      })
      try {
        const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })
        const signin = async (email: string, password: string, ip: string): Promise<number> =>
          (await app.post('/auth/signin', { email, password }, { 'x-forwarded-for': ip })).status
        expect((await app.post('/auth/signup', { email: 'owner@example.com', password: 'owner-password-1' }, { 'x-forwarded-for': '10.5.0.1' })).status).toBe(202)

        // Right passwords (refused as unverified) never count toward the lock.
        expect(await signin('owner@example.com', 'owner-password-1', '10.5.1.1')).toBe(403)
        expect(await signin('owner@example.com', 'owner-password-1', '10.5.1.2')).toBe(403)
        expect(await signin('owner@example.com', 'owner-password-1', '10.5.1.3')).toBe(403)

        expect(await signin('Owner@Example.com', 'wrong', '10.5.2.1')).toBe(401)
        expect(await signin(' OWNER@EXAMPLE.COM ', 'wrong', '10.5.2.2')).toBe(401)
        // Past the ceiling each address gets one attempt per throttle window: a third wrong one takes this address's slot, and the next from it, even with the right password, is refused before it is checked.
        expect(await signin('owner@example.com', 'wrong', '10.5.2.3')).toBe(401)
        const locked = await app.post('/auth/signin', { email: 'owner@example.com', password: 'owner-password-1' }, { 'x-forwarded-for': '10.5.2.3' })
        expect(locked.status).toBe(429)
        expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0)
        expect(Number(locked.headers.get('retry-after'))).toBeLessThanOrEqual(30)

        expect(await signin('other@example.com', 'wrong', '10.5.3.1')).toBe(401)
      }
      finally {
        auth.dispose()
      }
    })

    test('rate-limits /magic-link/verify, /verify-email, and OAuth start & callback endpoints', async () => {
      const appDir = minimalApp()
      const auth = createAuth({
        secret: 'audit-box13-verify-secret-32-bytes-min',
        rateLimit: { max: 2, windowMs: 60_000 },
        providers: [
          oauthProvider({
            id: 'mock',
            clientId: 'cid',
            clientSecret: 'csec',
            authorizeUrl: 'https://provider.example/authorize',
            tokenUrl: 'https://provider.example/token',
            scopes: ['email'],
            fetchProfile: async () => ({ id: '1', email: 'a@b.c', emailVerified: true }),
          }),
        ],
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        // /magic-link/verify
        expect((await app.get('/auth/magic-link/verify?token=bad1')).status).toBe(200)
        expect((await app.post('/auth/magic-link/verify', { token: 'bad2' })).status).toBe(400)
        expect((await app.get('/auth/magic-link/verify?token=bad3')).status).toBe(429)

        // /verify-email (GET & POST share bucket)
        expect((await app.get('/auth/verify-email?token=bad1')).status).toBe(200)
        expect((await app.post('/auth/verify-email', { token: 'bad2' })).status).toBe(400)
        expect((await app.get('/auth/verify-email?token=bad3')).status).toBe(429)

        // /oauth/:provider
        expect((await app.get('/auth/oauth/mock')).status).toBe(302)
        expect((await app.get('/auth/oauth/mock')).status).toBe(302)
        expect((await app.get('/auth/oauth/mock')).status).toBe(429)

        // /oauth/:provider/callback
        expect((await app.get('/auth/oauth/mock/callback?code=a&state=b')).status).toBe(400)
        expect((await app.get('/auth/oauth/mock/callback?code=a&state=b')).status).toBe(400)
        expect((await app.get('/auth/oauth/mock/callback?code=a&state=b')).status).toBe(429)
      }
      finally {
        auth.dispose()
      }
    })

    test('evicts expired keys and caps map size so rate limiter never grows unboundedly', async () => {
      const store = createRateLimitStore({ maxKeys: 10 })
      const limiter = store.limiter({ max: 5, windowMs: 30 })
      try {
        for (let i = 0; i < 25; i++)
          expect(limiter.hit(`k-${i}`)).toBe(0)
        expect(store.size).toBeLessThanOrEqual(10)

        // Wait for window to expire and sweep
        await Bun.sleep(45)
        store.sweep()
        expect(store.size).toBe(0)
      }
      finally {
        store.close()
      }
    })
  })

  describe('Box 19: RGPD — periodic prune timer, AuthStore deleteUser/exportUser/listSessions, and IP minimization', () => {
    for (const [label, createStore] of [
      ['memoryAuthStore', () => memoryAuthStore()] as const,
      ['sqliteAuthStore', () => sqliteAuthStore(':memory:')] as const,
    ]) {
      test(`${label}: listSessions, exportUser, deleteUser cascade, and pruneExpired`, async () => {
        const store: AuthStore = createStore()
        const now = Date.now()
        await store.createUser({
          id: 'u1',
          email: 'rgpd@example.com',
          name: 'RGPD User',
          roles: ['user'],
          emailVerified: true,
          passwordHash: 'secret-argon2-hash',
          createdAt: now,
          updatedAt: now,
        })
        await store.createSession({ id: 'sess-active-1', userId: 'u1', createdAt: now - 1000, expiresAt: now + 60_000, ip: '203.0.113.0', userAgent: 'UA1' })
        await store.createSession({ id: 'sess-active-2', userId: 'u1', createdAt: now, expiresAt: now + 60_000, ip: '203.0.113.0', userAgent: 'UA2' })
        await store.createSession({ id: 'sess-expired', userId: 'u1', createdAt: now - 5000, expiresAt: now - 1000 })
        await store.linkOAuthAccount({ provider: 'github', providerAccountId: 'gh-1', userId: 'u1', createdAt: now })
        await store.createToken({ tokenHash: 'tok-user', userId: 'u1', email: 'rgpd@example.com', kind: 'verify-email', expiresAt: now + 60_000 })
        await store.createToken({ tokenHash: 'tok-email-only', email: 'rgpd@example.com', kind: 'magic-link', expiresAt: now + 60_000 })
        await store.createToken({ tokenHash: 'tok-expired', email: 'other@example.com', kind: 'magic-link', expiresAt: now - 1000 })

        // listSessions returns only active non-expired sessions
        const sessions = await store.listSessions('u1')
        expect(sessions.map(s => s.id).sort()).toEqual(['sess-active-1', 'sess-active-2'])

        // exportUser returns profile without passwordHash, active sessions, and OAuth accounts
        const exported = await store.exportUser('u1')
        expect(exported).not.toBeNull()
        expect(exported!.user.email).toBe('rgpd@example.com')
        expect((exported!.user as Record<string, unknown>).passwordHash).toBeUndefined()
        expect(exported!.sessions.length).toBe(2)
        expect(exported!.oauthAccounts).toEqual([{ provider: 'github', providerAccountId: 'gh-1', createdAt: now }])
        expect(typeof exported!.exportedAt).toBe('number')
        expect(await store.exportUser('missing-user')).toBeNull()

        // pruneExpired purges expired sessions and tokens while keeping active ones
        await store.pruneExpired()
        expect(await store.getSession('sess-expired')).toBeUndefined()
        expect(await store.getSession('sess-active-1')).toBeDefined()
        expect(await store.consumeToken('tok-expired', 'magic-link')).toBeUndefined()

        // deleteUser cascades user, sessions, OAuth accounts, and tokens
        await store.deleteUser('u1')
        expect(await store.getUserById('u1')).toBeUndefined()
        expect(await store.getUserByEmail('rgpd@example.com')).toBeUndefined()
        expect(await store.listSessions('u1')).toEqual([])
        expect(await store.getSession('sess-active-1')).toBeUndefined()
        expect(await store.getOAuthAccount('github', 'gh-1')).toBeUndefined()
        expect(await store.consumeToken('tok-user', 'verify-email')).toBeUndefined()
        expect(await store.consumeToken('tok-email-only', 'magic-link')).toBeUndefined()
      })

      test(`${label}: pruneExpired deletes unverified accounts created before the cutoff, with their tokens`, async () => {
        const store: AuthStore = createStore()
        const cutoff = 1_000_000
        const user = (id: string, createdAt: number, emailVerified: boolean) =>
          store.createUser({ id, email: `${id}@example.com`, roles: ['user'], emailVerified, createdAt, updatedAt: createdAt })
        await user('stale', cutoff - 1, false)
        await user('at-cutoff', cutoff, false)
        await user('verified', cutoff - 1, true)
        await store.createToken({ tokenHash: 'tok-stale', userId: 'stale', email: 'stale@example.com', kind: 'verify-email', expiresAt: Date.now() + 60_000 })

        await store.pruneExpired()
        expect((await store.getUserById('stale'))?.id).toBe('stale')

        await store.pruneExpired({ unverifiedCreatedBefore: cutoff })
        expect(await store.getUserById('stale')).toBeUndefined()
        expect(await store.consumeToken('tok-stale', 'verify-email')).toBeUndefined()
        expect((await store.getUserById('at-cutoff'))?.id).toBe('at-cutoff')
        expect((await store.getUserById('verified'))?.id).toBe('verified')
      })
    }

    test('auth.pruneExpired drops sign-ups left unverified past unverifiedTtlSeconds, 7 days by default', async () => {
      const day = 24 * 60 * 60 * 1000
      const now = Date.UTC(2026, 10, 29)
      const secret = 'audit-box19-unverified-secret-32-bytes!'
      const sendMail = async () => {}
      const survivors = async (options: Parameters<typeof createAuth>[0]): Promise<string[]> => {
        const store = memoryAuthStore()
        for (const [id, age] of [['older', 7 * day + 1], ['week', 7 * day], ['hour', 60 * 60 * 1000 + 1]] as const)
          await store.createUser({ id, email: `${id}@example.com`, roles: ['user'], emailVerified: false, createdAt: now - age, updatedAt: now - age })
        const auth = createAuth({ secret, store, pruneIntervalMs: false, ...options })
        setSystemTime(new Date(now))
        try {
          await auth.pruneExpired()
        }
        finally {
          setSystemTime()
          auth.dispose()
        }
        const kept: string[] = []
        for (const id of ['older', 'week', 'hour']) {
          if (await store.getUserById(id))
            kept.push(id)
        }
        return kept
      }
      expect(await survivors({ sendMail })).toEqual(['week', 'hour'])
      expect(await survivors({ sendMail, unverifiedTtlSeconds: 60 * 60 })).toEqual([])
      expect(await survivors({ sendMail, unverifiedTtlSeconds: false })).toEqual(['older', 'week', 'hour'])
      expect(await survivors({ requireEmailVerification: false })).toEqual(['older', 'week', 'hour'])
    })

    test('the prune timer runs per server, so a server sharing the plugin keeps pruning after another one shuts down', async () => {
      const store = sqliteAuthStore(':memory:')
      const auth = createAuth({
        store,
        secret: 'audit-box19-timer-secret-32-bytes-min!',
        pruneIntervalMs: 25,
      })
      const appDir = minimalApp()
      const first = await testApp({ root: appDir, plugins: [auth] })
      const second = await testApp({ root: appDir, prebuilt: true, plugins: [auth] })
      await first.app.dispose?.()
      const count = (table: string): number => store.db.query<{ c: number }, []>(`SELECT COUNT(*) as c FROM ${table}`).get()!.c
      try {
        const now = Date.now()
        await store.createUser({ id: 'u-prune', email: 'prune@example.com', roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })
        await store.createSession({ id: 'exp-sess', userId: 'u-prune', createdAt: now - 5000, expiresAt: now - 10 })
        await store.createToken({ tokenHash: 'exp-tok', userId: 'u-prune', email: 'prune@example.com', kind: 'magic-link', expiresAt: now - 10 })
        const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000
        await store.createUser({ id: 'u-stale', email: 'stale@example.com', roles: ['user'], emailVerified: false, createdAt: eightDaysAgo, updatedAt: eightDaysAgo })
        const deadline = Date.now() + 2000
        while (count('prunelle_auth_sessions') + count('prunelle_auth_tokens') + count('prunelle_auth_users') > 1 && Date.now() < deadline)
          await Bun.sleep(10)
        expect(count('prunelle_auth_sessions')).toBe(0)
        expect(count('prunelle_auth_tokens')).toBe(0)
        expect(store.db.query<{ id: string }, []>('SELECT id FROM prunelle_auth_users').all()).toEqual([{ id: 'u-prune' }])
      }
      finally {
        await second.app.dispose?.()
        store.db.close()
      }
    })

    test('storeIp defaults to truncate (RGPD Art. 25.2), supports true/false, storeUserAgent (false), and default minPasswordLength is 12 (CNIL)', async () => {
      const appDir = minimalApp()
      const authDefault = createAuth({
        secret: 'audit-box19-pii-secret-32-bytes-min!!',
        trustProxy: true,
        storeUserAgent: false,
        requireEmailVerification: false,
      })
      const authFullIp = createAuth({
        secret: 'audit-box19-pii-secret-32-bytes-min!!',
        trustProxy: true,
        storeIp: true,
        requireEmailVerification: false,
      })
      const authNone = createAuth({
        secret: 'audit-box19-pii-secret-32-bytes-min!!',
        trustProxy: true,
        storeIp: false,
        requireEmailVerification: false,
      })
      try {
        const app1 = await testApp({ root: appDir, plugins: [authDefault] })

        // Default CNIL minPasswordLength: 11 chars rejected, 12 chars accepted
        const shortPw = await app1.post('/auth/signup', { email: 'short@example.com', password: '11chars-pw!' }, {
          'x-forwarded-for': '203.0.113.42',
        })
        expect(shortPw.status).toBe(400)

        const okV4 = await app1.post('/auth/signup', { email: 'v4@example.com', password: 'password1234' }, {
          'x-forwarded-for': '203.0.113.42',
          'user-agent': 'SecretBrowser/1.0',
        })
        expect(okV4.status).toBe(201)
        const u4 = (await authDefault.store.getUserByEmail('v4@example.com'))!
        const s4 = await authDefault.listSessions(u4.id)
        expect(s4.length).toBe(1)
        expect(s4[0]!.ip).toBe('203.0.113.0')
        expect(s4[0]!.userAgent).toBeUndefined()

        app1.clearCookies()
        await app1.post('/auth/signup', { email: 'v6@example.com', password: 'password1234' }, {
          'x-forwarded-for': '2001:db8:85a3:0:0:8a2e:370:7334',
        })
        const u6 = (await authDefault.store.getUserByEmail('v6@example.com'))!
        const s6 = await authDefault.listSessions(u6.id)
        expect(s6[0]!.ip).toBe('2001:db8:85a3::')

        const appFull = await testApp({ root: appDir, plugins: [authFullIp] })
        await appFull.post('/auth/signup', { email: 'fullip@example.com', password: 'password1234' }, {
          'x-forwarded-for': '203.0.113.42',
        })
        const uFull = (await authFullIp.store.getUserByEmail('fullip@example.com'))!
        const sFull = await authFullIp.listSessions(uFull.id)
        expect(sFull[0]!.ip).toBe('203.0.113.42')

        const app2 = await testApp({ root: appDir, plugins: [authNone] })
        await app2.post('/auth/signup', { email: 'noip@example.com', password: 'password1234' }, {
          'x-forwarded-for': '203.0.113.42',
        })
        const uNone = (await authNone.store.getUserByEmail('noip@example.com'))!
        const sNone = await authNone.listSessions(uNone.id)
        expect(sNone[0]!.ip).toBeUndefined()
      }
      finally {
        authDefault.dispose()
        authFullIp.dispose()
        authNone.dispose()
      }
    })
  })

  describe('RGPD art. 15, 17 and 20: a signed-in user exports and deletes their account', () => {
    const password = 'very-strong-password-123'
    const minutes = (n: number) => n * 60 * 1000

    async function signedIn(options: Partial<Parameters<typeof createAuth>[0]> = {}, store: AuthStore = memoryAuthStore()) {
      const auth = createAuth({ store, secret: 'audit-account-routes-secret-32-bytes!', requireEmailVerification: false, pruneIntervalMs: false, ...options })
      const app = await testApp({ root: minimalApp(), plugins: [auth] })
      const user = await auth.createUser({ email: 'ada@example.com', password, emailVerified: true })
      const signedInAt = Date.now()
      setSystemTime(new Date(signedInAt))
      expect((await app.post('/auth/signin', { email: 'ada@example.com', password })).status).toBe(200)
      return { store, auth, app, user, signedInAt }
    }

    test.each([
      ['memoryAuthStore', () => memoryAuthStore()],
      ['sqliteAuthStore', () => sqliteAuthStore(':memory:')],
    ] as const)('GET /auth/me/export downloads the account with its pending links and the app\'s data, only after a sign-in in the last 10 minutes (%s)', async (_label, createStore) => {
      const anonymous = await testApp({ root: minimalApp(), plugins: [createAuth({ secret: 'audit-account-routes-secret-32-bytes!', pruneIntervalMs: false })] })
      expect((await anonymous.get('/auth/me/export')).status).toBe(401)

      const { store, auth, app, signedInAt } = await signedIn({ onExportUser: user => ({ notes: [`kept for ${user.email}`] }) }, createStore())
      try {
        await store.createToken({ tokenHash: 'pending-hash', email: 'ada@example.com', kind: 'magic-link', expiresAt: signedInAt + minutes(15) })
        await store.createToken({ tokenHash: 'expired-hash', email: 'ada@example.com', kind: 'verify-email', expiresAt: signedInAt - 1 })

        const res = await app.get('/auth/me/export')
        expect(res.status).toBe(200)
        expect(res.headers.get('content-disposition')).toBe('attachment; filename="account.json"')
        const text = await res.text()
        expect(text).not.toContain('pending-hash')
        const dump = JSON.parse(text) as { user: { email: string }, pendingTokens: unknown[], app: unknown }
        expect(dump.user.email).toBe('ada@example.com')
        expect(dump.pendingTokens).toEqual([{ kind: 'magic-link', expiresAt: signedInAt + minutes(15) }])
        expect(dump.app).toEqual({ notes: ['kept for ada@example.com'] })

        setSystemTime(new Date(signedInAt + minutes(10)))
        expect((await app.get('/auth/me/export')).status).toBe(200)
        setSystemTime(new Date(signedInAt + minutes(10) + 1))
        const stale = await app.get('/auth/me/export')
        expect(stale.status).toBe(403)
        expect(await stale.json()).toMatchObject({ ok: false, code: 'reauth-required' })
      }
      finally {
        setSystemTime()
        auth.dispose()
      }
    })

    test('POST /auth/me/delete erases the account after the app\'s own data and signs out; a failing hook or a stale sign-in keeps it', async () => {
      const erased: string[] = []
      let failHook = true
      const { store, auth, app, user, signedInAt } = await signedIn({
        onDeleteUser: (u) => {
          if (failHook)
            throw new Error('app data still referenced')
          erased.push(u.email)
        },
      })
      try {
        expect((await app.post('/auth/me/delete', {})).status).toBe(500)
        expect((await store.getUserById(user.id))?.id).toBe(user.id)

        failHook = false
        setSystemTime(new Date(signedInAt + minutes(11)))
        expect((await app.post('/auth/me/delete', {})).status).toBe(403)
        expect(erased).toEqual([])
        setSystemTime()

        const res = await app.post('/auth/me/delete', {})
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ ok: true })
        expect(res.headers.getSetCookie().find(c => c.startsWith('pru_session='))).toContain('Max-Age=0')
        expect(erased).toEqual(['ada@example.com'])
        expect(await store.getUserById(user.id)).toBeUndefined()
        expect((await app.get('/auth/me/export')).status).toBe(401)
      }
      finally {
        setSystemTime()
        auth.dispose()
      }
    })

    test('a form refused for a last owner or a stale sign-in goes back to its page with a message auth.formMessage reads (#100)', async () => {
      const { auth, app, user, signedInAt } = await signedIn()
      const fromDashboard = { referer: 'http://localhost/dashboard?notice=signup.verification-sent' }
      const messageAt = (res: Response) => auth.formMessage(new URL(res.headers.get('location')!, 'http://localhost'))
      try {
        const bob = await auth.createUser({ email: 'bob@example.com', password, emailVerified: true })
        const shared = await auth.createOrg(user.id, { name: 'Shared' })
        await auth.addOrgMember(shared.id, bob.id, 'member')

        const lastOwner = await app.submit('/auth/me/delete', { confirm: 'on' }, fromDashboard)
        expect(lastOwner.status).toBe(303)
        expect(lastOwner.headers.get('location')).toBe('/dashboard?error=account.last-owner')
        expect(messageAt(lastOwner)).toEqual({ code: 'account.last-owner', form: 'account', field: undefined, tone: 'danger', text: 'You are the last owner of an organization other members still use: make one of them owner, or delete the organization, before deleting your account' })

        setSystemTime(new Date(signedInAt + minutes(11)))
        const staleExport = await app.get('/auth/me/export', fromDashboard)
        expect(staleExport.status).toBe(303)
        expect(staleExport.headers.get('location')).toBe('/dashboard?error=account.reauth-required')
        expect(messageAt(staleExport)?.text).toBe('Sign in again to confirm it is you: exporting or deleting an account, or changing how you sign in, needs a sign-in from the last 10 minutes')
        const staleDelete = await app.submit('/auth/me/delete', { confirm: 'on' }, fromDashboard)
        expect(staleDelete.headers.get('location')).toBe('/dashboard?error=account.reauth-required')
        expect((await auth.listOrgMembers(shared.id)).map(m => m.userId).sort()).toEqual([bob.id, user.id].sort())
      }
      finally {
        setSystemTime()
        auth.dispose()
      }
    })

    test('deleting the account takes the organizations it alone belongs to, and refuses while it is the last owner of one with other members', async () => {
      const { store, auth, app, user } = await signedIn()
      try {
        const bob = await auth.createUser({ email: 'bob@example.com', password, emailVerified: true })
        const solo = await auth.createOrg(user.id, { name: 'Solo' })
        const shared = await auth.createOrg(user.id, { name: 'Shared' })
        await auth.addOrgMember(shared.id, bob.id, 'member')
        const bobs = await auth.createOrg(bob.id, { name: 'Bobs' })
        await auth.addOrgMember(bobs.id, user.id, 'member')

        const refused = await app.post('/auth/me/delete', {})
        expect(refused.status).toBe(409)
        expect((await refused.json() as { error: string }).error).toBe('this account is the last owner of "Shared": make another member owner, or delete the organization, before deleting the account')
        expect((await store.getUserById(user.id))?.id).toBe(user.id)
        expect((await auth.getOrg(solo.id))?.id).toBe(solo.id)

        await auth.updateOrgMemberRole(shared.id, bob.id, 'owner')
        expect((await app.post('/auth/me/delete', {})).status).toBe(200)
        expect(await auth.getOrg(solo.id)).toBeUndefined()
        expect((await auth.listOrgMembers(shared.id)).map(m => m.userId)).toEqual([bob.id])
        expect((await auth.listOrgMembers(bobs.id)).map(m => m.userId)).toEqual([bob.id])
      }
      finally {
        setSystemTime()
        auth.dispose()
      }
    })
  })

  describe('Issue #3634: async AuthStore locals, session/OAuth/signup hardening, SQLite lifecycle, and rate limiter', () => {
    test('1. async AuthStore populates ctx.locals.user and ctx.locals.session on pages and actions', async () => {
      const appDir = makeApp({
        'src/routes/index.tsx': `
        import type { PageProps } from 'prunelle'
        import { action } from 'prunelle/server'

        export const whoami = action(async (ctx) => ({
          email: ctx.locals.user?.email ?? null,
          hasSession: Boolean(ctx.locals.session?.id),
        }))

        export default function Page({ locals }: PageProps) {
          return <main>{locals.user?.email ?? 'anon'}|{locals.session?.id ? 'sess' : 'nosess'}</main>
        }
      `,
      })

      const base = memoryAuthStore()
      let getSessionCalls = 0
      const asyncStore: AuthStore = {
        async getUserById(id) {
          await Promise.resolve()
          return base.getUserById(id)
        },
        async getUserByEmail(email) {
          await Promise.resolve()
          return base.getUserByEmail(email)
        },
        async getUserByUsername(username) {
          await Promise.resolve()
          return base.getUserByUsername(username)
        },
        async createUser(u) {
          await Promise.resolve()
          return base.createUser(u)
        },
        async updateUser(id, patch) {
          await Promise.resolve()
          return base.updateUser(id, patch)
        },
        async deleteUser(id) {
          await Promise.resolve()
          return base.deleteUser(id)
        },
        async exportUser(id) {
          await Promise.resolve()
          return base.exportUser(id)
        },
        async getSession(hash) {
          getSessionCalls++
          await Promise.resolve()
          return base.getSession(hash)
        },
        async listSessions(uid) {
          await Promise.resolve()
          return base.listSessions(uid)
        },
        async createSession(s) {
          await Promise.resolve()
          return base.createSession(s)
        },
        async updateSessionExpiry(h, exp) {
          await Promise.resolve()
          return base.updateSessionExpiry(h, exp)
        },
        async deleteSession(h) {
          await Promise.resolve()
          return base.deleteSession(h)
        },
        async deleteUserSessions(uid) {
          await Promise.resolve()
          return base.deleteUserSessions(uid)
        },
        async getOAuthAccount(p, id) {
          await Promise.resolve()
          return base.getOAuthAccount(p, id)
        },
        async linkOAuthAccount(a) {
          await Promise.resolve()
          return base.linkOAuthAccount(a)
        },
        async deleteUserOAuthAccounts(uid) {
          await Promise.resolve()
          return base.deleteUserOAuthAccounts(uid)
        },
        async createToken(t) {
          await Promise.resolve()
          return base.createToken(t)
        },
        async consumeToken(h, k) {
          await Promise.resolve()
          return base.consumeToken(h, k)
        },
        async pruneExpired() {
          await Promise.resolve()
          return base.pruneExpired()
        },
      }

      const auth = createAuth({
        store: asyncStore,
        secret: 'issue3634-async-store-secret-32bytes!',
        requireEmailVerification: false,
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        // Unauthenticated visitor triggers zero getSession lookups
        const guest = await app.get('/')
        expect(guest.status).toBe(200)
        expect(await guest.text()).toContain('anon|nosess')
        expect(getSessionCalls).toBe(0)

        // Signed-in user sees ctx.locals.user and ctx.locals.session on SSR page & server action
        const signup = await app.post('/auth/signup', { email: 'async@example.com', password: 'strong-password-123' })
        expect(signup.status).toBe(201)

        const pageRes = await app.get('/')
        expect(pageRes.status).toBe(200)
        expect(await pageRes.text()).toContain('async@example.com|sess')

        const actionUrl = app.manifest!.actions.find(a => a.exportName === 'whoami')!.url
        const actionRes = await app.post(actionUrl, {})
        expect(actionRes.status).toBe(200)
        expect(await actionRes.json()).toEqual({ ok: true, data: { email: 'async@example.com', hasSession: true } })
      }
      finally {
        auth.dispose()
      }

      // Also works for a non-async function store returning Promises
      const base2 = memoryAuthStore()
      const promiseStore: AuthStore = {
        ...base2,
        createSession: s => Promise.resolve(base2.createSession(s)),
        getSession: h => Promise.resolve(base2.getSession(h)),
        getUserById: id => Promise.resolve(base2.getUserById(id)),
      }
      const auth2 = createAuth({
        store: promiseStore,
        secret: 'issue3634-promise-store-secret-32byt!',
        requireEmailVerification: false,
      })
      try {
        const app2 = await testApp({ root: appDir, prebuilt: true, plugins: [auth2] })
        expect((await app2.post('/auth/signup', { email: 'prom@example.com', password: 'strong-password-123' })).status).toBe(201)
        const page2 = await app2.get('/')
        expect(await page2.text()).toContain('prom@example.com|sess')
      }
      finally {
        auth2.dispose()
      }
    })

    test('2. revokes previous session on sign-in and sets Cache-Control: no-store on all auth endpoints', async () => {
      const appDir = minimalApp()
      const mailed: string[] = []
      const auth = createAuth({
        secret: 'issue3634-nostore-secret-32-bytes-ok!',
        requireEmailVerification: false,
        sendMail: (m) => { mailed.push(m.url) },
        providers: [
          oauthProvider({
            id: 'mock',
            clientId: 'cid',
            clientSecret: 'csec',
            authorizeUrl: 'https://provider.example/authorize',
            tokenUrl: 'https://provider.example/token',
            scopes: ['email'],
            fetchProfile: async () => ({ id: '1', email: 'o@example.com', emailVerified: true }),
          }),
        ],
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        // Create two users
        const sA = await app.post('/auth/signup', { email: 'user-a@example.com', password: 'password-alpha-123' })
        expect(sA.status).toBe(201)
        expect(sA.headers.get('cache-control')).toBe('no-store')
        const cookieA = app.cookies.get('pru_session')!
        const userA = (await auth.store.getUserByEmail('user-a@example.com'))!

        app.clearCookies()
        const sB = await app.post('/auth/signup', { email: 'user-b@example.com', password: 'password-bravo-123' })
        expect(sB.status).toBe(201)
        app.clearCookies()

        // Shared browser holds User A's cookie, then User B signs in
        app.cookies.set('pru_session', cookieA)
        const signInB = await app.post('/auth/signin', { email: 'user-b@example.com', password: 'password-bravo-123' })
        expect(signInB.status).toBe(200)
        expect(signInB.headers.get('cache-control')).toBe('no-store')
        const cookieB = app.cookies.get('pru_session')!
        expect(cookieB).not.toBe(cookieA)

        // Cookie B belongs to User B
        const sessB = await app.get('/auth/session')
        expect(sessB.headers.get('cache-control')).toBe('no-store')
        expect(((await sessB.json()) as { user: { email: string } }).user.email).toBe('user-b@example.com')

        // Cookie A was revoked in the store!
        expect(await auth.listSessions(userA.id)).toEqual([])
        app.clearCookies()
        app.cookies.set('pru_session', cookieA)
        const sessA = await app.get('/auth/session')
        expect(sessA.headers.get('cache-control')).toBe('no-store')
        expect(((await sessA.json()) as { user: unknown }).user).toBeNull()

        // Cache-Control: no-store on verify-email, magic-link, signout, and OAuth routes
        const verifyBad = await app.get('/auth/verify-email?token=bad')
        expect(verifyBad.headers.get('cache-control')).toBe('no-store')

        const verifyPostBad = await app.post('/auth/verify-email', { token: 'bad' })
        expect(verifyPostBad.headers.get('cache-control')).toBe('no-store')

        const mlReq = await app.post('/auth/magic-link', { email: 'user-a@example.com' })
        expect(mlReq.status).toBe(200)
        expect(mlReq.headers.get('cache-control')).toBe('no-store')
        const mlUrl = new URL(mailed[0]!)
        const mlVerify = await app.get(mlUrl.pathname + mlUrl.search)
        expect(mlVerify.status).toBe(200)
        expect(mlVerify.headers.get('cache-control')).toBe('no-store')
        const mlPost = await app.post('/auth/magic-link/verify', { token: mlUrl.searchParams.get('token') })
        expect(mlPost.status).toBe(200)
        expect(mlPost.headers.get('cache-control')).toBe('no-store')

        const signout = await app.post('/auth/signout', {})
        expect(signout.headers.get('cache-control')).toBe('no-store')

        const oauthStart = await app.get('/auth/oauth/mock')
        expect(oauthStart.status).toBe(302)
        expect(oauthStart.headers.get('cache-control')).toBe('no-store')

        const oauthCb = await app.get('/auth/oauth/mock/callback?code=x&state=y')
        expect(oauthCb.status).toBe(400)
        expect(oauthCb.headers.get('cache-control')).toBe('no-store')
      }
      finally {
        auth.dispose()
      }
    })

    test('3. GitHub OAuth queries /user/emails even when user.email is public and OAuth HTTP calls handle timeouts & malformed responses', async () => {
      // Unit test GitHub/Discord/Google fetchProfile with mocked fetch
      const origFetch = globalThis.fetch
      const calls: Array<{ url: string, hasSignal: boolean }> = []
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        calls.push({ url, hasSignal: init?.signal instanceof AbortSignal })
        if (url === 'https://api.github.com/user')
          return Response.json({ id: 77, email: 'pub@example.com', name: 'Octo', login: 'octo', avatar_url: 'https://a.test/i.png' })
        if (url === 'https://api.github.com/user/emails')
          return Response.json([{ email: 'pub@example.com', primary: true, verified: true }])
        if (url === 'https://discord.com/api/users/@me')
          return Response.json({ id: 'd1', email: 'd@example.com', verified: true, username: 'disc' })
        if (url === 'https://openidconnect.googleapis.com/v1/userinfo')
          return Response.json({ sub: 'g1', email: 'g@example.com', email_verified: true, name: 'Goog' })
        return origFetch(input, init)
      }) as typeof fetch

      try {
        const ghProfile = await github({ clientId: 'c', clientSecret: 's' }).fetchProfile('tok')
        expect(ghProfile.email).toBe('pub@example.com')
        expect(ghProfile.emailVerified).toBe(true)
        expect(calls.map(c => c.url)).toEqual([
          'https://api.github.com/user',
          'https://api.github.com/user/emails',
        ])

        await discord({ clientId: 'c', clientSecret: 's' }).fetchProfile('tok')
        await google({ clientId: 'c', clientSecret: 's' }).fetchProfile('tok')
        expect(calls.every(c => c.hasSignal)).toBe(true)
      }
      finally {
        globalThis.fetch = origFetch
      }

      // OAuth callback gracefully returns 502 on invalid JSON token response or fetchProfile failure
      const appDir = minimalApp()
      let tokenMode: 'bad-json' | 'ok' = 'bad-json'
      const mockTokenServer = Bun.serve({
        port: 0,
        fetch() {
          if (tokenMode === 'bad-json')
            return new Response('<html>bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } })
          return Response.json({ access_token: 'tok-ok' })
        },
      })
      const auth = createAuth({
        secret: 'issue3634-oauth-secret-32-bytes-min!!',
        providers: [
          oauthProvider({
            id: 'broken',
            clientId: 'cid',
            clientSecret: 'csec',
            authorizeUrl: 'https://provider.example/authorize',
            tokenUrl: `http://127.0.0.1:${mockTokenServer.port}/token`,
            scopes: ['email'],
            async fetchProfile() {
              throw new Error('upstream profile 503')
            },
          }),
        ],
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        // Bad JSON from token endpoint -> 502 (not unhandled 500)
        const s1 = await app.get('/auth/oauth/broken')
        const state1 = new URL(s1.headers.get('location')!).searchParams.get('state')!
        const cb1 = await app.get(`/auth/oauth/broken/callback?code=abc&state=${state1}`)
        expect(cb1.status).toBe(502)
        expect(cb1.headers.get('cache-control')).toBe('no-store')

        // fetchProfile throws -> 502 (not unhandled 500)
        tokenMode = 'ok'
        const s2 = await app.get('/auth/oauth/broken')
        const state2 = new URL(s2.headers.get('location')!).searchParams.get('state')!
        const cb2 = await app.get(`/auth/oauth/broken/callback?code=abc&state=${state2}`)
        expect(cb2.status).toBe(502)
        expect(cb2.headers.get('cache-control')).toBe('no-store')

        // Same-length tampered state rejected with 400
        const s3 = await app.get('/auth/oauth/broken')
        const state3 = new URL(s3.headers.get('location')!).searchParams.get('state')!
        const forged = `${state3[0] === 'a' ? 'b' : 'a'}${state3.slice(1)}`
        const cb3 = await app.get(`/auth/oauth/broken/callback?code=abc&state=${forged}`)
        expect(cb3.status).toBe(400)
      }
      finally {
        mockTokenServer.stop(true)
        auth.dispose()
      }
    })

    test('4. /signup rolls back after a mail delivery failure and avoids email enumeration when verification is required', async () => {
      const appDir = minimalApp()
      let failMail = true
      const mailed: Array<{ to: string, url: string }> = []
      const auth = createAuth({
        secret: 'issue3634-signup-secret-32-bytes-min!',
        rateLimit: { mailsPerAddress: 10 },
        sendMail: async (m) => {
          if (failMail)
            throw new Error('SMTP down')
          mailed.push({ to: m.to, url: m.url })
        },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        // A mail outage answers like any sign-up, then rolls back the unverified user once the send fails
        const failed = await app.post('/auth/signup', { email: 'retry@example.com', password: 'strong-password-123' })
        expect(failed.status).toBe(202)
        await Bun.sleep(30)
        expect(await auth.store.getUserByEmail('retry@example.com')).toBeUndefined()

        // Once mail recovers, the same email can sign up without lockout
        failMail = false
        const ok1 = await app.post('/auth/signup', { email: 'retry@example.com', password: 'strong-password-123' })
        expect(ok1.status).toBe(202)
        const body1 = await ok1.json() as { ok: boolean, verificationRequired: boolean, user?: unknown }
        expect(body1.ok).toBe(true)
        expect(body1.verificationRequired).toBe(true)
        expect(body1.user).toBeUndefined()
        expect(mailed.length).toBe(1)

        // Signing up again while unverified re-issues a fresh verification link with identical 202 response
        const okResend = await app.post('/auth/signup', { email: 'retry@example.com', password: 'strong-password-123' })
        expect(okResend.status).toBe(202)
        expect(await okResend.json()).toEqual(body1)
        expect(mailed.length).toBe(2)

        // Verify email using the re-issued link
        const verifyRes = await submitConfirmForm(app, mailed[1]!.url, await readConfirmForm(await app.get(new URL(mailed[1]!.url).pathname + new URL(mailed[1]!.url).search)))
        expect(verifyRes.status).toBe(303)
        app.clearCookies()

        // Signing up again for an already-verified email returns the identical 202 response (no 409 enumeration) and sends no mail
        const existingRes = await app.post('/auth/signup', { email: 'retry@example.com', password: 'other-password-999' })
        expect(existingRes.status).toBe(202)
        expect(await existingRes.json()).toEqual(body1)
        expect(mailed.length).toBe(2)
      }
      finally {
        auth.dispose()
      }
    })

    test('5. sqliteAuthStore sets busy_timeout = 5000 and closes owned DB handle on server shutdown', async () => {
      const appDir = minimalApp()
      const dbPath = join(makeTemp('sqlite-lifecycle-'), 'issue3634-lifecycle.sqlite')
      const store = sqliteAuthStore(dbPath)
      const firstDb = store.db
      const busy = firstDb.query<{ timeout: number }, []>('PRAGMA busy_timeout').get()
      expect(busy?.timeout).toBe(5000)

      const auth = createAuth({
        store,
        secret: 'issue3634-sqlite-secret-32-bytes-min!',
      })
      const app = await testApp({ root: appDir, plugins: [auth] })
      await app.app.dispose?.()

      // Owned DB handle is closed after shutdown, while the lazy proxy can cleanly reopen on reload (#380)
      expect(() => firstDb.query('SELECT 1').get()).toThrow()
      expect(store.db.query<{ n: number }, []>('SELECT 1 as n').get()?.n).toBe(1)
      store.close?.()

      // Externally supplied Database handle is NOT closed on shutdown
      const externalDb = new Database(':memory:')
      const externalStore = sqliteAuthStore(externalDb)
      const authExt = createAuth({
        store: externalStore,
        secret: 'issue3634-extdb-secret-32-bytes-min!!',
      })
      const appExt = await testApp({ root: appDir, prebuilt: true, plugins: [authExt] })
      await appExt.app.dispose?.()
      expect(externalDb.query<{ n: number }, []>('SELECT 1 as n').get()?.n).toBe(1)
      externalDb.close()
    })

    test('6. prune timer sweeps renewedAt and rate limiter stays O(1) at maxKeys capacity', async () => {
      // Rate limiter O(1) eviction at maxKeys=10_000 under flood of distinct keys
      const rlStore = createRateLimitStore({ maxKeys: 10_000 })
      const limiter = rlStore.limiter({ max: 5, windowMs: 60_000 })
      try {
        for (let i = 0; i < 10_000; i++)
          limiter.hit(`seed-${i}`)
        expect(rlStore.size).toBe(10_000)

        const start = performance.now()
        for (let i = 0; i < 5_000; i++)
          expect(limiter.hit(`flood-${i}`)).toBe(0)
        const elapsedMs = performance.now() - start
        expect(rlStore.size).toBe(10_000)
        expect(elapsedMs).toBeLessThan(500)
      }
      finally {
        rlStore.close()
      }

      // Prune timer runs sweepRenewedAt() alongside store.pruneExpired()
      const appDir = minimalApp()
      const base = memoryAuthStore()
      let renewCalls = 0
      const store: AuthStore = {
        ...base,
        getSession(hash) {
          const s = base.getSession(hash)
          if (s && !(s instanceof Promise))
            s.expiresAt = Date.now() + 10_000
          return s
        },
        updateSessionExpiry(hash, exp) {
          renewCalls++
          return base.updateSessionExpiry(hash, exp)
        },
      }
      const auth = createAuth({
        store,
        secret: 'issue3634-renew-sweep-secret-32bytes!',
        requireEmailVerification: false,
        sessionTtlSeconds: 120,
        renewalIntervalSeconds: 0,
        pruneIntervalMs: 20,
      })
      const app = await testApp({ root: appDir, plugins: [auth] })
      try {
        expect((await app.post('/auth/signup', { email: 'sweep@example.com', password: 'strong-password-123' })).status).toBe(201)
        await app.get('/auth/session')
        expect(renewCalls).toBe(1)
        await Bun.sleep(40)
        await app.get('/auth/session')
        expect(renewCalls).toBe(2)
      }
      finally {
        await app.app.dispose?.()
      }
    })
  })

  describe('session lifetime and cookie name (#267)', () => {
    const https = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'app.example', 'origin': 'https://app.example' }

    test('a session used often still ends at absoluteTtlSeconds, and absoluteTtlSeconds: false lets it go on', async () => {
      const appDir = minimalApp()
      const run = async (absoluteTtlSeconds: number | false): Promise<unknown> => {
        const auth = createAuth({ secret: 'issue267-absolute-secret-32-bytes-min!', requireEmailVerification: false, sessionTtlSeconds: 120, absoluteTtlSeconds, renewalIntervalSeconds: 0 })
        const app = await testApp({ root: appDir, plugins: [auth] })
        const start = Date.now()
        try {
          expect((await app.post('/auth/signup', { email: `abs-${String(absoluteTtlSeconds)}@example.com`, password: 'strong-password-123' })).status).toBe(201)
          for (const seconds of [100, 200, 290]) {
            setSystemTime(new Date(start + seconds * 1000))
            expect(((await (await app.get('/auth/session')).json()) as { user: unknown }).user).not.toBeNull()
          }
          setSystemTime(new Date(start + 310 * 1000))
          return ((await (await app.get('/auth/session')).json()) as { user: unknown }).user
        }
        finally {
          setSystemTime()
          auth.dispose()
        }
      }
      expect(await run(300)).toBeNull()
      expect(await run(false)).not.toBeNull()
    })

    test('over https the session cookie is __Host- prefixed, over http it keeps its name', async () => {
      const appDir = minimalApp()
      const auth = createAuth({ secret: 'issue267-host-secret-32-bytes-minimum!', requireEmailVerification: false, trustProxy: true })
      try {
        const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })
        const secure = await app.post('/auth/signup', { email: 'host@example.com', password: 'strong-password-123' }, https)
        const cookie = secure.headers.getSetCookie().find(c => c.startsWith('__Host-pru_session='))!
        expect(cookie).toContain('Secure')
        expect(cookie).toContain('Path=/')
        expect(cookie).not.toContain('Domain')
        app.clearCookies()
        const plain = await app.post('/auth/signin', { email: 'host@example.com', password: 'strong-password-123' })
        expect(plain.headers.getSetCookie().some(c => c.startsWith('pru_session='))).toBe(true)
        expect(plain.headers.getSetCookie().some(c => c.startsWith('__Host-'))).toBe(false)
      }
      finally {
        auth.dispose()
      }
    })

    test('a session under the old cookie name is ignored over https by default (#282)', async () => {
      const appDir = minimalApp()
      const auth = createAuth({ secret: 'issue282-legacy-secret-32-bytes-min!!', requireEmailVerification: false, trustProxy: true })
      try {
        const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })
        await app.post('/auth/signup', { email: 'fixation@example.com', password: 'strong-password-123' })
        expect(app.cookies.get('pru_session')).toBeDefined()
        const overHttps = await app.get('/auth/session', https)
        expect(((await overHttps.json()) as { user: unknown }).user).toBeNull()
        expect(overHttps.headers.getSetCookie().some(c => c.startsWith('__Host-pru_session='))).toBe(false)
      }
      finally {
        auth.dispose()
      }
    })

    test('a session under the old cookie name keeps working over https and moves to the new name when acceptLegacyCookie is enabled (#267, #282)', async () => {
      const appDir = minimalApp()
      const auth = createAuth({ secret: 'issue267-legacy-secret-32-bytes-min!!', requireEmailVerification: false, trustProxy: true, acceptLegacyCookie: true })
      try {
        const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })
        await app.post('/auth/signup', { email: 'legacy@example.com', password: 'strong-password-123' })
        const token = app.cookies.get('pru_session')!
        const first = await app.get('/auth/session', https)
        expect(((await first.json()) as { user: unknown }).user).not.toBeNull()
        expect(first.headers.getSetCookie().find(c => c.startsWith('__Host-pru_session='))).toContain(token)
        const second = await app.get('/auth/session', https)
        expect(((await second.json()) as { user: unknown }).user).not.toBeNull()
      }
      finally {
        auth.dispose()
      }
    })

    test('signing out with a custom __Host- or __Secure- cookieName emits Secure on the delete cookie (#282)', async () => {
      for (const cookieName of ['__Host-custom', '__Secure-custom']) {
        const appDir = minimalApp()
        const auth = createAuth({ secret: 'issue282-clear-secret-32-bytes-min!!!', requireEmailVerification: false, cookieName })
        try {
          const app = await testApp({ root: appDir, plugins: [auth] })
          const signup = await app.post('/auth/signup', { email: `${cookieName}@example.com`, password: 'strong-password-123' })
          expect(signup.status).toBe(201)
          const setHeader = signup.headers.getSetCookie().find(c => c.startsWith(`${cookieName}=`))!
          expect(setHeader).toContain('Secure')

          const signout = await app.post('/auth/signout', {})
          expect(signout.status).toBe(200)
          const clearHeader = signout.headers.getSetCookie().find(c => c.startsWith(`${cookieName}=`))!
          expect(clearHeader).toContain('Max-Age=0')
          expect(clearHeader).toContain('Secure')
        }
        finally {
          auth.dispose()
        }
      }
    })
  })

  describe('personal data kept by the auth plugin (#270)', () => {
    for (const [storeOAuthProfile, expected] of [[undefined, undefined], [true, 'Pat Provider']] as const) {
      test(`an OAuth sign-up ${storeOAuthProfile === true ? 'keeps' : 'drops'} the provider's name and avatar with storeOAuthProfile: ${String(storeOAuthProfile)}`, async () => {
        const appDir = minimalApp()
        const profile = { id: 'p-1', email: 'pat@example.com', emailVerified: true, name: 'Pat Provider', avatarUrl: 'https://cdn.example/pat.png' }
        const mockOAuth = Bun.serve({
          port: 0,
          fetch(req) {
            const url = new URL(req.url)
            if (url.pathname === '/authorize') {
              const cb = new URL(url.searchParams.get('redirect_uri')!)
              cb.searchParams.set('code', 'code-1')
              cb.searchParams.set('state', url.searchParams.get('state') ?? '')
              return Response.redirect(cb.toString(), 302)
            }
            return url.pathname === '/token' ? Response.json({ access_token: 'tok-1' }) : new Response('not found', { status: 404 })
          },
        })
        const origin = `http://127.0.0.1:${mockOAuth.port}`
        const auth = createAuth({
          secret: 'issue270-oauth-secret-32-bytes-min!!',
          storeOAuthProfile,
          providers: [oauthProvider({ id: 'mock', clientId: 'cid', clientSecret: 'csec', authorizeUrl: `${origin}/authorize`, tokenUrl: `${origin}/token`, scopes: ['email'], fetchProfile: async () => profile })],
        })
        try {
          const app = await testApp({ root: appDir, plugins: [auth] })
          const start = await app.get('/auth/oauth/mock')
          const cb = new URL((await fetch(start.headers.get('location')!, { redirect: 'manual' })).headers.get('location')!)
          expect((await app.get(cb.pathname + cb.search)).status).toBe(302)
          const user = (await auth.store.getUserByEmail('pat@example.com'))!
          expect(user.name).toBe(expected)
          expect(user.avatarUrl).toBe(expected === undefined ? undefined : profile.avatarUrl)
        }
        finally {
          mockOAuth.stop(true)
          auth.dispose()
        }
      })
    }

    test('sqliteAuthStore creates its file readable by its owner alone and overwrites what it deletes', async () => {
      const dbPath = join(makeTemp('issue270-'), 'nested', 'auth.sqlite')
      const store = sqliteAuthStore(dbPath)
      try {
        expect(store.db.query<{ secure_delete: number }, []>('PRAGMA secure_delete').get()?.secure_delete).toBe(1)
        expect(statSync(dbPath).mode & 0o777).toBe(0o600)
        expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600)
      }
      finally {
        store.close?.()
      }
    })
  })

  describe('email control characters (#294)', () => {
    test('isValidEmail rejects NUL, C0, and DEL control characters', () => {
      expect(isValidEmail('user\x00@example.com')).toBe(false)
      expect(isValidEmail('user\x01@example.com')).toBe(false)
      expect(isValidEmail('user\x1F@example.com')).toBe(false)
      expect(isValidEmail('user\x7F@example.com')).toBe(false)
      expect(isValidEmail('user@example.com')).toBe(true)
    })

    test('isValidEmail rejects the C1 control characters, U+0085 included', () => {
      expect(isValidEmail('user\u0085@example.com')).toBe(false)
      expect(isValidEmail('user@exam\u0085ple.com')).toBe(false)
      expect(isValidEmail('user\u009F@example.com')).toBe(false)
    })
  })

  describe('SQLite 0600 file creation (#283)', () => {
    test('creates new DB file with 0600 atomically without truncating an existing database', async () => {
      const dbDir = makeTemp('issue283-')
      const dbPath = join(dbDir, 'auth.sqlite')
      const store1 = sqliteAuthStore(dbPath)
      const now = Date.now()
      try {
        store1.createUser({
          id: 'u-283',
          email: 'keep@example.com',
          roles: ['user'],
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        })
        expect(statSync(dbPath).mode & 0o777).toBe(0o600)

        // Opening a second store on the same path must not truncate the database
        const store2 = sqliteAuthStore(dbPath)
        try {
          expect((await store2.getUserByEmail('keep@example.com'))?.id).toBe('u-283')
        }
        finally {
          store2.close?.()
        }
      }
      finally {
        store1.close?.()
      }

      // Concurrent opens on a fresh path must all see the DB intact with 0600 permissions
      const racePath = join(dbDir, 'race.sqlite')
      const stores = Array.from({ length: 4 }, () => sqliteAuthStore(racePath))
      try {
        await Promise.all(stores.map(async (s, i) => {
          s.createUser({
            id: `u-race-${i}`,
            email: `race-${i}@example.com`,
            roles: ['user'],
            emailVerified: true,
            createdAt: now,
            updatedAt: now,
          })
        }))
        expect(statSync(racePath).mode & 0o777).toBe(0o600)
        for (let i = 0; i < 4; i++)
          expect((await stores[0]!.getUserByEmail(`race-${i}@example.com`))?.id).toBe(`u-race-${i}`)
      }
      finally {
        for (const s of stores)
          s.close?.()
      }
    })
  })

  describe('background signup rollback hardening (#280)', () => {
    test('failing contesting background mail does not restore attacker password onto a verified account', async () => {
      const appDir = minimalApp()
      let failContestMail!: (err: Error) => void
      let mailCount = 0
      let magicUrl = ''
      const auth = createAuth({
        secret: 'issue280-restore-secret-32-bytes-ok!!',
        requireEmailVerification: true,
        rateLimit: false,
        sendMail(mail) {
          if (mail.kind === 'magic-link') {
            magicUrl = mail.url
            return
          }
          mailCount++
          if (mailCount === 2) {
            return new Promise<void>((_, reject) => {
              failContestMail = reject
            })
          }
          return undefined
        },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        // 1. Attacker pre-registers unverified account with attacker's password
        expect((await app.post('/auth/signup', { email: 'victim@example.com', password: 'attacker-password-123', name: 'Mallory' })).status).toBe(202)
        await Bun.sleep(10)

        // 2. Contesting signup clears password/name and starts background verification mail #2
        expect((await app.post('/auth/signup', { email: 'victim@example.com', password: 'other-password-123', name: 'Other' })).status).toBe(202)
        await Bun.sleep(10)
        expect(mailCount).toBe(2)

        // 3. Real owner verifies via magic link while mail #2 is still in flight
        expect((await app.post('/auth/magic-link', { email: 'victim@example.com' })).status).toBe(200)
        const token = new URL(magicUrl).searchParams.get('token')!
        expect((await app.post('/auth/magic-link/verify', { token })).status).toBe(200)
        const verified = (await auth.store.getUserByEmail('victim@example.com'))!
        expect(verified.emailVerified).toBe(true)

        // 4. Mail #2 now fails: restore() must NOT write attacker's passwordHash/name back
        failContestMail(new Error('SMTP timeout'))
        await Bun.sleep(20)

        const after = (await auth.store.getUserByEmail('victim@example.com'))!
        expect(after.emailVerified).toBe(true)
        expect(after.name).toBeUndefined()
        app.clearCookies()
        const attackerSignin = await app.post('/auth/signin', { email: 'victim@example.com', password: 'attacker-password-123' })
        expect(attackerSignin.status).toBe(401)
      }
      finally {
        auth.dispose()
      }
    })

    test('failing initial signup background mail does not delete a verified account', async () => {
      const appDir = minimalApp()
      let failSignupMail!: (err: Error) => void
      let magicUrl = ''
      const auth = createAuth({
        secret: 'issue280-delete-secret-32-bytes-ok!!!',
        requireEmailVerification: true,
        rateLimit: false,
        sendMail(mail) {
          if (mail.kind === 'magic-link') {
            magicUrl = mail.url
            return
          }
          return new Promise<void>((_, reject) => {
            failSignupMail = reject
          })
        },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        // 1. Initial signup creates unverified user and fires background mail
        expect((await app.post('/auth/signup', { email: 'bob@example.com', password: 'bob-password-123' })).status).toBe(202)
        await Bun.sleep(10)

        // 2. Bob verifies via magic link while initial verification mail is still pending
        expect((await app.post('/auth/magic-link', { email: 'bob@example.com' })).status).toBe(200)
        const token = new URL(magicUrl).searchParams.get('token')!
        expect((await app.post('/auth/magic-link/verify', { token })).status).toBe(200)

        // 3. Initial background mail fails: onFailure must NOT delete Bob's verified account
        failSignupMail(new Error('SMTP timeout'))
        await Bun.sleep(20)

        const after = await auth.store.getUserByEmail('bob@example.com')
        expect(after?.emailVerified).toBe(true)
        const sess = await app.get('/auth/session')
        expect(((await sess.json()) as { user: { email: string } | null }).user?.email).toBe('bob@example.com')
      }
      finally {
        auth.dispose()
      }
    })

    test('server shutdown drains in-flight background mail sends before closing the store', async () => {
      const appDir = minimalApp()
      const base = memoryAuthStore()
      const events: string[] = []
      let closed = false
      const store: AuthStore = {
        ...base,
        deleteUser(id) {
          events.push(closed ? 'delete-after-close' : 'delete-before-close')
          return base.deleteUser(id)
        },
        deleteUserIfUnverified(id, updatedAt) {
          events.push(closed ? 'delete-after-close' : 'delete-before-close')
          return base.deleteUserIfUnverified!(id, updatedAt)
        },
        close() {
          closed = true
          events.push('close')
          return base.close?.()
        },
      }
      const auth = createAuth({
        store,
        secret: 'issue280-drain-secret-32-bytes-ok!!!!',
        requireEmailVerification: true,
        rateLimit: false,
        async sendMail() {
          await Bun.sleep(40)
          throw new Error('SMTP unavailable')
        },
      })
      const app = await testApp({ root: appDir, plugins: [auth] })
      expect((await app.post('/auth/signup', { email: 'drain@example.com', password: 'drain-password-123' })).status).toBe(202)
      await app.app.dispose?.()

      expect(events).toEqual(['delete-before-close', 'close'])
      expect(await base.getUserByEmail('drain@example.com')).toBeUndefined()
    })
  })

  describe('Issue #220: lazy sqliteAuthStore Proxy and URI memory paths', () => {
    test('does not open the DB file on Promise.resolve or Symbol inspection before first use (#220)', async () => {
      const dbPath = join(makeTemp('lazy-220-'), 'lazy-220-proxy.sqlite')
      const store = sqliteAuthStore(dbPath)
      try {
        expect(existsSync(dbPath)).toBe(false)
        await Promise.resolve(store)
        expect(Reflect.get(store, Symbol.toStringTag)).toBeUndefined()
        expect(Symbol.toStringTag in store).toBe(false)
        expect('then' in store).toBe(false)
        expect(Bun.inspect(store)).toBeTypeOf('string')
        expect(existsSync(dbPath)).toBe(false)
      }
      finally {
        store.close?.()
      }
    })

    test('marks empty path and file: memory URIs as in-memory without writing files to disk (#220, #571)', async () => {
      const root = makeTemp('issue220-')
      const cwd = makeTemp('issue571-cwd-')
      const prevCwd = process.cwd()
      const paths = ['', 'file::memory:', 'file::memory:?cache=shared', 'file:mem220?mode=memory&cache=shared']
      process.chdir(cwd)
      try {
        for (const path of paths) {
          const store = sqliteAuthStore(path)
          try {
            expect(isKeptInMemory(store), path).toBe(true)
            const auth = createAuth({ store, secret: 'issue220-secret-32-bytes-minimum!!!!' })
            const reqs = await auth.requires!({ root, site: undefined, consentCategories: [] })
            expect(reqs.some(r => r.includes('in memory')), path).toBe(true)
            expect(readdirSync(cwd), `must leave zero files on disk for ${JSON.stringify(path)}`).toEqual([])
          }
          finally {
            store.close?.()
          }
        }
        // Named shared-cache memory URI shares data across two connections with zero files written to disk
        const a = sqliteAuthStore('file:shared571?mode=memory&cache=shared')
        const b = sqliteAuthStore('file:shared571?mode=memory&cache=shared')
        try {
          await a.createUser({ id: 's1', email: 'shared@example.com', roles: ['user'], emailVerified: true, createdAt: Date.now(), updatedAt: Date.now() })
          expect((await b.getUserById('s1'))?.email).toBe('shared@example.com')
          expect(readdirSync(cwd)).toEqual([])
        }
        finally {
          a.close?.()
          b.close?.()
        }
      }
      finally {
        process.chdir(prevCwd)
      }
    })

    test('opens disk file: URIs with URI mode, resolves relative to app root, and sets 0600 permissions (#571)', async () => {
      const root = makeTemp('issue571-disk-')
      const ctx = createAppContext({ root, outDir: join(root, 'dist'), publicDir: join(root, 'public'), assetPrefix: '/_pru', dev: false })
      const store = sqliteAuthStore('file:data/auth.db?cache=shared')
      try {
        await runWithAppContext(ctx, async () => {
          expect(isKeptInMemory(store)).toBe(false)
          await store.createUser({
            id: 'u1',
            email: 'u1@example.com',
            roles: ['user'],
            emailVerified: true,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          })
          expect((await store.getUserById('u1'))?.email).toBe('u1@example.com')
        })
        const expectedFile = join(root, 'data/auth.db')
        expect(existsSync(expectedFile)).toBe(true)
        if (process.platform !== 'win32')
          expect(statSync(expectedFile).mode & 0o777).toBe(0o600)
      }
      finally {
        store.close?.()
      }
    })
  })
})

describe('signup rollback is atomic with a verification (#305)', () => {
  // A store where a verification lands in the middle of the rollback: right after its first read, or right before its first write (the failed link's token is revoked first, outside the race).
  function racingStore(base: AuthStore, email: string) {
    let armed = false
    const verify = async () => {
      armed = false
      const user = await base.getUserByEmail(email)
      if (user)
        await base.updateUser(user.id, { emailVerified: true })
    }
    const store = new Proxy(base, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== 'function' || prop === 'getUserByEmail')
          return value
        return async (...args: unknown[]) => {
          if (!armed || prop === 'consumeToken')
            return await value.apply(target, args)
          if (prop === 'getUserById') {
            const read = await value.apply(target, args)
            await verify()
            return read
          }
          await verify()
          return await value.apply(target, args)
        }
      },
    })
    return { store, arm: () => { armed = true } }
  }

  for (const [label, makeStore] of [['memoryAuthStore', () => memoryAuthStore()], ['sqliteAuthStore', () => sqliteAuthStore(':memory:')]] as const) {
    test(`${label}: a verification landing during the rollback of a failed first sign-up keeps the verified account`, async () => {
      const { store, arm } = racingStore(makeStore(), 'bob@example.com')
      const auth = createAuth({
        secret: 'issue305-delete-secret-32-bytes-ok!!!',
        store,
        rateLimit: false,
        async sendMail() {
          await Bun.sleep(5)
          arm()
          throw new Error('SMTP down')
        },
      })
      try {
        const app = await testApp({ root: minimalApp(), plugins: [auth] })
        expect((await app.post('/auth/signup', { email: 'bob@example.com', password: 'bob-password-123' })).status).toBe(202)
        await Bun.sleep(50)
        expect((await auth.store.getUserByEmail('bob@example.com'))?.emailVerified).toBe(true)
      }
      finally {
        auth.dispose()
      }
    })

    test(`${label}: a verification landing during the rollback of a contested sign-up keeps the account as verified, without the old password`, async () => {
      const base = makeStore()
      const { store, arm } = racingStore(base, 'victim@example.com')
      let mails = 0
      const auth = createAuth({
        secret: 'issue305-restore-secret-32-bytes-ok!!',
        store,
        rateLimit: false,
        async sendMail() {
          if (++mails === 1)
            return
          await Bun.sleep(5)
          arm()
          throw new Error('SMTP down')
        },
      })
      try {
        const app = await testApp({ root: minimalApp(), plugins: [auth] })
        expect((await app.post('/auth/signup', { email: 'victim@example.com', password: 'attacker-password-123', name: 'Mallory' })).status).toBe(202)
        await Bun.sleep(10)
        expect((await app.post('/auth/signup', { email: 'victim@example.com', password: 'other-password-123' })).status).toBe(202)
        await Bun.sleep(50)
        const after = (await base.getUserByEmail('victim@example.com'))!
        expect([after.emailVerified, after.passwordHash, after.name]).toEqual([true, undefined, undefined])
      }
      finally {
        auth.dispose()
      }
    })
  }

  test('the rollback restores the first password when a custom store\'s updateUser returns nothing', async () => {
    const base = memoryAuthStore()
    const store: AuthStore = { ...base, async updateUser(id, patch) {
      await base.updateUser(id, patch)
      return undefined
    } }
    let mails = 0
    const auth = createAuth({
      secret: 'issue305-noreturn-secret-32-bytes-ok!',
      store,
      rateLimit: false,
      async sendMail() {
        if (++mails === 1)
          return
        await Bun.sleep(5)
        throw new Error('SMTP down')
      },
    })
    try {
      const app = await testApp({ root: minimalApp(), plugins: [auth] })
      expect((await app.post('/auth/signup', { email: 'ann@example.com', password: 'first-password-123', name: 'Ann' })).status).toBe(202)
      await Bun.sleep(10)
      const first = (await base.getUserByEmail('ann@example.com'))!.passwordHash
      expect((await app.post('/auth/signup', { email: 'ann@example.com', password: 'other-password-123' })).status).toBe(202)
      await Bun.sleep(50)
      const after = (await base.getUserByEmail('ann@example.com'))!
      expect([after.passwordHash, after.name]).toEqual([first, 'Ann'])
    }
    finally {
      auth.dispose()
    }
  })
})
