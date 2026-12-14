import type { AuthStore } from '../../plugin-auth/src/store'
import { afterAll, afterEach, describe, expect, jest, setSystemTime, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import type { OAuthProfile } from '../../plugin-auth/src/index'
import { AuthRefusal, createAuth, github, memoryAuthStore, normalizeUsername, oauthProvider, safeRedirect, usernameProblem } from '../../plugin-auth/src/index'
import { checkProject } from '../src/cli/check'
import { createAppContext, runWithAppContext } from '../src/plugins/context'
import { definePlugin, JOBS_SERVICE } from '../src/plugins/index'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { AuthStoreConflict } from '../../plugin-auth/src/store-errors'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres, ensureIsolatedPostgresUrl, postgresAuthStores } from './helpers/postgres-auth'
import { createMailer } from '../../plugin-mail/src/index'
import { testApp } from '../src/test/index'

const { makeTemp, makeApp, minimalApp } = useTempFixtures('prunelle-auth-')
afterAll(dropIsolatedPostgres, 30_000)

// Whether `run` fails, as a store that answers synchronously throws and one that answers asynchronously rejects.
async function throws(run: () => unknown): Promise<boolean> {
  try {
    await run()
  }
  catch {
    return true
  }
  return false
}

describe('@prunellejs/auth — Zero-dependency Bun-native Auth plugin', () => {
  test('safeRedirect rejects open redirects and preserves relative paths', () => {
    expect(safeRedirect('/dashboard?tab=1')).toBe('/dashboard?tab=1')
    expect(safeRedirect('//evil.com')).toBe('/')
    expect(safeRedirect('https://evil.com/phish')).toBe('/')
    expect(safeRedirect('/\\evil.com')).toBe('/')
    expect(safeRedirect('/ok\r\nSet-Cookie: bad=1')).toBe('/')
  })

  test('safeRedirect refuses every control character and backslash, which a browser can read as another site (#3671)', () => {
    expect(safeRedirect('/\t/evil.com')).toBe('/')
    expect(safeRedirect('/\n/evil.com')).toBe('/')
    expect(safeRedirect('/a\0')).toBe('/')
    expect(safeRedirect('/a\u001F')).toBe('/')
    expect(safeRedirect('/a\u007F')).toBe('/')
    expect(safeRedirect('/a\\b')).toBe('/')
    expect(safeRedirect('javascript:alert(1)')).toBe('/')
    expect(safeRedirect('   ', '/home')).toBe('/home')
    expect(safeRedirect(undefined, '/home')).toBe('/home')
    expect(safeRedirect('  /dashboard  ')).toBe('/dashboard')
    expect(safeRedirect('/a b')).toBe('/a b')
    expect(safeRedirect('/dashboard?tab=1#top')).toBe('/dashboard?tab=1#top')
  })

  test('full password signup/signin/signout, CSRF, guards, server action ctx.locals.user, magic link + @prunellejs/mail, SQLite persistence, and OAuth2 + PKCE', async () => {
    const dbPath = join(makeTemp('auth-db-'), 'auth.sqlite')

    // Local mock OAuth2 + PKCE server
    let lastCodeChallenge = ''
    let lastVerifiedVerifier = ''
    let mockProfile = { id: 'oauth-42', email: 'oauth-user@example.com', emailVerified: true, name: 'OAuth User' }
    const mockOAuth = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/authorize') {
          lastCodeChallenge = url.searchParams.get('code_challenge') ?? ''
          const cb = new URL(url.searchParams.get('redirect_uri')!)
          cb.searchParams.set('code', 'mock-auth-code-123')
          cb.searchParams.set('state', url.searchParams.get('state') ?? '')
          return Response.redirect(cb.toString(), 302)
        }
        if (url.pathname === '/token' && req.method === 'POST') {
          const body = new URLSearchParams(await req.text())
          lastVerifiedVerifier = body.get('code_verifier') ?? ''
          if (body.get('code') !== 'mock-auth-code-123')
            return new Response('bad code', { status: 400 })
          return Response.json({ access_token: 'mock-access-token' })
        }
        if (url.pathname === '/userinfo') {
          if (req.headers.get('authorization') !== 'Bearer mock-access-token')
            return new Response('unauthorized', { status: 401 })
          return Response.json(mockProfile)
        }
        return new Response('not found', { status: 404 })
      },
    })

    const mockOrigin = `http://127.0.0.1:${mockOAuth.port}`
    const mail = createMailer()
    const store = sqliteAuthStore(dbPath)
    const auth = createAuth({
      store,
      secret: 'test-auth-secret-32-chars-minimum',
      rateLimit: { max: 50, windowMs: 60_000 },
      sendMail: async (m) => {
        await mail.send({ to: m.to, subject: m.subject, text: m.text, html: m.html })
      },
      providers: [
        oauthProvider({
          id: 'mock',
          clientId: 'cid',
          clientSecret: 'csec',
          authorizeUrl: `${mockOrigin}/authorize`,
          tokenUrl: `${mockOrigin}/token`,
          scopes: ['openid', 'email'],
          pkce: true,
          async fetchProfile(accessToken) {
            const res = await fetch(`${mockOrigin}/userinfo`, {
              headers: { authorization: `Bearer ${accessToken}` },
            })
            return res.json() as Promise<{ id: string, email: string, emailVerified: boolean, name: string }>
          },
        }),
      ],
    })

    // Expose auth instance via globalThis so compiled test route files share the same guard/auth
    ;(globalThis as Record<string, unknown>).__TEST_AUTH = auth

    const authEntry = join(import.meta.dir, '../../plugin-auth/src/index.ts')
    const appDir = makeApp({
      'src/routes/index.tsx': `
      export default function Home({ locals }: { locals: { user?: { email: string } } }) {
        return <main><p id="who">{locals.user ? locals.user.email : 'guest'}</p></main>
      }
    `,
      'src/routes/dashboard/_middleware.ts': `
      import type { Auth } from '${authEntry}'
      const auth = (globalThis as Record<string, Auth>).__TEST_AUTH!
      export default auth.guard({ redirectTo: '/login' })
    `,
      'src/routes/dashboard/index.tsx': `
      import { action } from 'prunelle/server'
      import type { Auth } from '${authEntry}'
      const auth = (globalThis as Record<string, Auth>).__TEST_AUTH!

      export const createNote = action(async (ctx) => {
        const user = auth.getUser(ctx)
        if (!user) return ctx.deny(401, 'Not signed in')
        return { author: user.email, roles: user.roles }
      })

      export default function Dashboard({ locals }: { locals: { user?: { email: string } } }) {
        return (
          <main>
            <h1>Dashboard for {locals.user?.email}</h1>
            <form action={createNote} method="post"><button type="submit">Post</button></form>
          </main>
        )
      }
    `,
      'src/routes/admin/_middleware.ts': `
      import type { Auth } from '${authEntry}'
      const auth = (globalThis as Record<string, Auth>).__TEST_AUTH!
      export default auth.guard({ role: 'admin' })
    `,
      'src/routes/admin/index.tsx': `
      import { action } from 'prunelle/server'

      export const purge = action(async () => ({ purged: true }))

      export default function Admin() {
        return <main><h1>Secret Admin</h1></main>
      }
    `,
    })

    try {
      const app = await testApp({
        root: appDir,
        plugins: [auth],
      })

      // 1. Unauthenticated access to protected route redirects HTML and returns 401 for JSON
      const unauthHtml = await app.get('/dashboard')
      expect(unauthHtml.status).toBe(302)
      expect(unauthHtml.headers.get('location')).toBe('/login?next=%2Fdashboard')

      const unauthJson = await app.get('/dashboard', { accept: 'application/json' })
      expect(unauthJson.status).toBe(401)

      const guestSession = await (await app.get('/auth/session')).json() as { user: unknown }
      expect(guestSession.user).toBeNull()

      // 2. CSRF protection blocks cross-origin POST to /auth/signup
      const badCsrf = await app.post('/auth/signup', { email: 'a@b.com', password: 'password123' }, { origin: 'https://evil.example' })
      expect(badCsrf.status).toBe(403)

      // 3. Signup with password (Argon2id + SQLite) sends verification email without opening a session yet (#3526 box 11)
      const signupRes = await app.post('/auth/signup', {
        email: 'Alice@Example.com',
        password: 'super-secret-password',
        name: 'Alice',
      })
      expect(signupRes.status).toBe(202)
      const signupBody = await signupRes.json() as { ok: boolean, verificationRequired?: boolean, user?: { email: string, passwordHash?: string } }
      expect(signupBody.ok).toBe(true)
      expect(signupBody.verificationRequired).toBe(true)
      expect(signupBody.user).toBeUndefined() // never leaks account existence or fields before verification
      expect(app.cookies.has('pru_session')).toBe(false)

      // Complete email verification to open Alice's session
      expect(mail.outbox.length).toBe(1)
      const aliceVerifyUrl = new URL(mail.outbox[0]!.text!.match(/http:\/\/localhost[^\s]+/)![0])
      const aliceVerifyRes = await app.post(aliceVerifyUrl.pathname + aliceVerifyUrl.search, new FormData())
      expect(aliceVerifyRes.status).toBe(303)
      expect(app.cookies.has('pru_session')).toBe(true)
      mail.outbox.length = 0

      // 4. Dashboard renders with ctx.locals.user & server action sees ctx.locals.user via global middleware!
      const dashRes = await app.get('/dashboard')
      expect(dashRes.status).toBe(200)
      const dashHtml = await dashRes.text()
      expect(dashHtml).toContain('Dashboard for alice@example.com')

      const actionUrl = app.manifest!.actions.find(a => a.exportName === 'createNote')!.url
      const actionRes = await app.post(actionUrl, {})
      expect(actionRes.status).toBe(200)
      expect(await actionRes.json()).toEqual({ ok: true, data: { author: 'alice@example.com', roles: ['user'] } })

      // 5. Role guard blocks non-admin user with 403, on the page and on an action declared beside it
      const adminDenied = await app.get('/admin')
      expect(adminDenied.status).toBe(403)

      const purgeUrl = app.manifest!.actions.find(a => a.exportName === 'purge')!.url
      const purgeDenied = await app.post(purgeUrl, {})
      expect(purgeDenied.status).toBe(403)

      // 6. Sign out revokes session in SQLite and clears cookie
      const signoutRes = await app.post('/auth/signout', {})
      expect(signoutRes.status).toBe(200)
      expect(app.cookies.has('pru_session')).toBe(false)

      const afterSignout = await app.get('/dashboard')
      expect(afterSignout.status).toBe(302)

      // 7. Progressive <form> sign-in with wrong password fails 401; valid password sets cookie + 303 safe redirect
      const badPass = await app.post('/auth/signin', { email: 'alice@example.com', password: 'wrong-password' })
      expect(badPass.status).toBe(401)

      const formSignIn = await app.submit('/auth/signin', {
        email: 'alice@example.com',
        password: 'super-secret-password',
        redirect: '//evil.com',
      })
      expect(formSignIn.status).toBe(303)
      expect(formSignIn.headers.get('location')).toBe('/') // open redirect neutralized!
      expect(app.cookies.has('pru_session')).toBe(true)

      // 8. Admin role succeeds after promoting user + revoking all sessions works
      const alice = await store.getUserByEmail('alice@example.com')
      await store.updateUser(alice!.id, { roles: ['admin'] })
      const adminOk = await app.get('/admin')
      expect(adminOk.status).toBe(200)
      expect(await adminOk.text()).toContain('Secret Admin')

      await auth.revokeAllSessions(alice!.id)
      const revokedRes = await app.get('/admin')
      expect(revokedRes.status).toBe(401)

      // 9. Magic link via @prunellejs/mail (single-use, verifies email, replay fails)
      app.clearCookies()
      const mlRes = await app.post('/auth/magic-link', { email: 'magic@example.com', redirect: '/dashboard' })
      expect(mlRes.status).toBe(200)
      expect(mail.outbox.length).toBe(1)
      const urlMatch = mail.outbox[0]!.text!.match(/http:\/\/localhost[^\s]+/)
      expect(urlMatch).not.toBeNull()
      const verifyPath = new URL(urlMatch![0]).pathname + new URL(urlMatch![0]).search

      const verifyRes = await app.post(verifyPath, new FormData())
      expect(verifyRes.status).toBe(303)
      expect(verifyRes.headers.get('location')).toBe('/dashboard')

      const mlSession = await (await app.get('/auth/session')).json() as { user: { email: string, emailVerified: boolean } }
      expect(mlSession.user.email).toBe('magic@example.com')
      expect(mlSession.user.emailVerified).toBe(true)

      // Replaying the same magic link token must fail
      const replayRes = await app.post(verifyPath, new FormData())
      expect(replayRes.status).toBe(400)

      // 9b. A sign-in link is never built from a foreign Host
      const foreignHost = await app.post('http://evil.example/auth/magic-link', { email: 'magic@example.com' }, { origin: 'http://evil.example' })
      expect(foreignHost.status).toBe(500)
      expect(mail.outbox.length).toBe(1)

      // 9c. Proving an address by magic link drops the password and any sessions set before the proof (pre-account takeover)
      app.clearCookies()
      expect((await app.post('/auth/signup', { email: 'victim@example.com', password: 'attacker-password' })).status).toBe(202)
      expect(app.cookies.has('pru_session')).toBe(false)
      const victimUser = await store.getUserByEmail('victim@example.com')
      let squatterCookie = ''
      await auth.createSessionForUser(victimUser!.id, {
        request: new Request('http://localhost/'),
        url: new URL('http://localhost/'),
        params: {},
        locals: {},
        cookies: { get: () => undefined, set(_n: string, v: string) { squatterCookie = v }, delete() {} },
      } as never)
      app.clearCookies()
      await app.post('/auth/magic-link', { email: 'victim@example.com' })
      const victimLink = new URL(mail.outbox[0]!.text!.match(/http:\/\/localhost[^\s]+/)![0])
      expect((await app.post(victimLink.pathname + victimLink.search, new FormData())).status).toBe(303)
      app.clearCookies()
      expect((await app.post('/auth/signin', { email: 'victim@example.com', password: 'attacker-password' })).status).toBe(401)
      app.cookies.set('pru_session', squatterCookie)
      expect(((await (await app.get('/auth/session')).json()) as { user: unknown }).user).toBeNull()

      // 10. OAuth 2.0 + PKCE (S256) full round-trip + state tampering rejection, onto an address squatted by password sign-up
      app.clearCookies()
      expect((await app.post('/auth/signup', { email: 'oauth-user@example.com', password: 'attacker-password', name: 'OAuth User' })).status).toBe(202)
      app.clearCookies()
      const startOAuth = await app.get('/auth/oauth/mock?redirect=/dashboard')
      expect(startOAuth.status).toBe(302)
      const authorizeLoc = startOAuth.headers.get('location')!
      expect(authorizeLoc).toContain('code_challenge_method=S256')
      expect(app.cookies.has('pru_session_oauth')).toBe(true)

      // Follow redirect to local mock provider -> gets callback URL
      const providerRes = await fetch(authorizeLoc, { redirect: 'manual' })
      expect(providerRes.status).toBe(302)
      const cbUrl = new URL(providerRes.headers.get('location')!)

      // Tampered state must be rejected (without losing test flow, check on fresh cookie copy)
      const tampered = await app.get(`${cbUrl.pathname}?code=mock-auth-code-123&state=forged-state`)
      expect(tampered.status).toBe(400)

      // Valid round-trip
      const startOAuth2 = await app.get('/auth/oauth/mock?redirect=/dashboard')
      const providerRes2 = await fetch(startOAuth2.headers.get('location')!, { redirect: 'manual' })
      const cbUrl2 = new URL(providerRes2.headers.get('location')!)
      const cbRes = await app.get(cbUrl2.pathname + cbUrl2.search)
      expect(cbRes.status).toBe(302)
      expect(cbRes.headers.get('location')).toBe('/dashboard')
      expect(lastCodeChallenge.length).toBeGreaterThan(20)
      expect(lastVerifiedVerifier.length).toBeGreaterThan(20)

      const oauthSess = await (await app.get('/auth/session')).json() as { user: { email: string, name: string } }
      expect(oauthSess.user.email).toBe('oauth-user@example.com')
      expect(oauthSess.user.name).toBe('OAuth User')
      app.clearCookies()
      expect((await app.post('/auth/signin', { email: 'oauth-user@example.com', password: 'attacker-password' })).status).toBe(401)

      // 10b. A provider account holding an unproven address loses its session and its link once the owner proves it
      async function oauthCallback() {
        const start = await app.get('/auth/oauth/mock')
        const atProvider = await fetch(start.headers.get('location')!, { redirect: 'manual' })
        const cb = new URL(atProvider.headers.get('location')!)
        return app.get(cb.pathname + cb.search)
      }
      mockProfile = { id: 'squatter-7', email: 'claimed@example.com', emailVerified: false, name: 'Squatter' }
      app.clearCookies()
      expect((await oauthCallback()).status).toBe(302)
      const oauthSquatterCookie = app.cookies.get('pru_session')!
      app.clearCookies()
      await app.post('/auth/magic-link', { email: 'claimed@example.com' })
      const claimLink = new URL(mail.outbox[0]!.text!.match(/http:\/\/localhost[^\s]+/)![0])
      expect((await app.post(claimLink.pathname + claimLink.search, new FormData())).status).toBe(303)
      app.clearCookies()
      app.cookies.set('pru_session', oauthSquatterCookie)
      expect(((await (await app.get('/auth/session')).json()) as { user: unknown }).user).toBeNull()
      app.clearCookies()
      expect((await oauthCallback()).status).toBe(409)
      expect(((await (await app.get('/auth/session')).json()) as { user: unknown }).user).toBeNull()

      // 11. SQLite persistence survives re-opening the DB file
      store.db.close()
      const reopened = sqliteAuthStore(dbPath)
      const persisted = await reopened.getUserByEmail('oauth-user@example.com')
      expect(persisted?.name).toBe('OAuth User')
      reopened.db.close()
    }
    finally {
      mockOAuth.stop(true)
      delete (globalThis as Record<string, unknown>).__TEST_AUTH
    }
    // Builds an app and runs every flow in one test: past 5 s on a loaded CI runner.
  }, 30_000)

  test('sqliteAuthStore on a file creates it at first use, so importing the config at build creates no database (#141)', async () => {
    const dbPath = join(makeTemp('lazy-'), 'data', 'auth.sqlite')
    const unused = sqliteAuthStore(dbPath)
    unused.close?.()
    expect(await Bun.file(dbPath).exists()).toBe(false)

    const store = sqliteAuthStore(dbPath)
    expect(await Bun.file(dbPath).exists()).toBe(false)
    expect(await store.getUserByEmail('a@example.com')).toBeUndefined()
    expect(await Bun.file(dbPath).exists()).toBe(true)
    expect(store.db.filename).toBe(dbPath)
    expect(store.db).toBe(store.db)
    store.close?.()
    store.close?.()
  })

  test('a relative sqliteAuthStore path lands under the root of the app that opens it, not the working directory (#146)', async () => {
    const root = makeTemp('app-root-')
    const ctx = createAppContext({ root, outDir: join(root, 'dist'), publicDir: join(root, 'dist/public'), assetPrefix: '', dev: false })
    const store = sqliteAuthStore('data/rel.sqlite')
    await runWithAppContext(ctx, () => store.getUserByEmail('a@example.com'))
    expect(store.db.filename).toBe(join(root, 'data/rel.sqlite'))
    expect(await Bun.file(join(process.cwd(), 'data/rel.sqlite')).exists()).toBe(false)
    store.close?.()
  })

  // The database a kay app wrote, rebuilt from prunelle's schema under kay's table and index names.
  function kayDatabase(): Database {
    const db = new Database(':memory:')
    const store = sqliteAuthStore(db)
    store.createUser({ id: 'u1', email: 'ada@example.com', roles: ['user'], emailVerified: true, createdAt: 1, updatedAt: 1 })
    store.linkOAuthAccount({ provider: 'github', providerAccountId: '42', userId: 'u1', createdAt: 1 })
    for (const table of ['users', 'sessions', 'oauth', 'tokens'])
      db.exec(`ALTER TABLE prunelle_auth_${table} RENAME TO kay_auth_${table}`)
    for (const [index, on] of [['sessions_user', 'sessions(user_id)'], ['sessions_exp', 'sessions(expires_at)'], ['oauth_user', 'oauth(user_id)'], ['tokens_exp', 'tokens(expires_at)']])
      db.exec(`DROP INDEX idx_prunelle_auth_${index}; CREATE INDEX idx_kay_auth_${index} ON kay_auth_${on}`)
    return db
  }
  const objects = (db: Database): string[] => db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name`).all().map(row => row.name)

  test('sqliteAuthStore opens a database kay created with its accounts and OAuth links, deleting a user still cascading', async () => {
    const db = kayDatabase()
    const store = sqliteAuthStore(db)
    expect((await store.getUserByEmail('ada@example.com'))?.id).toBe('u1')
    expect(await store.getOAuthAccount('github', '42')).toEqual({ provider: 'github', providerAccountId: '42', userId: 'u1', createdAt: 1 })
    expect(objects(db)).toEqual([
      'idx_prunelle_auth_events_at', 'idx_prunelle_auth_events_user', 'idx_prunelle_auth_oauth_user', 'idx_prunelle_auth_sessions_exp', 'idx_prunelle_auth_sessions_user', 'idx_prunelle_auth_tokens_exp', 'idx_prunelle_auth_users_unverified', 'idx_prunelle_auth_users_username',
      'prunelle_auth_activity', 'prunelle_auth_bans', 'prunelle_auth_events', 'prunelle_auth_oauth', 'prunelle_auth_sessions', 'prunelle_auth_tokens', 'prunelle_auth_users',
    ])
    await store.deleteUser('u1')
    expect(await store.getOAuthAccount('github', '42')).toBeUndefined()
  })

  test('sqliteAuthStore adopts a kay database made before kay stored tokens', async () => {
    const db = kayDatabase()
    db.exec(`DROP TABLE kay_auth_tokens`)
    const store = sqliteAuthStore(db)
    expect((await store.getUserByEmail('ada@example.com'))?.id).toBe('u1')
    expect(objects(db)).toContain('prunelle_auth_tokens')
  })

  test('sqliteAuthStore leaves kay\'s tables alone once prunelle has its own', async () => {
    const db = kayDatabase()
    db.exec(`CREATE TABLE prunelle_auth_users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, avatar_url TEXT, role TEXT NOT NULL, email_verified INTEGER NOT NULL, password_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
    const store = sqliteAuthStore(db)
    expect(await store.getUserByEmail('ada@example.com')).toBeUndefined()
    expect(objects(db)).toContain('kay_auth_users')
  })

  test('builds mailed sign-in links and OAuth callbacks from `site`, never from the request host', async () => {
    const appDir = minimalApp()
    const mailed: string[] = []
    let tokenRedirectUri = null as string | null
    const tokenServer = Bun.serve({
      port: 0,
      async fetch(req) {
        tokenRedirectUri = new URLSearchParams(await req.text()).get('redirect_uri')
        return Response.json({ access_token: 't' })
      },
    })
    const auth = createAuth({
      secret: 'site-test-secret-32-chars-minimum',
      site: 'https://app.example/ignored/path',
      sendMail: (m) => { mailed.push(m.text) },
      providers: [oauthProvider({
        id: 'mock',
        clientId: 'cid',
        clientSecret: 'csec',
        authorizeUrl: 'https://provider.example/authorize',
        tokenUrl: `http://127.0.0.1:${tokenServer.port}/token`,
        scopes: ['email'],
        fetchProfile: async () => ({ id: '1', email: 'a@b.c', emailVerified: true }),
      })],
    })
    const app = await testApp({ root: appDir, plugins: [auth] })

    const res = await app.post('http://evil.example/auth/magic-link', { email: 'user@example.com' }, { 'origin': 'http://evil.example', 'x-forwarded-host': 'evil.example' })
    expect(res.status).toBe(200)
    expect(mailed[0]).toMatch(/https:\/\/app\.example\/auth\/magic-link\/verify\?/)
    expect(mailed[0]).not.toContain('evil.example')

    const start = await app.get('http://evil.example/auth/oauth/mock', { 'x-forwarded-host': 'evil.example' })
    const authorize = new URL(start.headers.get('location')!)
    expect(authorize.searchParams.get('redirect_uri')).toBe('https://app.example/auth/oauth/mock/callback')
    await app.get(`http://evil.example/auth/oauth/mock/callback?code=c&state=${authorize.searchParams.get('state')}`)
    tokenServer.stop(true)
    expect(tokenRedirectUri).toBe('https://app.example/auth/oauth/mock/callback')
  })

  test('with no store of its own, keeps accounts in the app\'s SQLite store, where every process finds them (#338)', async () => {
    const appDir = minimalApp()
    const options = { secret: 'shared-store-test-secret-32-bytes!', site: 'http://localhost', sendMail: () => {} }
    const authOne = createAuth(options)
    const authTwo = createAuth(options)
    const store = join(makeTemp('shared-store-'), 'app.db')
    const one = await testApp({ root: appDir, plugins: [authOne], store })
    const two = await testApp({ root: appDir, prebuilt: true, plugins: [authTwo], store })
    try {
      await authOne.createUser({ email: 'ann@example.com', password: 'a-long-enough-password' })
      expect((await authTwo.store.getUserByEmail('ann@example.com'))?.email).toBe('ann@example.com')
    }
    finally {
      await one.dispose()
      await two.dispose()
    }
    expect(new Database(store).query('select email from prunelle_auth_users').all()).toEqual([{ email: 'ann@example.com' }])
  })

  test('refuses a `site` that is not an http or https origin', () => {
    expect(() => createAuth({ secret: 's', site: 'javascript:alert(1)' })).toThrow('site')
    expect(() => createAuth({ secret: 's', site: 'ftp://app.example' })).toThrow('site')
    expect(() => createAuth({ secret: 's', site: 'http://app.example' })).not.toThrow()
  })

  test('a form post that fails goes back to its page with a code auth.formMessage turns into the message, never a JSON page', async () => {
    const appDir = minimalApp()
    const auth = createAuth({ store: memoryAuthStore(), secret: 'form-message-test-secret-32-bytes!', site: 'http://localhost', sendMail: () => {} })
    const app = await testApp({ root: appDir, plugins: [auth] })
    const fromLogin = { referer: 'http://localhost/login?next=%2Fdashboard&error=signup.email-taken' }
    const messageAt = (res: Response) => auth.formMessage(new URL(res.headers.get('location')!, 'http://localhost'))

    const wrong = await app.submit('/auth/signin', { email: 'nobody@example.com', password: 'wrong-password-123' }, fromLogin)
    expect(wrong.status).toBe(303)
    expect(wrong.headers.get('location')).toBe('/login?next=%2Fdashboard&error=signin.invalid-credentials')
    expect(messageAt(wrong)).toEqual({ code: 'signin.invalid-credentials', form: 'signin', tone: 'danger', text: 'Invalid email or password' })

    const short = await app.submit('/auth/signup', { email: 'new@example.com', password: 'short' }, fromLogin)
    expect(short.headers.get('location')).toBe('/login?next=%2Fdashboard&error=signup.password-too-short')
    expect(messageAt(short)).toEqual({ code: 'signup.password-too-short', form: 'signup', field: 'password', tone: 'danger', text: 'Password must be at least 12 characters' })

    // With email verification on, the sign-up page says a link was sent instead of bouncing through a guarded redirect.
    const sent = await app.submit('/auth/signup', { email: 'new@example.com', password: 'long-enough-password', redirect: '/dashboard' }, { referer: 'http://localhost/login?error=signup.password-too-short' })
    expect(sent.status).toBe(303)
    expect(sent.headers.get('location')).toBe('/login?notice=signup.verification-sent')
    expect(messageAt(sent)).toEqual({ code: 'signup.verification-sent', form: 'signup', tone: 'success', text: 'If that address can be registered, a verification link has been sent.' })

    const json = await app.post('/auth/signin', { email: 'nobody@example.com', password: 'wrong-password-123' }, { referer: 'http://localhost/login' })
    expect(json.status).toBe(401)
    expect(await json.json()).toEqual({ ok: false, error: 'Invalid email or password', code: 'signin.invalid-credentials' })

    // Only a same-origin page is gone back to.
    expect((await app.submit('/auth/signin', { email: 'nobody@example.com', password: 'wrong-password-123' }, { referer: 'https://evil.example/login' })).status).toBe(401)
    expect((await app.submit('/auth/signin', { email: 'nobody@example.com', password: 'wrong-password-123' })).status).toBe(401)

    // Text the plugin never sends reads as nothing, so a crafted link cannot put words on the page.
    expect(auth.formMessage(new URL('http://localhost/login?error=Your+account+is+locked,+call+0800'))).toBeUndefined()
    expect(auth.formMessage(new URL('http://localhost/login?notice=signin.invalid-credentials'))).toBeUndefined()
    expect(auth.formMessage(new URL('http://localhost/login?error=signup.verification-sent'))).toBeUndefined()
  })

  test('rate-limits repeated failed sign-in attempts with 429', async () => {
    const appDir = minimalApp()

    const auth = createAuth({
      secret: 'rate-limit-test-secret-32-chars-min',
      trustProxy: true,
      rateLimit: { max: 2, windowMs: 60_000 },
    })
    const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })

    const r1 = await app.post('/auth/signin', { email: 'x@y.com', password: 'wrong' })
    const r2 = await app.post('/auth/signin', { email: 'x@y.com', password: 'wrong' })
    const r3 = await app.post('/auth/signin', { email: 'x@y.com', password: 'wrong' })
    expect(r1.status).toBe(401)
    expect(r2.status).toBe(401)
    expect(r3.status).toBe(429)

    // Reverse proxy HTTPS -> HTTP origin verification works with X-Forwarded-Proto when trustProxy: true
    const proxied = await app.post('/auth/signup', { email: 'proxy@example.com', password: 'password1234' }, {
      'origin': 'https://3000.kevyn.fr',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': '3000.kevyn.fr',
    })
    expect(proxied.status).toBe(202)
  })

  test('#3558: resolves session lazily on first read, skips asset/internal routes, and writes sliding expiry at most once per interval', async () => {
    const appDir = makeApp({
      'public/logo.txt': 'brand',
      'src/routes/index.tsx': `
      export default function PublicHome() { return <main>public-only</main> }
    `,
      'src/routes/me.tsx': `
      import type { PageProps } from 'prunelle'
      export default function Me({ locals }: PageProps) {
        const a = locals.user?.email ?? 'anon'
        const b = locals.user?.email ?? 'anon'
        const s = locals.session?.id ? 'yes' : 'no'
        return <p>{a}:{b}:{s}</p>
      }
    `,
    })

    const baseStore = memoryAuthStore()
    let getSessionCalls = 0
    let getUserCalls = 0
    let renewCalls = 0
    let forceHalfLife = false
    const instrumentedStore: typeof baseStore = {
      ...baseStore,
      getSession(tokenHash) {
        getSessionCalls++
        const s = baseStore.getSession(tokenHash)
        if (forceHalfLife && s && !(s instanceof Promise))
          s.expiresAt = Date.now() + 10_000
        return s
      },
      getUserById(id) {
        getUserCalls++
        return baseStore.getUserById(id)
      },
      updateSessionExpiry(tokenHash, expiresAt) {
        renewCalls++
        return baseStore.updateSessionExpiry(tokenHash, expiresAt)
      },
    }

    const auth = createAuth({
      store: instrumentedStore,
      secret: 'lazy-session-test-secret-32-bytes-ok',
      requireEmailVerification: false,
      sessionTtlSeconds: 120,
      renewalIntervalSeconds: 60,
    })

    const internalPlugin = {
      name: 'internal-probe',
      server(api: import('../src/server/index').ServerPluginAPI) {
        api.route('GET', '/_pru/probe', ctx => ctx.json({ user: ctx.locals.user ?? null }))
      },
    }

    const app = await testApp({ root: appDir, plugins: [auth, internalPlugin] })
    const signup = await app.post('/auth/signup', { email: 'lazy@example.com', password: 'password123456' })
    expect(signup.status).toBe(201)

    // Reset counters after signup
    getSessionCalls = 0
    getUserCalls = 0
    renewCalls = 0

    // 1. Public asset + internal /_pru/* route + page that never reads locals.user do ZERO session lookups
    expect((await app.get('/logo.txt')).status).toBe(200)
    const probe = await app.get('/_pru/probe')
    expect(probe.status).toBe(200)
    expect(await probe.json()).toEqual({ user: null })
    expect((await app.get('/')).status).toBe(200)
    expect(getSessionCalls).toBe(0)
    expect(getUserCalls).toBe(0)

    // 2. Page reading locals.user twice + locals.session resolves ONCE and caches for the request
    const me = await app.get('/me')
    expect(me.status).toBe(200)
    expect(await me.text()).toContain('lazy@example.com:lazy@example.com:yes')
    expect(getSessionCalls).toBe(1)
    expect(getUserCalls).toBe(1)

    // 3. Sliding-expiry write runs at most once per renewalIntervalSeconds across repeated & concurrent reads
    forceHalfLife = true
    await Promise.all([app.get('/me'), app.get('/me'), app.get('/me')])
    expect(renewCalls).toBe(1)

    auth.dispose()
  })

  test('#363: a store that cannot extend a session leaves the request signed in and logs the failure without the token', async () => {
    const appDir = makeApp({
      'src/routes/index.tsx': `
      import type { PageProps } from 'prunelle'
      export default function Home({ locals }: PageProps) { return <p>{locals.user?.email ?? 'anon'}</p> }
    `,
    })
    const baseStore = memoryAuthStore()
    let failRenewals = false
    const store: typeof baseStore = {
      ...baseStore,
      getSession(tokenHash) {
        const s = baseStore.getSession(tokenHash)
        if (failRenewals && s && !(s instanceof Promise))
          s.expiresAt = Date.now() + 10_000
        return s
      },
      updateSessionExpiry: () => Promise.reject(new Error('store is down')),
    }
    const auth = createAuth({ store, secret: 'renew-failure-test-secret-32-bytes!', requireEmailVerification: false, sessionTtlSeconds: 120, renewalIntervalSeconds: 60 })
    const app = await testApp({ root: appDir, plugins: [auth] })
    const signup = await app.post('/auth/signup', { email: 'renew@example.com', password: 'password123456' })
    expect(signup.status).toBe(201)
    const token = /pru_session=([^;]+)/.exec(signup.headers.get('set-cookie') ?? '')?.[1]
    expect(token).toBeTruthy()

    const logged: unknown[][] = []
    const spy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args) })
    failRenewals = true
    const res = await app.get('/')
    await Bun.sleep(5)
    spy.mockRestore()

    expect(await res.text()).toContain('renew@example.com')
    expect(logged.some(args => String(args[0]).includes('could not extend a session') && args[1] instanceof Error)).toBe(true)
    const text = logged.flat().map(arg => arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg)).join('\n')
    expect(text).not.toContain(decodeURIComponent(token!))
    auth.dispose()
  })

  test('reRegisterUnverified re-checks emailVerified after hashPassword (#209)', async () => {
    const appDir = minimalApp()

    const mailed: string[] = []
    const baseStore = memoryAuthStore()
    let onContestLookup: (() => void) | undefined
    const store: AuthStore = {
      ...baseStore,
      getUserByEmail(email) {
        const res = baseStore.getUserByEmail(email)
        const hook = onContestLookup
        if (hook) {
          onContestLookup = undefined
          queueMicrotask(hook)
        }
        return res
      },
    }

    const auth = createAuth({
      store,
      secret: 'issue209-reregister-race-secret-32b!!',
      requireEmailVerification: true,
      rateLimit: false,
      sendMail: (m) => { mailed.push(m.url) },
    })
    try {
      const app = await testApp({ root: appDir, plugins: [auth] })

      // 1. Original user signs up and receives verification link
      const first = await app.post('/auth/signup', { email: 'alice@example.com', password: 'alice-password-123', name: 'Alice' })
      expect(first.status).toBe(202)
      await Bun.sleep(10)
      expect(mailed.length).toBe(1)
      const token = new URL(mailed[0]!).searchParams.get('token')!

      // 2. While a contesting signup is inside Argon2id hashPassword(), Alice verifies her email
      let verifyPromise: Promise<Response> | undefined
      onContestLookup = () => {
        verifyPromise = app.post('/auth/verify-email', { token })
      }
      const contest = await app.post('/auth/signup', { email: 'alice@example.com', password: 'attacker-password-123', name: 'Mallory' })
      expect(contest.status).toBe(202)
      const verifiedRes = await verifyPromise!
      expect(verifiedRes.status).toBe(200)

      // Alice's verified session, password, and name must remain intact
      const sessionRes = await app.get('/auth/session')
      const sessionData = await sessionRes.json() as { user: { email: string, name?: string } | null }
      expect(sessionData.user?.email).toBe('alice@example.com')
      expect(sessionData.user?.name).toBe('Alice')

      app.clearCookies()
      const signin = await app.post('/auth/signin', { email: 'alice@example.com', password: 'alice-password-123' })
      expect(signin.status).toBe(200)
    }
    finally {
      auth.dispose()
    }
  })

  test('mailLimit runs only after validation and skips signup when requireEmailVerification is false (#198)', async () => {
    const appDir = minimalApp()

    // 1. Invalid signups (short password) must not burn the mail quota
    const auth1 = createAuth({
      secret: 'issue198-validation-secret-32-bytes!!',
      requireEmailVerification: true,
      rateLimit: { max: 100, mailsPerAddress: 3 },
      sendMail() {},
    })
    try {
      const app1 = await testApp({ root: appDir, plugins: [auth1] })
      for (let i = 0; i < 3; i++) {
        const bad = await app1.post('/auth/signup', { email: 'fresh@example.com', password: 'short' })
        expect(bad.status).toBe(400)
      }
      const good = await app1.post('/auth/signup', { email: 'fresh@example.com', password: 'valid-password-123' })
      expect(good.status).toBe(202)
    }
    finally {
      auth1.dispose()
    }

    // 2. requireEmailVerification: false never enforces mailLimit on signup
    const auth2 = createAuth({
      secret: 'issue198-no-verify-secret-32-bytes!!!',
      requireEmailVerification: false,
      rateLimit: { max: 100, mailsPerAddress: 2 },
    })
    try {
      const app2 = await testApp({ root: appDir, prebuilt: true, plugins: [auth2] })
      expect((await app2.post('/auth/signup', { email: 'noverify@example.com', password: 'valid-password-123' })).status).toBe(201)
      expect((await app2.post('/auth/signup', { email: 'noverify@example.com', password: 'valid-password-123' })).status).toBe(409)
      expect((await app2.post('/auth/signup', { email: 'noverify@example.com', password: 'valid-password-123' })).status).toBe(409)
      expect((await app2.post('/auth/signup', { email: 'noverify@example.com', password: 'valid-password-123' })).status).toBe(409)
    }
    finally {
      auth2.dispose()
    }
  })

  for (const [label, makeStore] of [
    ['memoryAuthStore', () => memoryAuthStore()],
    ['sqliteAuthStore', () => sqliteAuthStore(':memory:')],
    ...postgresAuthStores(),
  ] as const) {
    test(`${label}: enforces email & passkey uniqueness and handles concurrent signup without 500 (#188)`, async () => {
      const appDir = minimalApp()

      const store = makeStore()
      const auth = createAuth({
        store,
        secret: 'issue188-uniqueness-secret-32-bytes!!',
        requireEmailVerification: false,
        rateLimit: false,
      })

      try {
        // 1. Two concurrent auth.createUser calls with the same email: one succeeds, one throws "already registered"
        const results = await Promise.allSettled([
          auth.createUser({ email: 'race@example.com', password: 'strong-password-123' }),
          auth.createUser({ email: 'RACE@example.com', password: 'strong-password-456' }),
        ])
        const fulfilled = results.filter(r => r.status === 'fulfilled')
        const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        expect(fulfilled).toHaveLength(1)
        expect(rejected).toHaveLength(1)
        expect(String(rejected[0]!.reason)).toMatch(/already registered/i)

        // 2. updateUser to a taken email throws and preserves both accounts
        const bob = await auth.createUser({ email: 'bob@example.com', password: 'strong-password-bob' })
        expect(await throws(async () => store.updateUser(bob.id, { email: 'race@example.com' }))).toBe(true)
        expect((await store.getUserByEmail('race@example.com'))?.id).not.toBe(bob.id)
        expect((await store.getUserByEmail('bob@example.com'))?.id).toBe(bob.id)

        // 3. One passkey ID cannot be registered for a second user or overwrite the owner
        const alice = (await store.getUserByEmail('race@example.com'))!
        await store.createPasskey!({
          id: 'cred-unique-1',
          userId: alice.id,
          publicKeyJwk: '{"kty":"EC"}',
          algorithm: -7,
          signCount: 0,
          createdAt: Date.now(),
        })
        expect(await throws(async () => store.createPasskey!({
          id: 'cred-unique-1',
          userId: bob.id,
          publicKeyJwk: '{"kty":"EC"}',
          algorithm: -7,
          signCount: 0,
          createdAt: Date.now(),
        }))).toBe(true)
        expect((await store.getPasskey!('cred-unique-1'))?.userId).toBe(alice.id)

        // 4. Concurrent POST /auth/signup with requireEmailVerification: false -> one 201 and one 409 (never 500)
        const app = await testApp({ root: appDir, plugins: [auth] })
        try {
          const [resA, resB] = await Promise.all([
            app.post('/auth/signup', { email: 'double@example.com', password: 'strong-password-123' }),
            app.post('/auth/signup', { email: 'double@example.com', password: 'strong-password-123' }),
          ])
          const statuses = [resA.status, resB.status].sort((a, b) => a - b)
          expect(statuses).toEqual([201, 409])
          const conflictRes = resA.status === 409 ? resA : resB
          const conflictJson = await conflictRes.json() as { ok: boolean, code: string }
          expect(conflictJson.ok).toBe(false)
          expect(conflictJson.code).toBe('signup.email-taken')
        }
        finally {
          await app.dispose()
        }
      }
      finally {
        auth.dispose()
      }
    })

    test(`${label}: answers a duplicate or a row with no parent with the same error, and keeps a given updatedAt (#423)`, async () => {
      const store = makeStore()
      const now = Date.now()
      const failure = async (run: () => unknown): Promise<string | undefined> => {
        try {
          await run()
        }
        catch (err) {
          expect(err).toBeInstanceOf(AuthStoreConflict)
          return (err as Error).message
        }
        return undefined
      }
      const user = (id: string, email: string) => ({ id, email, roles: ['user'], emailVerified: false, createdAt: now, updatedAt: now })
      try {
        await store.createUser(user('u1', 'one@example.com'))
        await store.createUser(user('u2', 'two@example.com'))
        expect(await failure(async () => store.createUser(user('u1', 'other@example.com')))).toBe('prunelle: user id already exists')
        expect(await failure(async () => store.createUser(user('u3', 'one@example.com')))).toBe('prunelle: Email is already registered')

        const org = { id: 'o1', slug: 'acme', name: 'Acme', createdAt: now, updatedAt: now }
        await store.createOrg!(org)
        expect(await failure(async () => store.createOrg!({ ...org, slug: 'other' }))).toBe('prunelle: organization id already exists')
        expect(await failure(async () => store.createOrg!({ ...org, id: 'o2' }))).toBe('prunelle: organization slug already exists')

        const invite = { id: 'i1', orgId: 'o1', email: 'x@example.com', role: 'member', invitedBy: 'u1', tokenHash: 'h1', expiresAt: now + 60_000, createdAt: now }
        await store.createOrgInvite!(invite)
        expect(await failure(async () => store.createOrgInvite!({ ...invite, tokenHash: 'h2' }))).toBe('prunelle: invitation id already exists')
        expect(await failure(async () => store.createOrgInvite!({ ...invite, id: 'i2' }))).toBe('prunelle: invitation token already exists')

        const passkey = { id: 'cred-1', userId: 'u1', publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: now }
        await store.createPasskey!(passkey)
        expect(await failure(async () => store.createPasskey!({ ...passkey, userId: 'u2' }))).toBe('prunelle: Passkey is already registered')

        const missing = 'prunelle: the row points at a user or an organization that does not exist'
        expect(await failure(async () => store.createSession!({ id: 's1', userId: 'nobody', createdAt: now, expiresAt: now + 60_000 }))).toBe(missing)
        expect(await failure(async () => store.linkOAuthAccount({ provider: 'github', providerAccountId: '1', userId: 'nobody', createdAt: now }))).toBe(missing)
        expect(await failure(async () => store.createToken({ tokenHash: 't1', userId: 'nobody', email: 'a@example.com', kind: 'magic-link', expiresAt: now + 60_000 }))).toBe(missing)
        expect(await failure(async () => store.createPasskey!({ ...passkey, id: 'cred-2', userId: 'nobody' }))).toBe(missing)
        expect(await failure(async () => store.addOrgMember!({ orgId: 'o1', userId: 'nobody', role: 'member', createdAt: now }))).toBe(missing)
        expect(await failure(async () => store.addOrgMember!({ orgId: 'nowhere', userId: 'u1', role: 'member', createdAt: now }))).toBe(missing)
        expect(await failure(async () => store.createOrgInvite!({ ...invite, id: 'i3', tokenHash: 'h3', orgId: 'nowhere' }))).toBe(missing)

        expect(await store.updateUserIfUnverified!('u2', now, { name: 'Two', updatedAt: now + 5 })).toBe(true)
        expect((await store.getUserById('u2'))?.updatedAt).toBe(now + 5)
      }
      finally {
        await store.close?.()
      }
    })
  }
})

