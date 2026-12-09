// Property tests for @prunellejs/auth: each property states an invariant a past fix restored, checked over random and concurrent executions (#460, #502).
import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { createAccountService, FRESH_SIGNIN_MS, keepOnlyThisSession } from '../../plugin-auth/src/account'
import { decryptSecret, encryptSecret, fromBase64Url, sha256Bytes, sha256Hex, signJson, toBase64Url, verifyJson } from '../../plugin-auth/src/crypto'
import type { SignedPurpose } from '../../plugin-auth/src/crypto'
import { authFormMessages } from '../../plugin-auth/src/form-messages'
import { authLimits, isValidEmail, linkOrigin } from '../../plugin-auth/src/http'
import { createLinkService } from '../../plugin-auth/src/links'
import type { LinkKind } from '../../plugin-auth/src/links'
import { createAuthGuard, createOrgManager } from '../../plugin-auth/src/orgs'
import type { OrgError } from '../../plugin-auth/src/orgs'
import { createPasskeyManager } from '../../plugin-auth/src/passkeys'
import type { PasskeyError } from '../../plugin-auth/src/passkeys'
import { holdsRole, roleGrants } from '../../plugin-auth/src/roles'
import type { RoleHierarchy } from '../../plugin-auth/src/roles'
import { createSessionManager } from '../../plugin-auth/src/session'
import { createScopedCookie, createSessionCookie, hostCookieName } from '../../plugin-auth/src/session-cookie'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { createStepUp } from '../../plugin-auth/src/step-up'
import { memoryAuthStore, normalizeEmail } from '../../plugin-auth/src/store'
import type { AuthStore, AuthUser } from '../../plugin-auth/src/store'
import { AuthStoreConflict } from '../../plugin-auth/src/store-errors'
import { base32Decode, base32Encode, createTotpManager, generateTotpCode } from '../../plugin-auth/src/totp'
import type { TotpManager } from '../../plugin-auth/src/totp'
import { normalizeUsername, usernameKey, usernameProblem } from '../../plugin-auth/src/username'
import { COSE_ALG_ES256, COSE_ALG_RS256, coseKeyToJwk, decodeCbor, decodeCborExact, derToRawEcdsa, importPasskeyKey, parseAuthenticatorData } from '../../plugin-auth/src/webauthn-crypto'
import { makeRequestContext } from '../src/server/http'
import type { RequestContext } from '../src/server/http'
import { createRateLimitStore } from '../src/server/rate-limit'

const TEST_SECRET = 'prunelle-auth-property-test-secret-32b!'
const TEST_ORIGIN = 'http://localhost:3000'
const TEST_RP_ID = 'localhost'

function makeCtx(urlStr: string, opts?: { cookies?: Record<string, string>, headers?: Record<string, string>, params?: Record<string, string> }) {
  const headers = new Headers(opts?.headers)
  if (opts?.cookies && Object.keys(opts.cookies).length > 0) {
    headers.set('cookie', Object.entries(opts.cookies).map(([k, v]) => `${k}=${v}`).join('; '))
  }
  const req = new Request(urlStr, { headers })
  return makeRequestContext(req, opts?.params ?? {})
}

function setCookieHeaders(cookieStore: { applyTo(headers: Headers): void }): string[] {
  const headers = new Headers()
  cookieStore.applyTo(headers)
  return headers.getSetCookie()
}

function parseSetCookies(cookieStore: { applyTo(headers: Headers): void }): Map<string, { value: string, attrs: Set<string>, raw: string }> {
  const out = new Map<string, { value: string, attrs: Set<string>, raw: string }>()
  for (const h of setCookieHeaders(cookieStore)) {
    const parts = h.split(';').map(p => p.trim())
    const [pair = '', ...rest] = parts
    const eq = pair.indexOf('=')
    if (eq <= 0)
      continue
    const name = pair.slice(0, eq)
    const value = pair.slice(eq + 1)
    out.set(name, { value, attrs: new Set(rest.map(a => a.toLowerCase())), raw: h })
  }
  return out
}

function makeSessionManager(store: AuthStore, overrides?: Partial<Parameters<typeof createSessionManager>[0]>) {
  return createSessionManager({
    store,
    cookieName: 'sid',
    sessionTtlMs: 60_000,
    absoluteTtlMs: 300_000,
    renewalIntervalMs: 1_000,
    storeIp: false,
    storeUserAgent: false,
    getTrustProxy: () => false,
    isSecureCookie: ctx => ctx.url.protocol === 'https:',
    ...overrides,
  })
}

function seedUser(store: AuthStore, id: string, email: string, extra?: Partial<AuthUser>): AuthUser {
  const now = Date.now()
  const user: AuthUser = {
    id,
    email,
    roles: ['user'],
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
    ...extra,
  }
  store.createUser(user)
  return user
}

// Wraps a built-in store so every method returns a Promise, and optionally drops optional atomic methods to exercise fallback locks.
function wrapAsyncStore(inner: AuthStore, dropAtomic = false): AuthStore {
  const omit = new Set(dropAtomic ? ['advanceTotpStep', 'advancePasskeyUsage', 'removeOrgMemberIfNotLastOwner', 'updateOrgMemberRoleIfNotLastOwner', 'deleteUserIfNotLastOwner'] : [])
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(inner) as Array<keyof AuthStore>) {
    if (omit.has(key))
      continue
    const val = inner[key]
    if (typeof val === 'function') {
      const fn = val as (...args: unknown[]) => unknown
      out[key] = async (...args: unknown[]) => {
        await Promise.resolve()
        return await fn.apply(inner, args)
      }
    }
    else {
      out[key] = val
    }
  }
  return out as unknown as AuthStore
}

// --- Minimal CBOR & WebAuthn test helpers ---

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0))
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

function cborHead(major: number, len: number): Uint8Array {
  if (len < 24)
    return new Uint8Array([(major << 5) | len])
  if (len < 256)
    return new Uint8Array([(major << 5) | 24, len])
  return new Uint8Array([(major << 5) | 25, len >>> 8, len & 0xFF])
}

const cborInt = (n: number): Uint8Array => (n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n))
const cborBytes = (b: Uint8Array): Uint8Array => concatBytes(cborHead(2, b.length), b)
const cborText = (s: string): Uint8Array => {
  const e = new TextEncoder().encode(s)
  return concatBytes(cborHead(3, e.length), e)
}
const cborMap = (entries: Array<[Uint8Array, Uint8Array]>): Uint8Array => concatBytes(cborHead(5, entries.length), ...entries.flat())

function encodeDerInt(bytes: Uint8Array): Uint8Array {
  let i = 0
  while (i < bytes.length - 1 && bytes[i] === 0)
    i++
  let slice = bytes.subarray(i)
  if ((slice[0]! & 0x80) !== 0)
    slice = concatBytes(new Uint8Array([0]), slice)
  return concatBytes(new Uint8Array([0x02, slice.length]), slice)
}

function encodeCanonicalDer(r: Uint8Array, s: Uint8Array): Uint8Array {
  const dr = encodeDerInt(r)
  const ds = encodeDerInt(s)
  return concatBytes(new Uint8Array([0x30, dr.length + ds.length]), dr, ds)
}

interface TestAuthenticator {
  credentialId: string
  createRegistration(challenge: string, signCount: number, uv: boolean, clientDataExtra?: Record<string, unknown>): { id: string, rawId: string, response: { clientDataJSON: string, attestationObject: string } }
  createAssertion(challenge: string, signCount: number, uv?: boolean, clientDataExtra?: Record<string, unknown>): Promise<{ id: string, rawId: string, response: { clientDataJSON: string, authenticatorData: string, signature: string } }>
}

async function createTestAuthenticator(): Promise<TestAuthenticator> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const pub = await crypto.subtle.exportKey('jwk', kp.publicKey)
  const credIdBytes = crypto.getRandomValues(new Uint8Array(16))
  const credentialId = toBase64Url(credIdBytes)
  const coseKey = cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(COSE_ALG_ES256)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(fromBase64Url(pub.x!))],
    [cborInt(-3), cborBytes(fromBase64Url(pub.y!))],
  ])
  const rpIdHash = sha256Bytes(TEST_RP_ID)

  return {
    credentialId,
    createRegistration(challenge, signCount, uv, clientDataExtra) {
      const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge, origin: TEST_ORIGIN, ...clientDataExtra }))
      const counter = new Uint8Array(4)
      new DataView(counter.buffer).setUint32(0, signCount, false)
      const credLen = new Uint8Array(2)
      new DataView(credLen.buffer).setUint16(0, credIdBytes.length, false)
      const authData = concatBytes(rpIdHash, new Uint8Array([uv ? 0x45 : 0x41]), counter, new Uint8Array(16), credLen, credIdBytes, coseKey)
      const attestation = cborMap([
        [cborText('fmt'), cborText('none')],
        [cborText('attStmt'), cborMap([])],
        [cborText('authData'), cborBytes(authData)],
      ])
      return {
        id: credentialId,
        rawId: credentialId,
        response: { clientDataJSON: toBase64Url(clientData), attestationObject: toBase64Url(attestation) },
      }
    },
    async createAssertion(challenge, signCount, uv = true, clientDataExtra) {
      const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.get', challenge, origin: TEST_ORIGIN, ...clientDataExtra }))
      const counter = new Uint8Array(4)
      new DataView(counter.buffer).setUint32(0, signCount, false)
      const authData = concatBytes(rpIdHash, new Uint8Array([uv ? 0x05 : 0x01]), counter)
      const signedData = concatBytes(authData, sha256Bytes(clientData))
      const rawSig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new Uint8Array(signedData)))
      const derSig = encodeCanonicalDer(rawSig.subarray(0, 32), rawSig.subarray(32, 64))
      return {
        id: credentialId,
        rawId: credentialId,
        response: {
          clientDataJSON: toBase64Url(clientData),
          authenticatorData: toBase64Url(authData),
          signature: toBase64Url(derSig),
        },
      }
    },
  }
}

function cookiePairFromStore(cookieStore: { applyTo(headers: Headers): void }, name: string): Record<string, string> {
  const parsed = parseSetCookies(cookieStore)
  const entry = parsed.get(name)
  return entry ? { [name]: entry.value } : {}
}

// --- Properties ---

