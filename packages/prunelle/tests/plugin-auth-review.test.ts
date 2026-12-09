// Findings of the independent review of @prunellejs/auth (0.11.6): each test names its finding.

import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import type { RateLimiter, RequestContext } from 'prunelle/server'
import { argon2Params, passwordNeedsRehash } from '../../plugin-auth/src/crypto'
import { authLimits } from '../../plugin-auth/src/http'
import type { AuthStore } from '../../plugin-auth/src/index'
import { createAuth, generateTotpCode, memoryAuthStore, oauthProvider } from '../../plugin-auth/src/index'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres, postgresAuthStores } from './helpers/postgres-auth'

const { minimalApp } = useTempFixtures('prunelle-auth-review-')
afterAll(dropIsolatedPostgres, 30_000)
const SECRET = 'review-secret-must-be-at-least-32-bytes!!'
const json = { accept: 'application/json' }

function tokenOf(url: string): string {
  return new URL(url, 'http://localhost').searchParams.get('token')!
}

// A limiter that counts in a plain map, so a window can be walked without waiting.
function fakeLimiter(max: number, windowMs: number, clock: { now: number }): RateLimiter {
  const hits = new Map<string, number[]>()
  const live = (key: string): number[] => (hits.get(key) ?? []).filter(t => t > clock.now - windowMs)
  const wait = (key: string): number => {
    const list = live(key)
    return list.length < max ? 0 : Math.ceil((list[0]! + windowMs - clock.now) / 1000)
  }
  return {
    hit(key) {
      const retry = wait(key)
      if (retry === 0)
        hits.set(key, [...live(key), clock.now])
      return retry
    },
    peek: wait,
  }
}

function fakeLimits(clock: { now: number }, trustProxy = false) {
  return authLimits({
    attempts: fakeLimiter(99, 60_000, clock),
    mails: fakeLimiter(3, 600_000, clock),
    mailsTotal: fakeLimiter(6, 600_000, clock),
    failures: fakeLimiter(99, 3_600_000, clock),
    clientFailures: fakeLimiter(10, 3_600_000, clock),
    signinThrottle: fakeLimiter(1, 30_000, clock),
    signinThrottleTotal: fakeLimiter(10, 30_000, clock),
    secondFactors: fakeLimiter(99, 3_600_000, clock),
  }, () => trustProxy)
}

function ctxAt(ip: string, headers?: Record<string, string>): RequestContext {
  return { json: (body: unknown, init?: ResponseInit) => Response.json(body, init), ip, request: new Request('http://localhost/', headers === undefined ? {} : { headers }) } as unknown as RequestContext
}

const stubCtx = ctxAt('203.0.113.7')

describe('M1: a mail budget is counted per address and purpose', () => {
  test('three magic links asked for a victim leave the victim\'s reset mail alone', async () => {
    const sent: string[] = []
    const auth = createAuth({ store: memoryAuthStore(), secret: SECRET, site: 'http://localhost', sendMail: (m) => { sent.push(m.kind) } })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    await auth.createUser({ email: 'victim@example.com', password: 'very-strong-password-123', emailVerified: true })
    for (let i = 0; i < 3; i++)
      expect((await app.post('/auth/magic-link', { email: 'victim@example.com' })).status).toBe(200)
    const reset = await app.post('/auth/forgot-password', { email: 'victim@example.com' }, json)
    expect(reset.status).toBe(200)
    await Bun.sleep(20)
    expect(sent.filter(kind => kind === 'reset-password')).toHaveLength(1)
  })

  test('a purpose past its own budget waits at most one window, and the others carry on', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    for (let i = 0; i < 3; i++)
      expect(await limits.limitMail(stubCtx, 'a@example.com', 'reset-password')).toBeUndefined()
    const refused = await limits.limitMail(stubCtx, 'a@example.com', 'reset-password')
    expect(refused?.status).toBe(429)
    expect(Number(refused?.headers.get('retry-after'))).toBeLessThanOrEqual(600)
    expect(await limits.limitMail(stubCtx, 'a@example.com', 'magic-link')).toBeUndefined()
    clock.now += 600_000
    expect(await limits.limitMail(stubCtx, 'a@example.com', 'reset-password')).toBeUndefined()
  })

  test('mails of the other purposes together stay under a total, and a reset is never counted in it', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    for (const purpose of ['magic-link', 'magic-link', 'magic-link', 'verify-email', 'verify-email', 'verify-email'] as const)
      expect(await limits.limitMail(stubCtx, 'a@example.com', purpose)).toBeUndefined()
    expect((await limits.limitMail(stubCtx, 'a@example.com', 'org-invite'))?.status).toBe(429)
    expect(await limits.limitMail(stubCtx, 'a@example.com', 'reset-password')).toBeUndefined()
  })
})