test('auth declares its cookies for <CookieTable>: __Host- names over https, optional cookies only when enabled (#333, #380)', () => {
  const declared = (site: string | undefined, opts: Partial<Parameters<typeof createAuth>[0]> = {}) => {
    const auth = createAuth({ secret: 'test-auth-secret-32-chars-minimum', sessionTtlSeconds: 3600, ...opts })
    const cookies = typeof auth.cookies === 'function' ? auth.cookies({ site }) : auth.cookies
    auth.dispose()
    return cookies?.map(c => `${c.name} ${c.category} ${c.maxAge}`)
  }
  const provider = oauthProvider({ id: 'mock', clientId: 'c', clientSecret: 's', authorizeUrl: 'https://id.example/a', tokenUrl: 'https://id.example/t', scopes: ['email'], fetchProfile: async () => ({ id: '1', email: 'a@b.c', emailVerified: true }) })
  expect(declared('https://example.com', { providers: [provider], totp: true, passkeys: true })).toEqual([
    '__Host-pru_session essential 3600',
    '__Host-pru_session_2fa essential 300',
    '__Host-pru_session_webauthn essential 300',
    '__Host-pru_session_oauth essential 600',
  ])
  expect(declared(undefined, {})).toEqual(['pru_session essential 3600'])
  expect(declared(undefined, { totp: true })).toEqual(['pru_session essential 3600', 'pru_session_2fa essential 300'])
  expect(declared('https://example.com', { passkeys: true })).toEqual(['__Host-pru_session essential 3600', '__Host-pru_session_webauthn essential 300'])
})