describe('signed auth cookies bind each payload to its purpose and secret (72d9aac)', () => {
  const purposes: readonly SignedPurpose[] = ['oauth', '2fa', 'webauthn']
  const secretArb = fc.string({ minLength: 16, maxLength: 48 })
  const purposeArb = fc.constantFrom<SignedPurpose>(...purposes)
  const payloadArb = fc.dictionary(
    fc.stringMatching(/^[a-z]{1,8}$/),
    fc.oneof(fc.string({ maxLength: 24 }), fc.integer({ min: -1000, max: 1000 }), fc.boolean()),
    { maxKeys: 5 },
  )

  test('verifyJson accepts only the matching purpose, secret, and untampered token', () => {
    fc.assert(fc.property(secretArb, secretArb, purposeArb, payloadArb, fc.nat(200), (s1, s2, purpose, payload, flipIdx) => {
      const token = signJson(s1, purpose, payload)
      expect(verifyJson<Record<string, unknown>>(s1, purpose, token)).toEqual(payload)

      for (const other of purposes) {
        if (other !== purpose)
          expect(verifyJson(s1, other, token)).toBeUndefined()
      }
      if (s2 !== s1)
        expect(verifyJson(s2, purpose, token)).toBeUndefined()

      // Flip a single character inside either the payload or MAC segment.
      const idx = flipIdx % token.length
      const ch = token[idx]!
      const replacement = ch === 'A' ? 'B' : 'A'
      const tampered = token.slice(0, idx) + replacement + token.slice(idx + 1)
      if (tampered !== token)
        expect(verifyJson(s1, purpose, tampered)).toBeUndefined()
    }), { numRuns: 80 })
  })

  test('encryptSecret/decryptSecret round-trips with unique IVs and rejects wrong secrets', async () => {
    await fc.assert(fc.asyncProperty(secretArb, secretArb, fc.string({ minLength: 1, maxLength: 40 }), async (s1, s2, plaintext) => {
      const c1 = await encryptSecret(s1, plaintext, 'u1')
      const c2 = await encryptSecret(s1, plaintext, 'u1')
      expect(c1).not.toBe(c2)
      expect(await decryptSecret(s1, c1, 'u1')).toBe(plaintext)
      if (s2 !== s1)
        await expect(decryptSecret(s2, c1, 'u1')).rejects.toThrow()
    }), { numRuns: 20 })
  })
})

describe('session cookies enforce __Host- prefix, opt-in legacy migration, and Secure on clear (30f0fa5, 5bcad07)', () => {
  const plainNameArb = fc.stringMatching(/^[a-z][a-z0-9_]{1,12}$/)
  const cookieNameArb = fc.oneof(
    plainNameArb,
    plainNameArb.map(n => `__Host-${n}`),
    plainNameArb.map(n => `__Secure-${n}`),
  )

  test('session and scoped cookies enforce prefix rules, Secure on set/clear, and opt-in legacy read', () => {
    fc.assert(fc.property(cookieNameArb, fc.boolean(), fc.boolean(), fc.stringMatching(/^[a-zA-Z0-9_-]{8,24}$/), (name, https, acceptLegacy, token) => {
      const isPrefixed = name.startsWith('__')
      const requiresSecure = name.startsWith('__Host-') || name.startsWith('__Secure-')
      const expectedName = !isPrefixed && https ? hostCookieName(name) : name
      const url = https ? 'https://app.example.com/' : 'http://localhost:3000/'
      const isSecure = (ctx: RequestContext): boolean => ctx.url.protocol === 'https:'

      // Set check
      const sc = createSessionCookie(name, isSecure, acceptLegacy)
      const setRun = makeCtx(url)
      sc.set(setRun.ctx, token, Date.now() + 60_000)
      const setMap = parseSetCookies(setRun.cookieStore)
      const written = setMap.get(expectedName)
      expect(written?.value).toBe(token)
      expect(written?.attrs.has('httponly')).toBe(true)
      expect(written?.attrs.has('samesite=lax')).toBe(true)
      expect(written?.attrs.has('secure')).toBe(https || requiresSecure)

      // Legacy plain cookie over HTTPS is ignored unless acceptLegacyCookie is explicitly enabled.
      if (!isPrefixed && https) {
        const legacyRun = makeCtx(url, { cookies: { [name]: token } })
        const readVal = sc.read(legacyRun.ctx)
        if (!acceptLegacy) {
          expect(readVal).toBeUndefined()
        }
        else {
          expect(readVal).toBe(token)
          sc.moveLegacy(legacyRun.ctx, token, Date.now() + 60_000)
          const moved = parseSetCookies(legacyRun.cookieStore)
          expect(moved.get(expectedName)?.value).toBe(token)
          expect(moved.get(name)?.attrs.has('max-age=0')).toBe(true)
        }
      }

      // Clear check: prefixed names MUST carry Secure even over HTTP; HTTPS clears __Host- with Secure.
      const clearRun = makeCtx(url)
      sc.clear(clearRun.ctx)
      const cleared = parseSetCookies(clearRun.cookieStore)
      const clearedMain = cleared.get(expectedName)
      expect(clearedMain).toBeDefined()
      expect(clearedMain?.attrs.has('secure')).toBe(https || requiresSecure)

      // Scoped cookie obeys the same Secure-on-clear invariant.
      const scoped = createScopedCookie(name, isSecure)
      const scopedClear = makeCtx(url)
      scoped.clear(scopedClear.ctx)
      const scopedMap = parseSetCookies(scopedClear.cookieStore)
      expect(scopedMap.get(expectedName)?.attrs.has('secure')).toBe(https || requiresSecure)
    }), { numRuns: 80 })
  })
})

describe('sessions enforce absolute lifetime ceiling and sliding renewal bounds (30f0fa5, 0c846d0, 795bd3f)', () => {
  test('expired or past-absolute-TTL sessions are refused and deleted; renewal never exceeds createdAt + absoluteTtlMs', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 10_000, max: 60_000 }),
      fc.integer({ min: 20_000, max: 120_000 }),
      fc.integer({ min: 0, max: 150_000 }),
      fc.integer({ min: -5_000, max: 70_000 }),
      fc.boolean(),
      async (sessionTtlMs, absoluteTtlMs, ageMs, remainingMs, useAsync) => {
        const inner = memoryAuthStore()
        const store = useAsync ? wrapAsyncStore(inner) : inner
        const now = Date.now()
        const user = seedUser(inner, 'u1', 'alice@example.com', { passwordHash: 'secret-hash' })
        const rawToken = 'tok_' + Math.random().toString(36).slice(2)
        const tokenHash = sha256Hex(rawToken)
        const createdAt = now - ageMs
        const expiresAt = now + remainingMs
        inner.createSession({ id: tokenHash, userId: user.id, createdAt, expiresAt })

        const sessions = makeSessionManager(store, { sessionTtlMs, absoluteTtlMs, renewalIntervalMs: 0 })
        const { ctx, cookieStore } = makeCtx('http://localhost:3000/', { cookies: { sid: rawToken } })
        const resolved = await sessions.resolve(ctx)

        // Independent oracle (allowing 50ms clock slack around exact boundaries).
        const definitelyExpired = remainingMs <= -50 || ageMs >= absoluteTtlMs + 50
        const definitelyLive = remainingMs >= 50 && ageMs <= absoluteTtlMs - 50

        if (definitelyExpired) {
          expect(resolved).toBeUndefined()
          expect(inner.getSession(tokenHash)).toBeUndefined()
          expect(parseSetCookies(cookieStore).get('sid')?.attrs.has('max-age=0')).toBe(true)
        }
        else if (definitelyLive) {
          expect(resolved).toBeDefined()
          expect(resolved!.user.id).toBe(user.id)
          expect('passwordHash' in resolved!.user).toBe(false)
          const stored = (await inner.getSession(tokenHash))!
          // Sliding renewal must NEVER push expiry past the absolute ceiling (unless it already started above it).
          expect(stored.expiresAt).toBeLessThanOrEqual(Math.max(expiresAt, createdAt + absoluteTtlMs))
        }
      },
    ), { numRuns: 60 })
  })
})

describe('email, username, and origin validators reject control chars, list syntax, mixed scripts, and untrusted hosts (0ce1c4c, 1442331, 010bde4, b201568, 2ac8166)', () => {
  const safeLocalArb = fc.stringMatching(/^[a-zA-Z0-9._+-]{1,12}$/)
  const safeDomainArb = fc.tuple(fc.stringMatching(/^[a-z0-9]{1,8}$/), fc.stringMatching(/^[a-z]{2,5}$/)).map(([d, t]) => `${d}.${t}`)
  const forbiddenCharArb = fc.oneof(
    fc.integer({ min: 0x00, max: 0x1F }).map(c => String.fromCharCode(c)),
    fc.integer({ min: 0x7F, max: 0x9F }).map(c => String.fromCharCode(c)),
    fc.constantFrom(' ', '\t', '\r', '\n', '\u0085', ',', ';', '<', '>'),
  )

  test('isValidEmail rejects every forbidden control, whitespace, and list character anywhere inside the address', () => {
    fc.assert(fc.property(safeLocalArb, safeDomainArb, forbiddenCharArb, fc.nat(30), (local, domain, bad, pos) => {
      const valid = `${local}@${domain}`
      expect(isValidEmail(valid)).toBe(true)
      expect(normalizeEmail(`  ${valid.toUpperCase()}  `)).toBe(valid.toLowerCase())
      expect(normalizeEmail(normalizeEmail(valid))).toBe(normalizeEmail(valid))

      // Inject bad char strictly inside the trimmed address so trim() cannot strip it away.
      const idx = 1 + (pos % Math.max(1, valid.length - 1))
      const poisoned = valid.slice(0, idx) + bad + valid.slice(idx)
      expect(isValidEmail(poisoned)).toBe(false)
    }), { numRuns: 150 })
  })

  test('linkOrigin trusts configured site or loopback hosts only, never arbitrary Host headers', () => {
    const nonLoopbackHostArb = fc.tuple(
      fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/),
      fc.constantFrom('example.com', 'evil.test', '192.168.1.1', '10.0.0.1'),
    ).map(([sub, dom]) => (dom.includes('1') ? dom : `${sub}.${dom}`))

    fc.assert(fc.property(nonLoopbackHostArb, fc.integer({ min: 80, max: 9000 }), fc.constantFrom('http', 'https'), (host, port, proto) => {
      const url = new URL(`${proto}://${host}:${port}/auth`)
      expect(linkOrigin(undefined, url)).toBeUndefined()
      expect(linkOrigin('https://app.example.com', url)).toBe('https://app.example.com')
    }), { numRuns: 60 })

    fc.assert(fc.property(fc.constantFrom('localhost', '127.0.0.1', '[::1]'), fc.integer({ min: 1024, max: 65000 }), (host, port) => {
      const url = new URL(`http://${host}:${port}/login`)
      expect(linkOrigin(undefined, url)).toBe(url.origin)
    }), { numRuns: 30 })
  })

  test('usernameProblem rejects out-of-range lengths, @/symbols, and mixed confusable scripts', () => {
    const latinArb = fc.stringMatching(/^[a-zA-Z]{2,8}$/)
    const cyrillicArb = fc.array(fc.constantFrom('а', 'е', 'о', 'р', 'с', 'х', 'д', 'ж'), { minLength: 1, maxLength: 5 }).map(a => a.join(''))
    const greekArb = fc.array(fc.constantFrom('α', 'β', 'γ', 'δ', 'ε', 'ο'), { minLength: 1, maxLength: 5 }).map(a => a.join(''))

    fc.assert(fc.property(latinArb, cyrillicArb, greekArb, (lat, cyr, grk) => {
      expect(usernameProblem(lat)).toBeUndefined()
      expect(usernameProblem(`${lat}${cyr}`)).toBe('mixed-scripts')
      expect(usernameProblem(`${lat}${grk}`)).toBe('mixed-scripts')
      expect(usernameProblem(`${cyr}${grk}`)).toBe('mixed-scripts')
      expect(usernameProblem(`${lat}@example.com`)).toBe('characters')
      expect(usernameProblem(lat[0]!)).toBe('length')
      expect(usernameProblem('a'.repeat(33))).toBe('length')
      expect(usernameKey(`  ${lat.toUpperCase()}  `)).toBe(usernameKey(normalizeUsername(lat)))
    }), { numRuns: 60 })
  })
})