describe('M1 follow-up: an attacker cannot keep the owner\'s reset blocked', () => {
  test('resets asked from one address leave the owner\'s own address its budget', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    for (let i = 0; i < 3; i++)
      expect(await limits.limitMail(ctxAt('198.51.100.1'), 'owner@example.com', 'reset-password')).toBeUndefined()
    expect((await limits.limitMail(ctxAt('198.51.100.1'), 'owner@example.com', 'reset-password'))?.status).toBe(429)
    expect(await limits.limitMail(ctxAt('203.0.113.50'), 'owner@example.com', 'reset-password')).toBeUndefined()
  })

  test('across addresses, resets for one email stop at twice one address\'s budget', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    for (const ip of ['198.51.100.1', '198.51.100.2']) {
      for (let i = 0; i < 3; i++)
        expect(await limits.limitMail(ctxAt(ip), 'owner@example.com', 'reset-password')).toBeUndefined()
    }
    expect((await limits.limitMail(ctxAt('198.51.100.3'), 'owner@example.com', 'reset-password'))?.status).toBe(429)
  })

  test('an email gets at most 12 mails in a window: 6 resets and 6 of every other kind', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    const accepted = { reset: 0, other: 0 }
    for (let i = 0; i < 20; i++) {
      const ctx = ctxAt(`198.51.100.${i + 1}`)
      if (!await limits.limitMail(ctx, 'a@example.com', 'reset-password'))
        accepted.reset++
      for (const purpose of ['magic-link', 'verify-email', 'org-invite'] as const) {
        if (!await limits.limitMail(ctx, 'a@example.com', purpose))
          accepted.other++
      }
    }
    expect(accepted).toEqual({ reset: 6, other: 6 })
  })
})

describe('M2: wrong passwords do not lock the owner out', () => {
  async function victim(failuresPerAccount?: number) {
    const store = memoryAuthStore()
    const mails: Array<{ url: string }> = []
    const auth = createAuth({ store, secret: SECRET, site: 'http://localhost', trustProxy: true, rateLimit: { max: 100_000, ...(failuresPerAccount !== undefined ? { failuresPerAccount } : {}) }, sendMail: (m) => { mails.push({ url: m.url }) } })
    const app = await testApp({ root: minimalApp(), trustProxy: true, plugins: [auth] })
    await auth.createUser({ email: 'owner@example.com', password: 'very-strong-password-123', emailVerified: true })
    const signin = (password: string, ip: string) => app.post('/auth/signin', { email: 'owner@example.com', password }, { ...json, 'x-forwarded-for': ip })
    return { auth, app, mails, signin }
  }

  test('100 wrong passwords from other addresses leave the owner\'s own address free', async () => {
    const { signin } = await victim()
    for (let i = 0; i < 100; i++)
      await signin('wrong-wrong-wrong', `198.51.100.${(i % 9) + 1}`)
    expect((await signin('very-strong-password-123', '203.0.113.50')).status).toBe(200)
  })

  test('one address is locked after its own 10 wrong passwords, even for the right one', async () => {
    const { signin } = await victim()
    for (let i = 0; i < 10; i++)
      expect((await signin('wrong-wrong-wrong', '198.51.100.1')).status).toBe(401)
    expect((await signin('very-strong-password-123', '198.51.100.1')).status).toBe(429)
  })

  test('past the account ceiling, guesses from every address share a slow throttle, and a reset ends it', async () => {
    const { auth, app, signin } = await victim(5)
    for (let i = 0; i < 5; i++)
      expect((await signin('wrong-wrong-wrong', `198.51.100.${i + 1}`)).status).toBe(401)
    expect((await signin('wrong-wrong-wrong', '198.51.100.20')).status).toBe(401)
    const throttled = await signin('wrong-wrong-wrong', '198.51.100.20')
    expect(throttled.status).toBe(429)
    expect(Number(throttled.headers.get('retry-after'))).toBeLessThanOrEqual(60)
    expect((await signin('very-strong-password-123', '203.0.113.50')).status).toBe(200)
    const url = await auth.requestPasswordReset('owner@example.com', 'http://localhost')
    expect((await app.post('/auth/reset-password', { token: tokenOf(url!), password: 'brand-new-password-123' }, json)).status).toBe(200)
    expect((await signin('brand-new-password-123', '198.51.100.22')).status).toBe(200)
  })
})