test('auth declares what it stores for prunelle rgpd --draft, following its options (#332)', () => {
  const declared = (options: Omit<Parameters<typeof createAuth>[0], 'secret'>) => {
    const auth = createAuth({ secret: 'test-auth-secret-32-chars-minimum', activityLog: false, ...options })
    auth.dispose()
    const processing = typeof auth.processing === 'function' ? auth.processing({ site: undefined }) : auth.processing
    return processing![0]!
  }
  const logged = declared({ activityLog: { retentionDays: 30 } })
  expect(logged.data).toContain('l\'historique de l\'activité du compte : connexions, changements de mot de passe ou de moyen de connexion, avec la date et, comme pour les sessions, le navigateur et l\'adresse IP')
  expect(logged.retention).toContain('Une ligne de l\'historique d\'activité est effacée 30')
  const defaults = declared({})
  expect(defaults.data).toEqual(['adresse e-mail', 'empreinte du mot de passe, jamais le mot de passe lui-même', 'pour chaque session, le nom du navigateur', 'pour chaque session, l\'adresse IP sans sa dernière partie', 'si vous les activez, le secret de la double authentification et les clés publiques de vos clés d\'accès'])
  // Intl writes "30 jours" with a no-break space, as French typography asks.
  expect(defaults.retention).toBe('Une session prend fin 30 jours après votre dernière visite, et au plus tard 90 jours après la connexion, ou quand vous vous déconnectez. Un compte dont l\'adresse n\'est pas confirmée sous 7 jours est supprimé. Le compte est gardé jusqu\'à ce que vous le supprimiez.')
  expect(defaults.recipients).toEqual([])
  expect(defaults.formActions).toEqual(['/auth/'])

  const chosen = declared({ storeIp: true, storeUserAgent: false, storeOAuthProfile: true, absoluteTtlSeconds: false, sessionTtlSeconds: 3600, basePath: '/compte', providers: [github({ clientId: 'c', clientSecret: 's' })], sendMail: () => {} })
  expect(chosen.data).toEqual(['adresse e-mail', 'empreinte du mot de passe, jamais le mot de passe lui-même', 'l\'identifiant de votre compte GitHub', 'le nom et la photo de profil de ce compte', 'pour chaque session, l\'adresse IP', 'si vous les activez, le secret de la double authentification et les clés publiques de vos clés d\'accès'])
  expect(chosen.recipients).toEqual(['GitHub, si vous vous connectez par ce service', 'le service d\'envoi d\'e-mails, pour les liens de confirmation et de connexion'])
  expect(chosen.formActions).toEqual(['/compte/'])
  expect(declared({ storeIp: false, providers: [github({ clientId: 'c', clientSecret: 's' })] }).data).toEqual(['adresse e-mail', 'empreinte du mot de passe, jamais le mot de passe lui-même', 'l\'identifiant de votre compte GitHub', 'pour chaque session, le nom du navigateur', 'si vous les activez, le secret de la double authentification et les clés publiques de vos clés d\'accès'])

  expect(declared({ absoluteTtlSeconds: false, sessionTtlSeconds: 3600, sendMail: () => {} }).retention).toBe('Une session prend fin 1 heure après votre dernière visite, ou quand vous vous déconnectez. Un compte dont l\'adresse n\'est pas confirmée sous 7 jours est supprimé. Le compte est gardé jusqu\'à ce que vous le supprimiez.')
  expect(declared({ requireEmailVerification: false }).retention).not.toContain('confirmée')
  expect(declared({ unverifiedTtlSeconds: false, sendMail: () => {} }).retention).not.toContain('confirmée')
})