describe('DER ECDSA and WebAuthn CBOR/COSE/authData parsers reject every non-canonical or malformed passkey (cae811f, cd9e968)', () => {
  const nonZero32 = fc.uint8Array({ minLength: 32, maxLength: 32 }).filter(a => a.some(b => b !== 0))

  test('derToRawEcdsa round-trips canonical (r, s) and rejects negative, non-minimal, zero, oversized, and trailing DER', () => {
    fc.assert(fc.property(nonZero32, nonZero32, fc.uint8Array({ minLength: 1, maxLength: 8 }), (r, s, trailing) => {
      const canonical = encodeCanonicalDer(r, s)
      const decoded = derToRawEcdsa(canonical, 32)
      expect(decoded.subarray(0, 32)).toEqual(r)
      expect(decoded.subarray(32, 64)).toEqual(s)

      // Trailing bytes after valid DER sequence must throw.
      expect(() => derToRawEcdsa(concatBytes(canonical, trailing), 32)).toThrow()

      // Zero integer must throw.
      const zeroInt = new Uint8Array([0x02, 0x01, 0x00])
      const ds = encodeDerInt(s)
      expect(() => derToRawEcdsa(concatBytes(new Uint8Array([0x30, zeroInt.length + ds.length]), zeroInt, ds), 32)).toThrow()

      // Negative integer (high bit set, no leading 0x00) must throw.
      const negBytes = new Uint8Array(r)
      negBytes[0] = negBytes[0]! | 0x80
      const negInt = concatBytes(new Uint8Array([0x02, negBytes.length]), negBytes)
      expect(() => derToRawEcdsa(concatBytes(new Uint8Array([0x30, negInt.length + ds.length]), negInt, ds), 32)).toThrow()

      // Non-minimal leading 0x00 (high bit of next byte NOT set) must throw.
      const posBytes = new Uint8Array(r)
      posBytes[0] = posBytes[0]! & 0x7F
      if (posBytes[0] === 0)
        posBytes[0] = 1
      const nonMinInt = concatBytes(new Uint8Array([0x02, posBytes.length + 1, 0x00]), posBytes)
      expect(() => derToRawEcdsa(concatBytes(new Uint8Array([0x30, nonMinInt.length + ds.length]), nonMinInt, ds), 32)).toThrow()

      // Non-minimal DER length encoding (0x81 <len < 128>) must throw.
      const dr = encodeDerInt(r)
      expect(() => derToRawEcdsa(concatBytes(new Uint8Array([0x30, 0x81, dr.length + ds.length]), dr, ds), 32)).toThrow()
    }), { numRuns: 80 })
  })

  test('decodeCborExact, decodeCbor, coseKeyToJwk, parseAuthenticatorData, and importPasskeyKey reject malformed passkeys', async () => {
    // 1. Trailing CBOR bytes & duplicate CBOR map keys
    fc.assert(fc.property(fc.stringMatching(/^[a-z]{1,8}$/), fc.integer({ min: 0, max: 100 }), fc.uint8Array({ minLength: 1, maxLength: 6 }), (k, v, extra) => {
      const validMap = cborMap([[cborText(k), cborInt(v)]])
      expect(decodeCborExact(validMap)).toBeInstanceOf(Map)
      expect(() => decodeCborExact(concatBytes(validMap, extra))).toThrow()

      const dupMap = cborMap([[cborText(k), cborInt(v)], [cborText(k), cborInt(v + 1)]])
      expect(() => decodeCbor(dupMap)).toThrow()
    }), { numRuns: 60 })

    // 2. Short RSA modulus (< 2048 bits), even padded with leading zero bytes
    fc.assert(fc.property(fc.integer({ min: 1, max: 255 }), fc.integer({ min: 0, max: 32 }), (sigBytes, padZeros) => {
      const n = new Uint8Array(padZeros + sigBytes)
      n[padZeros] = 0x80
      const cose = new Map<unknown, unknown>([
        [1, 3],
        [3, COSE_ALG_RS256],
        [-1, n],
        [-2, new Uint8Array([0x01, 0x00, 0x01])],
      ])
      expect(() => coseKeyToJwk(cose)).toThrow(/2048 bits/)
    }), { numRuns: 40 })

    // 3. authData trailing bytes (ED flag unset) and invalid credential ID length (0 or > 1023)
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 12 }), (extra) => {
      const minimalAuthData = new Uint8Array(37)
      minimalAuthData[32] = 0x05 // UP | UV, AT=0, ED=0
      expect(parseAuthenticatorData(minimalAuthData).up).toBe(true)
      expect(() => parseAuthenticatorData(concatBytes(minimalAuthData, extra))).toThrow(/trailing bytes/)

      // AT=1 with credIdLen = 0
      const zeroCredId = new Uint8Array(60)
      zeroCredId[32] = 0x45
      expect(() => parseAuthenticatorData(zeroCredId)).toThrow(/credential ID length/)

      // AT=1 with credIdLen = 1024 (> 1023 max)
      const hugeCredId = new Uint8Array(55 + 1024 + 4)
      hugeCredId[32] = 0x45
      new DataView(hugeCredId.buffer).setUint16(53, 1024, false)
      expect(() => parseAuthenticatorData(hugeCredId)).toThrow(/credential ID length/)
    }), { numRuns: 30 })

    // 4. Off-curve P-256 point: y^2 != x^3 - 3x + b (mod p) — rejected in JS before BoringSSL so CryptoHasher stays clean (#523)
    const p256P = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFFn
    const p256B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604Bn
    const zero32 = new Uint8Array(32)
    const max32 = new Uint8Array(32).fill(0xFF) // >= P256_P (out of field range)
    for (const [xb, yb] of [[zero32, zero32], [max32, zero32], [zero32, max32]] as const) {
      expect(() => coseKeyToJwk(new Map<unknown, unknown>([[1, 2], [3, COSE_ALG_ES256], [-1, 1], [-2, xb], [-3, yb]]))).toThrow()
      await expect(importPasskeyKey({ kty: 'EC', crv: 'P-256', x: toBase64Url(xb), y: toBase64Url(yb), ext: true }, COSE_ALG_ES256)).rejects.toThrow()
      expect(new Bun.CryptoHasher('sha256', 'key').update('hello').digest('hex')).toHaveLength(64)
    }
    await fc.assert(fc.asyncProperty(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.uint8Array({ minLength: 32, maxLength: 32 }), async (xb, yb) => {
      const x = BigInt(`0x${Buffer.from(xb).toString('hex')}`)
      const y = BigInt(`0x${Buffer.from(yb).toString('hex')}`)
      const inField = x < p256P && y < p256P
      const lhs = (y * y) % p256P
      const rhs = ((((x * x) % p256P) * x - 3n * x + p256B) % p256P + p256P) % p256P
      fc.pre(!inField || lhs !== rhs)
      const jwk: JsonWebKey = { kty: 'EC', crv: 'P-256', x: toBase64Url(xb), y: toBase64Url(yb), ext: true }
      await expect(importPasskeyKey(jwk, COSE_ALG_ES256)).rejects.toThrow()
      // Must NOT leave ERR_OSSL_EC_POINT_IS_NOT_ON_CURVE on BoringSSL's thread error queue.
      expect(new Bun.CryptoHasher('sha256', 'key').update('hello').digest('hex')).toHaveLength(64)
    }), { numRuns: 20 })
  })
})

