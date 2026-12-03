// Regression tests for #380: opt-in orgs/TOTP/passkeys, TOTP disable lockout, __Host- auth cookies,
// password reset & change flows, and security/lifecycle hardening.

import type { AuthMailPayload, AuthStore } from '../../plugin-auth/src/index'
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuth, generateTotpCode, memoryAuthStore, oauthProvider } from '../../plugin-auth/src/index'
import { createSessionManager } from '../../plugin-auth/src/session'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { deferredAuthStore } from '../../plugin-auth/src/store'
import { testApp } from '../src/test/index'

const TMP = join(tmpdir(), `prunelle-auth-380-${process.pid}-${Date.now()}`)
mkdirSync(TMP, { recursive: true })
afterAll(() => rmSync(TMP, { recursive: true, force: true }))

function makeMinimalApp(name: string): string {
  const dir = join(TMP, name)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
  return dir
}

function extractCookie(res: Response, name: string): string | undefined {
  for (const h of res.headers.getSetCookie()) {
    const pair = h.split(';')[0]?.trim()
    if (pair?.startsWith(`${name}=`))
      return pair
  }
  return undefined
}

function findSetCookieHeader(res: Response, name: string): string | undefined {
  return res.headers.getSetCookie().find(h => h.trim().startsWith(`${name}=`))
}

const SECRET = 'auth-issue-380-secret-at-least-32-bytes!!'