describe('accounts nobody signs in to are deleted after a warning mail (#334)', () => {
  const DAY = 86_400_000
  const START = Date.UTC(2024, 0, 1)
  const secret = 'inactivity-test-secret-32-bytes!!'
  afterEach(() => setSystemTime())

  function idleAuth(store: AuthStore, extra: Partial<Parameters<typeof createAuth>[0]> = {}) {
    const mailed: Array<{ to: string, kind: string, url: string, subject: string }> = []
    const deleted: string[] = []
    const auth = createAuth({
      store,
      secret,
      site: 'https://example.com',
      defaultRedirect: '/dashboard',
      requireEmailVerification: false,
      pruneIntervalMs: false,
      sendMail: (m) => { mailed.push({ to: m.to, kind: m.kind, url: m.url, subject: m.subject }) },
      onDeleteUser: (user) => { deleted.push(user.email) },
      inactivity: { days: 730, warnDays: 30 },
      ...extra,
    })
    return { auth, mailed, deleted }
  }
  const at = (days: number): void => {
    setSystemTime(new Date(START + days * DAY))
  }
  // The first argument of each console.error the run makes, kept off the test output.
  async function quietly(run: () => Promise<void>): Promise<unknown[]> {
    const errors: unknown[] = []
    const original = console.error
    console.error = (first: unknown) => { errors.push(first) }
    try {
      await run()
    }
    finally {
      console.error = original
    }
    return errors
  }
  const stores: Record<string, () => AuthStore> = { memory: () => memoryAuthStore(), sqlite: () => sqliteAuthStore(':memory:'), ...Object.fromEntries(postgresAuthStores()) }

  for (const [kind, makeStore] of Object.entries(stores)) {
    test(`${kind}: warns once at days - warnDays, deletes warnDays later through the account deletion, and a sign-in in between keeps the account`, async () => {
      const { auth, mailed, deleted } = idleAuth(makeStore())
      at(0)
      const idle = await auth.createUser({ email: 'idle@example.com' })
      const back = await auth.createUser({ email: 'back@example.com' })

      at(699)
      expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
      at(700)
      expect(await auth.purgeInactive()).toEqual({ warned: 2, deleted: 0 })
      expect(mailed).toEqual([
        { to: 'idle@example.com', kind: 'inactive-account', url: 'https://example.com/dashboard', subject: 'Your account will be deleted in 30 days' },
        { to: 'back@example.com', kind: 'inactive-account', url: 'https://example.com/dashboard', subject: 'Your account will be deleted in 30 days' },
      ])
      expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })

      at(710)
      await auth.store.createSession({ id: 'back-session', userId: back.id, createdAt: Date.now(), expiresAt: Date.now() + DAY })
      at(729)
      expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
      at(730)
      expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 1 })
      expect(deleted).toEqual(['idle@example.com'])
      expect(await auth.store.getUserById(idle.id)).toBeUndefined()
      expect((await auth.store.getUserById(back.id))?.email).toBe('back@example.com')

      // The sign-in cleared the warning: the next one comes 700 days after it.
      at(1409)
      expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
      at(1410)
      expect(await auth.purgeInactive()).toEqual({ warned: 1, deleted: 0 })
      auth.dispose()
    })

    test(`${kind}: a session renewal counts as activity`, async () => {
      const { auth } = idleAuth(makeStore())
      at(0)
      const user = await auth.createUser({ email: 'renews@example.com' })
      await auth.store.createSession({ id: 'long', userId: user.id, createdAt: Date.now(), expiresAt: Date.now() + 2000 * DAY })
      at(400)
      await auth.store.updateSessionExpiry('long', Date.now() + 2000 * DAY)
      at(1099)
      expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
      at(1100)
      expect(await auth.purgeInactive()).toEqual({ warned: 1, deleted: 0 })
      auth.dispose()
    })
  }

  test('a warning that cannot be sent is tried again the next run, and no account is deleted unwarned', async () => {
    let down = true
    const sent: string[] = []
    const { auth } = idleAuth(memoryAuthStore(), { sendMail: (m) => {
      if (down)
        throw new Error('SMTP down')
      sent.push(m.to)
    } })
    at(0)
    await auth.createUser({ email: 'unreached@example.com' })
    at(800)
    const errors = await quietly(async () => {
      expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
    })
    expect(errors).toEqual([expect.stringContaining('could not warn the inactive account')])
    at(801)
    down = false
    expect(await auth.purgeInactive()).toEqual({ warned: 1, deleted: 0 })
    expect(sent).toEqual(['unreached@example.com'])
    at(830)
    expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
    at(831)
    expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 1 })
    auth.dispose()
  })

  test('an account whose deletion fails is kept and the others are still deleted', async () => {
    const { auth } = idleAuth(memoryAuthStore(), { onDeleteUser: (user) => {
      if (user.email === 'kept@example.com')
        throw new Error('the app refuses')
    } })
    at(0)
    const kept = await auth.createUser({ email: 'kept@example.com' })
    const gone = await auth.createUser({ email: 'gone@example.com' })
    at(700)
    await auth.purgeInactive()
    at(730)
    const errors = await quietly(async () => {
      expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 1 })
    })
    expect(errors).toEqual([expect.stringContaining(`could not delete the inactive account ${kept.id}`)])
    expect((await auth.store.getUserById(kept.id))?.email).toBe('kept@example.com')
    expect(await auth.store.getUserById(gone.id)).toBeUndefined()
    auth.dispose()
  })

  test('a warning older than the last sign-in never deletes before `days` without one, whatever the store kept', async () => {
    const { auth } = idleAuth(memoryAuthStore())
    at(0)
    const user = await auth.createUser({ email: 'stale-warning@example.com' })
    at(710)
    await auth.store.createSession({ id: 'late', userId: user.id, createdAt: Date.now(), expiresAt: Date.now() + DAY })
    // A store that failed to clear the warning at that sign-in.
    await auth.store.markInactivityWarned!(user.id, START + 700 * DAY)
    at(1439)
    expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
    at(1440)
    expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 1 })
    auth.dispose()
  })

  test('sqlite: an account signed in before the activity was recorded counts its last session', async () => {
    const db = new Database(':memory:')
    const { auth } = idleAuth(sqliteAuthStore(db))
    at(0)
    const user = await auth.createUser({ email: 'upgraded@example.com' })
    db.run('INSERT INTO prunelle_auth_sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)', ['old', user.id, START + 1000 * DAY, START + 600 * DAY])
    at(1299)
    expect(await auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
    at(1300)
    expect(await auth.purgeInactive()).toEqual({ warned: 1, deleted: 0 })
    auth.dispose()
  })

  for (const [kind, makeStore] of Object.entries(stores)) {
    test(`#443 ${kind}: two instances on one store warn and delete an account once between them`, async () => {
      const store = makeStore()
      const slow = { sendMail: async (m: { to: string }) => { await Bun.sleep(10); mails.push(m.to) } }
      const mails: string[] = []
      const first = idleAuth(store, slow)
      const second = idleAuth(store, slow)
      at(0)
      await first.auth.createUser({ email: 'once@example.com' })
      at(700)
      const warned = await Promise.all([first.auth.purgeInactive(), second.auth.purgeInactive()])
      expect(mails).toEqual(['once@example.com'])
      expect(warned.reduce((sum, run) => sum + run.warned, 0)).toBe(1)

      at(731)
      const deleted = await Promise.all([first.auth.purgeInactive(), second.auth.purgeInactive()])
      expect(deleted.reduce((sum, run) => sum + run.deleted, 0)).toBe(1)
      expect([...first.deleted, ...second.deleted]).toEqual(['once@example.com'])
      first.auth.dispose()
      second.auth.dispose()
    })
  }

  for (const [kind, makeStore] of Object.entries(stores)) {
    test(`#443 ${kind}: a process that dies after claiming a warning leaves a warning for the next run, never a deletion without one`, async () => {
      const store = makeStore()
      const crashed = idleAuth(store, { sendMail: () => new Promise<void>(() => {}) })
      at(0)
      const user = await crashed.auth.createUser({ email: 'lost@example.com' })
      at(700)
      void crashed.auth.purgeInactive()
      await Bun.sleep(50)

      // The claim is still held: another process does not warn it a second time at once.
      const mailed: string[] = []
      const next = idleAuth(store, { sendMail: (m) => { mailed.push(m.to) } })
      expect(await next.auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })

      // A day on the lease has run out: the account is warned, not deleted.
      at(731)
      expect(await next.auth.purgeInactive()).toEqual({ warned: 1, deleted: 0 })
      expect(mailed).toEqual(['lost@example.com'])
      expect(next.deleted).toEqual([])
      expect((await store.getUserById(user.id))?.email).toBe('lost@example.com')

      at(762)
      expect(await next.auth.purgeInactive()).toEqual({ warned: 0, deleted: 1 })
      expect(next.deleted).toEqual(['lost@example.com'])
    })

    test(`#443 ${kind}: a second process listing after the first claimed the deletion does not delete again, and a crashed deletion is retried later`, async () => {
      const store = makeStore()
      let release = (): void => {}
      const hooks: string[] = []
      let hang = true
      const first = idleAuth(store, { onDeleteUser: async (u) => {
        hooks.push(u.email)
        if (hang)
          await new Promise<void>((resolve) => { release = resolve })
      } })
      const second = idleAuth(store, { onDeleteUser: (u) => { hooks.push(u.email) } })
      at(0)
      await first.auth.createUser({ email: 'twice@example.com' })
      at(700)
      await first.auth.purgeInactive()
      at(731)
      const running = first.auth.purgeInactive()
      await Bun.sleep(50)
      expect(await second.auth.purgeInactive()).toEqual({ warned: 0, deleted: 0 })
      expect(hooks).toEqual(['twice@example.com'])
      release()
      expect(await running).toEqual({ warned: 0, deleted: 1 })
      expect(hooks).toEqual(['twice@example.com'])
      hang = false
    })
  }

  test('#443 a failing claim-back does not hide the mail error', async () => {
    const store = memoryAuthStore()
    const real = store.markInactivityWarned!.bind(store)
    const { auth } = idleAuth(store, { sendMail: () => { throw new Error('SMTP down') } })
    store.markInactivityWarned = async (id, to, expected) => {
      if (to === undefined)
        throw new Error('store down')
      return await real(id, to, expected)
    }
    at(0)
    await auth.createUser({ email: 'masked@example.com' })
    at(700)
    const errors: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => { errors.push(args) }
    try {
      await auth.purgeInactive()
    }
    finally {
      console.error = original
    }
    expect(errors.flat().map(String).join('\n')).toContain('SMTP down')
  })

  test('#443 a warning sent whose stamp cannot be recorded counts as sent, not as a failed warning', async () => {
    const store = memoryAuthStore()
    const real = store.markInactivityWarned!.bind(store)
    const mailed: string[] = []
    const { auth } = idleAuth(store, { sendMail: (mail) => { mailed.push(mail.to) } })
    store.markInactivityWarned = async (id, to, expected) => {
      if (to !== undefined && to > 0)
        throw new Error('store down')
      return await real(id, to, expected)
    }
    at(0)
    await auth.createUser({ email: 'recorded@example.com' })
    at(700)
    const errors: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => { errors.push(args) }
    let result: { warned: number } | undefined
    try {
      result = await auth.purgeInactive()
    }
    finally {
      console.error = original
    }
    expect(mailed).toEqual(['recorded@example.com'])
    expect(result?.warned).toBe(1)
    expect(errors.flat().map(String).join('\n')).toContain('could not record it')
  })

  test('createAuth refuses a warning that would not come before the deletion', () => {
    expect(() => createAuth({ secret, inactivity: { days: 30, warnDays: 30 } })).toThrow('prunelle: createAuth({ inactivity }) needs `days` above `warnDays`, and `warnDays` above 0: got days 30, warnDays 30.')
    expect(() => createAuth({ secret, inactivity: { warnDays: 0 } })).toThrow('got days 730, warnDays 0')
  })

  test('requires names what the purge cannot run without, and check warns when accounts are kept forever', async () => {
    const root = makeTemp('inactivity-check-')
    const ctx = { root, site: undefined, consentCategories: [], store: 'data/app.db' }
    const problems = async (options: Partial<Parameters<typeof createAuth>[0]>, site?: string): Promise<string[]> => {
      const auth = createAuth({ secret, requireEmailVerification: false, ...options })
      auth.dispose()
      return (await auth.requires!({ ...ctx, site })).filter(line => line.includes('inactivity'))
    }
    expect(await problems({ inactivity: true, sendMail: () => {} }, 'https://example.com')).toEqual([])
    expect(await problems({ inactivity: true, sendMail: () => {}, site: 'https://example.com' })).toEqual([])
    expect(await problems({ inactivity: true }, 'https://example.com')).toEqual(['`inactivity` deletes an account only after mailing its owner, and no mailer is set, so none is ever deleted: pass `mailer` (`createMailer()` from `@prunellejs/mail`) or `sendMail`.'])
    expect(await problems({ inactivity: true, sendMail: () => {} })).toEqual(['`inactivity` mails each owner a link to sign in, which needs the site\'s address: set `site` in prunelle.config.ts.'])
    const { listInactiveUsers: _, ...withoutListing } = memoryAuthStore()
    expect(await problems({ inactivity: true, sendMail: () => {}, store: withoutListing as AuthStore }, 'https://example.com')).toEqual(['`inactivity` needs the store to list idle accounts, and this AuthStore has no `listInactiveUsers` and `markInactivityWarned`: implement them as memoryAuthStore and sqliteAuthStore do.'])

    const warnings = async (options: Partial<Parameters<typeof createAuth>[0]>): Promise<string[]> => {
      const found: string[] = []
      const auth = createAuth({ secret, store: memoryAuthStore(), ...options })
      auth.dispose()
      await auth.check!({ root, routesDir: join(root, 'src/routes'), error() {}, warn: message => found.push(message) })
      return found.filter(line => line.includes('inactivity'))
    }
    expect(await warnings({})).toEqual(['[auth/no-inactivity] accounts are kept until their owner deletes them, even when nobody signs in for years, which the CNIL does not deem proportionate: pass `inactivity: true` to `createAuth()` to delete an account after 2 years without a sign-in, its owner warned by mail 30 days before, or `inactivity: false` to keep accounts on purpose.'])
    expect(await warnings({ inactivity: false })).toEqual([])
    expect(await warnings({ inactivity: true })).toEqual([])
  })

  test('the record of processing gives the inactivity period', () => {
    const auth = createAuth({ secret, sendMail: () => {}, inactivity: { days: 365, warnDays: 15 } })
    auth.dispose()
    const processing = typeof auth.processing === 'function' ? auth.processing({ site: undefined }) : auth.processing
    expect(processing![0]!.retention).toEndWith('Le compte est gardé jusqu\'à ce que vous le supprimiez, ou jusqu\'à 365 jours sans connexion : un e-mail vous prévient 15 jours avant sa suppression.')
  })

  test('the purge runs daily on @prunellejs/jobs when the app has it', async () => {
    const dir = minimalApp()
    const scheduled: Array<{ name: string, cron: string, handler: () => void | Promise<void> }> = []
    const jobs = definePlugin({
      name: '@prunellejs/jobs',
      enforce: 'pre',
      server(api) {
        api.provide(JOBS_SERVICE, { queue() {}, enqueue() {}, schedule: (name, cron, handler) => { scheduled.push({ name, cron, handler }) } })
      },
    })
    const { auth, mailed } = idleAuth(memoryAuthStore())
    at(0)
    await auth.createUser({ email: 'scheduled@example.com' })
    setSystemTime()
    const app = await testApp({ root: dir, plugins: [auth, jobs] })
    try {
      expect(scheduled.map(s => [s.name, s.cron])).toEqual([['prunelle-auth-inactivity', '0 4 * * *']])
      await scheduled[0]!.handler()
      expect(mailed.map(m => m.to)).toEqual(['scheduled@example.com'])
    }
    finally {
      await app.app.dispose?.()
    }
  })

  test('without @prunellejs/jobs, each process runs the purge a minute after it starts, and prunelle check never does', async () => {
    const dir = makeApp({
      'src/routes/index.tsx': 'export default function Home() { return <h1>Timer</h1> }\n',
      'prunelle.config.ts': 'export default { plugins: [(globalThis as any).checkedAuth] }\n',
    })
    const { auth, mailed } = idleAuth(memoryAuthStore())
    ;(globalThis as { checkedAuth?: unknown }).checkedAuth = auth
    at(0)
    await auth.createUser({ email: 'at-start@example.com' })
    setSystemTime()
    await checkProject(dir, { skipTypecheck: true })
    await Bun.sleep(20)
    expect(mailed).toEqual([])
    jest.useFakeTimers()
    try {
      const app = await testApp({ root: dir, plugins: [auth] })
      try {
        // The purge awaits only the memory store and the mail callback, so draining microtasks lets it finish.
        const settle = async (): Promise<void> => {
          for (let i = 0; i < 100; i++)
            await Promise.resolve()
        }
        jest.advanceTimersByTime(59_999)
        await settle()
        expect(mailed).toEqual([])
        jest.advanceTimersByTime(1)
        await settle()
        expect(mailed.map(m => m.to)).toEqual(['at-start@example.com'])
      }
      finally {
        await app.app.dispose?.()
      }
    }
    finally {
      jest.useRealTimers()
    }
  })
})