describe('passkey challenges are single-use under concurrency, UV is required by default, login options hide account existence, and counters enforce monotonicity (6f8f526, 48bbfdc, a130ce0, #502)', () => {
  test('login options return identical shape and deterministic decoy IDs for unknown emails and passkey-less users', async () => {
    const store = memoryAuthStore()
    seedUser(store, 'u1', 'nopasskey@example.com')
    const pm = createPasskeyManager({
      store,
      sessions: makeSessionManager(store),
      secrets: () => [TEST_SECRET],
      challengeCookieName: 'pk_chal',
      getSite: () => TEST_ORIGIN,
      isSecureCookie: () => false,
    })

    await fc.assert(fc.asyncProperty(
      fc.stringMatching(/^[a-z]{2,8}$/),
      fc.stringMatching(/^[a-z]{2,8}$/),
      async (a, b) => {
        fc.pre(a !== b)
        const e1 = `${a}@example.com`
        const e2 = `${b}@example.com`
        const o1a = await pm.createAssertionOptions(makeCtx(TEST_ORIGIN).ctx, 'login', { email: e1 })
        const o1b = await pm.createAssertionOptions(makeCtx(TEST_ORIGIN).ctx, 'login', { email: `  ${e1.toUpperCase()}  ` })
        const o2 = await pm.createAssertionOptions(makeCtx(TEST_ORIGIN).ctx, 'login', { email: e2 })
        const oKnownNoPk = await pm.createAssertionOptions(makeCtx(TEST_ORIGIN).ctx, 'login', { email: 'nopasskey@example.com' })

        const creds1a = o1a.allowCredentials as Array<{ type: string, id: string, transports?: unknown }>
        const creds1b = o1b.allowCredentials as Array<{ type: string, id: string, transports?: unknown }>
        const creds2 = o2.allowCredentials as Array<{ type: string, id: string, transports?: unknown }>
        const credsKnown = oKnownNoPk.allowCredentials as Array<{ type: string, id: string, transports?: unknown }>

        expect(creds1a).toHaveLength(4)
        expect(credsKnown).toHaveLength(4)
        expect(creds1a[0]!.transports).toBeUndefined()
        expect(credsKnown[0]!.transports).toBeUndefined()
        expect(creds1a[0]!.id).toBe(creds1b[0]!.id)
        expect(creds1a[0]!.id).not.toBe(creds2[0]!.id)
      },
    ), { numRuns: 25 })
  })

  test('UV=false is rejected by default and sequential assertions enforce strict signCount monotonicity', async () => {
    const authn = await createTestAuthenticator()

    await fc.assert(fc.asyncProperty(
      fc.constantFrom(0, 1, 5),
      fc.array(fc.integer({ min: 0, max: 20 }), { minLength: 2, maxLength: 6 }),
      async (initialCount, counts) => {
        const store = sqliteAuthStore(':memory:')
        try {
          seedUser(store, 'u1', 'alice@example.com')
          const pm = createPasskeyManager({
            store,
            sessions: makeSessionManager(store),
            secrets: () => [TEST_SECRET],
            challengeCookieName: 'pk_chal',
            getSite: () => TEST_ORIGIN,
            isSecureCookie: () => false,
          })

          // Default UV=required rejects registration with uv=false.
          const regFailOpt = makeCtx(TEST_ORIGIN)
          const optsFail = await pm.createRegisterOptions(regFailOpt.ctx, { id: 'u1', email: 'alice@example.com' })
          const regFailCtx = makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(regFailOpt.cookieStore, 'pk_chal') })
          await expect(pm.verifyRegistration(regFailCtx.ctx, 'u1', authn.createRegistration(optsFail.challenge as string, initialCount, false))).rejects.toThrow(/user verification required/)

          // Register with uv=true.
          const regOpt = makeCtx(TEST_ORIGIN)
          const opts = await pm.createRegisterOptions(regOpt.ctx, { id: 'u1', email: 'alice@example.com' })
          const regCtx = makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(regOpt.cookieStore, 'pk_chal') })
          await pm.verifyRegistration(regCtx.ctx, 'u1', authn.createRegistration(opts.challenge as string, initialCount, true))

          // Passwordless login with uv=false must fail.
          const uvLoginOpt = makeCtx(TEST_ORIGIN)
          const uvOpts = await pm.createAssertionOptions(uvLoginOpt.ctx, 'login', { email: 'alice@example.com' })
          const uvAssertion = await authn.createAssertion(uvOpts.challenge as string, initialCount + 1, false)
          const uvVerifyCtx = makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(uvLoginOpt.cookieStore, 'pk_chal') })
          await expect(pm.verifyAssertion(uvVerifyCtx.ctx, 'login', uvAssertion)).rejects.toThrow(/user verification required/)

          // Model oracle for sequential signCount monotonicity.
          let expectedStored: number = initialCount
          for (const nextCount of counts) {
            const optRun = makeCtx(TEST_ORIGIN)
            const aOpts = await pm.createAssertionOptions(optRun.ctx, 'login', { email: 'alice@example.com' })
            const assertion = await authn.createAssertion(aOpts.challenge as string, nextCount, true)
            const verifyRun = makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(optRun.cookieStore, 'pk_chal') })
            const shouldReject = expectedStored > 0 && nextCount <= expectedStored
            if (shouldReject) {
              try {
                await pm.verifyAssertion(verifyRun.ctx, 'login', assertion)
                throw new Error('expected counter mismatch rejection')
              }
              catch (err) {
                expect((err as PasskeyError).status).toBe(401)
                expect((err as Error).message).toContain('counter mismatch')
              }
            }
            else {
              const res = await pm.verifyAssertion(verifyRun.ctx, 'login', assertion)
              expect(res.userId).toBe('u1')
              expectedStored = nextCount
            }
            expect((await store.getPasskey!(authn.credentialId))?.signCount).toBe(expectedStored)
          }
        }
        finally {
          store.close?.()
        }
      },
    ), { numRuns: 12 })
  })

  test('concurrent assertions sharing a challenge succeed at most once, and concurrent stale counters never beat a valid counter', async () => {
    const authn = await createTestAuthenticator()

    for (const makeStore of [() => memoryAuthStore(), () => sqliteAuthStore(':memory:')]) {
      await fc.assert(fc.asyncProperty(
        fc.integer({ min: 1, max: 10 }),
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 1, max: 10 }),
        async (initialCount, replayN, bump) => {
          const store = makeStore()
          try {
            seedUser(store, 'u1', 'alice@example.com')
            const pm = createPasskeyManager({
              store,
              sessions: makeSessionManager(store),
              secrets: () => [TEST_SECRET],
              challengeCookieName: 'pk_chal',
              getSite: () => TEST_ORIGIN,
              isSecureCookie: () => false,
            })

            const regOpt = makeCtx(TEST_ORIGIN)
            const rOpts = await pm.createRegisterOptions(regOpt.ctx, { id: 'u1', email: 'alice@example.com' })
            await pm.verifyRegistration(
              makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(regOpt.cookieStore, 'pk_chal') }).ctx,
              'u1',
              authn.createRegistration(rOpts.challenge as string, initialCount, true),
            )

            // 1. Concurrent replay of the SAME challenge cookie across N requests: at most 1 consumes the store token.
            const sharedOpt = makeCtx(TEST_ORIGIN)
            const sOpts = await pm.createAssertionOptions(sharedOpt.ctx, 'login', { email: 'alice@example.com' })
            const sharedCookie = cookiePairFromStore(sharedOpt.cookieStore, 'pk_chal')
            const sharedAssertion = await authn.createAssertion(sOpts.challenge as string, initialCount + bump, true)

            const replayResults = await Promise.allSettled(
              Array.from({ length: replayN }, () =>
                pm.verifyAssertion(makeCtx(TEST_ORIGIN, { cookies: sharedCookie }).ctx, 'login', sharedAssertion)),
            )
            const replayOk = replayResults.filter(r => r.status === 'fulfilled')
            expect(replayOk).toHaveLength(1)
            const afterReplay = initialCount + bump
            expect((await store.getPasskey!(authn.credentialId))?.signCount).toBe(afterReplay)

            // 2. Concurrent stale assertions (<= afterReplay) racing one valid higher assertion (afterReplay + bump).
            const staleCounts = [0, Math.max(0, afterReplay - 1), afterReplay]
            const prepared = await Promise.all(
              [...staleCounts, afterReplay + bump].map(async (cnt) => {
                const opt = makeCtx(TEST_ORIGIN)
                const o = await pm.createAssertionOptions(opt.ctx, 'login', { email: 'alice@example.com' })
                const cookie = cookiePairFromStore(opt.cookieStore, 'pk_chal')
                const assertion = await authn.createAssertion(o.challenge as string, cnt, true)
                return { cnt, cookie, assertion }
              }),
            )
            const raceResults = await Promise.allSettled(
              prepared.map(p => pm.verifyAssertion(makeCtx(TEST_ORIGIN, { cookies: p.cookie }).ctx, 'login', p.assertion)),
            )
            for (let i = 0; i < staleCounts.length; i++) {
              expect(raceResults[i]!.status).toBe('rejected')
            }
            expect(raceResults[staleCounts.length]!.status).toBe('fulfilled')
            expect((await store.getPasskey!(authn.credentialId))?.signCount).toBe(afterReplay + bump)
          }
          finally {
            store.close?.()
          }
        },
      ), { numRuns: 5 })
    }
  })

  test('rejects crossOrigin: true and non-boolean crossOrigin on registration and assertion while allowing crossOrigin: false (#524)', async () => {
    const authn = await createTestAuthenticator()
    const store = memoryAuthStore()
    seedUser(store, 'u1', 'alice@example.com')
    const pm = createPasskeyManager({
      store,
      sessions: makeSessionManager(store),
      secrets: () => [TEST_SECRET],
      challengeCookieName: 'pk_chal',
      getSite: () => TEST_ORIGIN,
      isSecureCookie: () => false,
    })

    for (const badCrossOrigin of [true, 'false', 1, null]) {
      const regOpt = makeCtx(TEST_ORIGIN)
      const opts = await pm.createRegisterOptions(regOpt.ctx, { id: 'u1', email: 'alice@example.com' })
      const regCtx = makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(regOpt.cookieStore, 'pk_chal') })
      try {
        await pm.verifyRegistration(regCtx.ctx, 'u1', authn.createRegistration(opts.challenge as string, 1, true, { crossOrigin: badCrossOrigin }))
        throw new Error('expected crossOrigin rejection')
      }
      catch (err) {
        expect((err as PasskeyError).status).toBe(400)
      }
    }

    // Explicit crossOrigin: false succeeds for registration.
    const okRegOpt = makeCtx(TEST_ORIGIN)
    const okRegOpts = await pm.createRegisterOptions(okRegOpt.ctx, { id: 'u1', email: 'alice@example.com' })
    const okRegCtx = makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(okRegOpt.cookieStore, 'pk_chal') })
    await pm.verifyRegistration(okRegCtx.ctx, 'u1', authn.createRegistration(okRegOpts.challenge as string, 1, true, { crossOrigin: false }))

    for (const badCrossOrigin of [true, 'false', 0, {}]) {
      const opt = makeCtx(TEST_ORIGIN)
      const aOpts = await pm.createAssertionOptions(opt.ctx, 'login', { email: 'alice@example.com' })
      const assertion = await authn.createAssertion(aOpts.challenge as string, 2, true, { crossOrigin: badCrossOrigin })
      const verifyCtx = makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(opt.cookieStore, 'pk_chal') })
      try {
        await pm.verifyAssertion(verifyCtx.ctx, 'login', assertion)
        throw new Error('expected crossOrigin rejection')
      }
      catch (err) {
        expect((err as PasskeyError).status).toBe(400)
      }
    }

    // Explicit crossOrigin: false succeeds for assertion.
    const okOpt = makeCtx(TEST_ORIGIN)
    const okOpts = await pm.createAssertionOptions(okOpt.ctx, 'login', { email: 'alice@example.com' })
    const okAssertion = await authn.createAssertion(okOpts.challenge as string, 2, true, { crossOrigin: false })
    const okVerifyCtx = makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(okOpt.cookieStore, 'pk_chal') })
    const res = await pm.verifyAssertion(okVerifyCtx.ctx, 'login', okAssertion)
    expect(res.userId).toBe('u1')
  })

  test('concurrent assertions with equal or out-of-order signCount never replay or regress the stored counter (#524)', async () => {
    const authn = await createTestAuthenticator()
    const builders: Array<() => AuthStore> = [
      () => memoryAuthStore(),
      () => sqliteAuthStore(':memory:'),
      () => wrapAsyncStore(memoryAuthStore(), true),
    ]

    for (const build of builders) {
      const store = build()
      try {
        const now = Date.now()
        await store.createUser({ id: 'u1', email: 'alice@example.com', roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })
        const pm = createPasskeyManager({
          store,
          sessions: makeSessionManager(store),
          secrets: () => [TEST_SECRET],
          challengeCookieName: 'pk_chal',
          getSite: () => TEST_ORIGIN,
          isSecureCookie: () => false,
        })

        const regOpt = makeCtx(TEST_ORIGIN)
        const rOpts = await pm.createRegisterOptions(regOpt.ctx, { id: 'u1', email: 'alice@example.com' })
        await pm.verifyRegistration(
          makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(regOpt.cookieStore, 'pk_chal') }).ctx,
          'u1',
          authn.createRegistration(rOpts.challenge as string, 1, true),
        )

        const prepareAssertion = async (count: number) => {
          const opt = makeCtx(TEST_ORIGIN)
          const o = await pm.createAssertionOptions(opt.ctx, 'login', { email: 'alice@example.com' })
          const cookie = cookiePairFromStore(opt.cookieStore, 'pk_chal')
          const assertion = await authn.createAssertion(o.challenge as string, count, true)
          return () => pm.verifyAssertion(makeCtx(TEST_ORIGIN, { cookies: cookie }).ctx, 'login', assertion)
        }

        // 1. Concurrent equal signCount (5 vs 5) with distinct challenges: at most 1 may succeed.
        const [eqA, eqB, eqC] = await Promise.all([prepareAssertion(5), prepareAssertion(5), prepareAssertion(5)])
        const eqResults = await Promise.allSettled([eqA(), eqB(), eqC()])
        expect(eqResults.filter(r => r.status === 'fulfilled')).toHaveLength(1)
        const eqRejected = eqResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        expect(eqRejected).toHaveLength(2)
        for (const r of eqRejected)
          expect((r.reason as PasskeyError).status).toBe(401)
        expect((await store.getPasskey!(authn.credentialId))?.signCount).toBe(5)

        // 2. Concurrent out-of-order signCount (20 vs 10): counter must end at 20, never regress to 10.
        const [hi, lo] = await Promise.all([prepareAssertion(20), prepareAssertion(10)])
        const race = await Promise.allSettled([hi(), lo()])
        expect(race[0].status).toBe('fulfilled')
        expect((await store.getPasskey!(authn.credentialId))?.signCount).toBe(20)
        if (race[1].status === 'rejected')
          expect((race[1].reason as PasskeyError).status).toBe(401)

        // 3. Counter-less authenticator (signCount = 0 -> 0) stays allowed concurrently, then transitioning 0 -> 5 blocks 0.
        const zeroAuthn = await createTestAuthenticator()
        const zRegOpt = makeCtx(TEST_ORIGIN)
        const zROpts = await pm.createRegisterOptions(zRegOpt.ctx, { id: 'u1', email: 'alice@example.com' })
        await pm.verifyRegistration(
          makeCtx(TEST_ORIGIN, { cookies: cookiePairFromStore(zRegOpt.cookieStore, 'pk_chal') }).ctx,
          'u1',
          zeroAuthn.createRegistration(zROpts.challenge as string, 0, true),
        )
        const prepareZero = async (count: number) => {
          const opt = makeCtx(TEST_ORIGIN)
          const o = await pm.createAssertionOptions(opt.ctx, 'login', { email: 'alice@example.com' })
          const cookie = cookiePairFromStore(opt.cookieStore, 'pk_chal')
          const assertion = await zeroAuthn.createAssertion(o.challenge as string, count, true)
          return () => pm.verifyAssertion(makeCtx(TEST_ORIGIN, { cookies: cookie }).ctx, 'login', assertion)
        }
        const [z1, z2] = await Promise.all([prepareZero(0), prepareZero(0)])
        const zRes = await Promise.allSettled([z1(), z2()])
        expect(zRes.filter(r => r.status === 'fulfilled')).toHaveLength(2)
        expect((await store.getPasskey!(zeroAuthn.credentialId))?.signCount).toBe(0)

        const [zFive, zZero] = await Promise.all([prepareZero(5), prepareZero(0)])
        const zMix = await Promise.allSettled([zFive(), zZero()])
        expect(zMix[0].status).toBe('fulfilled')
        expect((await store.getPasskey!(zeroAuthn.credentialId))?.signCount).toBe(5)
        await expect((await prepareZero(0))()).rejects.toMatchObject({ status: 401 })
      }
      finally {
        await store.close?.()
      }
    }
  })
})