describe('M2 follow-up: the throttle slot is per address, and bounded across them', () => {
  // The account is past its ceiling of 99 wrong passwords in the hour.
  async function pastCeiling(limits: ReturnType<typeof fakeLimits>, key: string) {
    for (let i = 0; i < 99; i++)
      await limits.countFailedSignin(ctxAt(`198.51.100.${(i % 200) + 1}`), key)
  }

  test('an attacker polling the slot from one address leaves the owner\'s own address its slot', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    await pastCeiling(limits, 'owner@example.com')
    expect(await limits.refuseLockedAccount(ctxAt('192.0.2.1'), 'owner@example.com')).toBeUndefined()
    expect((await limits.refuseLockedAccount(ctxAt('192.0.2.1'), 'owner@example.com'))?.status).toBe(429)
    expect(await limits.refuseLockedAccount(ctxAt('203.0.113.50'), 'owner@example.com')).toBeUndefined()
  })

  test('the owner\'s own address is let through again once its slot frees', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    await pastCeiling(limits, 'owner@example.com')
    const owner = ctxAt('203.0.113.50')
    expect(await limits.refuseLockedAccount(owner, 'owner@example.com')).toBeUndefined()
    const refused = await limits.refuseLockedAccount(owner, 'owner@example.com')
    expect(refused?.status).toBe(429)
    expect(Number(refused?.headers.get('retry-after'))).toBeLessThanOrEqual(30)
    clock.now += 30_000
    expect(await limits.refuseLockedAccount(owner, 'owner@example.com')).toBeUndefined()
  })

  test('across addresses, at most 10 attempts per 30 seconds reach the password', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    await pastCeiling(limits, 'owner@example.com')
    let through = 0
    for (let i = 0; i < 50; i++) {
      if (!await limits.refuseLockedAccount(ctxAt(`192.0.2.${i + 1}`), 'owner@example.com'))
        through++
    }
    expect(through).toBe(10)
  })
})

describe('M2 behind a TLS proxy the server does not trust', () => {
  const viaProxy = (ip = '10.0.0.1') => ctxAt(ip, { 'x-forwarded-for': '203.0.113.9' })

  test('wrong passwords from one proxy do not lock everyone behind it out of an account', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    for (let i = 0; i < 10; i++)
      await limits.countFailedSignin(viaProxy(), 'owner@example.com')
    expect(await limits.refuseLockedAccount(viaProxy(), 'owner@example.com')).toBeUndefined()
  })

  test('past the ceiling the whole account shares one slot, as the proxy hides who asks', async () => {
    const clock = { now: 1_000_000 }
    const limits = fakeLimits(clock)
    for (let i = 0; i < 99; i++)
      await limits.countFailedSignin(viaProxy(), 'owner@example.com')
    expect(await limits.refuseLockedAccount(viaProxy(), 'owner@example.com')).toBeUndefined()
    expect((await limits.refuseLockedAccount(viaProxy('10.0.0.2'), 'owner@example.com'))?.status).toBe(429)
  })

  test('through a sign-in route, 10 wrong passwords carrying forwarding headers do not lock the right one out', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const auth = createAuth({ store: memoryAuthStore(), secret: SECRET, site: 'https://app.example.com', rateLimit: { max: 100_000 } })
      const app = await testApp({ root: minimalApp(), plugins: [auth] })
      await auth.createUser({ email: 'owner@example.com', password: 'very-strong-password-123', emailVerified: true })
      const headers = { ...json, 'x-forwarded-for': '198.51.100.1', 'x-forwarded-proto': 'https' }
      for (let i = 0; i < 10; i++)
        expect((await app.post('/auth/signin', { email: 'owner@example.com', password: 'wrong-wrong-wrong' }, headers)).status).toBe(401)
      expect((await app.post('/auth/signin', { email: 'owner@example.com', password: 'very-strong-password-123' }, { ...headers, 'x-forwarded-for': '203.0.113.50' })).status).toBe(200)
    }
    finally {
      warn.mockRestore()
    }
  })

  test('a trusted proxy keeps the per-client lock', async () => {
    const limits = fakeLimits({ now: 1_000_000 }, true)
    for (let i = 0; i < 10; i++)
      await limits.countFailedSignin(viaProxy(), 'owner@example.com')
    expect((await limits.refuseLockedAccount(viaProxy(), 'owner@example.com'))?.status).toBe(429)
  })
})