describe('app hooks on sign-up and OAuth sign-in (#466)', () => {
  const SECRET = 'hooks-test-secret-32-bytes-minimum!'
  let profile: OAuthProfile = { id: 'p1', email: 'oauth@example.com', emailVerified: true, name: 'Provider Name', avatarUrl: 'https://cdn.example/1.png' }
  const provider = oauthProvider({ id: 'mock', clientId: 'c', clientSecret: 's', authorizeUrl: 'https://id.example/authorize', tokenUrl: 'https://id.example/token', scopes: ['email'], fetchProfile: async () => profile })

  async function hookedApp(options: Partial<Parameters<typeof createAuth>[0]>) {
    const auth = createAuth({ secret: SECRET, requireEmailVerification: false, providers: [provider], ...options })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    app.stub('https://id.example/token', Response.json({ access_token: 'token' }))
    const signInWithProvider = async (): Promise<Response> => {
      const start = await app.get('/auth/oauth/mock?redirect=/home')
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!
      return app.get(`/auth/oauth/mock/callback?code=c&state=${state}`)
    }
    const sessionUser = async () => ((await (await app.get('/auth/session')).json()) as { user: Record<string, unknown> | null }).user
    return { auth, app, signInWithProvider, sessionUser }
  }

  function quietErrors(): () => void {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {})
    return () => spy.mockRestore()
  }

  test('onSignUp sets fields on an account created by password sign-up, OAuth or auth.createUser, and sees the provider on OAuth', async () => {
    const events: Array<{ email: unknown, provider: string | undefined, profileId: string | undefined }> = []
    const { auth, app, signInWithProvider, sessionUser } = await hookedApp({
      onSignUp: ({ user, provider: from, profile: seen }) => {
        events.push({ email: user.email, provider: from, profileId: seen?.id })
        return { roles: [user.email === 'boss@example.com' ? 'admin' : 'member'] }
      },
    })
    try {
      expect((await app.post('/auth/signup', { email: 'boss@example.com', password: 'password123456' })).status).toBe(201)
      expect((await sessionUser())?.roles).toEqual(['admin'])
      app.clearCookies()

      expect((await signInWithProvider()).headers.get('location')).toBe('/home')
      expect((await sessionUser())?.roles).toEqual(['member'])

      expect((await auth.createUser({ email: 'api@example.com' })).roles).toEqual(['member'])
      expect(events).toEqual([
        { email: 'boss@example.com', provider: undefined, profileId: undefined },
        { email: 'oauth@example.com', provider: 'mock', profileId: 'p1' },
        { email: 'api@example.com', provider: undefined, profileId: undefined },
      ])
    }
    finally {
      await app.dispose()
    }
  })

  test('onOAuthSignIn runs on every OAuth sign-in and writes what it returns, leaving other fields alone', async () => {
    profile = { id: 'p2', email: 'avatar@example.com', emailVerified: true, avatarUrl: 'https://cdn.example/old.png' }
    const { auth, app, signInWithProvider, sessionUser } = await hookedApp({
      onSignUp: () => ({ name: 'Typed Name' }),
      onOAuthSignIn: ({ provider: from, profile: seen }) => ({ avatarUrl: `${from}:${seen.avatarUrl}` }),
    })
    try {
      await signInWithProvider()
      expect(await sessionUser()).toMatchObject({ name: 'Typed Name', avatarUrl: 'mock:https://cdn.example/old.png' })
      app.clearCookies()

      profile = { ...profile, avatarUrl: 'https://cdn.example/new.png' }
      await signInWithProvider()
      expect(await sessionUser()).toMatchObject({ name: 'Typed Name', avatarUrl: 'mock:https://cdn.example/new.png' })
      expect((await auth.store.getUserByEmail('avatar@example.com'))?.avatarUrl).toBe('mock:https://cdn.example/new.png')
    }
    finally {
      await app.dispose()
    }
  })

  test('a throw in onSignUp refuses the sign-up as signup.refused and stores no account', async () => {
    const restore = quietErrors()
    const { auth, app } = await hookedApp({ onSignUp: () => { throw new Error('sign-ups are closed') } })
    try {
      const json = await app.post('/auth/signup', { email: 'closed@example.com', password: 'password123456' })
      expect(json.status).toBe(403)
      expect(await json.json()).toMatchObject({ code: 'signup.refused' })

      const form = new FormData()
      form.set('email', 'closed@example.com')
      form.set('password', 'password123456')
      const page = await app.post('/auth/signup', form, { referer: 'http://localhost/join', accept: 'text/html' })
      expect(page.status).toBe(303)
      expect(page.headers.get('location')).toBe('/join?error=signup.refused')

      expect(await auth.store.getUserByEmail('closed@example.com')).toBeUndefined()
      expect(await auth.createUser({ email: 'closed@example.com' }).catch((err: unknown) => err instanceof AuthRefusal && err.code)).toBe('signup.refused')
    }
    finally {
      restore()
      await app.dispose()
    }
  })

  test('a throw in onOAuthSignIn refuses the sign-in as signin.refused and opens no session', async () => {
    profile = { id: 'p3', email: 'banned@example.com', emailVerified: true }
    const restore = quietErrors()
    const { app, signInWithProvider, sessionUser } = await hookedApp({ onOAuthSignIn: () => { throw new Error('banned') } })
    try {
      const refused = await signInWithProvider()
      expect(refused.status).toBe(302)
      expect(refused.headers.get('location')).toBe('/home?error=signin.refused')
      expect(await sessionUser()).toBeNull()
    }
    finally {
      restore()
      await app.dispose()
    }
  })
})