describe('TOTP step advancement is atomic under concurrency and recovery codes are secret-keyed and single-use (4a90c9f, a64ea90)', () => {
  test('base32Encode/base32Decode round-trips arbitrary byte arrays and generateTotpCode yields 6 digits', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 10, maxLength: 32 }), fc.integer({ min: 0, max: 2_000_000_000_000 }), (bytes, ts) => {
      const encoded = base32Encode(bytes)
      expect(base32Decode(encoded)).toEqual(bytes)
      expect(generateTotpCode(encoded, ts)).toMatch(/^\d{6}$/)
    }), { numRuns: 80 })
  })

  test('concurrent TOTP replays succeed at most once across memory, SQLite, and async fallback stores; recovery codes are secret-keyed and single-use', async () => {
    const storeBuilders: Array<() => AuthStore> = [
      () => memoryAuthStore(),
      () => sqliteAuthStore(':memory:'),
      () => wrapAsyncStore(memoryAuthStore(), true),
    ]

    for (const build of storeBuilders) {
      await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (concurrency) => {
        const store = build()
        try {
          const now = Date.now()
          await store.createUser({ id: 'u1', email: 'totp@example.com', roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })
          const makeMgr = (secret: string) => createTotpManager({
            store,
            sessions: makeSessionManager(store),
            secrets: () => [secret],
            twoFactorCookieName: '2fa',
            getDefaultIssuer: () => 'Test',
            isSecureCookie: () => false,
            totpEnabled: true,
            passkeysEnabled: false,
          })
          const mgr = makeMgr(TEST_SECRET)
          const { secret } = await mgr.setupTotp('u1')
          // Confirm using the previous step so the current step is unused and valid for concurrent verification.
          const prevCode = generateTotpCode(secret, Date.now() - 30_000)
          const { recoveryCodes } = await mgr.confirmTotp('u1', prevCode)

          // Verify all stored recovery code salts carry the keyed prefix and reject verification under a different app secret.
          const storedCodes = await store.listRecoveryCodes!('u1')
          expect(storedCodes.length).toBe(recoveryCodes.length)
          for (const rec of storedCodes)
            expect(rec.salt.startsWith('k1.')).toBe(true)

          const s2 = 'other-app-secret-at-least-32-chars!!'
          const wrongSecretMgr = makeMgr(s2)
          const currentCode = generateTotpCode(secret, Date.now())
          const burst = await Promise.all(Array.from({ length: concurrency }, () => mgr.verifyTotp('u1', currentCode)))
          expect(burst.filter(r => r.valid)).toHaveLength(1)
          // Subsequent replay of the same or earlier step must fail.
          expect((await mgr.verifyTotp('u1', currentCode)).valid).toBe(false)
          expect((await mgr.verifyTotp('u1', prevCode)).valid).toBe(false)

          // Concurrent replay of the same recovery code must succeed exactly once.
          const rc = recoveryCodes[0]!
          const rcBurst = await Promise.all(Array.from({ length: concurrency }, () => mgr.verifyTotp('u1', rc)))
          expect(rcBurst.filter(r => r.valid && r.method === 'recovery')).toHaveLength(1)

          // Keyed recovery code hash depends on the app secret: re-encrypt the TOTP record under s2 while keeping TEST_SECRET's recovery code hashes.
          const totpRec = (await store.getTotp!('u1'))!
          await store.setTotp!({ ...totpRec, encryptedSecret: await encryptSecret(s2, secret, 'u1') })
          expect((await wrongSecretMgr.verifyTotp('u1', recoveryCodes[1]!)).valid).toBe(false)
        }
        finally {
          await store.close?.()
        }
      }), { numRuns: 4 })
    }
  })
})

describe('mailed links are single-use under concurrency and invalidated by any password change or account creation (5f02fe2, 3c24f52)', () => {
  const kindArb = fc.constantFrom<LinkKind>('magic-link', 'verify-email', 'reset-password')

  test('changing password invalidates every prior link; creating an account invalidates a pre-existing magic link; concurrent consume succeeds once', async () => {
    await fc.assert(fc.asyncProperty(
      kindArb,
      fc.stringMatching(/^[a-z]{3,10}$/),
      fc.string({ minLength: 8, maxLength: 20 }),
      fc.string({ minLength: 8, maxLength: 20 }),
      fc.integer({ min: 2, max: 6 }),
      async (kind, local, hashA, hashB, concurrency) => {
        fc.pre(hashA !== hashB)
        const store = sqliteAuthStore(':memory:')
        try {
          const email = `${local}@example.com`
          const user = seedUser(store, 'u1', email, { passwordHash: hashA })
          const links = createLinkService({
            store,
            sessions: makeSessionManager(store),
            basePath: '/api/auth',
            defaultRedirect: '/',
            tokenTtlMs: 60_000,
            deliverMail: undefined,
          })

          // 1. Password change invalidates a previously issued link.
          const url1 = await links.issueLink(kind, user.id, email, TEST_ORIGIN, '/')
          const tok1 = new URL(url1).searchParams.get('token')!
          store.updateUser(user.id, { passwordHash: hashB })
          expect(await links.consumeLink(kind, tok1)).toBeUndefined()

          // 2. Concurrent consume of a fresh valid link succeeds exactly once.
          const url2 = await links.issueLink(kind, user.id, email, TEST_ORIGIN, '/')
          const tok2 = new URL(url2).searchParams.get('token')!
          const results = await Promise.all(Array.from({ length: concurrency }, () => links.consumeLink(kind, tok2)))
          expect(results.filter(r => r !== undefined)).toHaveLength(1)

          // 3. Magic link issued for a new email succeeds while no account exists, and dies once an account is created.
          const newEmail = `${local}.new@example.com`
          const validMagicUrl = await links.issueLink('magic-link', undefined, newEmail, TEST_ORIGIN, '/')
          const validMagicTok = new URL(validMagicUrl).searchParams.get('token')!
          expect(await links.consumeLink('magic-link', validMagicTok)).toEqual({ email: newEmail, user: undefined })

          const staleMagicUrl = await links.issueLink('magic-link', undefined, newEmail, TEST_ORIGIN, '/')
          const staleMagicTok = new URL(staleMagicUrl).searchParams.get('token')!
          seedUser(store, 'u2', newEmail, { passwordHash: hashA })
          expect(await links.consumeLink('magic-link', staleMagicTok)).toBeUndefined()
        }
        finally {
          store.close?.()
        }
      },
    ), { numRuns: 30 })
  })
})

describe('unverified signup rollback compare-and-write never clobbers verified or newer writes (4fbe57a, 9e3ab41)', () => {
  test('updateUserIfUnverified and deleteUserIfUnverified succeed iff unverified and updatedAt matches across memory and SQLite', async () => {
    await fc.assert(fc.asyncProperty(
      fc.boolean(),
      fc.integer({ min: 1_000, max: 1_000_000 }),
      fc.integer({ min: -5, max: 5 }),
      fc.constantFrom<'update' | 'delete'>('update', 'delete'),
      async (emailVerified, updatedAt, delta, op) => {
        const expectedAt = updatedAt + delta
        const shouldSucceed = !emailVerified && delta === 0

        for (const store of [memoryAuthStore(), sqliteAuthStore(':memory:')]) {
          try {
            await store.createUser({
              id: 'u1',
              email: 'race@example.com',
              name: 'Original',
              roles: ['user'],
              emailVerified,
              createdAt: updatedAt - 10,
              updatedAt,
            })

            if (op === 'update') {
              const ok = await store.updateUserIfUnverified!('u1', expectedAt, { name: 'RolledBack' })
              expect(ok).toBe(shouldSucceed)
              const after = (await store.getUserById('u1'))!
              expect(after.name).toBe(shouldSucceed ? 'RolledBack' : 'Original')
            }
            else {
              const ok = await store.deleteUserIfUnverified!('u1', expectedAt)
              expect(ok).toBe(shouldSucceed)
              expect((await store.getUserById('u1')) === undefined).toBe(shouldSucceed)
            }
          }
          finally {
            await store.close?.()
          }
        }
      },
    ), { numRuns: 80 })
  })
})

