import type { AuthStore } from '../../plugin-auth/src/store'
import { afterAll, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuth, github, memoryAuthStore, oauthProvider, safeRedirect } from '../../plugin-auth/src/index'
import { createAppContext, runWithAppContext } from '../src/plugins/context'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { createMailer } from '../../plugin-mail/src/index'
import { testApp } from '../src/test/index'

const TMP = join(tmpdir(), `prunelle-auth-${Date.now()}`)

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true })
})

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
    const appDir = join(TMP, 'auth-app')
    const routesDir = join(appDir, 'src', 'routes')
    const dbPath = join(TMP, 'auth.sqlite')
    mkdirSync(join(routesDir, 'dashboard'), { recursive: true })
    mkdirSync(join(routesDir, 'admin'), { recursive: true })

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

    writeFileSync(join(routesDir, 'index.tsx'), `
      export default function Home({ locals }: { locals: { user?: { email: string } } }) {
        return <main><p id="who">{locals.user ? locals.user.email : 'guest'}</p></main>
      }
    `)

    writeFileSync(join(routesDir, 'dashboard', '_middleware.ts'), `
      import type { Auth } from '${join(import.meta.dir, '../../plugin-auth/src/index.ts')}'
      const auth = (globalThis as Record<string, Auth>).__TEST_AUTH!
      export default auth.guard({ redirectTo: '/login' })
    `)

    writeFileSync(join(routesDir, 'dashboard', 'index.tsx'), `
      import { action } from 'prunelle/server'
      import type { Auth } from '${join(import.meta.dir, '../../plugin-auth/src/index.ts')}'
      const auth = (globalThis as Record<string, Auth>).__TEST_AUTH!

      export const createNote = action(async (ctx) => {
        const user = auth.getUser(ctx)
        if (!user) return ctx.deny(401, 'Not signed in')
        return { author: user.email, role: user.role }
      })

      export default function Dashboard({ locals }: { locals: { user?: { email: string } } }) {
        return (
          <main>
            <h1>Dashboard for {locals.user?.email}</h1>
            <form action={createNote} method="post"><button type="submit">Post</button></form>
          </main>
        )
      }
    `)

    writeFileSync(join(routesDir, 'admin', '_middleware.ts'), `
      import type { Auth } from '${join(import.meta.dir, '../../plugin-auth/src/index.ts')}'
      const auth = (globalThis as Record<string, Auth>).__TEST_AUTH!
      export default auth.guard({ role: 'admin' })
    `)

    writeFileSync(join(routesDir, 'admin', 'index.tsx'), `
      import { action } from 'prunelle/server'

      export const purge = action(async () => ({ purged: true }))

      export default function Admin() {
        return <main><h1>Secret Admin</h1></main>
      }
    `)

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
      expect(await actionRes.json()).toEqual({ ok: true, data: { author: 'alice@example.com', role: 'user' } })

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
      await store.updateUser(alice!.id, { role: 'admin' })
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
  })

  test('sqliteAuthStore on a file creates it at first use, so importing the config at build creates no database (#141)', async () => {
    const dbPath = join(TMP, 'lazy', 'data', 'auth.sqlite')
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
    const root = join(TMP, 'app-root')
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
    store.createUser({ id: 'u1', email: 'ada@example.com', role: 'user', emailVerified: true, createdAt: 1, updatedAt: 1 })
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
      'idx_prunelle_auth_oauth_user', 'idx_prunelle_auth_sessions_exp', 'idx_prunelle_auth_sessions_user', 'idx_prunelle_auth_tokens_exp', 'idx_prunelle_auth_users_unverified',
      'prunelle_auth_oauth', 'prunelle_auth_sessions', 'prunelle_auth_tokens', 'prunelle_auth_users',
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
    const appDir = join(TMP, 'site-app')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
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
    const appDir = join(TMP, 'shared-store-app')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
    const options = { secret: 'shared-store-test-secret-32-bytes!', site: 'http://localhost', sendMail: () => {} }
    const authOne = createAuth(options)
    const authTwo = createAuth(options)
    const store = join(appDir, 'app.db')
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
    const appDir = join(TMP, 'form-message-app')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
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
    const appDir = join(TMP, 'rate-app')
    const routesDir = join(appDir, 'src', 'routes')
    mkdirSync(routesDir, { recursive: true })
    writeFileSync(join(routesDir, 'index.tsx'), 'export default function Home() { return <main>ok</main> }')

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
    const appDir = join(TMP, 'lazy-auth-app')
    const routesDir = join(appDir, 'src', 'routes')
    mkdirSync(join(appDir, 'public'), { recursive: true })
    mkdirSync(routesDir, { recursive: true })
    writeFileSync(join(appDir, 'public', 'logo.txt'), 'brand')
    writeFileSync(join(routesDir, 'index.tsx'), `
      export default function PublicHome() { return <main>public-only</main> }
    `)
    writeFileSync(join(routesDir, 'me.tsx'), `
      import type { PageProps } from 'prunelle'
      export default function Me({ locals }: PageProps) {
        const a = locals.user?.email ?? 'anon'
        const b = locals.user?.email ?? 'anon'
        const s = locals.session?.id ? 'yes' : 'no'
        return <p>{a}:{b}:{s}</p>
      }
    `)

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

  test('reRegisterUnverified re-checks emailVerified after hashPassword (#209)', async () => {
    const appDir = join(TMP, 'issue209-reregister-race')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')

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
    const appDir = join(TMP, 'issue198-signup-mail-limit')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')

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
  ] as const) {
    test(`${label}: enforces email & passkey uniqueness and handles concurrent signup without 500 (#188)`, async () => {
      const appDir = join(TMP, `issue188-${label}`)
      mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
      writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')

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
        expect(() => store.updateUser(bob.id, { email: 'race@example.com' })).toThrow()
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
        expect(() => store.createPasskey!({
          id: 'cred-unique-1',
          userId: bob.id,
          publicKeyJwk: '{"kty":"EC"}',
          algorithm: -7,
          signCount: 0,
          createdAt: Date.now(),
        })).toThrow()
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
  }
})

test('auth declares its cookies for <CookieTable>: the __Host- session name over https, the OAuth one only with a provider (#333)', () => {
  const declared = (site: string | undefined, withProvider: boolean) => {
    const auth = createAuth({ secret: 'test-auth-secret-32-chars-minimum', sessionTtlSeconds: 3600, providers: withProvider ? [oauthProvider({ id: 'mock', clientId: 'c', clientSecret: 's', authorizeUrl: 'https://id.example/a', tokenUrl: 'https://id.example/t', scopes: ['email'], fetchProfile: async () => ({ id: '1', email: 'a@b.c', emailVerified: true }) })] : [] })
    const cookies = typeof auth.cookies === 'function' ? auth.cookies({ site }) : auth.cookies
    auth.dispose()
    return cookies?.map(c => `${c.name} ${c.category} ${c.maxAge}`)
  }
  expect(declared('https://example.com', true)).toEqual(['__Host-pru_session essential 3600', 'pru_session_2fa essential 300', 'pru_session_webauthn essential 300', 'pru_session_oauth essential 600'])
  expect(declared(undefined, false)).toEqual(['pru_session essential 3600', 'pru_session_2fa essential 300', 'pru_session_webauthn essential 300'])
})

test('auth declares what it stores for prunelle rgpd --draft, following its options (#332)', () => {
  const declared = (options: Omit<Parameters<typeof createAuth>[0], 'secret'>) => {
    const auth = createAuth({ secret: 'test-auth-secret-32-chars-minimum', ...options })
    auth.dispose()
    const processing = typeof auth.processing === 'function' ? auth.processing({ site: undefined }) : auth.processing
    return processing![0]!
  }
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