describe('L5: the passkey decoy credential id looks like a real one', () => {
  test('an unknown email gets a stable id of 32 or 64 bytes, never the 16 a real authenticator rarely issues', async () => {
    const auth = createAuth({ store: memoryAuthStore(), secret: SECRET, site: 'http://localhost', passkeys: true, rateLimit: false })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    const optionsFor = async (email: string) => {
      const res = await app.fetch('/auth/passkeys/login/options', { method: 'POST', headers: { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }, body: JSON.stringify({ email }) })
      return ((await res.json()) as { options: { allowCredentials: Array<{ id: string }> } }).options.allowCredentials
    }
    const lengths = new Set<number>()
    for (let i = 0; i < 60; i++) {
      const [decoy] = await optionsFor(`nobody${i}@example.com`)
      expect(decoy!.id).toMatch(/^[\w-]+$/)
      lengths.add(Buffer.from(decoy!.id, 'base64url').length)
    }
    expect([...lengths].sort()).toEqual([32, 64])
    expect(await optionsFor('nobody1@example.com')).toEqual(await optionsFor('nobody1@example.com'))
  })
})

describe('L5 follow-up: the number of entries does not tell an account with passkeys from none', () => {
  test('an unknown email, an account with none, with one and with three passkeys all get the same count, the real ids among them', async () => {
    const store = memoryAuthStore()
    const auth = createAuth({ store, secret: SECRET, site: 'http://localhost', passkeys: true, rateLimit: false })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    for (const [name, count] of [['none', 0], ['one', 1], ['three', 3]] as const) {
      const user = await auth.createUser({ email: `${name}@example.com`, password: 'very-strong-password-123', emailVerified: true })
      for (let i = 0; i < count; i++)
        await store.createPasskey!({ id: `${name}-cred-${i}`, userId: user.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
    }
    const optionsFor = async (email: string) => {
      const res = await app.fetch('/auth/passkeys/login/options', { method: 'POST', headers: { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }, body: JSON.stringify({ email }) })
      return ((await res.json()) as { options: { allowCredentials: Array<{ id: string }> } }).options.allowCredentials.map(c => c.id)
    }
    const counts = new Set<number>()
    for (const email of ['nobody@example.com', 'none@example.com', 'one@example.com', 'three@example.com'])
      counts.add((await optionsFor(email)).length)
    expect(counts.size).toBe(1)
    expect(await optionsFor('three@example.com')).toEqual(expect.arrayContaining(['three-cred-0', 'three-cred-1', 'three-cred-2']))
  })
})

describe('L6: password hashes are upgraded, and the weak parameters belong to the test runner', () => {
  test('NODE_ENV=test alone does not select the weak parameters', () => {
    expect(argon2Params('test', '/test/app/test.spec.ts').memoryCost).toBe(1024)
    expect(argon2Params('test', '/app/server.js').memoryCost).toBe(19456)
    expect(argon2Params('test', '/$bunfs/root/app').memoryCost).toBe(19456)
    expect(argon2Params('production', '/app/x.test.ts').memoryCost).toBe(19456)
  })

  test('only an Argon2id hash weaker on one parameter and not stronger on the other is rehashed', () => {
    const now = { memoryCost: 19456, timeCost: 2 }
    const hash = (kind: string, m: number, t: number) => `$${kind}$v=19$m=${m},t=${t},p=1$c29tZXNhbHQ$aGFzaGhhc2hoYXNo`
    expect(passwordNeedsRehash(hash('argon2id', 1024, 1), now)).toBe(true)
    expect(passwordNeedsRehash(hash('argon2id', 19456, 1), now)).toBe(true)
    expect(passwordNeedsRehash(hash('argon2id', 19456, 2), now)).toBe(false)
    expect(passwordNeedsRehash(hash('argon2id', 65536, 1), now)).toBe(false)
    expect(passwordNeedsRehash(hash('argon2id', 4096, 3), now)).toBe(false)
    expect(passwordNeedsRehash(hash('argon2i', 1024, 1), now)).toBe(false)
    expect(passwordNeedsRehash(hash('argon2d', 1024, 1), now)).toBe(false)
    expect(passwordNeedsRehash('$2b$10$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234', now)).toBe(false)
  })

  test('a password hashed below the current parameters is rehashed on a right sign-in, and a wrong one leaves it', async () => {
    const store = memoryAuthStore()
    const auth = createAuth({ store, secret: SECRET, site: 'http://localhost', requireEmailVerification: false, rateLimit: false })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    const user = await auth.createUser({ email: 'old@example.com', password: 'very-strong-password-123', emailVerified: true })
    const weak = (await store.getUserById(user.id))!.passwordHash!
    expect(weak).toContain('m=1024,t=1')
    const realEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      await app.post('/auth/signin', { email: 'old@example.com', password: 'wrong-wrong-wrong' }, json)
      expect((await store.getUserById(user.id))!.passwordHash).toBe(weak)
      expect((await app.post('/auth/signin', { email: 'old@example.com', password: 'very-strong-password-123' }, json)).status).toBe(200)
      const upgraded = (await store.getUserById(user.id))!.passwordHash!
      expect(upgraded).toContain('m=19456,t=2')
      expect(await Bun.password.verify('very-strong-password-123', upgraded)).toBe(true)
    }
    finally {
      process.env.NODE_ENV = realEnv ?? 'test'
    }
  })
})

describe('L6 follow-up: a rehash never overwrites a password change landing meanwhile', () => {
  async function rehashingSignin() {
    const inner = memoryAuthStore()
    const resetHash = await Bun.password.hash('reset-password-123', { algorithm: 'argon2id', memoryCost: 1024, timeCost: 1 })
    let reset: (() => Promise<unknown>) | undefined
    // The reset commits after the rehashing sign-in checked the hash and before it writes.
    const store: AuthStore = {
      ...inner,
      updatePasswordHashIf: async (id, expected, next) => {
        await reset!()
        return inner.updatePasswordHashIf!(id, expected, next)
      },
    }
    const auth = createAuth({ store, secret: SECRET, site: 'http://localhost', requireEmailVerification: false, rateLimit: false })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    const user = await auth.createUser({ email: 'old@example.com', password: 'very-strong-password-123', emailVerified: true })
    reset = async () => { await inner.updateUser(user.id, { passwordHash: resetHash }) }
    const realEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      const signin = await app.post('/auth/signin', { email: 'old@example.com', password: 'very-strong-password-123' }, json)
      return { signin, stored: (await inner.getUserById(user.id))!.passwordHash, resetHash }
    }
    finally {
      process.env.NODE_ENV = realEnv ?? 'test'
    }
  }

  test('the reset stays and the old password does not open a session', async () => {
    const { signin, stored, resetHash } = await rehashingSignin()
    expect(signin.status).toBe(401)
    expect(stored).toBe(resetHash)
  })

  for (const [label, makeStore] of [['memoryAuthStore', () => memoryAuthStore() as AuthStore], ['sqliteAuthStore', () => sqliteAuthStore(':memory:') as AuthStore], ...postgresAuthStores()] as const) {
    test(`${label}.updatePasswordHashIf writes only while the hash is the expected one`, async () => {
      const store = makeStore()
      const now = Date.now()
      await store.createUser({ id: 'u1', email: 'a@example.com', emailVerified: true, roles: [], passwordHash: 'old', createdAt: now, updatedAt: now })
      expect(await store.updatePasswordHashIf!('u1', 'stale', 'new')).toBe(false)
      expect((await store.getUserById('u1'))!.passwordHash).toBe('old')
      expect(await store.updatePasswordHashIf!('u1', 'old', 'new')).toBe(true)
      expect((await store.getUserById('u1'))!.passwordHash).toBe('new')
      expect(await store.updatePasswordHashIf!('missing', 'old', 'new')).toBe(false)
      await store.close?.()
    })
  }
})