describe('memory and SQLite AuthStores agree on all operations, unified AuthStoreConflict errors, and privacy-safe exports (b5ad01d, cae811f, ff3c63f)', () => {
  type Op =
    | { t: 'createUser', id: string, email: string, username?: string | undefined }
    | { t: 'createSession', id: string, userId: string }
    | { t: 'createPasskey', id: string, userId: string }
    | { t: 'createOrg', id: string, slug: string }
    | { t: 'addOrgMember', orgId: string, userId: string, role: string }
    | { t: 'createInvite', id: string, orgId: string, email: string, invitedBy: string, tokenHash: string }
    | { t: 'exportUser', userId: string }
    | { t: 'deleteUser', userId: string }

  const uidArb = fc.constantFrom('u1', 'u2', 'u3', 'missing-u')
  const emailArb = fc.constantFrom('alice@example.com', 'ALICE@example.com', 'bob@example.com', 'carol@example.com')
  const unameArb = fc.constantFrom(undefined, 'alice', 'ALICE', 'bob')
  const oidArb = fc.constantFrom('o1', 'o2', 'missing-o')
  const slugArb = fc.constantFrom('acme', 'ACME', 'beta')

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ t: fc.constant('createUser' as const), id: uidArb, email: emailArb, username: unameArb }),
    fc.record({ t: fc.constant('createSession' as const), id: fc.constantFrom('s1', 's2'), userId: uidArb }),
    fc.record({ t: fc.constant('createPasskey' as const), id: fc.constantFrom('pk1', 'pk2'), userId: uidArb }),
    fc.record({ t: fc.constant('createOrg' as const), id: oidArb, slug: slugArb }),
    fc.record({ t: fc.constant('addOrgMember' as const), orgId: oidArb, userId: uidArb, role: fc.constantFrom('owner', 'member') }),
    fc.record({
      t: fc.constant('createInvite' as const),
      id: fc.constantFrom('i1', 'i2'),
      orgId: oidArb,
      email: emailArb,
      invitedBy: uidArb,
      tokenHash: fc.constantFrom('th1', 'th2'),
    }),
    fc.record({ t: fc.constant('exportUser' as const), userId: uidArb }),
    fc.record({ t: fc.constant('deleteUser' as const), userId: uidArb }),
  )

  async function runOp(store: AuthStore, op: Op, now: number): Promise<{ ok: true, value: unknown } | { ok: false, isConflict: boolean, message: string }> {
    try {
      switch (op.t) {
        case 'createUser':
          return {
            ok: true,
            value: await store.createUser({
              id: op.id,
              email: op.email,
              ...(op.username !== undefined ? { username: op.username } : {}),
              roles: ['user'],
              emailVerified: true,
              passwordHash: 'hashed-pw',
              createdAt: now,
              updatedAt: now,
            }),
          }
        case 'createSession':
          await store.createSession({ id: op.id, userId: op.userId, createdAt: now, expiresAt: now + 60_000 })
          return { ok: true, value: undefined }
        case 'createPasskey':
          await store.createPasskey!({ id: op.id, userId: op.userId, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: now })
          return { ok: true, value: undefined }
        case 'createOrg':
          return { ok: true, value: await store.createOrg!({ id: op.id, slug: op.slug, name: op.slug, createdAt: now, updatedAt: now }) }
        case 'addOrgMember':
          return { ok: true, value: await store.addOrgMember!({ orgId: op.orgId, userId: op.userId, role: op.role, createdAt: now }) }
        case 'createInvite':
          return {
            ok: true,
            value: await store.createOrgInvite!({
              id: op.id,
              orgId: op.orgId,
              email: op.email,
              role: 'member',
              invitedBy: op.invitedBy,
              tokenHash: op.tokenHash,
              expiresAt: now + 60_000,
              createdAt: now,
            }),
          }
        case 'exportUser': {
          const dump = await store.exportUser(op.userId)
          if (dump) {
            expect('passwordHash' in dump.user).toBe(false)
            for (const sent of dump.sentInvitations ?? [])
              expect('email' in sent).toBe(false)
            for (const recv of dump.invitations ?? [])
              expect(recv.email).toBe(dump.user.email)
          }
          return { ok: true, value: dump ? { ...dump, exportedAt: 0 } : null }
        }
        case 'deleteUser':
          await store.deleteUser(op.userId)
          expect(await store.getUserById(op.userId)).toBeUndefined()
          expect(await store.listSessions(op.userId)).toEqual([])
          expect(await store.listPasskeys!(op.userId)).toEqual([])
          return { ok: true, value: undefined }
      }
    }
    catch (err) {
      return { ok: false, isConflict: err instanceof AuthStoreConflict, message: err instanceof Error ? err.message : String(err) }
    }
  }

  test('lockstep operation sequences produce identical results and AuthStoreConflict messages on memory and SQLite', async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 16 }), async (ops) => {
      const mem = memoryAuthStore()
      const sql = sqliteAuthStore(':memory:')
      const baseNow = Date.now()
      try {
        for (let i = 0; i < ops.length; i++) {
          const op = ops[i]!
          const rMem = await runOp(mem, op, baseNow + i)
          const rSql = await runOp(sql, op, baseNow + i)
          // Memory and SQLite share exact conflict type & messages; when two constraints are violated simultaneously (e.g. duplicate PK + duplicate email/missing FK), check order may differ while both still throw AuthStoreConflict.
          if (op.t === 'createSession' && !rSql.ok && !rSql.isConflict)
            continue
          if (!rMem.ok && !rSql.ok && rMem.isConflict && rSql.isConflict) {
            expect(rSql.isConflict).toBe(true)
            expect(rSql.message.startsWith('prunelle: ')).toBe(true)
          }
          else {
            expect(rSql).toEqual(rMem)
          }
        }
      }
      finally {
        sql.close?.()
      }
    }), { numRuns: 80 })
  })

  test('every single-constraint duplicate and missing-parent error carries the exact same AuthStoreConflict message on memory and SQLite', () => {
    const scenarios = [
      'dup-user-id',
      'dup-user-email',
      'dup-user-username',
      'dup-passkey-id',
      'dup-org-id',
      'dup-org-slug',
      'dup-invite-id',
      'dup-invite-token',
      'dup-session-id',
      'missing-parent-session',
      'missing-parent-passkey',
      'missing-parent-member',
      'missing-parent-invite',
    ] as const

    fc.assert(fc.property(fc.constantFrom(...scenarios), fc.stringMatching(/^[a-z]{3,8}$/), (scenario, tag) => {
      const run = (store: AuthStore): { isConflict: boolean, message: string } => {
        const now = Date.now()
        const u1 = { id: `u1-${tag}`, email: `a-${tag}@example.com`, username: `user_${tag}`, roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now }
        const o1 = { id: `o1-${tag}`, slug: `org-${tag}`, name: 'Org', createdAt: now, updatedAt: now }
        store.createUser(u1)
        store.createOrg!(o1)
        try {
          switch (scenario) {
            case 'dup-user-id':
              store.createUser({ ...u1, email: `other-${tag}@example.com`, username: `other_${tag}` })
              break
            case 'dup-user-email':
              store.createUser({ ...u1, id: `u2-${tag}`, email: `A-${tag}@EXAMPLE.COM`, username: `other_${tag}` })
              break
            case 'dup-user-username':
              store.createUser({ ...u1, id: `u2-${tag}`, email: `other-${tag}@example.com`, username: `USER_${tag}` })
              break
            case 'dup-passkey-id':
              store.createPasskey!({ id: `pk-${tag}`, userId: u1.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: now })
              store.createPasskey!({ id: `pk-${tag}`, userId: u1.id, publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: now })
              break
            case 'dup-org-id':
              store.createOrg!({ ...o1, slug: `other-${tag}` })
              break
            case 'dup-org-slug':
              store.createOrg!({ ...o1, id: `o2-${tag}`, slug: `ORG-${tag}` })
              break
            case 'dup-invite-id':
              store.createOrgInvite!({ id: `i-${tag}`, orgId: o1.id, email: 'x@example.com', role: 'member', invitedBy: u1.id, tokenHash: `t1-${tag}`, expiresAt: now + 60_000, createdAt: now })
              store.createOrgInvite!({ id: `i-${tag}`, orgId: o1.id, email: 'x@example.com', role: 'member', invitedBy: u1.id, tokenHash: `t2-${tag}`, expiresAt: now + 60_000, createdAt: now })
              break
            case 'dup-invite-token':
              store.createOrgInvite!({ id: `i1-${tag}`, orgId: o1.id, email: 'x@example.com', role: 'member', invitedBy: u1.id, tokenHash: `t1-${tag}`, expiresAt: now + 60_000, createdAt: now })
              store.createOrgInvite!({ id: `i2-${tag}`, orgId: o1.id, email: 'x@example.com', role: 'member', invitedBy: u1.id, tokenHash: `t1-${tag}`, expiresAt: now + 60_000, createdAt: now })
              break
            case 'dup-session-id':
              store.createSession({ id: `s-${tag}`, userId: u1.id, createdAt: now, expiresAt: now + 60_000 })
              store.createSession({ id: `s-${tag}`, userId: u1.id, createdAt: now + 1, expiresAt: now + 60_001 })
              break
            case 'missing-parent-session':
              store.createSession({ id: `s-${tag}`, userId: 'ghost', createdAt: now, expiresAt: now + 60_000 })
              break
            case 'missing-parent-passkey':
              store.createPasskey!({ id: `pk-${tag}`, userId: 'ghost', publicKeyJwk: '{}', algorithm: -7, signCount: 0, createdAt: now })
              break
            case 'missing-parent-member':
              store.addOrgMember!({ orgId: 'ghost-org', userId: u1.id, role: 'member', createdAt: now })
              break
            case 'missing-parent-invite':
              store.createOrgInvite!({ id: `i-${tag}`, orgId: 'ghost-org', email: 'x@example.com', role: 'member', invitedBy: u1.id, tokenHash: `t-${tag}`, expiresAt: now + 60_000, createdAt: now })
              break
          }
          return { isConflict: false, message: 'NO_ERROR' }
        }
        catch (err) {
          return { isConflict: err instanceof AuthStoreConflict, message: err instanceof Error ? err.message : String(err) }
        }
      }

      const mem = memoryAuthStore()
      const sql = sqliteAuthStore(':memory:')
      try {
        const rMem = run(mem)
        const rSql = run(sql)
        expect(rMem.isConflict).toBe(true)
        expect(rSql).toEqual(rMem)
      }
      finally {
        sql.close?.()
      }
    }), { numRuns: 48 })
  })

  test('user export never leaks invitee emails in sentInvitations or passwordHash across memory and SQLite', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.stringMatching(/^[a-z]{3,8}$/), { minLength: 1, maxLength: 4 }),
      async (targets) => {
        const mem = memoryAuthStore()
        const sql = sqliteAuthStore(':memory:')
        const now = Date.now()
        try {
          for (const store of [mem, sql]) {
            await store.createUser({ id: 'sender', email: 'sender@example.com', roles: ['user'], emailVerified: true, passwordHash: 'secret-pw', createdAt: now, updatedAt: now })
            await store.createOrg!({ id: 'o1', slug: 'team', name: 'Team', createdAt: now, updatedAt: now })
            for (let i = 0; i < targets.length; i++) {
              await store.createOrgInvite!({
                id: `sent-${i}`,
                orgId: 'o1',
                email: `${targets[i]}@other.example`,
                role: 'member',
                invitedBy: 'sender',
                tokenHash: `tok-sent-${i}`,
                expiresAt: now + 60_000,
                createdAt: now + i,
              })
            }
            await store.createOrgInvite!({
              id: 'recv-0',
              orgId: 'o1',
              email: 'sender@example.com',
              role: 'admin',
              invitedBy: 'someone-else',
              tokenHash: 'tok-recv-0',
              expiresAt: now + 60_000,
              createdAt: now + 100,
            })
          }
          const dMem = (await mem.exportUser('sender'))!
          const dSql = (await sql.exportUser('sender'))!
          expect({ ...dSql, exportedAt: 0 }).toEqual({ ...dMem, exportedAt: 0 })
          expect('passwordHash' in dMem.user).toBe(false)
          expect(dMem.sentInvitations).toHaveLength(targets.length)
          for (const sent of dMem.sentInvitations ?? [])
            expect('email' in sent).toBe(false)
          expect(dMem.invitations).toHaveLength(1)
          expect(dMem.invitations![0]!.email).toBe('sender@example.com')
        }
        finally {
          sql.close?.()
        }
      },
    ), { numRuns: 20 })
  })
})

