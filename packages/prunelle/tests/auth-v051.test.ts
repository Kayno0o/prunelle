import type { AuthStore } from '../../plugin-auth/src/store'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256Hex } from '../../plugin-auth/src/crypto'
import { createAuth, memoryAuthStore, oauthProvider } from '../../plugin-auth/src/index'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { postgresAuthStores } from './helpers/postgres-auth'
import { testApp } from '../src/test/index'

const TMP = join(tmpdir(), `prunelle-auth-v051-${Date.now()}`)

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true })
})

function makeMinimalApp(name: string, pageCode?: string): string {
  const dir = join(TMP, name)
  mkdirSync(join(dir, 'src', 'routes'), { recursive: true })
  writeFileSync(
    join(dir, 'src', 'routes', 'index.tsx'),
    pageCode ?? 'export default function Home() { return <main>ok</main> }',
  )
  return dir
}

describe('@prunellejs/auth v0.5.1 security & session fixes (#57)', () => {
  describe('1. Password signup squatting & pre-hijacking', () => {
    for (const [label, makeStore] of [
      ['memoryAuthStore', () => memoryAuthStore()] as const,
      ['sqliteAuthStore', () => sqliteAuthStore(':memory:')] as const,
      ...postgresAuthStores(),
    ]) {
      test(`${label}: victim re-signing up after squatter clears the contested password and name, invalidates old verify link, and revokes prior sessions/OAuth`, async () => {
        const appDir = makeMinimalApp(`squat-${label}`)
        const mailed: Array<{ to: string, url: string }> = []
        const store = makeStore()
        const auth = createAuth({
          store,
          secret: 'v051-squat-test-secret-32-bytes-min!',
          site: 'https://app.example',
          sendMail: (m) => { mailed.push({ to: m.to, url: m.url }) },
        })
        try {
          const app = await testApp({ root: appDir, plugins: [auth] })

          // Attacker squats the unverified email first.
          const attackerSignup = await app.post('/auth/signup', {
            email: 'victim@example.com',
            password: 'attacker-password-123',
            name: 'Attacker',
          })
          expect(attackerSignup.status).toBe(202)
          expect(mailed.length).toBe(1)
          const attackerToken = new URL(mailed[0]!.url).searchParams.get('token')!

          // Simulate a pre-existing session and OAuth link on the unverified account.
          const squatted = (await store.getUserByEmail('victim@example.com'))!
          await store.createSession({
            id: sha256Hex('squatter-sess-token'),
            userId: squatted.id,
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
          })
          await store.linkOAuthAccount({
            provider: 'evil-idp',
            providerAccountId: 'att-1',
            userId: squatted.id,
            createdAt: Date.now(),
          })

          // Real victim signs up with their own password and name.
          const victimSignup = await app.post('/auth/signup', {
            email: 'victim@example.com',
            password: 'victim-password-456',
            name: 'Victim',
          })
          expect(victimSignup.status).toBe(202)
          expect(mailed.length).toBe(2)
          const victimToken = new URL(mailed[1]!.url).searchParams.get('token')!

          // Prior session and OAuth link were already revoked during re-registration.
          expect(await store.getSession(sha256Hex('squatter-sess-token'))).toBeUndefined()
          expect(await store.getOAuthAccount('evil-idp', 'att-1')).toBeUndefined()

          // Clicking the stale earlier link must fail (bound to squatter's passwordHash).
          const staleVerify = await app.post('/auth/verify-email', { token: attackerToken })
          expect(staleVerify.status).toBe(400)
          expect(app.cookies.has('pru_session')).toBe(false)

          // Attach another session/OAuth before verification to also test /verify-email cleanup.
          await store.createSession({
            id: sha256Hex('pre-verify-sess'),
            userId: squatted.id,
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
          })
          await store.linkOAuthAccount({
            provider: 'evil-idp',
            providerAccountId: 'att-2',
            userId: squatted.id,
            createdAt: Date.now(),
          })

          // The mailbox owner's click signs them in; the contested name is not kept, since either party may have typed it.
          const okVerify = await app.post('/auth/verify-email', { token: victimToken })
          expect(okVerify.status).toBe(200)
          const verifyBody = await okVerify.json() as { ok: boolean, user: { email: string, name?: string, emailVerified: boolean } }
          expect(verifyBody.user.email).toBe('victim@example.com')
          expect(verifyBody.user.name).toBeUndefined()
          expect(verifyBody.user.emailVerified).toBe(true)
          expect(app.cookies.has('pru_session')).toBe(true)

          // Pre-verification session & OAuth link were revoked on /verify-email.
          expect(await store.getSession(sha256Hex('pre-verify-sess'))).toBeUndefined()
          expect(await store.getOAuthAccount('evil-idp', 'att-2')).toBeUndefined()

          // Neither typed password opens the account: the owner cannot tell whose link they clicked.
          app.clearCookies()
          expect((await app.post('/auth/signin', { email: 'victim@example.com', password: 'attacker-password-123' })).status).toBe(401)
          expect((await app.post('/auth/signin', { email: 'victim@example.com', password: 'victim-password-456' })).status).toBe(401)
        }
        finally {
          auth.dispose()
        }
      })
    }

    test('reverse pre-hijacking: attacker re-submitting signup after victim invalidates victim old token instead of verifying attacker password', async () => {
      const appDir = makeMinimalApp('squat-reverse')
      const mailed: Array<{ url: string }> = []
      const auth = createAuth({
        secret: 'v051-reverse-squat-secret-32-bytes!!',
        site: 'https://app.example',
        sendMail: (m) => { mailed.push({ url: m.url }) },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        // Victim signs up first.
        expect((await app.post('/auth/signup', { email: 'alice@example.com', password: 'alice-real-password' })).status).toBe(202)
        const aliceToken = new URL(mailed[0]!.url).searchParams.get('token')!

        // Attacker re-submits signup with attacker's password before Alice clicks her email.
        expect((await app.post('/auth/signup', { email: 'alice@example.com', password: 'attacker-override-pw' })).status).toBe(202)

        // When Alice clicks her original email link, it MUST fail rather than verify attacker's password.
        const verifyOld = await app.post('/auth/verify-email', { token: aliceToken })
        expect(verifyOld.status).toBe(400)
        expect((await auth.store.getUserByEmail('alice@example.com'))?.emailVerified).toBe(false)

        // Attacker still cannot sign in: the contested account has no password at all.
        expect((await app.post('/auth/signin', { email: 'alice@example.com', password: 'attacker-override-pw' })).status).toBe(401)

        // Alice clicks the link the attacker's sign-up mailed her: she is signed in, and the attacker's password never takes effect.
        const newestToken = new URL(mailed[1]!.url).searchParams.get('token')!
        expect((await app.post('/auth/verify-email', { token: newestToken })).status).toBe(200)
        expect(app.cookies.has('pru_session')).toBe(true)
        app.clearCookies()
        expect((await app.post('/auth/signin', { email: 'alice@example.com', password: 'attacker-override-pw' })).status).toBe(401)
        expect((await app.post('/auth/signin', { email: 'alice@example.com', password: 'alice-real-password' })).status).toBe(401)
      }
      finally {
        auth.dispose()
      }
    })

    test('mail outage during unverified re-registration rolls back passwordHash so earlier link stays valid', async () => {
      const appDir = makeMinimalApp('squat-rollback')
      let failMail = false
      const mailed: string[] = []
      const auth = createAuth({
        secret: 'v051-rollback-secret-32-bytes-min!!!',
        site: 'https://app.example',
        sendMail: (m) => {
          if (failMail)
            throw new Error('SMTP down')
          mailed.push(m.url)
        },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        expect((await app.post('/auth/signup', { email: 'bob@example.com', password: 'first-password-123', name: 'Bob' })).status).toBe(202)
        const firstToken = new URL(mailed[0]!).searchParams.get('token')!

        failMail = true
        // The mail goes after the answer, so a taken and a new address answer alike; the rollback follows the failed send.
        const failedResend = await app.post('/auth/signup', { email: 'bob@example.com', password: 'second-password-456', name: 'Other' })
        expect(failedResend.status).toBe(202)
        await Bun.sleep(30)

        // Original password & name were restored, so firstToken still verifies Bob's first password.
        const verify = await app.post('/auth/verify-email', { token: firstToken })
        expect(verify.status).toBe(200)
        app.clearCookies()
        expect((await app.post('/auth/signin', { email: 'bob@example.com', password: 'first-password-123' })).status).toBe(200)
        expect((await auth.store.getUserByEmail('bob@example.com'))?.name).toBe('Bob')
      }
      finally {
        auth.dispose()
      }
    })
  })

  describe('2. Unverified OAuth session & permanent backdoor', () => {
    test('requireEmailVerification: true refuses session and omits OAuth link when provider email is unverified', async () => {
      const appDir = makeMinimalApp('oauth-unverified')
      let mockProfile = { id: 'gh-unverified-1', email: 'target@example.com', emailVerified: false, name: 'Unverified' }
      const mockOAuth = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          if (url.pathname === '/authorize') {
            const cb = new URL(url.searchParams.get('redirect_uri')!)
            cb.searchParams.set('code', 'code-1')
            cb.searchParams.set('state', url.searchParams.get('state') ?? '')
            return Response.redirect(cb.toString(), 302)
          }
          if (url.pathname === '/token')
            return Response.json({ access_token: 'tok-1' })
          if (url.pathname === '/userinfo')
            return Response.json(mockProfile)
          return new Response('not found', { status: 404 })
        },
      })

      const origin = `http://127.0.0.1:${mockOAuth.port}`
      const mailed: Array<{ to: string, kind: string, url: string }> = []
      const auth = createAuth({
        secret: 'v051-oauth-unverified-secret-32byte!',
        sendMail: (m) => { mailed.push({ to: m.to, kind: m.kind, url: m.url }) },
        providers: [
          oauthProvider({
            id: 'mock',
            clientId: 'cid',
            clientSecret: 'csec',
            authorizeUrl: `${origin}/authorize`,
            tokenUrl: `${origin}/token`,
            scopes: ['email'],
            async fetchProfile(accessToken) {
              const res = await fetch(`${origin}/userinfo`, { headers: { authorization: `Bearer ${accessToken}` } })
              return res.json() as Promise<typeof mockProfile>
            },
          }),
        ],
      })

      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        const runOAuth = async (): Promise<Response> => {
          const start = await app.get('/auth/oauth/mock?redirect=/welcome')
          const providerRes = await fetch(start.headers.get('location')!, { redirect: 'manual' })
          const cb = new URL(providerRes.headers.get('location')!)
          return app.get(cb.pathname + cb.search)
        }

        // First callback with unverified provider email: redirects WITHOUT opening a session or linking OAuth.
        const cb1 = await runOAuth()
        expect(cb1.status).toBe(302)
        expect(app.cookies.has('pru_session')).toBe(false)
        expect(((await (await app.get('/auth/session')).json()) as { user: unknown }).user).toBeNull()
        expect(await auth.store.getOAuthAccount('mock', 'gh-unverified-1')).toBeUndefined()
        expect(mailed.length).toBe(1)
        expect(mailed[0]!.kind).toBe('verify-email')

        // Second unverified OAuth attempt is refused with 409 and no session.
        const cb2 = await runOAuth()
        expect(cb2.status).toBe(409)
        expect(app.cookies.has('pru_session')).toBe(false)

        // Real owner signs up with password and verifies email.
        expect((await app.post('/auth/signup', { email: 'target@example.com', password: 'owner-password-123' })).status).toBe(202)
        const ownerToken = new URL(mailed[1]!.url).searchParams.get('token')!
        expect((await app.post('/auth/verify-email', { token: ownerToken })).status).toBe(200)

        // Attacker still has NO backdoor via OAuth.
        app.clearCookies()
        const cb3 = await runOAuth()
        expect(cb3.status).toBe(409)
        expect(app.cookies.has('pru_session')).toBe(false)

        // Pre-existing unverified OAuth link in store is also refused with 403 while unverified, then allowed once provider verifies.
        const existingUnverified = await auth.createUser({ email: 'prelinked@example.com', emailVerified: false })
        await auth.store.linkOAuthAccount({
          provider: 'mock',
          providerAccountId: 'prelinked-id',
          userId: existingUnverified.id,
          createdAt: Date.now(),
        })
        mockProfile = { id: 'prelinked-id', email: 'prelinked@example.com', emailVerified: false, name: 'Pre' }
        const cbUnverified = await runOAuth()
        expect(cbUnverified.status).toBe(403)
        expect(app.cookies.has('pru_session')).toBe(false)

        mockProfile = { id: 'prelinked-id', email: 'prelinked@example.com', emailVerified: true, name: 'Pre' }
        const cbVerified = await runOAuth()
        expect(cbVerified.status).toBe(302)
        expect(app.cookies.has('pru_session')).toBe(true)
        expect((await auth.store.getUserByEmail('prelinked@example.com'))?.emailVerified).toBe(true)
      }
      finally {
        mockOAuth.stop(true)
        auth.dispose()
      }
    })
  })

  describe('3. Promise-returning non-async AuthStore works on the very first request', () => {
    for (const variant of ['arrow', 'proxy', 'bound'] as const) {
      test(`${variant} Promise-returning AuthStore populates ctx.locals.user on cold first request`, async () => {
        const appDir = makeMinimalApp(
          `cold-async-${variant}`,
          `
            import type { PageProps } from 'prunelle'
            export default function Me({ locals }: PageProps) {
              return <main>{locals.user?.email ?? 'anon'}|{locals.session?.id ? 'sess' : 'nosess'}</main>
            }
          `,
        )

        const backing = memoryAuthStore()
        const now = Date.now()
        backing.createUser({
          id: 'u-cold',
          email: 'cold@example.com',
          role: 'user',
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        })
        const rawCookie = 'cold-start-valid-session-token'
        backing.createSession({
          id: sha256Hex(rawCookie),
          userId: 'u-cold',
          createdAt: now,
          expiresAt: now + 60_000,
        })

        let store: AuthStore
        if (variant === 'arrow') {
          store = {
            ...backing,
            getSession: h => Promise.resolve().then(() => backing.getSession(h)),
            getUserById: id => Promise.resolve().then(() => backing.getUserById(id)),
          }
        }
        else if (variant === 'proxy') {
          store = new Proxy(backing, {
            get(target, prop, receiver) {
              const val = Reflect.get(target, prop, receiver)
              if (typeof val !== 'function')
                return val
              return (...args: unknown[]) => Promise.resolve().then(() => (val as (...a: unknown[]) => unknown).apply(target, args))
            },
          })
        }
        else {
          const wrap = {
            getSession(h: string) {
              return Promise.resolve().then(() => backing.getSession(h))
            },
            getUserById(id: string) {
              return Promise.resolve().then(() => backing.getUserById(id))
            },
          }
          store = {
            ...backing,
            getSession: wrap.getSession.bind(wrap),
            getUserById: wrap.getUserById.bind(wrap),
          }
        }

        const auth = createAuth({
          store,
          secret: `v051-cold-${variant}-secret-32-bytes-min!`,
        })
        try {
          const app = await testApp({ root: appDir, plugins: [auth] })
          // No prior signup/signin on this server — browser arrives directly with a valid cookie.
          app.cookies.set('pru_session', rawCookie)
          const res = await app.get('/')
          expect(res.status).toBe(200)
          expect(await res.text()).toContain('cold@example.com|sess')
        }
        finally {
          auth.dispose()
        }
      })
    }
  })

  describe('4. createSessionForUser refreshes ctx.locals.user and resolve() in the same request', () => {
    test('switching from User A to User B and from guest to User B updates getUser, locals.user, and resolve', async () => {
      const appDir = makeMinimalApp('session-switch')
      const auth = createAuth({
        secret: 'v051-switch-user-secret-32-bytes-min!',
        requireEmailVerification: false,
      })

      const userA = await auth.createUser({ email: 'user-a@example.com', emailVerified: true })
      const userB = await auth.createUser({ email: 'user-b@example.com', emailVerified: true })

      const switchPlugin = {
        name: 'test-session-switch',
        server(api: import('../src/server/index').ServerPluginAPI) {
          api.route('POST', '/switch-to-b', async (ctx) => {
            const before = (await auth.resolve(ctx))?.user.email ?? null
            await auth.createSessionForUser(userB.id, ctx)
            const afterGetUser = auth.getUser(ctx)?.email ?? null
            const afterLocals = (ctx.locals.user as { email?: string } | undefined)?.email ?? null
            const afterResolve = (await auth.resolve(ctx))?.user.email ?? null
            return ctx.json({ before, afterGetUser, afterLocals, afterResolve })
          })
          api.route('POST', '/login-a', async (ctx) => {
            await auth.createSessionForUser(userA.id, ctx)
            return ctx.json({ user: auth.getUser(ctx)?.email ?? null })
          })
        },
      }

      try {
        const app = await testApp({ root: appDir, plugins: [auth, switchPlugin] })

        // 1. Guest -> User B in one request.
        const fromGuest = await (await app.post('/switch-to-b', {})).json() as Record<string, string | null>
        expect(fromGuest).toEqual({
          before: null,
          afterGetUser: 'user-b@example.com',
          afterLocals: 'user-b@example.com',
          afterResolve: 'user-b@example.com',
        })

        // 2. Sign in as User A, then switch to User B in the same request.
        app.clearCookies()
        expect(await (await app.post('/login-a', {})).json()).toEqual({ user: 'user-a@example.com' })
        const fromA = await (await app.post('/switch-to-b', {})).json() as Record<string, string | null>
        expect(fromA).toEqual({
          before: 'user-a@example.com',
          afterGetUser: 'user-b@example.com',
          afterLocals: 'user-b@example.com',
          afterResolve: 'user-b@example.com',
        })
      }
      finally {
        auth.dispose()
      }
    })
  })

  describe('5. Password length cap & signup timing equalization', () => {
    test('rejects passwords exceeding maxPasswordLength (1024 chars / UTF-8 bytes) with 400 on signup and signin before Argon2id', async () => {
      const appDir = makeMinimalApp('password-cap')
      const auth = createAuth({
        secret: 'v051-pw-cap-secret-32-bytes-minimum!',
        requireEmailVerification: false,
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })

        const tooLongAscii = 'a'.repeat(1025)
        const tooLongUtf8 = '🔒'.repeat(300) // 300 code points (600 UTF-16 code units), 1200 UTF-8 bytes
        const exactMax = 'b'.repeat(1024)

        const s1 = await app.post('/auth/signup', { email: 'cap1@example.com', password: tooLongAscii })
        expect(s1.status).toBe(400)
        expect(await auth.store.getUserByEmail('cap1@example.com')).toBeUndefined()

        const s2 = await app.post('/auth/signup', { email: 'cap2@example.com', password: tooLongUtf8 })
        expect(s2.status).toBe(400)
        expect(await auth.store.getUserByEmail('cap2@example.com')).toBeUndefined()

        const si1 = await app.post('/auth/signin', { email: 'cap1@example.com', password: tooLongAscii })
        expect(si1.status).toBe(400)

        const si2 = await app.post('/auth/signin', { email: 'cap1@example.com', password: tooLongUtf8 })
        expect(si2.status).toBe(400)

        // Exact 1024-byte password is accepted.
        const ok = await app.post('/auth/signup', { email: 'exact@example.com', password: exactMax })
        expect(ok.status).toBe(201)
      }
      finally {
        auth.dispose()
      }
    })

    test('POST /signup answers before the mail is sent, for a new, an unverified and a verified address alike', async () => {
      const appDir = makeMinimalApp('signup-timing')
      const mailed: string[] = []
      const auth = createAuth({
        secret: 'v051-timing-secret-32-bytes-minimum!',
        site: 'https://app.example',
        sendMail: async (m) => {
          await Bun.sleep(400)
          mailed.push(m.url)
        },
      })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        const timed = async (password: string): Promise<{ status: number, ms: number }> => {
          const t0 = performance.now()
          const res = await app.post('/auth/signup', { email: 'timed@example.com', password })
          return { status: res.status, ms: performance.now() - t0 }
        }

        const first = await timed('strong-password-123')
        const unverified = await timed('other-password-456')
        expect([first.status, unverified.status]).toEqual([202, 202])
        expect(mailed.length).toBe(0)
        await Bun.sleep(900)
        expect(mailed.length).toBe(2)

        const token = new URL(mailed[1]!).searchParams.get('token')!
        expect((await app.post('/auth/verify-email', { token })).status).toBe(200)
        app.clearCookies()
        const verified = await timed('other-password-999')
        expect(verified.status).toBe(202)
        expect(mailed.length).toBe(2) // no mail sent for verified account

        // None of the three waits for the 400 ms mail.
        expect(Math.max(first.ms, unverified.ms, verified.ms)).toBeLessThan(300)
      }
      finally {
        auth.dispose()
      }
    })

    test('POST /signup refuses an address with a comma, a semicolon or an angle bracket', async () => {
      const appDir = makeMinimalApp('signup-email-chars')
      const auth = createAuth({ secret: 'v051-email-chars-secret-32-bytes-min!', requireEmailVerification: false })
      try {
        const app = await testApp({ root: appDir, plugins: [auth] })
        for (const email of ['a@example.com,b@example.com', 'a@example.com;b@example.com', '<a@example.com>', 'Al <a@example.com>'])
          expect((await app.post('/auth/signup', { email, password: 'strong-password-123' })).status).toBe(400)
        expect((await app.post('/auth/signup', { email: 'a.b+c@example.com', password: 'strong-password-123' })).status).toBe(201)
      }
      finally {
        auth.dispose()
      }
    })
  })
})