describe('L7: a TLS proxy with neither site nor trustProxy is warned about once', () => {
  async function signInThroughProxy(options: { site?: string, trustProxy?: boolean }) {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const auth = createAuth({ store: memoryAuthStore(), secret: SECRET, requireEmailVerification: false, rateLimit: false, ...options })
      const app = await testApp({ root: minimalApp(), ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}), plugins: [auth] })
      await auth.createUser({ email: 'a@example.com', password: 'very-strong-password-123', emailVerified: true })
      for (let i = 0; i < 2; i++)
        await app.post('/auth/signin', { email: 'a@example.com', password: 'very-strong-password-123' }, { ...json, 'x-forwarded-proto': 'https' })
      return warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('@prunellejs/auth') && line.includes('x-forwarded-proto'))
    }
    finally {
      warn.mockRestore()
    }
  }

  test('warns once, naming site and trustProxy', async () => {
    const lines = await signInThroughProxy({})
    expect(lines).toHaveLength(1)
    expect(lines[0]).toStartWith('prunelle: ')
    expect(lines[0]).toContain('`site`')
    expect(lines[0]).toContain('`trustProxy`')
  })

  test('stays quiet once either is set', async () => {
    expect(await signInThroughProxy({ trustProxy: true })).toEqual([])
    expect(await signInThroughProxy({ site: 'https://app.example.com' })).toEqual([])
  })
})