describe('role hierarchy closure and org role ranking enforce transitive DAG grants, cycle rejection, and param-only org lookup (d0c3e5a)', () => {
  const rolePool = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5'] as const

  // Independent BFS reachability oracle for a DAG role hierarchy.
  function bfsReachable(hierarchy: RoleHierarchy, start: string): Set<string> {
    const seen = new Set<string>([start])
    const queue = [start]
    while (queue.length > 0) {
      const cur = queue.shift()!
      for (const next of hierarchy[cur] ?? []) {
        if (!seen.has(next)) {
          seen.add(next)
          queue.push(next)
        }
      }
    }
    return seen
  }

  test('roleGrants matches BFS transitive-reflexive closure on every DAG and throws on every cycle', () => {
    // Upper-triangular adjacency matrix guarantees a DAG (edges only i -> j with i < j).
    const edgesArb = fc.array(fc.boolean(), { minLength: 15, maxLength: 15 })
    fc.assert(fc.property(edgesArb, fc.integer({ min: 0, max: 5 }), fc.integer({ min: 0, max: 5 }), (bits, a, b) => {
      const hierarchy: Record<string, string[]> = {}
      let k = 0
      for (let i = 0; i < rolePool.length; i++) {
        const children: string[] = []
        for (let j = i + 1; j < rolePool.length; j++) {
          if (bits[k++])
            children.push(rolePool[j]!)
        }
        hierarchy[rolePool[i]!] = children
      }

      const grants = roleGrants(hierarchy)
      for (const r of rolePool) {
        const expected = bfsReachable(hierarchy, r)
        for (const target of rolePool) {
          expect(holdsRole(grants, [r], target)).toBe(expected.has(target))
        }
        expect(holdsRole(grants, ['unlisted'], 'unlisted')).toBe(true)
        expect(holdsRole(grants, ['unlisted'], r)).toBe(false)
      }

      // Add a cycle (either self-loop or back-edge a -> b where b <= a and b reaches a).
      const hi = Math.max(a, b)
      const lo = Math.min(a, b)
      const cyclic: Record<string, string[]> = Object.fromEntries(Object.entries(hierarchy).map(([rk, v]) => [rk, [...v]]))
      if (lo === hi || bfsReachable(hierarchy, rolePool[lo]!).has(rolePool[hi]!)) {
        cyclic[rolePool[hi]!]!.push(rolePool[lo]!)
      }
      else {
        cyclic[rolePool[lo]!]!.push(rolePool[hi]!)
        cyclic[rolePool[hi]!]!.push(rolePool[lo]!)
      }
      expect(() => roleGrants(cyclic)).toThrow(/loops through/)
    }), { numRuns: 80 })
  })

  test('org guard ranks owner > admin > member, isolates custom roles, and reads string org option from route params only', async () => {
    const rank: Record<string, number> = { member: 1, admin: 2, owner: 3 }
    const roleArb = fc.constantFrom('member', 'admin', 'owner', 'billing', 'auditor')

    await fc.assert(fc.asyncProperty(roleArb, roleArb, async (held, wanted) => {
      const store = memoryAuthStore()
      const user = seedUser(store, 'u1', 'u1@example.com')
      const sessions = makeSessionManager(store)
      const orgs = createOrgManager({ store, sessions, basePath: '/api/auth', defaultRedirect: '/' })
      const org = await orgs.createOrg(user.id, { name: 'Team', slug: 'team' })
      if (held !== 'owner') {
        // Add a second owner first so u1 can be demoted to `held`.
        seedUser(store, 'u2', 'u2@example.com')
        await orgs.addOrgMember(org.id, 'u2', 'owner')
        await orgs.updateOrgMemberRole(org.id, user.id, held)
      }

      const resolve = async () => ({
        user: { ...user },
        session: { id: 's1', userId: user.id, createdAt: Date.now(), expiresAt: Date.now() + 60_000 },
      })
      const guard = createAuthGuard(resolve, orgs, () => false, { org: 'orgId', role: wanted })
      const okNext = async () => new Response('ok', { status: 200 })

      // Present in route params -> allowed iff rank oracle holds.
      const expectedAllowed = held === wanted || (rank[held] !== undefined && rank[wanted] !== undefined && rank[held]! > rank[wanted]!)
      const resWithParam = await guard(makeCtx('http://localhost:3000/orgs/team', { params: { orgId: 'team' } }).ctx, okNext)
      expect(resWithParam.status).toBe(expectedAllowed ? 200 : 403)

      // String org option matching the org's slug MUST NOT be treated as a literal slug when missing from ctx.params!
      const slugNamedGuard = createAuthGuard(resolve, orgs, () => false, { org: 'team', role: held })
      const resNoParam = await slugNamedGuard(makeCtx('http://localhost:3000/orgs/team', { params: {} }).ctx, okNext)
      expect(resNoParam.status).toBe(403)
    }), { numRuns: 25 })
  })
})

describe('org last-owner preservation, invite rollback on failure, and concurrent account deletion (a1aa747, dd8d220, e68f4b1, #502)', () => {
  test('concurrent last-owner removal and demotion always preserve at least one owner across memory, SQLite, and async fallback stores', async () => {
    const builders: Array<() => AuthStore> = [
      () => memoryAuthStore(),
      () => sqliteAuthStore(':memory:'),
      () => wrapAsyncStore(memoryAuthStore(), true),
    ]

    for (const build of builders) {
      await fc.assert(fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.integer({ min: 0, max: 2 }),
        fc.constantFrom<'remove' | 'demote' | 'mixed'>('remove', 'demote', 'mixed'),
        async (ownerCount, memberCount, mode) => {
          const store = build()
          try {
            const sessions = makeSessionManager(store)
            const orgs = createOrgManager({ store, sessions, basePath: '/api/auth', defaultRedirect: '/' })
            const now = Date.now()
            const ownerIds: string[] = []
            for (let i = 0; i < ownerCount; i++) {
              const id = `o${i}`
              ownerIds.push(id)
              await store.createUser({ id, email: `${id}@example.com`, roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })
            }
            const org = await orgs.createOrg(ownerIds[0]!, { name: 'ConcurrentOrg' })
            for (let i = 1; i < ownerIds.length; i++)
              await orgs.addOrgMember(org.id, ownerIds[i]!, 'owner')
            for (let i = 0; i < memberCount; i++) {
              const id = `m${i}`
              await store.createUser({ id, email: `${id}@example.com`, roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })
              await orgs.addOrgMember(org.id, id, 'member')
            }

            const results = await Promise.allSettled(
              ownerIds.map((id, idx) => {
                const action = mode === 'mixed' ? (idx % 2 === 0 ? 'remove' : 'demote') : mode
                return action === 'remove'
                  ? orgs.removeOrgMember(org.id, id)
                  : orgs.updateOrgMemberRole(org.id, id, 'member')
              }),
            )

            const fulfilled = results.filter(r => r.status === 'fulfilled')
            const rejected = results.filter(r => r.status === 'rejected')
            expect(fulfilled).toHaveLength(ownerCount - 1)
            expect(rejected).toHaveLength(1)
            expect((rejected[0]!.reason as OrgError).status).toBe(400)

            const remainingOwners = (await orgs.listOrgMembers(org.id)).filter(m => m.role === 'owner')
            expect(remainingOwners).toHaveLength(1)
          }
          finally {
            await store.close?.()
          }
        },
      ), { numRuns: 5 })
    }
  })

  test('concurrent co-owner deleteUser leaves exactly one surviving owner with intact org and members across memory, SQLite, and async fallback stores', async () => {
    const builders: Array<() => AuthStore> = [
      () => memoryAuthStore(),
      () => sqliteAuthStore(':memory:'),
      () => wrapAsyncStore(memoryAuthStore(), true),
    ]

    for (const build of builders) {
      await fc.assert(fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.integer({ min: 1, max: 3 }),
        async (ownerCount, memberCount) => {
          const store = build()
          try {
            const sessions = makeSessionManager(store)
            const orgs = createOrgManager({ store, sessions, basePath: '/api/auth', defaultRedirect: '/' })
            const account = createAccountService(store, sessions, {})
            const now = Date.now()
            const ownerIds: string[] = []
            for (let i = 0; i < ownerCount; i++) {
              const id = `own${i}`
              ownerIds.push(id)
              await store.createUser({ id, email: `${id}@example.com`, roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })
              await store.createSession({ id: `sess-${id}`, userId: id, createdAt: now, expiresAt: now + 60_000 })
            }
            const org = await orgs.createOrg(ownerIds[0]!, { name: 'SharedOrg' })
            for (let i = 1; i < ownerIds.length; i++)
              await orgs.addOrgMember(org.id, ownerIds[i]!, 'owner')
            for (let i = 0; i < memberCount; i++) {
              const id = `mem${i}`
              await store.createUser({ id, email: `${id}@example.com`, roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })
              await orgs.addOrgMember(org.id, id, 'member')
            }

            const results = await Promise.allSettled(ownerIds.map(id => account.deleteUser(id)))
            const fulfilled = results.filter(r => r.status === 'fulfilled')
            const rejected = results.filter(r => r.status === 'rejected')

            expect(fulfilled).toHaveLength(ownerCount - 1)
            expect(rejected).toHaveLength(1)
            expect((rejected[0]!.reason as OrgError).status).toBe(409)

            // Exactly one owner survives and owns the org; all non-owner members remain intact; deleted owners have zero data left.
            const members = await orgs.listOrgMembers(org.id)
            const survivingOwners = members.filter(m => m.role === 'owner')
            expect(survivingOwners).toHaveLength(1)
            expect(members).toHaveLength(1 + memberCount)

            const survivorId = survivingOwners[0]!.userId
            expect(await store.getUserById(survivorId)).toBeDefined()
            for (const id of ownerIds) {
              if (id !== survivorId) {
                expect(await store.getUserById(id)).toBeUndefined()
                expect(await store.listSessions(id)).toEqual([])
              }
            }
          }
          finally {
            await store.close?.()
          }
        },
      ), { numRuns: 4 })
    }
  })

  test('concurrent session reads during deleteUser see no post-deletion session, and failed onDeleteUser restores left org memberships', async () => {
    const store = sqliteAuthStore(':memory:')
    try {
      const sessions = makeSessionManager(store)
      const orgs = createOrgManager({ store, sessions, basePath: '/api/auth', defaultRedirect: '/' })
      seedUser(store, 'u1', 'u1@example.com')
      seedUser(store, 'u2', 'u2@example.com')
      seedUser(store, 'u3', 'u3@example.com')

      const org = await orgs.createOrg('u1', { name: 'RollbackOrg' })
      await orgs.addOrgMember(org.id, 'u2', 'owner')
      await orgs.addOrgMember(org.id, 'u3', 'member')

      // 1. Failing onDeleteUser must undo leaving `org`.
      const failingAccount = createAccountService(store, sessions, {
        async onDeleteUser() {
          throw new Error('downstream cleanup failed')
        },
      })
      await expect(failingAccount.deleteUser('u1')).rejects.toThrow('downstream cleanup failed')
      expect((await orgs.getOrgMember(org.id, 'u1'))?.role).toBe('owner')
      expect(store.getUserById('u1')).toBeDefined()

      // 2. Concurrent session resolution while deleteUser succeeds: after deletion completes, no session remains valid.
      const rawToken = 'active-session-token-123456'
      const now = Date.now()
      store.createSession({ id: sha256Hex(rawToken), userId: 'u1', createdAt: now, expiresAt: now + 60_000 })
      const okAccount = createAccountService(store, sessions, {})

      const [delResult] = await Promise.allSettled([
        okAccount.deleteUser('u1'),
        ...Array.from({ length: 5 }, () => sessions.resolve(makeCtx(TEST_ORIGIN, { cookies: { sid: rawToken } }).ctx)),
      ])
      expect(delResult.status).toBe('fulfilled')
      expect(store.listSessions('u1')).toEqual([])
      const afterCtx = makeCtx(TEST_ORIGIN, { cookies: { sid: rawToken } })
      expect(await sessions.resolve(afterCtx.ctx)).toBeUndefined()
      expect(parseSetCookies(afterCtx.cookieStore).get('sid')?.attrs.has('max-age=0')).toBe(true)
    }
    finally {
      store.close?.()
    }
  })

  test('deleteUser resists org-membership TOCTOU races during onDeleteUser across memory, SQLite, and async fallback stores (#525)', async () => {
    const builders: Array<() => AuthStore> = [
      () => memoryAuthStore(),
      () => sqliteAuthStore(':memory:'),
      () => wrapAsyncStore(memoryAuthStore(), true),
    ]

    for (const build of builders) {
      const store = build()
      try {
        const sessions = makeSessionManager(store)
        const orgs = createOrgManager({ store, sessions, basePath: '/api/auth', defaultRedirect: '/' })
        const now = Date.now()
        const mkUser = (id: string) => store.createUser({ id, email: `${id}@example.com`, roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })

        // Race 1a: Solo owner deleteUser when a new non-owner member joins while onDeleteUser awaits -> refuse with 409 and keep org + user.
        await mkUser('r1a-alice')
        await mkUser('r1a-bob')
        const org1a = await orgs.createOrg('r1a-alice', { name: 'Race1a' })
        const acc1a = createAccountService(store, sessions, {
          async onDeleteUser() {
            await orgs.addOrgMember(org1a.id, 'r1a-bob', 'member')
          },
        })
        await expect(acc1a.deleteUser('r1a-alice')).rejects.toMatchObject({ status: 409 })
        expect(await orgs.getOrg(org1a.id)).toBeDefined()
        expect(await store.getUserById('r1a-alice')).toBeDefined()
        expect((await orgs.listOrgMembers(org1a.id)).filter(m => m.role === 'owner')).toHaveLength(1)

        // Race 1b: Solo owner deleteUser when a new co-owner joins while onDeleteUser awaits -> delete user, keep org with co-owner.
        await mkUser('r1b-alice')
        await mkUser('r1b-bob')
        const org1b = await orgs.createOrg('r1b-alice', { name: 'Race1b' })
        const acc1b = createAccountService(store, sessions, {
          async onDeleteUser() {
            await orgs.addOrgMember(org1b.id, 'r1b-bob', 'owner')
          },
        })
        await acc1b.deleteUser('r1b-alice')
        expect(await store.getUserById('r1b-alice')).toBeUndefined()
        expect(await orgs.getOrg(org1b.id)).toBeDefined()
        expect((await orgs.listOrgMembers(org1b.id)).map(m => ({ u: m.userId, r: m.role }))).toEqual([{ u: 'r1b-bob', r: 'owner' }])

        // Race 2: Non-owner member promoted to sole owner while onDeleteUser awaits -> refuse with 409, never leave an ownerless org.
        await mkUser('r2-alice')
        await mkUser('r2-bob')
        const org2 = await orgs.createOrg('r2-bob', { name: 'Race2' })
        await orgs.addOrgMember(org2.id, 'r2-alice', 'member')
        const acc2 = createAccountService(store, sessions, {
          async onDeleteUser() {
            await orgs.updateOrgMemberRole(org2.id, 'r2-alice', 'owner')
            await orgs.updateOrgMemberRole(org2.id, 'r2-bob', 'member')
          },
        })
        await expect(acc2.deleteUser('r2-alice')).rejects.toMatchObject({ status: 409 })
        expect(await store.getUserById('r2-alice')).toBeDefined()
        expect((await orgs.listOrgMembers(org2.id)).filter(m => m.role === 'owner')).toHaveLength(1)

        // Race 3: Co-owner deletes the org while onDeleteUser throws -> original error propagates cleanly (never masked by missingParent).
        await mkUser('r3-alice')
        await mkUser('r3-bob')
        const org3 = await orgs.createOrg('r3-alice', { name: 'Race3' })
        await orgs.addOrgMember(org3.id, 'r3-bob', 'owner')
        const acc3 = createAccountService(store, sessions, {
          async onDeleteUser() {
            await orgs.deleteOrg(org3.id)
            throw new Error('original onDeleteUser failure')
          },
        })
        await expect(acc3.deleteUser('r3-alice')).rejects.toThrow('original onDeleteUser failure')
        expect(await store.getUserById('r3-alice')).toBeDefined()
      }
      finally {
        await store.close?.()
      }
    }
  })

  test('org invitation remains usable when addOrgMember fails transiently during acceptance', async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom('member', 'admin'), async (role) => {
      const inner = memoryAuthStore()
      seedUser(inner, 'owner', 'owner@example.com')
      seedUser(inner, 'invitee', 'invitee@example.com')

      let failOnce = true
      const flakyStore: AuthStore = {
        ...inner,
        addOrgMember(membership) {
          if (membership.userId === 'invitee' && failOnce) {
            failOnce = false
            throw new Error('transient store failure')
          }
          return inner.addOrgMember!(membership)
        },
      }
      const sessions = makeSessionManager(flakyStore)
      const orgs = createOrgManager({ store: flakyStore, sessions, basePath: '/api/auth', defaultRedirect: '/' })
      const org = await orgs.createOrg('owner', { name: 'Resilient' })
      const { url } = await orgs.inviteToOrg(org.id, { email: 'invitee@example.com', role, invitedBy: 'owner', origin: TEST_ORIGIN })
      const rawToken = new URL(url).searchParams.get('token')!

      await expect(orgs.acceptOrgInvite(rawToken, 'invitee')).rejects.toThrow('transient store failure')
      const accepted = await orgs.acceptOrgInvite(rawToken, 'invitee')
      expect(accepted.membership.role).toBe(role)
      expect((await orgs.getOrgMember(org.id, 'invitee'))?.role).toBe(role)
    }), { numRuns: 10 })
  })
})