describe('@prunellejs/auth (#380)', () => {
  test('1. orgs, TOTP, and passkeys routes are opt-in and not mounted by default', async () => {
    const appDir = makeMinimalApp('opt-in-defaults')
    const auth = createAuth({ secret: SECRET, requireEmailVerification: false, rateLimit: false })
    expect(auth.providesLocals).toEqual(['user', 'session'])
    const app = await testApp({ root: appDir, plugins: [auth] })
    try {
      const headers = { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }
      expect((await app.fetch('/auth/orgs', { method: 'POST', headers, body: '{}' })).status).toBe(404)
      expect((await app.fetch('/auth/totp/setup', { method: 'POST', headers, body: '{}' })).status).toBe(404)
      expect((await app.fetch('/auth/totp/verify', { headers: { accept: 'application/json' } })).status).toBe(404)
      expect((await app.fetch('/auth/passkeys/login/options', { method: 'POST', headers, body: '{}' })).status).toBe(404)
      expect((await app.fetch('/auth/passkeys', { headers: { accept: 'application/json' } })).status).toBe(404)
    }
    finally {
      await app.dispose()
      auth.dispose()
    }

    const withOrgs = createAuth({ secret: SECRET, orgs: true, totp: true, passkeys: true, requireEmailVerification: false })
    expect(withOrgs.providesLocals).toEqual(['user', 'session', 'org', 'orgMembership'])
    withOrgs.dispose()
  })

  test('2. POST /auth/totp/disable enforces per-account 2FA lockout across IPs', async () => {
    const appDir = makeMinimalApp('totp-disable-lockout')
    const auth = createAuth({
      secret: SECRET,
      requireEmailVerification: false,
      trustProxy: true,
      totp: true,
      rateLimit: { max: 100, windowMs: 60_000, twoFactorFailuresPerAccount: 3 },
    })
    const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })
    try {
      const alice = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
      const { secret } = await auth.setupTotp(alice.id)
      await auth.confirmTotp(alice.id, generateTotpCode(secret, Date.now() - 30_000))

      const pending = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' }), 'pru_session_2fa')
      expect(pending).toBeDefined()
      app.clearCookies()
      const verified = await app.fetch('/auth/totp/verify', {
        method: 'POST',
        headers: { cookie: pending!, 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({ code: generateTotpCode(secret) }),
      })
      expect(verified.status).toBe(200)
      const authCookie = extractCookie(verified, 'pru_session')!

      const disablePost = (code: string, ip: string) => app.fetch('/auth/totp/disable', {
        method: 'POST',
        headers: { cookie: authCookie, 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost', 'x-forwarded-for': ip },
        body: JSON.stringify({ code }),
      })

      expect((await disablePost('000000', '10.1.0.1')).status).toBe(401)
      expect((await disablePost('000001', '10.1.0.2')).status).toBe(401)
      const third = await disablePost('000002', '10.1.0.3')
      expect(third.status).toBe(429)
      expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0)

      // Even a valid code is refused once the account is locked
      expect((await disablePost(generateTotpCode(secret, Date.now() + 30_000), '10.1.0.4')).status).toBe(429)
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('3. _oauth, _2fa, and _webauthn cookies use __Host- prefix and Secure over HTTPS', async () => {
    const appDir = makeMinimalApp('host-cookies')
    const mockProvider = oauthProvider({
      id: 'mock',
      clientId: 'cid',
      clientSecret: 'csec',
      authorizeUrl: 'https://provider.example/auth',
      tokenUrl: 'https://provider.example/token',
      scopes: ['email'],
      fetchProfile: async () => ({ id: '1', email: 'a@example.com', emailVerified: true }),
    })
    const auth = createAuth({
      secret: SECRET,
      site: 'https://app.example',
      trustProxy: true,
      requireEmailVerification: false,
      rateLimit: false,
      totp: true,
      passkeys: true,
      providers: [mockProvider],
    })
    const app = await testApp({ root: appDir, trustProxy: true, plugins: [auth] })
    try {
      const httpsHeaders = { 'x-forwarded-proto': 'https', 'origin': 'https://app.example', 'accept': 'application/json', 'content-type': 'application/json' }

      // OAuth state cookie -> __Host-pru_session_oauth
      const oauthRes = await app.fetch('https://app.example/auth/oauth/mock', { headers: httpsHeaders })
      expect(oauthRes.status).toBe(302)
      const oauthCookieHdr = findSetCookieHeader(oauthRes, '__Host-pru_session_oauth')
      expect(oauthCookieHdr).toBeDefined()
      expect(oauthCookieHdr).toContain('Secure')
      expect(oauthCookieHdr).toContain('Path=/')
      expect(findSetCookieHeader(oauthRes, 'pru_session_oauth')).toBeUndefined()

      // Passkey challenge cookie -> __Host-pru_session_webauthn
      const pkRes = await app.fetch('https://app.example/auth/passkeys/login/options', {
        method: 'POST',
        headers: httpsHeaders,
        body: '{}',
      })
      expect(pkRes.status).toBe(200)
      const pkCookieHdr = findSetCookieHeader(pkRes, '__Host-pru_session_webauthn')
      expect(pkCookieHdr).toBeDefined()
      expect(pkCookieHdr).toContain('Secure')
      expect(findSetCookieHeader(pkRes, 'pru_session_webauthn')).toBeUndefined()

      // TOTP pending 2FA cookie -> __Host-pru_session_2fa, verified & cleared with Secure
      const user = await auth.createUser({ email: 'https@example.com', password: 'strong-password-https-123', emailVerified: true })
      const { secret } = await auth.setupTotp(user.id)
      await auth.confirmTotp(user.id, generateTotpCode(secret, Date.now() - 30_000))

      const signinRes = await app.fetch('https://app.example/auth/signin', {
        method: 'POST',
        headers: httpsHeaders,
        body: JSON.stringify({ email: 'https@example.com', password: 'strong-password-https-123' }),
      })
      expect(signinRes.status).toBe(200)
      const twoFaHdr = findSetCookieHeader(signinRes, '__Host-pru_session_2fa')
      expect(twoFaHdr).toBeDefined()
      expect(twoFaHdr).toContain('Secure')
      expect(findSetCookieHeader(signinRes, 'pru_session_2fa')).toBeUndefined()

      const pendingPair = extractCookie(signinRes, '__Host-pru_session_2fa')!
      const verifyRes = await app.fetch('https://app.example/auth/totp/verify', {
        method: 'POST',
        headers: { ...httpsHeaders, cookie: pendingPair },
        body: JSON.stringify({ code: generateTotpCode(secret) }),
      })
      expect(verifyRes.status).toBe(200)
      const cleared2fa = findSetCookieHeader(verifyRes, '__Host-pru_session_2fa')
      expect(cleared2fa).toContain('Max-Age=0')
      expect(cleared2fa).toContain('Secure')
      expect(findSetCookieHeader(verifyRes, '__Host-pru_session')).toBeDefined()
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('4. forgot-password, reset-password, and change-password flows (HTTP + programmatic + 2FA + escaping)', async () => {
    const appDir = makeMinimalApp('password-flows')
    const mails: AuthMailPayload[] = []
    const auth = createAuth({
      secret: SECRET,
      requireEmailVerification: true,
      totp: true,
      rateLimit: { max: 100, mailsPerAddress: 3 },
      sendMail(mail) {
        mails.push(mail)
      },
    })
    const app = await testApp({ root: appDir, plugins: [auth] })
    const jsonHeaders = { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }
    try {
      const alice = await auth.createUser({ email: 'alice@example.com', password: 'initial-password-123', emailVerified: true })

      // Sign in twice to have two active sessions
      const s1 = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'initial-password-123' }), 'pru_session')!
      app.clearCookies()
      const s2 = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'initial-password-123' }), 'pru_session')!
      app.clearCookies()

      // Forgot-password for unknown email returns uniform 200 without sending mail
      const unknownRes = await app.fetch('/auth/forgot-password', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ email: 'nobody@example.com' }),
      })
      expect(unknownRes.status).toBe(200)
      expect(mails).toHaveLength(0)

      // Forgot-password for existing email returns identical 200 and sends escaped HTML reset link
      const knownRes = await app.fetch('/auth/forgot-password', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ email: 'alice@example.com', redirect: '/dashboard' }),
      })
      expect(knownRes.status).toBe(200)
      expect(await knownRes.json()).toEqual(await unknownRes.json())
      expect(mails).toHaveLength(1)
      expect(mails[0]!.kind).toBe('reset-password')
      // HTML escapes `&` in href
      expect(mails[0]!.html).toContain('&amp;redirect=')

      const resetUrl = new URL(mails[0]!.url)
      const resetToken = resetUrl.searchParams.get('token')!

      // GET /auth/reset-password renders no-JS form without consuming token
      const pageRes = await app.fetch(resetUrl.pathname + resetUrl.search)
      expect(pageRes.status).toBe(200)
      const html = await pageRes.text()
      expect(html).toContain('<form method="post"')
      expect(html).toContain('name="password"')
      expect(html).toContain('no-referrer')

      // Too-short password refuses 400 WITHOUT burning the token
      const shortRes = await app.fetch('/auth/reset-password', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ token: resetToken, password: 'short' }),
      })
      expect(shortRes.status).toBe(400)

      // Valid reset updates password, revokes all old sessions, opens fresh session
      const resetRes = await app.fetch('/auth/reset-password', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ token: resetToken, password: 'brand-new-password-456' }),
      })
      expect(resetRes.status).toBe(200)
      const resetSession = extractCookie(resetRes, 'pru_session')!
      expect(resetSession).toBeDefined()

      // Replay fails
      expect((await app.fetch('/auth/reset-password', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ token: resetToken, password: 'another-password-789' }),
      })).status).toBe(400)

      // Earlier sessions s1 and s2 were revoked
      const checkS1 = await (await app.fetch('/auth/session', { headers: { cookie: s1 } })).json() as { user: unknown }
      const checkS2 = await (await app.fetch('/auth/session', { headers: { cookie: s2 } })).json() as { user: unknown }
      expect(checkS1.user).toBeNull()
      expect(checkS2.user).toBeNull()

      // Open a second session with the new password, then call /auth/change-password from resetSession
      const otherSession = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'brand-new-password-456' }), 'pru_session')!
      app.clearCookies()

      // Wrong current password -> 401
      expect((await app.fetch('/auth/change-password', {
        method: 'POST',
        headers: { ...jsonHeaders, cookie: resetSession },
        body: JSON.stringify({ currentPassword: 'wrong-password-123', newPassword: 'third-password-7890' }),
      })).status).toBe(401)

      // Valid change-password -> 200, rotates current session, revokes otherSession
      const changeRes = await app.fetch('/auth/change-password', {
        method: 'POST',
        headers: { ...jsonHeaders, cookie: resetSession },
        body: JSON.stringify({ currentPassword: 'brand-new-password-456', newPassword: 'third-password-7890' }),
      })
      expect(changeRes.status).toBe(200)
      const keptSession = extractCookie(changeRes, 'pru_session')!
      expect(keptSession).toBeDefined()
      expect(keptSession).not.toBe(resetSession)

      const keptCheck = await (await app.fetch('/auth/session', { headers: { cookie: keptSession } })).json() as { user: { id: string } | null }
      const otherCheck = await (await app.fetch('/auth/session', { headers: { cookie: otherSession } })).json() as { user: unknown }
      expect(keptCheck.user?.id).toBe(alice.id)
      expect(otherCheck.user).toBeNull()

      // Password reset MUST NOT bypass TOTP 2FA when enabled
      const { secret: totpSecret } = await auth.setupTotp(alice.id)
      await auth.confirmTotp(alice.id, generateTotpCode(totpSecret))
      const url2fa = await auth.requestPasswordReset('alice@example.com', 'http://localhost')
      expect(url2fa).toBeDefined()
      const token2fa = new URL(url2fa!).searchParams.get('token')!
      const reset2faRes = await app.fetch('/auth/reset-password', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ token: token2fa, password: 'fourth-password-9999' }),
      })
      expect(reset2faRes.status).toBe(200)
      const body2fa = await reset2faRes.json() as { twoFactorRequired?: boolean }
      expect(body2fa.twoFactorRequired).toBe(true)
      expect(extractCookie(reset2faRes, 'pru_session')).toBeUndefined()
      expect(extractCookie(reset2faRes, 'pru_session_2fa')).toBeDefined()

      // Programmatic changePassword revokes sessions and rejects wrong password
      await expect(auth.changePassword(alice.id, 'wrong-password-123', 'fifth-password-1234')).rejects.toThrow('current password is incorrect')
      await auth.changePassword(alice.id, 'fourth-password-9999', 'fifth-password-1234')
      expect(await auth.listSessions(alice.id)).toEqual([])
      expect(await auth.requestPasswordReset('missing@example.com', 'http://localhost')).toBeUndefined()
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('5. forgot-password refuses 500 when no mailer is configured and enforces mailsPerAddress', async () => {
    const appDir = makeMinimalApp('forgot-no-mailer')
    const authNoMail = createAuth({ secret: SECRET, requireEmailVerification: false, rateLimit: false })
    const appNoMail = await testApp({ root: appDir, plugins: [authNoMail] })
    try {
      const res = await appNoMail.fetch('/auth/forgot-password', {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({ email: 'a@example.com' }),
      })
      expect(res.status).toBe(500)
    }
    finally {
      await appNoMail.dispose()
      authNoMail.dispose()
    }

    const authLimited = createAuth({ secret: SECRET, requireEmailVerification: false, rateLimit: { max: 100, mailsPerAddress: 2 }, sendMail() {} })
    const appLimited = await testApp({ root: appDir, prebuilt: true, plugins: [authLimited] })
    try {
      const send = () => appLimited.fetch('/auth/forgot-password', {
        method: 'POST',
        headers: { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({ email: 'limit@example.com' }),
      })
      expect((await send()).status).toBe(200)
      expect((await send()).status).toBe(200)
      expect((await send()).status).toBe(429)
    }
    finally {
      await appLimited.dispose()
      authLimited.dispose()
    }
  })

  test('6. prunelle check and requires do NOT open lazy sqliteAuthStore or create file on disk', async () => {
    const dbDir = join(TMP, 'never-created-dir')
    const dbPath = join(dbDir, 'auth.db')
    const store = sqliteAuthStore(dbPath)
    const auth = createAuth({
      store,
      secret: SECRET,
      site: 'https://example.com',
      inactivity: true,
      sendMail() {},
    })
    const warnings: string[] = []
    auth.check!({ root: TMP, routesDir: TMP, error: () => {}, warn: msg => warnings.push(msg) })
    const reqs = await auth.requires!({ root: TMP, site: 'https://example.com', store: undefined, consentCategories: [] })
    auth.dispose()
    expect(warnings).toEqual([])
    expect(reqs).toEqual([])
    expect(existsSync(dbPath)).toBe(false)
    expect(existsSync(dbDir)).toBe(false)
  })

  test('7. OAuth hardening: access_denied redirect, unverified notice + limitMail, and non-loopback refusal without site', async () => {
    const appDir = makeMinimalApp('oauth-hardening')
    const mails: AuthMailPayload[] = []
    let emailIdx = 0
    const mockServer = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        if (u.pathname === '/token')
          return Response.json({ access_token: 'tok' })
        if (u.pathname === '/user') {
          emailIdx++
          return Response.json({ id: `u-${emailIdx}`, email: 'unverified@example.com', emailVerified: false })
        }
        return new Response('not found', { status: 404 })
      },
    })
    const providerOrigin = `http://127.0.0.1:${mockServer.port}`
    const mockProvider = oauthProvider({
      id: 'mock',
      clientId: 'cid',
      clientSecret: 'csec',
      authorizeUrl: `${providerOrigin}/auth`,
      tokenUrl: `${providerOrigin}/token`,
      scopes: ['email'],
      async fetchProfile() {
        return (await fetch(`${providerOrigin}/user`)).json() as Promise<{ id: string, email: string, emailVerified: boolean }>
      },
    })
    const auth = createAuth({
      secret: SECRET,
      requireEmailVerification: true,
      rateLimit: { max: 100, mailsPerAddress: 1 },
      providers: [mockProvider],
      sendMail(mail) { mails.push(mail) },
    })
    const app = await testApp({ root: appDir, plugins: [auth] })
    try {
      // Non-loopback host without `site` is refused with 500
      const remoteStart = await app.fetch('http://evil.example/auth/oauth/mock')
      expect(remoteStart.status).toBe(500)

      // Browser cancel (`?error=access_denied`) redirects cleanly with formMessage error code
      const startCancel = await app.fetch('/auth/oauth/mock?redirect=/login')
      expect(startCancel.status).toBe(302)
      const cancelState = new URL(startCancel.headers.get('location')!).searchParams.get('state')!
      const cancelCookie = extractCookie(startCancel, 'pru_session_oauth')!
      const cancelCb = await app.fetch(`/auth/oauth/mock/callback?error=access_denied&state=${cancelState}`, {
        headers: { cookie: cancelCookie, accept: 'text/html' },
      })
      expect(cancelCb.status).toBe(302)
      expect(cancelCb.headers.get('location')).toBe('/login?error=signin.oauth-cancelled')
      expect(auth.formMessage(new URL(cancelCb.headers.get('location')!, 'http://localhost'))?.code).toBe('signin.oauth-cancelled')

      // Unverified OAuth signup redirects with ?notice=signup.verification-sent and respects limitMail
      const start1 = await app.fetch('/auth/oauth/mock?redirect=/welcome')
      const state1 = new URL(start1.headers.get('location')!).searchParams.get('state')!
      const cookie1 = extractCookie(start1, 'pru_session_oauth')!
      const cb1 = await app.fetch(`/auth/oauth/mock/callback?code=c1&state=${state1}`, { headers: { cookie: cookie1 } })
      expect(cb1.status).toBe(302)
      expect(cb1.headers.get('location')).toBe('/welcome?notice=signup.verification-sent')
      expect(mails).toHaveLength(1)
      expect(mails[0]!.html).toContain('&amp;redirect=')

      // Delete the unverified user so a second signup hits handleUnverifiedOAuthSignup again, now hitting limitMail (max 1)
      const created = await auth.store.getUserByEmail('unverified@example.com')
      await auth.store.deleteUser(created!.id)
      const start2 = await app.fetch('/auth/oauth/mock?redirect=/welcome')
      const state2 = new URL(start2.headers.get('location')!).searchParams.get('state')!
      const cookie2 = extractCookie(start2, 'pru_session_oauth')!
      const cb2 = await app.fetch(`/auth/oauth/mock/callback?code=c2&state=${state2}`, { headers: { cookie: cookie2 } })
      expect(cb2.status).toBe(429)
    }
    finally {
      await app.dispose()
      auth.dispose()
      mockServer.stop(true)
    }
  })

  test('8. org security fixes: 403 on unknown org, emailVerified check on invite accept, role length cap, createOrg rollback', async () => {
    const appDir = makeMinimalApp('org-hardening')
    const baseStore = memoryAuthStore()
    let failAddMember = false
    const store: AuthStore = {
      ...baseStore,
      addOrgMember(member) {
        if (failAddMember)
          throw new Error('simulated addOrgMember failure')
        return baseStore.addOrgMember!(member)
      },
    }
    const auth = createAuth({
      store,
      secret: SECRET,
      requireEmailVerification: true,
      orgs: true,
      rateLimit: false,
      sendMail() {},
    })
    const app = await testApp({ root: appDir, plugins: [auth] })
    const jsonHeaders = { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }
    try {
      const owner = await auth.createUser({ email: 'owner@example.com', password: 'owner-password-123', emailVerified: true })
      const unverified = await auth.createUser({ email: 'invitee@example.com', password: 'invitee-password-123', emailVerified: false })

      const cookie = extractCookie(await app.post('/auth/signin', { email: 'owner@example.com', password: 'owner-password-123' }), 'pru_session')!
      app.clearCookies()

      // Unknown org returns 403 (not 404) on invite, member/role, member/remove to prevent slug/ID enumeration
      expect((await app.fetch('/auth/orgs/invite', { method: 'POST', headers: { ...jsonHeaders, cookie }, body: JSON.stringify({ org: 'does-not-exist', email: 'x@example.com' }) })).status).toBe(403)
      expect((await app.fetch('/auth/orgs/member/role', { method: 'POST', headers: { ...jsonHeaders, cookie }, body: JSON.stringify({ org: 'does-not-exist', userId: owner.id, role: 'admin' }) })).status).toBe(403)
      expect((await app.fetch('/auth/orgs/member/remove', { method: 'POST', headers: { ...jsonHeaders, cookie }, body: JSON.stringify({ org: 'does-not-exist', userId: owner.id }) })).status).toBe(403)

      // createOrg cleans up orphan org if addOrgMember fails
      failAddMember = true
      await expect(auth.createOrg(owner.id, { name: 'Orphan Corp', slug: 'orphan-corp' })).rejects.toThrow('simulated addOrgMember failure')
      expect(await auth.getOrg('orphan-corp')).toBeUndefined()
      failAddMember = false

      const org = await auth.createOrg(owner.id, { name: 'Real Corp', slug: 'real-corp' })

      // Role length > 64 is rejected
      const longRole = 'r'.repeat(65)
      await expect(auth.addOrgMember(org.id, unverified.id, longRole)).rejects.toThrow('at most 64 characters')
      await expect(auth.inviteToOrg(org.id, { email: 'invitee@example.com', role: longRole, invitedBy: owner.id })).rejects.toThrow('at most 64 characters')

      // acceptOrgInvite refuses unverified user when requireEmailVerification is true
      const { url } = await auth.inviteToOrg(org.id, { email: 'invitee@example.com', role: 'member', invitedBy: owner.id, origin: 'http://localhost' })
      const inviteToken = new URL(url).searchParams.get('token')!
      await expect(auth.acceptOrgInvite(inviteToken, unverified.id)).rejects.toThrow('verify your email')

      // Once verified, the same invite succeeds
      await store.updateUser(unverified.id, { emailVerified: true })
      const accepted = await auth.acceptOrgInvite(inviteToken, unverified.id)
      expect(accepted.membership.role).toBe('member')
      await expect(auth.updateOrgMemberRole(org.id, unverified.id, longRole)).rejects.toThrow('at most 64 characters')
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('9. session renewedAt eviction stays O(1) past 10,000 active sessions and deferredAuthStore closes replaced store', async () => {
    // 9a. deferredAuthStore returns the previous non-memory store so dev reload closes it cleanly
    let closedCount = 0
    const first = { ...memoryAuthStore(), close() { closedCount++ } }
    const second = { ...memoryAuthStore(), close() { closedCount++ } }
    const deferred = deferredAuthStore()
    expect(deferred.use(first)).toBeUndefined()
    const prev = deferred.use(second)
    expect(prev).toBe(first)
    await prev?.close?.()
    expect(closedCount).toBe(1)

    // 9b. renewedAt O(1) eviction past 10,000 active sessions
    const store = memoryAuthStore()
    const user = await store.createUser({ id: 'u1', email: 'u1@example.com', role: 'user', emailVerified: true, createdAt: Date.now(), updatedAt: Date.now() })
    const sessions = createSessionManager({
      store,
      cookieName: 'pru_session',
      sessionTtlMs: 60_000,
      absoluteTtlMs: 300_000,
      renewalIntervalMs: 3_600_000,
      storeIp: false,
      storeUserAgent: false,
      getTrustProxy: () => false,
      isSecureCookie: () => false,
    })
    const now = Date.now()
    const makeCtx = (token: string) => ({
      request: new Request('http://localhost/'),
      url: new URL('http://localhost/'),
      params: {},
      locals: {},
      cookies: {
        get: (n: string) => (n === 'pru_session' ? token : undefined),
        set() {},
        delete() {},
      },
    })

    // Seed 10,500 sessions nearing expiry (triggers maybeRenewSession on every resolve)
    const tokens: string[] = []
    for (let i = 0; i < 10_500; i++) {
      const raw = `tok-${i}`
      tokens.push(raw)
      const hash = new Bun.CryptoHasher('sha256').update(raw).digest('hex')
      store.createSession({ id: hash, userId: user.id, createdAt: now - 40_000, expiresAt: now + 10_000 })
    }
    const start = performance.now()
    for (const raw of tokens)
      await sessions.resolve(makeCtx(raw) as never)
    expect(performance.now() - start).toBeLessThan(2000)
  })
})

describe('emailed links (#391, #426)', () => {
  const PASSWORD = 'initial-password-123'
  const jsonHeaders = { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }

  async function linkApp(name: string, sendMail: (mail: AuthMailPayload) => void | Promise<void>) {
    const auth = createAuth({ secret: SECRET, requireEmailVerification: false, rateLimit: false, sendMail })
    const app = await testApp({ root: makeMinimalApp(name), plugins: [auth] })
    return { auth, app, close: async () => { await app.dispose(); auth.dispose() } }
  }
  const post = (app: Awaited<ReturnType<typeof linkApp>>['app'], path: string, body: unknown) => app.fetch(path, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(body) })
  const tokenOf = (mail: AuthMailPayload): string => new URL(mail.url).searchParams.get('token')!

  test('forgot-password answers a known and an unknown address in the same time, and still sends the mail (#391)', async () => {
    const mails: AuthMailPayload[] = []
    const { auth, app, close } = await linkApp('forgot-timing', async (mail) => {
      await Bun.sleep(300)
      mails.push(mail)
    })
    try {
      await auth.createUser({ email: 'known@example.com', password: PASSWORD, emailVerified: true })
      const timed = async (email: string) => {
        const started = performance.now()
        const res = await post(app, '/auth/forgot-password', { email })
        expect(res.status).toBe(200)
        return performance.now() - started
      }
      expect(await timed('known@example.com')).toBeLessThan(150)
      expect(await timed('unknown@example.com')).toBeLessThan(150)
      expect(mails).toHaveLength(0)
      for (let i = 0; i < 50 && mails.length === 0; i++)
        await Bun.sleep(20)
      expect(mails.map(mail => mail.kind)).toEqual(['reset-password'])
    }
    finally {
      await close()
    }
  })

  test('a magic link asked before a password reset or change no longer signs in (#426)', async () => {
    const mails: AuthMailPayload[] = []
    const { auth, app, close } = await linkApp('magic-voided', (mail) => { mails.push(mail) })
    try {
      const alice = await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
      const magic = async () => {
        await post(app, '/auth/magic-link', { email: 'alice@example.com' })
        return tokenOf(mails.at(-1)!)
      }
      const viaReset = await magic()
      const viaChange = await magic()
      await post(app, '/auth/forgot-password', { email: 'alice@example.com' })
      const reset = await post(app, '/auth/reset-password', { token: tokenOf(mails.at(-1)!), password: 'brand-new-password-456' })
      expect(reset.status).toBe(200)
      const refused = await post(app, '/auth/magic-link/verify', { token: viaReset })
      expect(refused.status).toBe(400)
      expect(extractCookie(refused, 'pru_session')).toBeUndefined()
      expect(await auth.listSessions(alice.id)).toHaveLength(1)

      const signed = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'brand-new-password-456' }), 'pru_session')!
      expect((await app.fetch('/auth/change-password', { method: 'POST', headers: { ...jsonHeaders, cookie: signed }, body: JSON.stringify({ currentPassword: 'brand-new-password-456', newPassword: 'another-password-789' }) })).status).toBe(200)
      expect((await post(app, '/auth/magic-link/verify', { token: viaChange })).status).toBe(400)
      expect((await post(app, '/auth/magic-link/verify', { token: await magic() })).status).toBe(200)
    }
    finally {
      await close()
    }
  })

  test('a magic link dies when the account it was asked for gets its first password, or is created after it (#426)', async () => {
    const mails: AuthMailPayload[] = []
    const { auth, app, close } = await linkApp('magic-no-password', (mail) => { mails.push(mail) })
    try {
      await post(app, '/auth/magic-link', { email: 'bob@example.com' })
      const first = tokenOf(mails.at(-1)!)
      await auth.createUser({ email: 'bob@example.com', password: PASSWORD, emailVerified: true })
      expect((await post(app, '/auth/magic-link/verify', { token: first })).status).toBe(400)

      await post(app, '/auth/magic-link', { email: 'carol@example.com' })
      expect((await post(app, '/auth/magic-link/verify', { token: tokenOf(mails.at(-1)!) })).status).toBe(200)
      await post(app, '/auth/magic-link', { email: 'carol@example.com' })
      const older = tokenOf(mails.at(-1)!)
      await post(app, '/auth/forgot-password', { email: 'carol@example.com' })
      expect((await post(app, '/auth/reset-password', { token: tokenOf(mails.at(-1)!), password: 'carol-first-password-1' })).status).toBe(200)
      expect((await post(app, '/auth/magic-link/verify', { token: older })).status).toBe(400)
    }
    finally {
      await close()
    }
  })
})
