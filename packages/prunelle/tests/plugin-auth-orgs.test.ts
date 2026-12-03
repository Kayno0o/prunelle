import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AuthMailPayload, AuthStore } from '../../plugin-auth/src/index'
import { createAuth, memoryAuthStore } from '../../plugin-auth/src/index'
import { createAuthGuard } from '../../plugin-auth/src/orgs'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { postgresAuthStores } from './helpers/postgres-auth'
import { makeRequestContext } from '../src/server/http'
import { testApp } from '../src/test/index'

const TMP = join(tmpdir(), `prunelle-auth-orgs-${Date.now()}`)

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

describe('@prunellejs/auth — Organizations, Invitations & Org-Scoped Guards (#16)', () => {
  for (const [label, makeStore] of [
    ['memoryAuthStore', () => memoryAuthStore()],
    ['sqliteAuthStore', () => sqliteAuthStore(':memory:')],
    ...postgresAuthStores(),
  ] as const) {
    test(`${label}: create org, mail invites, wrong-email rejection, role updates, last-owner protection, auth.guard({ org, role }), and RGPD export/delete`, async () => {
      const appDir = join(TMP, `orgs-${label}`)
      const routesDir = join(appDir, 'src', 'routes')
      mkdirSync(join(routesDir, 'org', '[org]'), { recursive: true })
      mkdirSync(join(routesDir, 'team', '[teamSlug]'), { recursive: true })
      mkdirSync(join(routesDir, 'custom-org'), { recursive: true })
      mkdirSync(join(routesDir, 'global-admin'), { recursive: true })

      const mailed: AuthMailPayload[] = []
      const store = makeStore()
      const auth = createAuth({
        store,
        secret: 'orgs-test-secret-must-be-at-least-32-bytes!!',
        requireEmailVerification: false,
        orgs: true,
        rateLimit: { max: 100, windowMs: 60_000 },
        sendMail(mail) {
          mailed.push(mail)
        },
      })

      const authKey = `__TEST_AUTH_ORG_${label}`
      ;(globalThis as Record<string, unknown>)[authKey] = auth

      writeFileSync(join(routesDir, 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
      writeFileSync(join(routesDir, 'org', '[org]', '_middleware.ts'), `
        import type { Auth } from '${join(import.meta.dir, '../../plugin-auth/src/index.ts')}'
        const auth = (globalThis as Record<string, Auth>)['${authKey}']!
        export default auth.guard({ org: true, role: ['owner', 'admin'] })
      `)
      writeFileSync(join(routesDir, 'org', '[org]', 'index.ts'), `
        import type { RequestContext } from 'prunelle/server'
        export function GET(ctx: RequestContext) {
          return ctx.json({ org: ctx.locals.org, membership: ctx.locals.orgMembership })
        }
      `)
      writeFileSync(join(routesDir, 'team', '[teamSlug]', '_middleware.ts'), `
        import type { Auth } from '${join(import.meta.dir, '../../plugin-auth/src/index.ts')}'
        const auth = (globalThis as Record<string, Auth>)['${authKey}']!
        export default auth.guard({ org: 'teamSlug' })
      `)
      writeFileSync(join(routesDir, 'team', '[teamSlug]', 'index.ts'), `
        import type { RequestContext } from 'prunelle/server'
        export function GET(ctx: RequestContext) {
          return ctx.json({ slug: ctx.locals.org?.slug, role: ctx.locals.orgMembership?.role })
        }
      `)
      writeFileSync(join(routesDir, 'custom-org', '_middleware.ts'), `
        import type { Auth } from '${join(import.meta.dir, '../../plugin-auth/src/index.ts')}'
        const auth = (globalThis as Record<string, Auth>)['${authKey}']!
        export default auth.guard({ org: ctx => ctx.request.headers.get('x-org') ?? undefined, role: 'member' })
      `)
      writeFileSync(join(routesDir, 'custom-org', 'index.ts'), `
        import type { RequestContext } from 'prunelle/server'
        export function GET(ctx: RequestContext) {
          return ctx.json({ orgId: ctx.locals.org?.id, role: ctx.locals.orgMembership?.role })
        }
      `)
      writeFileSync(join(routesDir, 'global-admin', '_middleware.ts'), `
        import type { Auth } from '${join(import.meta.dir, '../../plugin-auth/src/index.ts')}'
        const auth = (globalThis as Record<string, Auth>)['${authKey}']!
        export default auth.guard({ role: 'admin' })
      `)
      writeFileSync(join(routesDir, 'global-admin', 'index.ts'), `
        import type { RequestContext } from 'prunelle/server'
        export function GET(ctx: RequestContext) {
          return ctx.json({ ok: true })
        }
      `)

      const origin = 'http://localhost'
      const app = await testApp({ root: appDir, plugins: [auth] })
      try {
        const alice = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', role: 'user', emailVerified: true })
        const bob = await auth.createUser({ email: 'bob@example.com', password: 'strong-password-bob-123', role: 'user', emailVerified: true })
        const carol = await auth.createUser({ email: 'carol@example.com', password: 'strong-password-carol-123', role: 'admin', emailVerified: true })

        const signIn = async (email: string, password: string) => {
          app.clearCookies()
          const res = await app.post('/auth/signin', { email, password })
          expect(res.status).toBe(200)
          const cookie = extractCookie(res, 'pru_session')!
          app.clearCookies()
          return cookie
        }

        const aliceCookie = await signIn('alice@example.com', 'strong-password-alice-123')
        const bobCookie = await signIn('bob@example.com', 'strong-password-bob-123')
        const carolCookie = await signIn('carol@example.com', 'strong-password-carol-123')

        const jsonHeaders = (cookie: string, extra?: Record<string, string>) => ({
          cookie,
          'accept': 'application/json',
          'content-type': 'application/json',
          'origin': origin,
          ...extra,
        })

        // 1. Create organization via HTTP POST (auto-slugified)
        const createRes = await app.fetch('/auth/orgs', {
          method: 'POST',
          headers: jsonHeaders(aliceCookie),
          body: JSON.stringify({ name: 'Acme Studio' }),
        })
        expect(createRes.status).toBe(201)
        const { org } = await createRes.json() as { ok: boolean, org: { id: string, slug: string, name: string } }
        expect(org.slug).toBe('acme-studio')
        expect(org.name).toBe('Acme Studio')

        // Duplicate slug is refused with 409
        const dupRes = await app.fetch('/auth/orgs', {
          method: 'POST',
          headers: jsonHeaders(aliceCookie),
          body: JSON.stringify({ name: 'Other', slug: 'acme-studio' }),
        })
        expect(dupRes.status).toBe(409)

        expect((await auth.listUserOrgs(alice.id)).map(o => ({ slug: o.org.slug, role: o.role }))).toEqual([
          { slug: 'acme-studio', role: 'owner' },
        ])

        // 2. Invite Bob by mail (POST /auth/orgs/invite)
        const inviteRes = await app.fetch('/auth/orgs/invite', {
          method: 'POST',
          headers: jsonHeaders(aliceCookie),
          body: JSON.stringify({ orgId: org.id, email: 'bob@example.com', role: 'member' }),
        })
        expect(inviteRes.status).toBe(201)
        expect(mailed).toHaveLength(1)
        expect(mailed[0]!.kind).toBe('org-invite')
        expect(mailed[0]!.to).toBe('bob@example.com')

        const inviteUrl = new URL(mailed[0]!.url)
        const rawToken = inviteUrl.searchParams.get('token')!
        expect(rawToken).toBeTruthy()

        // GET /auth/orgs/invite/accept serves no-JS confirmation page without burning the token
        const getAccept = await app.fetch(`${inviteUrl.pathname}${inviteUrl.search}`, { headers: { accept: 'text/html' } })
        expect(getAccept.status).toBe(200)
        expect(await getAccept.text()).toContain('<form method="post">')

        // Wrong-email user (Carol) gets 403 and token remains unconsumed
        const wrongEmailAccept = await app.fetch('/auth/orgs/invite/accept', {
          method: 'POST',
          headers: jsonHeaders(carolCookie),
          body: JSON.stringify({ token: rawToken }),
        })
        expect(wrongEmailAccept.status).toBe(403)

        // Bob accepts the invitation
        const bobAccept = await app.fetch('/auth/orgs/invite/accept', {
          method: 'POST',
          headers: jsonHeaders(bobCookie),
          body: JSON.stringify({ token: rawToken }),
        })
        expect(bobAccept.status).toBe(200)
        const acceptJson = await bobAccept.json() as { ok: boolean, org: { id: string }, membership: { role: string } }
        expect(acceptJson.org.id).toBe(org.id)
        expect(acceptJson.membership.role).toBe('member')

        // Reusing the same invite token fails
        const reuseInvite = await app.fetch('/auth/orgs/invite/accept', {
          method: 'POST',
          headers: jsonHeaders(bobCookie),
          body: JSON.stringify({ token: rawToken }),
        })
        expect(reuseInvite.status).toBe(400)

        // 3. auth.guard({ org, role }) checks
        // org: true, role: ['owner', 'admin']
        const aliceGuard = await app.fetch('/org/acme-studio', { headers: { cookie: aliceCookie, accept: 'application/json' } })
        expect(aliceGuard.status).toBe(200)
        const aliceGuardJson = await aliceGuard.json() as { org: { slug: string }, membership: { role: string } }
        expect(aliceGuardJson.org.slug).toBe('acme-studio')
        expect(aliceGuardJson.membership.role).toBe('owner')

        // Bob is only 'member' -> 403 on owner/admin route
        expect((await app.fetch('/org/acme-studio', { headers: { cookie: bobCookie, accept: 'application/json' } })).status).toBe(403)
        // Carol has global user.role === 'admin', NOT an org member -> still 403 on org-guarded route!
        expect((await app.fetch('/org/acme-studio', { headers: { cookie: carolCookie, accept: 'application/json' } })).status).toBe(403)
        // Unknown org -> 403
        expect((await app.fetch('/org/does-not-exist', { headers: { cookie: aliceCookie, accept: 'application/json' } })).status).toBe(403)

        // org: 'teamSlug' (any member role)
        const bobTeam = await app.fetch('/team/acme-studio', { headers: { cookie: bobCookie, accept: 'application/json' } })
        expect(bobTeam.status).toBe(200)
        expect(await bobTeam.json()).toEqual({ slug: 'acme-studio', role: 'member' })

        // org: custom resolver fn, role: 'member'
        const bobCustom = await app.fetch('/custom-org', { headers: { cookie: bobCookie, accept: 'application/json', 'x-org': org.id } })
        expect(bobCustom.status).toBe(200)
        expect(await bobCustom.json()).toEqual({ orgId: org.id, role: 'member' })
        // Alice is 'owner', which outranks 'member' (#313)
        expect((await app.fetch('/custom-org', { headers: { cookie: aliceCookie, accept: 'application/json', 'x-org': org.id } })).status).toBe(200)

        // Non-org guard({ role: 'admin' }) still checks user.role!
        expect((await app.fetch('/global-admin', { headers: { cookie: carolCookie, accept: 'application/json' } })).status).toBe(200)
        expect((await app.fetch('/global-admin', { headers: { cookie: aliceCookie, accept: 'application/json' } })).status).toBe(403)

        // 4. Role updates & last-owner protection
        // Alice cannot be demoted or removed while she is the sole owner
        const demoteSoleOwner = await app.fetch('/auth/orgs/member/role', {
          method: 'POST',
          headers: jsonHeaders(aliceCookie),
          body: JSON.stringify({ orgId: org.id, userId: alice.id, role: 'admin' }),
        })
        expect(demoteSoleOwner.status).toBe(400)

        const removeSoleOwner = await app.fetch('/auth/orgs/member/remove', {
          method: 'POST',
          headers: jsonHeaders(aliceCookie),
          body: JSON.stringify({ orgId: org.id, userId: alice.id }),
        })
        expect(removeSoleOwner.status).toBe(400)

        // Promote Bob to admin -> now Bob passes /org/acme-studio guard!
        const promoteBob = await app.fetch('/auth/orgs/member/role', {
          method: 'POST',
          headers: jsonHeaders(aliceCookie),
          body: JSON.stringify({ orgId: org.id, userId: bob.id, role: 'admin' }),
        })
        expect(promoteBob.status).toBe(200)
        expect((await app.fetch('/org/acme-studio', { headers: { cookie: bobCookie, accept: 'application/json' } })).status).toBe(200)

        // Bob (admin) cannot promote himself to owner or remove Alice (owner)
        expect((await app.fetch('/auth/orgs/member/role', {
          method: 'POST',
          headers: jsonHeaders(bobCookie),
          body: JSON.stringify({ orgId: org.id, userId: bob.id, role: 'owner' }),
        })).status).toBe(403)
        expect((await app.fetch('/auth/orgs/member/remove', {
          method: 'POST',
          headers: jsonHeaders(bobCookie),
          body: JSON.stringify({ orgId: org.id, userId: alice.id }),
        })).status).toBe(403)

        // 5. RGPD exportUser includes organizations and pending invitations (without tokenHash)
        const pendingInvite = await auth.inviteToOrg(org.id, { email: 'carol@example.com', role: 'member', invitedBy: alice.id })
        const aliceExport = await auth.exportUser(alice.id)
        expect(aliceExport?.organizations).toHaveLength(1)
        expect(aliceExport!.organizations![0]!.slug).toBe('acme-studio')
        expect(aliceExport!.organizations![0]!.role).toBe('owner')
        // #314: an invitation Alice sent is hers to see, but Carol's address is Carol's data
        expect(aliceExport?.invitations).toEqual([])
        expect(aliceExport?.sentInvitations).toEqual([{ id: pendingInvite.invitation.id, orgId: org.id, role: 'member', expiresAt: pendingInvite.invitation.expiresAt, createdAt: pendingInvite.invitation.createdAt }])
        expect(JSON.stringify(aliceExport)).not.toContain('carol@example.com')
        expect(JSON.stringify(aliceExport)).not.toContain(pendingInvite.invitation.tokenHash)

        const carolExport = await auth.exportUser(carol.id)
        expect(carolExport?.invitations).toHaveLength(1)
        expect(carolExport!.invitations![0]!.id).toBe(pendingInvite.invitation.id)
        expect(carolExport?.sentInvitations).toEqual([])

        // Bob self-leaves org
        const bobLeave = await app.fetch('/auth/orgs/member/remove', {
          method: 'POST',
          headers: jsonHeaders(bobCookie),
          body: JSON.stringify({ orgId: org.id }),
        })
        expect(bobLeave.status).toBe(200)
        expect(await auth.listUserOrgs(bob.id)).toEqual([])

        // RGPD deleteUser removes Alice's memberships and invitations
        await auth.deleteUser(alice.id)
        expect(await auth.listOrgMembers(org.id)).toEqual([])
        const carolExportAfter = await auth.exportUser(carol.id)
        expect(carolExportAfter?.invitations).toEqual([])
      }
      finally {
        delete (globalThis as Record<string, unknown>)[authKey]
        await app.dispose()
        auth.dispose()
      }
    })
  }

  test('sends at most 3 invites to one address in 10 minutes', async () => {
    const appDir = join(TMP, 'orgs-invite-limit')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
    const auth = createAuth({ secret: 'orgs-invite-limit-secret-at-least-32-bytes!', requireEmailVerification: false, orgs: true, rateLimit: { max: 100 }, sendMail() {} })
    const app = await testApp({ root: appDir, plugins: [auth] })
    try {
      await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
      const cookie = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' }), 'pru_session')!
      app.clearCookies()
      const headers = { cookie, 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }
      const { org } = await (await app.fetch('/auth/orgs', { method: 'POST', headers, body: JSON.stringify({ name: 'Acme' }) })).json() as { org: { id: string } }
      const invite = async (): Promise<number> =>
        (await app.fetch('/auth/orgs/invite', { method: 'POST', headers, body: JSON.stringify({ orgId: org.id, email: 'bob@example.com', role: 'member' }) })).status
      expect([await invite(), await invite(), await invite(), await invite()]).toEqual([201, 201, 201, 429])
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('an org invite to an invalid email answers 400 without the prunelle prefix, as /magic-link does (#198)', async () => {
    const appDir = join(TMP, 'orgs-invite-bad-email')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
    const auth = createAuth({ secret: 'orgs-invite-bad-email-secret-at-least-32-bytes!', requireEmailVerification: false, orgs: true, rateLimit: { max: 100 }, sendMail() {} })
    const app = await testApp({ root: appDir, plugins: [auth] })
    try {
      await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
      const cookie = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' }), 'pru_session')!
      app.clearCookies()
      const headers = { cookie, 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }
      const { org } = await (await app.fetch('/auth/orgs', { method: 'POST', headers, body: JSON.stringify({ name: 'Acme' }) })).json() as { org: { id: string } }
      const res = await app.fetch('/auth/orgs/invite', { method: 'POST', headers, body: JSON.stringify({ orgId: org.id, email: 'not-an-email', role: 'member' }) })
      expect(res.status).toBe(400)
      const text = await res.text()
      expect(text).toContain('valid email address')
      expect(text).not.toContain('prunelle: ')
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('unauthenticated org invites do not exhaust mailLimit, and mailLimit is shared across mail routes (#198)', async () => {
    const appDir = join(TMP, 'orgs-invite-limit-198')
    mkdirSync(join(appDir, 'src', 'routes'), { recursive: true })
    writeFileSync(join(appDir, 'src', 'routes', 'index.tsx'), 'export default function Home() { return <main>ok</main> }')
    const auth = createAuth({
      secret: 'orgs-invite-198-secret-at-least-32-bytes!!',
      requireEmailVerification: true,
      orgs: true,
      rateLimit: { max: 100, mailsPerAddress: 3 },
      sendMail() {},
    })
    const app = await testApp({ root: appDir, plugins: [auth] })
    try {
      await auth.createUser({ email: 'admin@example.com', password: 'strong-password-admin-123', emailVerified: true })
      const cookie = extractCookie(await app.post('/auth/signin', { email: 'admin@example.com', password: 'strong-password-admin-123' }), 'pru_session')!
      app.clearCookies()
      const authHeaders = { cookie, 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }
      const anonHeaders = { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }
      const { org } = await (await app.fetch('/auth/orgs', { method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'Beta' }) })).json() as { org: { id: string } }

      // 3 unauthenticated org invites for victim@example.com must return 401 and NOT burn mail quota
      for (let i = 0; i < 3; i++) {
        const res = await app.fetch('/auth/orgs/invite', { method: 'POST', headers: anonHeaders, body: JSON.stringify({ orgId: org.id, email: 'victim@example.com', role: 'member' }) })
        expect(res.status).toBe(401)
      }

      // Legitimate admin can still invite victim@example.com (1/3)
      const inviteRes = await app.fetch('/auth/orgs/invite', { method: 'POST', headers: authHeaders, body: JSON.stringify({ orgId: org.id, email: 'victim@example.com', role: 'member' }) })
      expect(inviteRes.status).toBe(201)

      // Combined cap across auth mail routes: 1 org invite + 1 magic-link + 1 signup = 3; 4th is 429
      const magicRes = await app.post('/auth/magic-link', { email: 'victim@example.com' })
      expect(magicRes.status).toBe(200)
      const signupRes = await app.post('/auth/signup', { email: 'victim@example.com', password: 'valid-password-123' })
      expect(signupRes.status).toBe(202)
      const fourthRes = await app.post('/auth/magic-link', { email: 'victim@example.com' })
      expect(fourthRes.status).toBe(429)
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  for (const [label, makeStore] of [
    ['memoryAuthStore', () => memoryAuthStore()],
    ['sqliteAuthStore', () => sqliteAuthStore(':memory:')],
    ...postgresAuthStores(),
    ['asyncCustomStore', (): AuthStore => {
      const inner = memoryAuthStore()
      const delay = async <T>(v: T | Promise<T>): Promise<T> => {
        await Promise.resolve()
        return await v
      }
      const { updateOrgMemberRoleIfNotLastOwner: _u, removeOrgMemberIfNotLastOwner: _r, ...rest } = inner
      return {
        ...rest,
        getOrgMember: (o, u) => delay(inner.getOrgMember!(o, u)),
        listOrgMembers: o => delay(inner.listOrgMembers!(o)),
        updateOrgMemberRole: (o, u, r) => delay(inner.updateOrgMemberRole!(o, u, r)),
        removeOrgMember: (o, u) => delay(inner.removeOrgMember!(o, u)),
      }
    }],
  ] as const) {
    test(`${label}: concurrent removal/demotion of the two last owners refuses one and keeps an owner (#149)`, async () => {
      const store = makeStore()
      const auth = createAuth({ store, secret: 'concurrent-owner-secret-at-least-32-bytes!', requireEmailVerification: false })
      try {
        const a = await auth.createUser({ email: 'a@b.co', password: 'longpassword123', emailVerified: true })
        const b = await auth.createUser({ email: 'b@b.co', password: 'longpassword123', emailVerified: true })

        // Case 1: two concurrent removals
        const org1 = await auth.createOrg(a.id, { name: 'Acme One' })
        await auth.addOrgMember(org1.id, b.id, 'owner')
        const res1 = await Promise.allSettled([
          auth.removeOrgMember(org1.id, a.id),
          auth.removeOrgMember(org1.id, b.id),
        ])
        expect(res1.filter(r => r.status === 'fulfilled')).toHaveLength(1)
        expect(res1.filter(r => r.status === 'rejected')).toHaveLength(1)
        const members1 = await auth.listOrgMembers(org1.id)
        expect(members1.filter(m => m.role === 'owner')).toHaveLength(1)

        // Case 2: two concurrent demotions
        const org2 = await auth.createOrg(a.id, { name: 'Acme Two' })
        await auth.addOrgMember(org2.id, b.id, 'owner')
        const res2 = await Promise.allSettled([
          auth.updateOrgMemberRole(org2.id, a.id, 'member'),
          auth.updateOrgMemberRole(org2.id, b.id, 'admin'),
        ])
        expect(res2.filter(r => r.status === 'fulfilled')).toHaveLength(1)
        expect(res2.filter(r => r.status === 'rejected')).toHaveLength(1)
        const members2 = await auth.listOrgMembers(org2.id)
        expect(members2.filter(m => m.role === 'owner')).toHaveLength(1)

        // Case 3: one concurrent removal and one concurrent demotion
        const org3 = await auth.createOrg(a.id, { name: 'Acme Three' })
        await auth.addOrgMember(org3.id, b.id, 'owner')
        const res3 = await Promise.allSettled([
          auth.removeOrgMember(org3.id, a.id),
          auth.updateOrgMemberRole(org3.id, b.id, 'member'),
        ])
        expect(res3.filter(r => r.status === 'fulfilled')).toHaveLength(1)
        const rejected3 = res3.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        expect(rejected3).toHaveLength(1)
        expect((rejected3[0]!.reason as { status?: number }).status).toBe(400)
        expect(String(rejected3[0]!.reason)).toMatch(/cannot (?:remove|demote) the last owner/)
        const members3 = await auth.listOrgMembers(org3.id)
        expect(members3.filter(m => m.role === 'owner')).toHaveLength(1)

        // Non-member operations still return undefined / false
        expect(await auth.updateOrgMemberRole(org3.id, 'nonexistent', 'admin')).toBeUndefined()
        expect(await auth.removeOrgMember(org3.id, 'nonexistent')).toBe(false)
      }
      finally {
        auth.dispose()
      }
    })

    test(`${label}: two owners deleting their accounts at once leave the org one owner (#305)`, async () => {
      const store = makeStore()
      const auth = createAuth({ store, secret: 'concurrent-delete-secret-at-least-32-bytes!', requireEmailVerification: false })
      try {
        const a = await auth.createUser({ email: 'a@b.co', password: 'longpassword123', emailVerified: true })
        const b = await auth.createUser({ email: 'b@b.co', password: 'longpassword123', emailVerified: true })
        const c = await auth.createUser({ email: 'c@b.co', password: 'longpassword123', emailVerified: true })
        const org = await auth.createOrg(a.id, { name: 'Acme' })
        await auth.addOrgMember(org.id, b.id, 'owner')
        await auth.addOrgMember(org.id, c.id, 'member')

        const results = await Promise.allSettled([auth.deleteUser(a.id), auth.deleteUser(b.id)])
        expect(results.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected'])
        expect((results.find(r => r.status === 'rejected') as PromiseRejectedResult).reason.status).toBe(409)
        const members = await auth.listOrgMembers(org.id)
        expect(members.filter(m => m.role === 'owner')).toHaveLength(1)
        expect(members).toHaveLength(2)
      }
      finally {
        auth.dispose()
      }
    })
  }
})

describe('auth.guard roles rank owner over admin over member, and org names a route param (#313)', () => {
  const org = { id: 'o1', slug: 'acme', name: 'Acme', createdAt: 0 }
  async function guardStatus(options: Parameters<typeof createAuthGuard>[2], role: string, params: Record<string, string> = { org: 'o1' }): Promise<number> {
    const orgs = {
      getOrg: async (ref: string) => (['o1', 'acme', 'orgId'].includes(ref) ? org : undefined),
      getOrgMember: async (orgId: string, userId: string) => ({ orgId, userId, role, createdAt: 0 }),
    }
    const guard = createAuthGuard(async () => ({ user: { id: 'u1', email: 'u1@example.test', role: 'user' }, session: { id: 's1' } }) as never, orgs as never, options)
    const request = new Request('http://localhost/org/o1', { headers: { accept: 'application/json' } })
    const { ctx } = makeRequestContext(request, params, { url: new URL(request.url) })
    return (await guard(ctx, async () => new Response('ok'))).status
  }

  test('role: \'admin\' lets an owner and an admin through, not a member; a custom role matches only itself', async () => {
    expect(await guardStatus({ org: true, role: 'admin' }, 'owner')).toBe(200)
    expect(await guardStatus({ org: true, role: 'admin' }, 'admin')).toBe(200)
    expect(await guardStatus({ org: true, role: 'admin' }, 'member')).toBe(403)
    expect(await guardStatus({ org: true, role: ['member'] }, 'owner')).toBe(200)
    expect(await guardStatus({ org: true, role: ['member'] }, 'billing')).toBe(403)
    expect(await guardStatus({ org: true, role: 'billing' }, 'owner')).toBe(403)
    expect(await guardStatus({ org: true, role: 'billing' }, 'billing')).toBe(200)
  })

  test('org: \'orgId\' on a route without that param answers 403, never looking up the literal', async () => {
    expect(await guardStatus({ org: 'orgId' }, 'owner', { org: 'o1' })).toBe(403)
    expect(await guardStatus({ org: 'orgId' }, 'owner', { orgId: 'acme' })).toBe(200)
  })
})

test('an invite whose acceptance fails stays usable (#313)', async () => {
  const store = memoryAuthStore()
  const addOrgMember = store.addOrgMember!.bind(store)
  let failNext = true
  store.addOrgMember = (member) => {
    if (failNext) {
      failNext = false
      throw new Error('database is locked')
    }
    return addOrgMember(member)
  }
  const auth = createAuth({ secret: 'orgs-invite-retry-secret-at-least-32-bytes!', store, requireEmailVerification: false, sendMail() {} })
  try {
    const alice = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
    const bob = await auth.createUser({ email: 'bob@example.com', password: 'strong-password-bob-123', emailVerified: true })
    failNext = false
    const org = await auth.createOrg(alice.id, { name: 'Acme' })
    const { url } = await auth.inviteToOrg(org.id, { email: 'bob@example.com', role: 'member', invitedBy: alice.id, origin: 'http://localhost' })
    const token = new URL(url).searchParams.get('token')!
    failNext = true
    await expect(auth.acceptOrgInvite(token, bob.id)).rejects.toThrow('database is locked')
    const { membership } = await auth.acceptOrgInvite(token, bob.id)
    expect(membership.role).toBe('member')
  }
  finally {
    auth.dispose()
  }
})

test('#305 prunelle check names the atomic methods a custom store lacks, and is quiet for the built-in stores', () => {
  const warnings: string[] = []
  const ctx = { root: '/app', routesDir: '/app/src/routes', error: () => {}, warn: (message: string) => { warnings.push(message) } }
  const { advanceTotpStep: _t, updateOrgMemberRoleIfNotLastOwner: _u, removeOrgMemberIfNotLastOwner: _r, updateUserIfUnverified: _v, deleteUserIfUnverified: _d, ...custom } = memoryAuthStore()
  for (const store of [memoryAuthStore(), sqliteAuthStore(':memory:')]) {
    const auth = createAuth({ store, secret: 'atomic-check-secret-at-least-32-bytes-long!', inactivity: false })
    auth.check!(ctx)
    auth.dispose()
  }
  expect(warnings).toEqual([])
  const auth = createAuth({ store: custom, secret: 'atomic-check-secret-at-least-32-bytes-long!', inactivity: false })
  auth.check!(ctx)
  auth.dispose()
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toStartWith('[auth/store-not-atomic] ')
  for (const name of ['updateUserIfUnverified', 'deleteUserIfUnverified', 'advanceTotpStep', 'updateOrgMemberRoleIfNotLastOwner', 'removeOrgMemberIfNotLastOwner'])
    expect(warnings[0]).toContain(name)
})