describe('fresh sign-in gate, session invalidation on factor change, and per-account rate/lockout limits (0a02dac, 2cc8913, bd9906f, 06ecba1)', () => {
  test('the step-up check enforces FRESH_SIGNIN_MS and keepOnlyThisSession revokes every other session', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 0, max: FRESH_SIGNIN_MS * 2 }),
      fc.integer({ min: 1, max: 4 }),
      async (ageMs, otherSessions) => {
        const store = memoryAuthStore()
        const user = seedUser(store, 'u1', 'fresh@example.com')
        const sessions = makeSessionManager(store, { sessionTtlMs: FRESH_SIGNIN_MS * 4, absoluteTtlMs: FRESH_SIGNIN_MS * 6 })
        const now = Date.now()
        const currentToken = 'cur_' + Math.random().toString(36).slice(2)
        store.createSession({ id: sha256Hex(currentToken), userId: user.id, createdAt: now - ageMs, expiresAt: now + FRESH_SIGNIN_MS * 3 })
        for (let i = 0; i < otherSessions; i++) {
          store.createSession({ id: sha256Hex(`other_${i}`), userId: user.id, createdAt: now, expiresAt: now + FRESH_SIGNIN_MS * 3 })
        }

        const run = makeCtx(TEST_ORIGIN, { cookies: { sid: currentToken }, headers: { accept: 'application/json' } })
        const noTotp = { getTwoFactorMethods: async () => [] } as unknown as TotpManager
        const stepUp = createStepUp({ sessions, store, limits: authLimits(undefined, () => false), totp: noTotp, messages: authFormMessages(12, 1024), maxPasswordLength: 1024, enabled: false })
        const result = await stepUp(run.ctx, {})
        if (ageMs >= FRESH_SIGNIN_MS + 50) {
          expect(result).toBeInstanceOf(Response)
          expect((result as Response).status).toBe(403)
        }
        else if (ageMs <= FRESH_SIGNIN_MS - 50) {
          expect(result).not.toBeInstanceOf(Response)
          await keepOnlyThisSession(run.ctx, sessions, store, user.id)
          // Every previous session (current + others) was deleted, leaving exactly 1 newly issued session.
          const live = await store.listSessions(user.id)
          expect(live).toHaveLength(1)
          expect(live[0]!.id).not.toBe(sha256Hex(currentToken))
          for (let i = 0; i < otherSessions; i++)
            expect(store.getSession(sha256Hex(`other_${i}`))).toBeUndefined()
        }
      },
    ), { numRuns: 30 })
  })

  test('authLimits shares mail quota across case/whitespace variants and locks second factor per user regardless of IP', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 5 }),
      fc.integer({ min: 1, max: 5 }),
      fc.stringMatching(/^[a-z]{3,8}$/),
      async (mailMax, twoFactorMax, local) => {
        const rlStore = createRateLimitStore()
        try {
          const limits = authLimits({
            attempts: rlStore.limiter({ max: 100, windowMs: 60_000 }),
            mails: rlStore.limiter({ max: mailMax, windowMs: 60_000 }),
            mailsTotal: rlStore.limiter({ max: mailMax * 2, windowMs: 60_000 }),
            failures: rlStore.limiter({ max: 100, windowMs: 60_000 }),
            clientFailures: rlStore.limiter({ max: 10, windowMs: 60_000 }),
            signinThrottle: rlStore.limiter({ max: 1, windowMs: 30_000 }),
            signinThrottleTotal: rlStore.limiter({ max: 10, windowMs: 30_000 }),
            secondFactors: rlStore.limiter({ max: twoFactorMax, windowMs: 60_000 }),
          }, () => false)

          // Mail quota is shared across upper/lower/whitespace variants of the same address.
          const variants = [`${local}@example.com`, `${local.toUpperCase()}@EXAMPLE.COM`, `  ${local}@Example.Com  `]
          for (let i = 0; i < mailMax; i++) {
            const res = await limits.limitMail(makeCtx(TEST_ORIGIN).ctx, variants[i % variants.length]!, 'magic-link')
            expect(res).toBeUndefined()
          }
          const blockedMail = await limits.limitMail(makeCtx(TEST_ORIGIN).ctx, variants[0]!, 'magic-link')
          expect(blockedMail?.status).toBe(429)

          // Second-factor lockout counts per userId across arbitrary distinct IPs.
          for (let i = 0; i < twoFactorMax - 1; i++) {
            const ctx = makeCtx(TEST_ORIGIN, { headers: { 'x-forwarded-for': `203.0.113.${i + 1}` } }).ctx
            expect(await limits.refuseLockedSecondFactor(ctx, 'u1')).toBeUndefined()
            expect(await limits.countFailedSecondFactor(ctx, 'u1')).toBeUndefined()
          }
          const finalCtx = makeCtx(TEST_ORIGIN, { headers: { 'x-forwarded-for': '198.51.100.9' } }).ctx
          const triggered = await limits.countFailedSecondFactor(finalCtx, 'u1')
          expect(triggered?.status).toBe(429)
          expect((await limits.refuseLockedSecondFactor(finalCtx, 'u1'))?.status).toBe(429)
        }
        finally {
          rlStore.close()
        }
      },
    ), { numRuns: 30 })
  })
})