describe('usernames (#467)', () => {
  const SECRET = 'usernames-test-secret-32-bytes-min!'
  const conflict = async (run: () => unknown): Promise<string | false> => {
    try {
      await run()
      return false
    }
    catch (err) {
      return err instanceof AuthStoreConflict && err.message
    }
  }

  test('usernameProblem refuses a length, a character or a script mix, and normalizeUsername folds whitespace', () => {
    expect(usernameProblem('Jean-Paul_2.0')).toBeUndefined()
    expect(usernameProblem('Zoé Ñandú')).toBeUndefined()
    expect(usernameProblem('ab')).toBeUndefined()
    expect(usernameProblem('a')).toBe('length')
    expect(usernameProblem('a'.repeat(32))).toBeUndefined()
    expect(usernameProblem('a'.repeat(33))).toBe('length')
    expect(usernameProblem('me@site')).toBe('characters')
    expect(usernameProblem('_alice')).toBe('characters')
    expect(usernameProblem('alice-')).toBe('characters')
    expect(usernameProblem('аlice')).toBe('mixed-scripts')
    expect(normalizeUsername('  Alice \t  B ')).toBe('Alice B')
  })

  for (const [label, makeStore] of [
    ['memoryAuthStore', () => memoryAuthStore()],
    ['sqliteAuthStore', () => sqliteAuthStore(':memory:')],
    ...postgresAuthStores(),
  ] as const) {
    test(`${label}: a username is unique whatever its case, found by any case, and freed by a rename, a clear or a deletion`, async () => {
      const store = makeStore()
      const base = { roles: ['user'], emailVerified: true, createdAt: 1, updatedAt: 1 }
      try {
        await store.createUser({ ...base, id: 'u1', email: 'one@example.com', username: '  Alice   B ' })
        expect((await store.getUserById('u1'))?.username).toBe('Alice B')
        expect((await store.getUserByUsername('ALICE b'))?.id).toBe('u1')
        expect(await conflict(() => store.createUser({ ...base, id: 'u2', email: 'two@example.com', username: 'alice b' }))).toBe('prunelle: Username is already taken')

        await store.createUser({ ...base, id: 'u2', email: 'two@example.com' })
        await store.updateUser('u1', { username: 'Alicia' })
        expect(await store.getUserByUsername('alice b')).toBeUndefined()
        expect((await store.getUserByUsername('alicia'))?.id).toBe('u1')
        expect(await conflict(() => store.updateUser('u2', { username: 'ALICIA' }))).toBe('prunelle: Username is already taken')

        await store.updateUser('u1', { name: 'Kept' })
        expect((await store.getUserById('u1'))?.username).toBe('Alicia')
        await store.updateUser('u1', { username: undefined })
        expect(await store.getUserByUsername('alicia')).toBeUndefined()

        await store.updateUser('u2', { username: 'alicia' })
        expect((await store.getUserByUsername('Alicia'))?.id).toBe('u2')
        await store.deleteUser('u2')
        expect(await store.getUserByUsername('alicia')).toBeUndefined()
        await store.createUser({ ...base, id: 'u3', email: 'three@example.com', username: 'Alicia' })
      }
      finally {
        await store.close?.()
      }
    })
  }

  test('sqliteAuthStore adds the username columns to a database an older version made, keeping its accounts', async () => {
    const path = join(makeTemp('usernames-migrate-'), 'auth.sqlite')
    const old = new Database(path)
    old.exec(`CREATE TABLE prunelle_auth_users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, avatar_url TEXT, role TEXT NOT NULL DEFAULT 'user', email_verified INTEGER NOT NULL DEFAULT 0, password_hash TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`)
    old.exec(`INSERT INTO prunelle_auth_users (id, email, role, email_verified, created_at, updated_at) VALUES ('old', 'old@example.com', 'user', 1, 1, 1)`)
    old.close()

    const store = sqliteAuthStore(path)
    try {
      expect((await store.getUserById('old'))?.email).toBe('old@example.com')
      await store.updateUser('old', { username: 'Veteran' })
      expect((await store.getUserByUsername('veteran'))?.id).toBe('old')
      await store.createUser({ id: 'new', email: 'new@example.com', roles: ['user'], emailVerified: true, createdAt: 2, updatedAt: 2 })
      expect(await conflict(() => store.updateUser('new', { username: 'VETERAN' }))).toBe('prunelle: Username is already taken')
    }
    finally {
      store.close?.()
    }
  })

  test('sign-up takes a username, refusing an invalid or taken one with its own code, and sign-in takes the email or the username', async () => {
    const auth = createAuth({ secret: SECRET, requireEmailVerification: false, requireUsername: true, rateLimit: { failuresPerAccount: 2 } })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    const signup = (email: string, username?: string) => app.post('/auth/signup', { email, password: 'password123456', ...username !== undefined ? { username } : {} })
    const codeOf = async (res: Response) => [res.status, ((await res.json()) as { code?: string }).code]
    try {
      expect(await codeOf(await signup('none@example.com'))).toEqual([400, 'signup.invalid-username'])
      expect(await codeOf(await signup('short@example.com', 'a'))).toEqual([400, 'signup.invalid-username'])
      expect((await signup('alice@example.com', ' Alice  Liddell ')).status).toBe(201)
      expect(((await (await app.get('/auth/session')).json()) as { user: { username: string } }).user.username).toBe('Alice Liddell')
      app.clearCookies()
      expect(await codeOf(await signup('copy@example.com', 'ALICE LIDDELL'))).toEqual([409, 'signup.username-taken'])
      expect(await auth.store.getUserByEmail('copy@example.com')).toBeUndefined()

      expect((await app.post('/auth/signin', { login: 'alice liddell', password: 'password123456' })).status).toBe(200)
      app.clearCookies()
      expect((await app.post('/auth/signin', { login: 'alice@example.com', password: 'password123456' })).status).toBe(200)
      app.clearCookies()
      expect((await app.post('/auth/signin', { email: 'Alice Liddell', password: 'password123456' })).status).toBe(200)
      app.clearCookies()

      // Wrong passwords count against the account whichever name they give, so switching from the username to the email does not reset them.
      expect((await app.post('/auth/signin', { login: 'Alice Liddell', password: 'wrong-password' })).status).toBe(401)
      expect((await app.post('/auth/signin', { login: 'alice@example.com', password: 'wrong-password' })).status).toBe(401)
      // Past the ceiling the account lets one attempt through per throttle window: a third wrong one takes it, and the next, even right, waits.
      expect((await app.post('/auth/signin', { login: 'alice liddell', password: 'wrong-password' })).status).toBe(401)
      expect((await app.post('/auth/signin', { login: 'alice liddell', password: 'password123456' })).status).toBe(429)

      expect(await auth.createUser({ email: 'api@example.com', username: 'alice LIDDELL' }).catch((err: Error) => err.message)).toBe('Username is already taken')
      expect(await auth.createUser({ email: 'api@example.com', username: 'x' }).catch((err: Error) => err.message)).toBe('Invalid username: length')
      expect((await auth.createUser({ email: 'api@example.com', username: ' Api  Bot ' })).username).toBe('Api Bot')
    }
    finally {
      await app.dispose()
    }
  })

  test('a second sign-up on an unverified address clears the username, as it clears the password and the name (#75)', async () => {
    const mail = createMailer()
    const auth = createAuth({ secret: SECRET, mailer: mail, site: 'http://localhost' })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    try {
      expect((await app.post('/auth/signup', { email: 'pending@example.com', password: 'password123456', username: 'First' })).status).toBe(202)
      expect((await auth.store.getUserByEmail('pending@example.com'))?.username).toBe('First')
      expect((await app.post('/auth/signup', { email: 'pending@example.com', password: 'password654321', username: 'Second' })).status).toBe(202)
      expect((await auth.store.getUserByEmail('pending@example.com'))?.username).toBeUndefined()
      expect(await auth.store.getUserByUsername('first')).toBeUndefined()
    }
    finally {
      await app.dispose()
    }
  })
})