describe('L8: a new reset or verification link revokes the older live ones', () => {
  test('the first of two reset links stops working once the second is issued', async () => {
    const auth = createAuth({ store: memoryAuthStore(), secret: SECRET, site: 'http://localhost', rateLimit: false })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    await auth.createUser({ email: 'a@example.com', password: 'very-strong-password-123', emailVerified: true })
    const first = tokenOf((await auth.requestPasswordReset('a@example.com', 'http://localhost'))!)
    const second = tokenOf((await auth.requestPasswordReset('a@example.com', 'http://localhost'))!)
    expect((await app.post('/auth/reset-password', { token: first, password: 'brand-new-password-123' }, json)).status).toBe(400)
    expect((await app.post('/auth/reset-password', { token: second, password: 'brand-new-password-123' }, json)).status).toBe(200)
  })

  test('a link that fails to send leaves the older live ones valid', async () => {
    let failing = false
    const auth = createAuth({ store: memoryAuthStore(), secret: SECRET, site: 'http://localhost', rateLimit: false, sendMail: () => { if (failing) throw new Error('smtp down') } })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    await auth.createUser({ email: 'a@example.com', password: 'very-strong-password-123', emailVerified: true })
    const first = tokenOf((await auth.requestPasswordReset('a@example.com', 'http://localhost'))!)
    failing = true
    await expect(auth.requestPasswordReset('a@example.com', 'http://localhost')).rejects.toThrow()
    expect((await app.post('/auth/reset-password', { token: first, password: 'brand-new-password-123' }, json)).status).toBe(200)
  })

  test('a verification link leaves a magic link alone, and the older verification link dies', async () => {
    const auth = createAuth({ store: memoryAuthStore(), secret: SECRET, site: 'http://localhost', rateLimit: false })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    await auth.createUser({ email: 'a@example.com', password: 'very-strong-password-123', emailVerified: false })
    const magic = tokenOf(await auth.sendMagicLink('a@example.com', 'http://localhost'))
    const first = tokenOf(await auth.sendVerificationEmail('a@example.com', 'http://localhost'))
    const second = tokenOf(await auth.sendVerificationEmail('a@example.com', 'http://localhost'))
    expect((await app.post('/auth/verify-email', { token: first }, json)).status).toBe(400)
    expect((await app.post('/auth/verify-email', { token: second }, json)).status).toBe(200)
    expect((await app.post('/auth/magic-link/verify', { token: magic }, json)).status).toBe(200)
  })

  for (const [label, makeStore] of [['memoryAuthStore', () => memoryAuthStore() as AuthStore], ['sqliteAuthStore', () => sqliteAuthStore(':memory:') as AuthStore], ...postgresAuthStores()] as const) {
    test(`${label}.deleteUserTokens drops one kind of one account's tokens`, async () => {
      const store = makeStore()
      const now = Date.now()
      await store.createUser({ id: 'u1', email: 'a@example.com', emailVerified: true, roles: [], createdAt: now, updatedAt: now })
      await store.createUser({ id: 'u2', email: 'b@example.com', emailVerified: true, roles: [], createdAt: now, updatedAt: now })
      for (const [tokenHash, userId, kind] of [['t1', 'u1', 'reset-password'], ['t2', 'u1', 'reset-password'], ['t3', 'u1', 'verify-email'], ['t4', 'u2', 'reset-password']] as const)
        await store.createToken({ tokenHash, userId, email: `${userId}@example.com`, kind, expiresAt: now + 60_000 })
      await store.deleteUserTokens!('u1', 'reset-password', now + 60_000)
      expect(await store.consumeToken('t1', 'reset-password')).toBeDefined()
      await store.deleteUserTokens!('u1', 'reset-password')
      expect(await store.consumeToken('t1', 'reset-password')).toBeUndefined()
      expect(await store.consumeToken('t2', 'reset-password')).toBeUndefined()
      expect(await store.consumeToken('t3', 'verify-email')).toBeDefined()
      expect(await store.consumeToken('t4', 'reset-password')).toBeDefined()
      await store.close?.()
    })
  }
})

describe('H1 follow-up: an account is verified only once the squatter\'s access is gone', () => {
  async function failingRevoke() {
    const inner = memoryAuthStore()
    const store: AuthStore = { ...inner, deleteUserPasskeys: async () => { throw new Error('store down') } }
    const auth = createAuth({ store, secret: SECRET, site: 'http://localhost', passkeys: true, rateLimit: false, sendMail: () => {} })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    const user = await auth.createUser({ email: 'victim@example.com', password: 'attacker-password-123', emailVerified: false })
    return { inner, auth, app, user }
  }

  test('a magic link whose revoke throws leaves the account unverified', async () => {
    const { inner, auth, app, user } = await failingRevoke()
    const url = await auth.sendMagicLink('victim@example.com', 'http://localhost')
    await app.post('/auth/magic-link/verify', { token: tokenOf(url) }, json)
    expect((await inner.getUserById(user.id))!.emailVerified).toBe(false)
  })

  test('a reset whose revoke throws leaves the account unverified', async () => {
    const { inner, auth, app, user } = await failingRevoke()
    const url = await auth.requestPasswordReset('victim@example.com', 'http://localhost')
    await app.post('/auth/reset-password', { token: tokenOf(url!), password: 'brand-new-password-123' }, json)
    expect((await inner.getUserById(user.id))!.emailVerified).toBe(false)
  })
})