describe('several roles per account, with a hierarchy (#468)', () => {
  const SECRET = 'roles-test-secret-32-bytes-minimum!!'
  const HIERARCHY = { super_admin: ['admin'], admin: ['user'] }

  test('hasRole honours the hierarchy downward only, a role it does not name granting only itself', () => {
    const auth = createAuth({ secret: SECRET, roles: HIERARCHY })
    try {
      expect(auth.hasRole({ roles: ['super_admin'] }, 'admin')).toBe(true)
      expect(auth.hasRole({ roles: ['super_admin'] }, 'user')).toBe(true)
      expect(auth.hasRole({ roles: ['admin'] }, 'user')).toBe(true)
      expect(auth.hasRole({ roles: ['admin'] }, 'super_admin')).toBe(false)
      expect(auth.hasRole({ roles: ['user'] }, 'admin')).toBe(false)
      expect(auth.hasRole({ roles: ['user', 'editor'] }, 'editor')).toBe(true)
      expect(auth.hasRole({ roles: ['editor'] }, 'user')).toBe(false)
      expect(auth.hasRole({ roles: [] }, 'user')).toBe(false)
      expect(auth.hasRole(undefined, 'user')).toBe(false)
    }
    finally {
      auth.dispose()
    }
  })

  test('a hierarchy that loops is refused when the auth is created', () => {
    expect(() => createAuth({ secret: SECRET, roles: { a: ['b'], b: ['c'], c: ['a'] } })).toThrow('prunelle: the auth `roles` hierarchy loops through a > b > c > a')
  })

  test('guard({ role }) lets a role that includes the required one through, never one below it', async () => {
    const auth = createAuth({ secret: SECRET, requireEmailVerification: false, rateLimit: false, roles: HIERARCHY })
    const adminOnly = auth.guard({ role: 'admin' })
    const probe = { name: 'probe', server(api: import('../src/server/index').ServerPluginAPI) { api.route('GET', '/admin', ctx => adminOnly(ctx, async () => new Response('in'))) } }
    const app = await testApp({ root: minimalApp(), plugins: [auth, probe] })
    const statusAs = async (roles: string[]): Promise<number> => {
      const email = `${roles.join('-') || 'none'}@example.com`
      await auth.createUser({ email, password: 'password123456', roles, emailVerified: true })
      app.clearCookies()
      await app.post('/auth/signin', { email, password: 'password123456' })
      return (await app.get('/admin', { accept: 'application/json' })).status
    }
    try {
      expect(await statusAs(['super_admin'])).toBe(200)
      expect(await statusAs(['admin'])).toBe(200)
      expect(await statusAs(['user'])).toBe(403)
      expect(await statusAs(['user', 'admin'])).toBe(200)
    }
    finally {
      await app.dispose()
    }
  })

  test('a new account takes defaultRoles, [\'user\'] unless set, and auth.createUser can give others', async () => {
    const plain = createAuth({ secret: SECRET })
    const custom = createAuth({ secret: SECRET, defaultRoles: ['member', 'beta'] })
    try {
      expect((await plain.createUser({ email: 'a@example.com' })).roles).toEqual(['user'])
      expect((await custom.createUser({ email: 'b@example.com' })).roles).toEqual(['member', 'beta'])
      expect((await custom.createUser({ email: 'c@example.com', roles: ['admin'] })).roles).toEqual(['admin'])
    }
    finally {
      plain.dispose()
      custom.dispose()
    }
  })

  for (const [label, makeStore] of [
    ['memoryAuthStore', () => memoryAuthStore()],
    ['sqliteAuthStore', () => sqliteAuthStore(':memory:')],
    ...postgresAuthStores(),
  ] as const) {
    test(`${label}: keeps every role of an account, in order, through a write and an update`, async () => {
      const store = makeStore()
      try {
        await store.createUser({ id: 'r1', email: 'r1@example.com', roles: ['admin', 'user'], emailVerified: true, createdAt: 1, updatedAt: 1 })
        expect((await store.getUserById('r1'))?.roles).toEqual(['admin', 'user'])
        await store.updateUser('r1', { roles: [] })
        expect((await store.getUserByEmail('r1@example.com'))?.roles).toEqual([])
        await store.updateUser('r1', { roles: ['editor', 'super_admin', 'user'] })
        expect((await store.getUserById('r1'))?.roles).toEqual(['editor', 'super_admin', 'user'])
      }
      finally {
        await store.close?.()
      }
    })
  }

  const OLD_USERS = `(id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, avatar_url TEXT, role TEXT NOT NULL DEFAULT 'user', email_verified BOOLEAN NOT NULL DEFAULT false, password_hash TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`

  test('sqliteAuthStore turns the single role of a database an older version made into roles', async () => {
    const path = join(makeTemp('roles-migrate-'), 'auth.sqlite')
    const old = new Database(path)
    old.exec(`CREATE TABLE prunelle_auth_users ${OLD_USERS}`)
    old.exec(`INSERT INTO prunelle_auth_users (id, email, role, email_verified, created_at, updated_at) VALUES ('boss', 'boss@example.com', 'admin', 1, 1, 1), ('plain', 'plain@example.com', 'user', 1, 1, 1)`)
    old.close()
    const store = sqliteAuthStore(path)
    try {
      expect((await store.getUserById('boss'))?.roles).toEqual(['admin'])
      expect((await store.getUserById('plain'))?.roles).toEqual(['user'])
    }
    finally {
      store.close?.()
    }
    const reopened = sqliteAuthStore(path)
    try {
      await reopened.updateUser('plain', { roles: ['user', 'editor'] })
      reopened.close?.()
      const again = sqliteAuthStore(path)
      expect((await again.getUserById('plain'))?.roles).toEqual(['user', 'editor'])
      again.close?.()
    }
    finally {
      reopened.close?.()
    }
  })

  test.skipIf(postgresAuthStores().length === 0)('postgresAuthStore turns the single role of a database an older version made into roles', async () => {
    const [[, makeStore]] = postgresAuthStores() as [readonly ['postgresAuthStore', () => AuthStore]]
    const emptied = makeStore()
    await emptied.getUserById('none')
    await emptied.close?.()
    const pgUrl = await ensureIsolatedPostgresUrl()
    const sql = new Bun.SQL(pgUrl)
    await sql.unsafe('drop table if exists prunelle_auth_users cascade')
    await sql.unsafe(`create table prunelle_auth_users ${OLD_USERS}`)
    await sql.unsafe(`insert into prunelle_auth_users (id, email, role, email_verified, created_at, updated_at) values ('boss', 'boss@example.com', 'admin', true, 1, 1)`)
    await sql.close()
    const { postgresAuthStore } = await import('../../plugin-auth/src/postgres')
    const store = postgresAuthStore(pgUrl)
    try {
      expect((await store.getUserById('boss'))?.roles).toEqual(['admin'])
      await store.updateUser('boss', { roles: ['admin', 'user'] })
      expect((await store.getUserById('boss'))?.roles).toEqual(['admin', 'user'])
    }
    finally {
      await store.close?.()
    }
  })
})