describe('L1: recovery codes and passkeys need the second factor when the account has one', () => {
  async function signedIn(withTotp: boolean) {
    const auth = createAuth({ store: memoryAuthStore(), secret: SECRET, site: 'http://localhost', requireEmailVerification: false, totp: true, passkeys: true, rateLimit: false })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    const user = await auth.createUser({ email: 'alice@example.com', password: 'very-strong-password-123', emailVerified: true })
    await app.post('/auth/signin', { email: 'alice@example.com', password: 'very-strong-password-123' }, json)
    let secret = ''
    if (withTotp) {
      secret = (await auth.setupTotp(user.id)).secret
      await auth.confirmTotp(user.id, generateTotpCode(secret))
    }
    const nextCode = () => generateTotpCode(secret, Date.now() + 30_000)
    const postJson = (path: string, body: Record<string, unknown>) => app.fetch(path, { method: 'POST', headers: { 'accept': 'application/json', 'content-type': 'application/json', 'origin': 'http://localhost' }, body: JSON.stringify(body) })
    return { nextCode, postJson }
  }

  test('regenerating recovery codes asks for a current code', async () => {
    const { nextCode, postJson } = await signedIn(true)
    expect((await postJson('/auth/totp/recovery-codes', {})).status).toBe(400)
    expect((await postJson('/auth/totp/recovery-codes', { code: '000000' })).status).toBe(401)
    const ok = await postJson('/auth/totp/recovery-codes', { code: nextCode() })
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as { recoveryCodes: string[] }).recoveryCodes).toHaveLength(10)
  })

  test('adding a passkey asks for a current code before the registration is read', async () => {
    const { nextCode, postJson } = await signedIn(true)
    const registration = { response: { clientDataJSON: 'e30', attestationObject: 'oA' } }
    const missing = await postJson('/auth/passkeys/register/verify', registration)
    expect([missing.status, ((await missing.json()) as { error: string }).error]).toEqual([400, 'Verification code is required'])
    expect((await postJson('/auth/passkeys/register/verify', { ...registration, code: '000000' })).status).toBe(401)
    // With a good code the step-up passes and the missing challenge is what stops it.
    const passed = await postJson('/auth/passkeys/register/verify', { ...registration, code: nextCode() })
    expect(((await passed.json()) as { error: string }).error).toBe('Missing passkey challenge')
  })

  test('an account with no second factor adds a passkey without a code', async () => {
    const { postJson } = await signedIn(false)
    const res = await postJson('/auth/passkeys/register/verify', { response: { clientDataJSON: 'e30', attestationObject: 'oA' } })
    expect(((await res.json()) as { error: string }).error).toBe('Missing passkey challenge')
  })
})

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

  test('a provider sign-in with a verified email', async () => {
    const mockServer = Bun.serve({ port: 0, fetch: req => new URL(req.url).pathname === '/token' ? Response.json({ access_token: 'tok' }) : new Response('not found', { status: 404 }) })
    try {
      const origin = `http://127.0.0.1:${mockServer.port}`
      const provider = oauthProvider({
        id: 'mock',
        clientId: 'cid',
        clientSecret: 'csec',
        authorizeUrl: `${origin}/auth`,
        tokenUrl: `${origin}/token`,
        scopes: ['email'],
        fetchProfile: async () => ({ id: 'p-1', email: 'victim@example.com', emailVerified: true }),
      })
      const store = memoryAuthStore()
      const auth = createAuth({ store, secret: SECRET, site: 'http://localhost', requireEmailVerification: true, totp: true, passkeys: true, rateLimit: false, providers: [provider], sendMail: () => {} })
      const app = await testApp({ root: minimalApp(), plugins: [auth] })
      expect((await app.post('/auth/signup', { email: 'victim@example.com', password: 'attacker-password-123' }, json)).status).toBe(202)
      const user = (await store.getUserByEmail('victim@example.com'))!
      const setup = await auth.setupTotp(user.id)
      await auth.confirmTotp(user.id, generateTotpCode(setup.secret))
      await store.createPasskey!({ id: 'attacker-cred', userId: user.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: Date.now() })
      const start = await app.fetch('/auth/oauth/mock')
      const state = new URL(start.headers.get('location')!).searchParams.get('state')!
      const cookie = start.headers.getSetCookie().map(h => h.split(';')[0]!).find(pair => pair.startsWith('pru_session_oauth='))!
      const callback = await app.fetch(`/auth/oauth/mock/callback?code=c1&state=${state}`, { headers: { cookie } })
      expect(callback.status).toBe(302)
      expect((await store.getUserById(user.id))!.emailVerified).toBe(true)
      await expectCleared(store, user.id)
    }
    finally {
      mockServer.stop(true)
    }
  })

  test('a password reset', async () => {
    const { store, auth, app, user } = await squat(true)
    const url = await auth.requestPasswordReset('victim@example.com', 'http://localhost')
    const res = await app.post('/auth/reset-password', { token: tokenOf(url!), password: 'brand-new-password-123' }, json)
    expect(res.status).toBe(200)
    await expectCleared(store, user.id)
  })
})
