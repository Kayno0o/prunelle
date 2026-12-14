import { afterAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAuth, generateTotpCode, memoryAuthStore } from '../../plugin-auth/src/index'
import { isPasskeySupported } from '../../plugin-auth/src/passkey-client'
import { sqliteAuthStore } from '../../plugin-auth/src/sqlite'
import { useTempFixtures } from './helpers/fixtures'
import { dropIsolatedPostgres, postgresAuthStores } from './helpers/postgres-auth'
import { COSE_ALG_ES256, derToRawEcdsa, verifyWebAuthnSignature } from '../../plugin-auth/src/webauthn-crypto'
import { testApp } from '../src/test/index'

const { makeTemp, minimalApp } = useTempFixtures('prunelle-auth-passkeys-')
afterAll(dropIsolatedPostgres, 30_000)

function extractCookie(res: Response, name: string): string | undefined {
  for (const h of res.headers.getSetCookie()) {
    const pair = h.split(';')[0] ?? ''
    if (pair.startsWith(`${name}=`))
      return pair
  }
  return undefined
}

function toB64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

function fromB64Url(str: string): Uint8Array {
  return new Uint8Array(Buffer.from(str, 'base64url'))
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out
}

// Minimal CBOR encoder for building genuine WebAuthn attestationObject & COSE keys in tests.
function cborHead(major: number, len: number): Uint8Array {
  if (len < 24)
    return new Uint8Array([(major << 5) | len])
  if (len < 256)
    return new Uint8Array([(major << 5) | 24, len])
  if (len < 65536)
    return new Uint8Array([(major << 5) | 25, len >>> 8, len & 0xFF])
  throw new Error('length too large for test CBOR helper')
}

function cborInt(n: number): Uint8Array {
  return n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n)
}

function cborBytes(b: Uint8Array): Uint8Array {
  return concatBytes(cborHead(2, b.length), b)
}

function cborText(s: string): Uint8Array {
  const encoded = new TextEncoder().encode(s)
  return concatBytes(cborHead(3, encoded.length), encoded)
}

function cborMap(entries: Array<[Uint8Array, Uint8Array]>): Uint8Array {
  return concatBytes(cborHead(5, entries.length), ...entries.flat())
}

// Convert IEEE P1363 raw (r || s) ECDSA signature from Web Crypto into ASN.1 DER as authenticators emit.
function rawEcdsaToDer(raw: Uint8Array): Uint8Array {
  const encodeInt = (part: Uint8Array): Uint8Array => {
    let i = 0
    while (i < part.length - 1 && part[i] === 0)
      i++
    let slice = part.subarray(i)
    if (slice[0]! & 0x80)
      slice = concatBytes(new Uint8Array([0]), slice)
    return concatBytes(new Uint8Array([0x02, slice.length]), slice)
  }
  const r = encodeInt(raw.subarray(0, 32))
  const s = encodeInt(raw.subarray(32, 64))
  return concatBytes(new Uint8Array([0x30, r.length + s.length]), r, s)
}

interface VirtualAuthenticator {
  credentialId: string
  createRegistration(challenge: string, origin: string, rpId: string, signCount?: number, uv?: boolean): Promise<{
    id: string
    rawId: string
    response: { clientDataJSON: string, attestationObject: string, transports: string[] }
  }>
  createAssertion(challenge: string, origin: string, rpId: string, signCount: number, uv?: boolean): Promise<{
    id: string
    rawId: string
    response: { clientDataJSON: string, authenticatorData: string, signature: string }
  }>
}

async function createVirtualP256Authenticator(): Promise<VirtualAuthenticator> {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const pubJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey)
  const x = fromB64Url(pubJwk.x!)
  const y = fromB64Url(pubJwk.y!)
  const credIdBytes = new Uint8Array(24)
  crypto.getRandomValues(credIdBytes)
  const credentialId = toB64Url(credIdBytes)

  const cosePublicKey = cborMap([
    [cborInt(1), cborInt(2)], // kty: EC2
    [cborInt(3), cborInt(-7)], // alg: ES256
    [cborInt(-1), cborInt(1)], // crv: P-256
    [cborInt(-2), cborBytes(x)],
    [cborInt(-3), cborBytes(y)],
  ])

  const sha256 = (data: string | Uint8Array): Uint8Array => {
    const h = new Bun.CryptoHasher('sha256')
    h.update(data)
    return new Uint8Array(h.digest())
  }

  return {
    credentialId,
    async createRegistration(challenge, origin, rpId, signCount = 1, uv = true) {
      const clientDataBytes = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin,
      }))
      const rpIdHash = sha256(rpId)
      const flags = new Uint8Array([uv ? 0x45 : 0x41]) // UP (0x01) | optional UV (0x04) | AT (0x40)
      const counter = new Uint8Array(4)
      new DataView(counter.buffer).setUint32(0, signCount, false)
      const aaguid = new Uint8Array(16)
      const credLen = new Uint8Array(2)
      new DataView(credLen.buffer).setUint16(0, credIdBytes.length, false)
      const authData = concatBytes(rpIdHash, flags, counter, aaguid, credLen, credIdBytes, cosePublicKey)
      const attestationObject = cborMap([
        [cborText('fmt'), cborText('none')],
        [cborText('attStmt'), cborMap([])],
        [cborText('authData'), cborBytes(authData)],
      ])
      return {
        id: credentialId,
        rawId: credentialId,
        response: {
          clientDataJSON: toB64Url(clientDataBytes),
          attestationObject: toB64Url(attestationObject),
          transports: ['internal', 'hybrid'],
        },
      }
    },

    async createAssertion(challenge, origin, rpId, signCount, uv = true) {
      const clientDataBytes = new TextEncoder().encode(JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
      }))
      const rpIdHash = sha256(rpId)
      const flags = new Uint8Array([uv ? 0x05 : 0x01]) // UP | optional UV
      const counter = new Uint8Array(4)
      new DataView(counter.buffer).setUint32(0, signCount, false)
      const authData = concatBytes(rpIdHash, flags, counter)
      const signedData = concatBytes(authData, sha256(clientDataBytes))
      const rawSig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, new Uint8Array(signedData)))
      const derSig = rawEcdsaToDer(rawSig)
      return {
        id: credentialId,
        rawId: credentialId,
        response: {
          clientDataJSON: toB64Url(clientDataBytes),
          authenticatorData: toB64Url(authData),
          signature: toB64Url(derSig),
        },
      }
    },
  }
}

describe('@prunellejs/auth — Passkeys (WebAuthn L2) (#16)', () => {
  test('passkey client module is strictly browser-pure and isolated from server index.ts', () => {
    const clientSrc = readFileSync(join(import.meta.dir, '../../plugin-auth/src/passkey-client.ts'), 'utf8')
    const indexSrc = readFileSync(join(import.meta.dir, '../../plugin-auth/src/index.ts'), 'utf8')
    expect(clientSrc).not.toMatch(/from ['"](?:node:|bun:|prunelle\/server|prunelle\/config)/)
    expect(indexSrc).not.toContain('passkey-client')
    expect(isPasskeySupported()).toBe(false)
  })

  for (const [label, makeStore] of [
    ['memoryAuthStore', () => memoryAuthStore()],
    ['sqliteAuthStore', () => sqliteAuthStore(':memory:')],
    ...postgresAuthStores(),
  ] as const) {
    test(`${label}: register P-256 passkey, passwordless sign-in, 2FA passkey verify, signCount clone detection, origin/challenge checks, delete & RGPD`, async () => {
      const appDir = minimalApp()

      const store = makeStore()
      const auth = createAuth({
        store,
        secret: 'passkey-test-secret-must-be-at-least-32-bytes!',
        requireEmailVerification: false,
        rateLimit: { max: 100, windowMs: 60_000 },
        totp: true,
        passkeys: { rpName: 'Prunelle Passkey Test' },
      })

      const origin = 'http://localhost'
      const app = await testApp({ root: appDir, plugins: [auth] })
      try {
        const alice = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
        await auth.createUser({ email: 'bob@example.com', password: 'strong-password-bob-123', emailVerified: true })
        const rpId = new URL(origin).hostname
        const authenticator = await createVirtualP256Authenticator()

        app.clearCookies()
        const signInRes = await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' })
        let aliceSession = extractCookie(signInRes, 'pru_session')!
        app.clearCookies()
        const bobSignIn = await app.post('/auth/signin', { email: 'bob@example.com', password: 'strong-password-bob-123' })
        const bobSession = extractCookie(bobSignIn, 'pru_session')!
        app.clearCookies()

        const jsonHeaders = (cookie?: string) => ({
          ...(cookie ? { cookie } : {}),
          'accept': 'application/json',
          'content-type': 'application/json',
          'origin': origin,
        })

        // 1. Register options & reject wrong origin
        const regOpts1 = await app.fetch('/auth/passkeys/register/options', {
          method: 'POST',
          headers: jsonHeaders(aliceSession),
          body: '{}',
        })
        expect(regOpts1.status).toBe(200)
        const regData1 = await regOpts1.json() as { options: { challenge: string, rp: { id: string } } }
        expect(regData1.options.rp.id).toBe(rpId)
        const chCookie1 = extractCookie(regOpts1, 'pru_session_webauthn')!

        const wrongOriginPayload = await authenticator.createRegistration(regData1.options.challenge, 'https://evil.example', rpId, 1)
        const badOriginRes = await app.fetch('/auth/passkeys/register/verify', {
          method: 'POST',
          headers: jsonHeaders(`${aliceSession}; ${chCookie1}`),
          body: JSON.stringify(wrongOriginPayload),
        })
        expect(badOriginRes.status).toBe(400)

        // Single-use challenge replay MUST be rejected even with valid origin
        const replayPayload = await authenticator.createRegistration(regData1.options.challenge, origin, rpId, 1)
        const replayRes = await app.fetch('/auth/passkeys/register/verify', {
          method: 'POST',
          headers: jsonHeaders(`${aliceSession}; ${chCookie1}`),
          body: JSON.stringify(replayPayload),
        })
        expect(replayRes.status).toBe(400)

        // 2. Genuine registration succeeds
        const regOpts2 = await app.fetch('/auth/passkeys/register/options', {
          method: 'POST',
          headers: jsonHeaders(aliceSession),
          body: '{}',
        })
        const regData2 = await regOpts2.json() as { options: { challenge: string } }
        const chCookie2 = extractCookie(regOpts2, 'pru_session_webauthn')!
        const validReg = await authenticator.createRegistration(regData2.options.challenge, origin, rpId, 1)
        const regVerifyRes = await app.fetch('/auth/passkeys/register/verify', {
          method: 'POST',
          headers: jsonHeaders(`${aliceSession}; ${chCookie2}`),
          body: JSON.stringify({ ...validReg, name: 'Test Touch ID' }),
        })
        expect(regVerifyRes.status).toBe(201)
        // A new passkey ends every other session, the one it was added from carrying on under a new cookie (#313)
        const preRegistrationSession = aliceSession
        aliceSession = extractCookie(regVerifyRes, 'pru_session')!
        expect((await app.fetch('/auth/passkeys', { headers: { cookie: preRegistrationSession } })).status).toBe(401)
        const regVerifyJson = await regVerifyRes.json() as { ok: boolean, passkey: { id: string, name: string } }
        expect(regVerifyJson.passkey.id).toBe(authenticator.credentialId)
        expect(regVerifyJson.passkey.name).toBe('Test Touch ID')

        // GET /auth/passkeys lists registered passkeys without exposing publicKeyJwk
        const listRes = await app.fetch('/auth/passkeys', { headers: { cookie: aliceSession } })
        expect(listRes.status).toBe(200)
        const listJson = await listRes.json() as { passkeys: Array<Record<string, unknown>> }
        expect(listJson.passkeys).toHaveLength(1)
        expect(listJson.passkeys[0]!.id).toBe(authenticator.credentialId)
        expect(listJson.passkeys[0]!.publicKeyJwk).toBeUndefined()

        // 3. Passwordless login with genuine P-256 DER ECDSA signature (signCount advances 1 -> 5)
        const loginOptsRes = await app.fetch('/auth/passkeys/login/options', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ email: 'alice@example.com' }),
        })
        expect(loginOptsRes.status).toBe(200)
        const loginOpts = await loginOptsRes.json() as { options: { challenge: string, allowCredentials: Array<{ id: string }> } }
        // Decoy ids fill the list up to 4, so its length does not tell an account with passkeys from one without.
        expect(loginOpts.options.allowCredentials).toHaveLength(4)
        expect(loginOpts.options.allowCredentials.map(c => c.id)).toContain(authenticator.credentialId)
        const loginChCookie = extractCookie(loginOptsRes, 'pru_session_webauthn')!

        // An unknown email and one without passkeys get an answer shaped like alice's, stable per email (#313)
        const credentialsFor = async (email: string) => (await (await app.fetch('/auth/passkeys/login/options', { method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ email }) })).json() as { options: { allowCredentials?: Array<Record<string, unknown>> } }).options.allowCredentials
        for (const email of ['nobody@example.com', 'bob@example.com']) {
          const decoy = await credentialsFor(email)
          expect(decoy?.map(c => Object.keys(c).sort())).toEqual(loginOpts.options.allowCredentials.map(c => Object.keys(c).sort()))
          expect(await credentialsFor(email)).toEqual(decoy)
        }
        expect(await credentialsFor('nobody@example.com')).not.toEqual(await credentialsFor('bob@example.com'))
        app.clearCookies()

        const assertion = await authenticator.createAssertion(loginOpts.options.challenge, origin, rpId, 5)
        const loginVerifyRes = await app.fetch('/auth/passkeys/login/verify', {
          method: 'POST',
          headers: jsonHeaders(loginChCookie),
          body: JSON.stringify(assertion),
        })
        expect(loginVerifyRes.status).toBe(200)
        const loginVerifyJson = await loginVerifyRes.json() as { ok: boolean, user: { email: string } }
        expect(loginVerifyJson.user.email).toBe('alice@example.com')
        const passkeySession = extractCookie(loginVerifyRes, 'pru_session')
        expect(passkeySession).toBeDefined()

        // Verify challenge mismatch fails
        const badChOpts = await app.fetch('/auth/passkeys/login/options', { method: 'POST', headers: jsonHeaders(), body: '{}' })
        const badChCookie = extractCookie(badChOpts, 'pru_session_webauthn')!
        const wrongChAssertion = await authenticator.createAssertion('wrong-challenge-value', origin, rpId, 6)
        const badChVerify = await app.fetch('/auth/passkeys/login/verify', {
          method: 'POST',
          headers: jsonHeaders(badChCookie),
          body: JSON.stringify(wrongChAssertion),
        })
        expect(badChVerify.status).toBe(400)

        // 4. Cloned authenticator rejection: signCount <= previous (5 <= 5 and 3 <= 5) MUST be rejected with 401
        const cloneOpts = await app.fetch('/auth/passkeys/login/options', { method: 'POST', headers: jsonHeaders(), body: '{}' })
        const cloneData = await cloneOpts.json() as { options: { challenge: string } }
        const cloneCookie = extractCookie(cloneOpts, 'pru_session_webauthn')!
        const cloneAssertion = await authenticator.createAssertion(cloneData.options.challenge, origin, rpId, 5)
        const cloneRes = await app.fetch('/auth/passkeys/login/verify', {
          method: 'POST',
          headers: jsonHeaders(cloneCookie),
          body: JSON.stringify(cloneAssertion),
        })
        expect(cloneRes.status).toBe(401)

        // 5. Passkey as second factor (2FA): enable TOTP, sign in with password -> methods lists ['totp', 'passkey'], complete via /auth/passkeys/2fa/verify
        const totpSetup = await auth.setupTotp(alice.id)
        await auth.confirmTotp(alice.id, generateTotpCode(totpSetup.secret))

        const pwSignin = await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' })
        expect(pwSignin.status).toBe(200)
        const pwBody = await pwSignin.json() as { twoFactorRequired: boolean, methods: string[], userId: string }
        expect(pwBody.twoFactorRequired).toBe(true)
        expect(pwBody.methods).toEqual(['totp', 'passkey'])
        const pending2faCookie = extractCookie(pwSignin, 'pru_session_2fa')!

        const twoFaOptsRes = await app.fetch('/auth/passkeys/2fa/options', {
          method: 'POST',
          headers: jsonHeaders(pending2faCookie),
          body: '{}',
        })
        expect(twoFaOptsRes.status).toBe(200)
        const twoFaOpts = await twoFaOptsRes.json() as { options: { challenge: string } }
        const twoFaChCookie = extractCookie(twoFaOptsRes, 'pru_session_webauthn')!
        const twoFaAssertion = await authenticator.createAssertion(twoFaOpts.options.challenge, origin, rpId, 6)
        const twoFaVerifyRes = await app.fetch('/auth/passkeys/2fa/verify', {
          method: 'POST',
          headers: jsonHeaders(`${pending2faCookie}; ${twoFaChCookie}`),
          body: JSON.stringify(twoFaAssertion),
        })
        expect(twoFaVerifyRes.status).toBe(200)
        expect((await twoFaVerifyRes.json() as { user: { email: string } }).user.email).toBe('alice@example.com')
        expect(extractCookie(twoFaVerifyRes, 'pru_session')).toBeDefined()

        // 6. Bob cannot delete Alice's passkey (404), RGPD exportUser includes passkey metadata, deleteUser cascades passkeys
        const bobDelRes = await app.fetch('/auth/passkeys/delete', {
          method: 'POST',
          headers: jsonHeaders(bobSession),
          body: JSON.stringify({ id: authenticator.credentialId }),
        })
        expect(bobDelRes.status).toBe(404)

        const exported = await auth.exportUser(alice.id)
        expect(exported?.passkeys).toHaveLength(1)
        expect(exported!.passkeys![0]!.id).toBe(authenticator.credentialId)
        expect(exported!.passkeys![0]!.name).toBe('Test Touch ID')
        expect(exported!.passkeys![0]!.lastUsedAt).toBeGreaterThan(0)
        expect(JSON.stringify(exported)).not.toContain('publicKeyJwk')

        await auth.deleteUser(alice.id)
        expect(await auth.listPasskeys(alice.id)).toEqual([])
      }
      finally {
        await app.dispose()
        auth.dispose()
      }
    })
  }

  test('passkeys refuse a non-loopback host when neither site nor passkeys.origin is set, as its Host is the client\'s (#313)', async () => {
    const appDir = minimalApp()
    const auth = createAuth({ secret: 'passkey-site-313-secret-32-bytes-ok!', requireEmailVerification: false, rateLimit: false, passkeys: true })
    const app = await testApp({ root: appDir, plugins: [auth] })
    try {
      const options = (origin: string) => app.fetch(`${origin}/auth/passkeys/login/options`, { method: 'POST', headers: { 'accept': 'application/json', 'content-type': 'application/json', origin }, body: '{}' })
      const remote = await options('http://evil.example')
      expect(remote.status).toBe(500)
      expect(await remote.text()).toContain('site')
      expect((await options('http://localhost')).status).toBe(200)
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('passwordless login requires user verification by default, keeps preferred for 2FA, and allows explicit opt-out (#238)', async () => {
    const appDir = minimalApp()

    const origin = 'http://localhost'
    const rpId = new URL(origin).hostname
    const jsonHeaders = (cookie?: string) => ({
      ...(cookie ? { cookie } : {}),
      'accept': 'application/json',
      'content-type': 'application/json',
      'origin': origin,
    })

    // 1. Default config: register & login require UV; 2FA keeps preferred
    const authDefault = createAuth({
      secret: 'passkey-uv-default-secret-32-bytes-ok!',
      requireEmailVerification: false,
      rateLimit: false,
      totp: true,
      passkeys: { rpName: 'UV Default' },
    })
    const appDefault = await testApp({ root: appDir, plugins: [authDefault] })
    try {
      const alice = await authDefault.createUser({ email: 'uv@example.com', password: 'strong-password-uv-123', emailVerified: true })
      const authenticator = await createVirtualP256Authenticator()
      const signin = await appDefault.post('/auth/signin', { email: 'uv@example.com', password: 'strong-password-uv-123' })
      const sessionCookie = extractCookie(signin, 'pru_session')!
      appDefault.clearCookies()

      // Register options request UV=required; UV=0 registration is refused, UV=1 succeeds
      const regOpts = await appDefault.fetch('/auth/passkeys/register/options', { method: 'POST', headers: jsonHeaders(sessionCookie), body: '{}' })
      const regOptsJson = await regOpts.json() as { options: { challenge: string, authenticatorSelection: { userVerification: string } } }
      expect(regOptsJson.options.authenticatorSelection.userVerification).toBe('required')
      const regCh1 = extractCookie(regOpts, 'pru_session_webauthn')!
      const noUvReg = await authenticator.createRegistration(regOptsJson.options.challenge, origin, rpId, 1, false)
      expect((await appDefault.fetch('/auth/passkeys/register/verify', { method: 'POST', headers: jsonHeaders(`${sessionCookie}; ${regCh1}`), body: JSON.stringify(noUvReg) })).status).toBe(400)

      const regOpts2 = await appDefault.fetch('/auth/passkeys/register/options', { method: 'POST', headers: jsonHeaders(sessionCookie), body: '{}' })
      const regOpts2Json = await regOpts2.json() as { options: { challenge: string } }
      const regCh2 = extractCookie(regOpts2, 'pru_session_webauthn')!
      const uvReg = await authenticator.createRegistration(regOpts2Json.options.challenge, origin, rpId, 1, true)
      expect((await appDefault.fetch('/auth/passkeys/register/verify', { method: 'POST', headers: jsonHeaders(`${sessionCookie}; ${regCh2}`), body: JSON.stringify(uvReg) })).status).toBe(201)

      // Passwordless login options request UV=required, and UV=0 assertion is refused
      const loginOpts = await appDefault.fetch('/auth/passkeys/login/options', { method: 'POST', headers: jsonHeaders(), body: '{}' })
      const loginOptsJson = await loginOpts.json() as { options: { challenge: string, userVerification: string } }
      expect(loginOptsJson.options.userVerification).toBe('required')
      const loginCh = extractCookie(loginOpts, 'pru_session_webauthn')!
      const noUvAssertion = await authenticator.createAssertion(loginOptsJson.options.challenge, origin, rpId, 2, false)
      const noUvLogin = await appDefault.fetch('/auth/passkeys/login/verify', { method: 'POST', headers: jsonHeaders(loginCh), body: JSON.stringify(noUvAssertion) })
      expect(noUvLogin.status).toBe(400)

      // Second-factor (2FA) passkey still defaults to preferred and accepts UV=0 assertion
      const totpSetup = await authDefault.setupTotp(alice.id)
      await authDefault.confirmTotp(alice.id, generateTotpCode(totpSetup.secret))
      const pwSignin = await appDefault.post('/auth/signin', { email: 'uv@example.com', password: 'strong-password-uv-123' })
      const pending2fa = extractCookie(pwSignin, 'pru_session_2fa')!
      const twoFaOpts = await appDefault.fetch('/auth/passkeys/2fa/options', { method: 'POST', headers: jsonHeaders(pending2fa), body: '{}' })
      const twoFaOptsJson = await twoFaOpts.json() as { options: { challenge: string, userVerification: string } }
      expect(twoFaOptsJson.options.userVerification).toBe('preferred')
      const twoFaCh = extractCookie(twoFaOpts, 'pru_session_webauthn')!
      const noUv2fa = await authenticator.createAssertion(twoFaOptsJson.options.challenge, origin, rpId, 3, false)
      const twoFaRes = await appDefault.fetch('/auth/passkeys/2fa/verify', { method: 'POST', headers: jsonHeaders(`${pending2fa}; ${twoFaCh}`), body: JSON.stringify(noUv2fa) })
      expect(twoFaRes.status).toBe(200)
    }
    finally {
      await appDefault.dispose()
      authDefault.dispose()
    }

    // 2. Explicit opt-out: userVerification: 'preferred' allows UV=0 passwordless login
    const authOptOut = createAuth({
      secret: 'passkey-uv-optout-secret-32-bytes-ok!!',
      requireEmailVerification: false,
      rateLimit: false,
      passkeys: { rpName: 'UV OptOut', userVerification: 'preferred' },
    })
    const appOptOut = await testApp({ root: appDir, prebuilt: true, plugins: [authOptOut] })
    try {
      await authOptOut.createUser({ email: 'optout@example.com', password: 'strong-password-uv-123', emailVerified: true })
      const authenticator = await createVirtualP256Authenticator()
      const signin = await appOptOut.post('/auth/signin', { email: 'optout@example.com', password: 'strong-password-uv-123' })
      const sessionCookie = extractCookie(signin, 'pru_session')!
      appOptOut.clearCookies()

      const regOpts = await appOptOut.fetch('/auth/passkeys/register/options', { method: 'POST', headers: jsonHeaders(sessionCookie), body: '{}' })
      const regOptsJson = await regOpts.json() as { options: { challenge: string, authenticatorSelection: { userVerification: string } } }
      expect(regOptsJson.options.authenticatorSelection.userVerification).toBe('preferred')
      const regCh = extractCookie(regOpts, 'pru_session_webauthn')!
      const noUvReg = await authenticator.createRegistration(regOptsJson.options.challenge, origin, rpId, 1, false)
      expect((await appOptOut.fetch('/auth/passkeys/register/verify', { method: 'POST', headers: jsonHeaders(`${sessionCookie}; ${regCh}`), body: JSON.stringify(noUvReg) })).status).toBe(201)

      const loginOpts = await appOptOut.fetch('/auth/passkeys/login/options', { method: 'POST', headers: jsonHeaders(), body: '{}' })
      const loginOptsJson = await loginOpts.json() as { options: { challenge: string, userVerification: string } }
      expect(loginOptsJson.options.userVerification).toBe('preferred')
      const loginCh = extractCookie(loginOpts, 'pru_session_webauthn')!
      const noUvAssertion = await authenticator.createAssertion(loginOptsJson.options.challenge, origin, rpId, 2, false)
      const loginRes = await appOptOut.fetch('/auth/passkeys/login/verify', { method: 'POST', headers: jsonHeaders(loginCh), body: JSON.stringify(noUvAssertion) })
      expect(loginRes.status).toBe(200)
    }
    finally {
      await appOptOut.dispose()
      authOptOut.dispose()
    }
  })

  test('passkey sign-in enforces TOTP 2FA when enabled and refuses reusing passkey as second factor (#237)', async () => {
    const appDir = minimalApp()

    const origin = 'http://localhost'
    const rpId = new URL(origin).hostname
    const jsonHeaders = (cookie?: string) => ({
      ...(cookie ? { cookie } : {}),
      'accept': 'application/json',
      'content-type': 'application/json',
      'origin': origin,
    })

    const auth = createAuth({
      secret: 'passkey-totp-237-secret-at-least-32-b!',
      requireEmailVerification: false,
      rateLimit: false,
      totp: true,
      passkeys: { rpName: 'Passkey TOTP' },
    })
    const app = await testApp({ root: appDir, plugins: [auth] })
    try {
      const alice = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-237-123', emailVerified: true })
      const authenticator = await createVirtualP256Authenticator()
      const signin = await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-237-123' })
      const sessionCookie = extractCookie(signin, 'pru_session')!
      app.clearCookies()

      // Register passkey
      const regOpts = await app.fetch('/auth/passkeys/register/options', { method: 'POST', headers: jsonHeaders(sessionCookie), body: '{}' })
      const regData = await regOpts.json() as { options: { challenge: string } }
      const regCh = extractCookie(regOpts, 'pru_session_webauthn')!
      const regPayload = await authenticator.createRegistration(regData.options.challenge, origin, rpId, 1, true)
      expect((await app.fetch('/auth/passkeys/register/verify', { method: 'POST', headers: jsonHeaders(`${sessionCookie}; ${regCh}`), body: JSON.stringify(regPayload) })).status).toBe(201)

      // Enable TOTP
      const totpSetup = await auth.setupTotp(alice.id)
      const { recoveryCodes } = await auth.confirmTotp(alice.id, generateTotpCode(totpSetup.secret))

      // Sign in with passkey -> MUST require TOTP (methods: ['totp'] only, NO pru_session)
      const loginOpts = await app.fetch('/auth/passkeys/login/options', { method: 'POST', headers: jsonHeaders(), body: '{}' })
      const loginData = await loginOpts.json() as { options: { challenge: string } }
      const loginCh = extractCookie(loginOpts, 'pru_session_webauthn')!
      const assertion = await authenticator.createAssertion(loginData.options.challenge, origin, rpId, 2, true)
      const loginRes = await app.fetch('/auth/passkeys/login/verify', { method: 'POST', headers: jsonHeaders(loginCh), body: JSON.stringify(assertion) })
      expect(loginRes.status).toBe(200)
      expect(extractCookie(loginRes, 'pru_session')).toBeUndefined()
      const pendingCookie = extractCookie(loginRes, 'pru_session_2fa')
      expect(pendingCookie).toBeDefined()
      expect(await loginRes.json()).toEqual({ ok: true, twoFactorRequired: true, methods: ['totp'], userId: alice.id })

      // Reusing passkey as 2FA for a passkey sign-in MUST be refused (403)
      const reuse2faOpts = await app.fetch('/auth/passkeys/2fa/options', { method: 'POST', headers: jsonHeaders(pendingCookie), body: '{}' })
      expect(reuse2faOpts.status).toBe(403)

      // Completing via TOTP recovery code opens the session
      const complete = await app.fetch('/auth/totp/verify', {
        method: 'POST',
        headers: jsonHeaders(pendingCookie),
        body: JSON.stringify({ code: recoveryCodes[0]! }),
      })
      expect(complete.status).toBe(200)
      expect(extractCookie(complete, 'pru_session')).toBeDefined()
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('a banned account\'s passkey sign-in answers 403 signin.banned (#557)', async () => {
    const origin = 'http://localhost'
    const rpId = new URL(origin).hostname
    const jsonHeaders = (cookie?: string) => ({ ...(cookie ? { cookie } : {}), 'accept': 'application/json', 'content-type': 'application/json', origin })
    const auth = createAuth({ secret: 'passkey-ban-557-secret-at-least-32-b!', requireEmailVerification: false, rateLimit: false, passkeys: { rpName: 'Passkey ban' } })
    const app = await testApp({ root: minimalApp(), plugins: [auth] })
    try {
      const alice = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-557-123', emailVerified: true })
      const authenticator = await createVirtualP256Authenticator()
      const sessionCookie = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-557-123' }), 'pru_session')!
      app.clearCookies()
      const regOpts = await app.fetch('/auth/passkeys/register/options', { method: 'POST', headers: jsonHeaders(sessionCookie), body: '{}' })
      const regCh = extractCookie(regOpts, 'pru_session_webauthn')!
      const regPayload = await authenticator.createRegistration(((await regOpts.json()) as { options: { challenge: string } }).options.challenge, origin, rpId, 1, true)
      expect((await app.fetch('/auth/passkeys/register/verify', { method: 'POST', headers: jsonHeaders(`${sessionCookie}; ${regCh}`), body: JSON.stringify(regPayload) })).status).toBe(201)

      await auth.banUser(alice.id, { reason: 'spam' })
      const loginOpts = await app.fetch('/auth/passkeys/login/options', { method: 'POST', headers: jsonHeaders(), body: '{}' })
      const loginCh = extractCookie(loginOpts, 'pru_session_webauthn')!
      const assertion = await authenticator.createAssertion(((await loginOpts.json()) as { options: { challenge: string } }).options.challenge, origin, rpId, 2, true)
      const res = await app.fetch('/auth/passkeys/login/verify', { method: 'POST', headers: jsonHeaders(loginCh), body: JSON.stringify(assertion) })
      expect(res.status).toBe(403)
      expect(await res.json()).toMatchObject({ code: 'signin.banned' })
    }
    finally {
      await app.dispose()
      auth.dispose()
    }
  })

  test('refuses non-minimal, negative, zero, and non-minimal-length DER integers in ES256 passkey signatures (#188)', async () => {
    const seq = (...parts: number[][]): Uint8Array => {
      const body = parts.flat()
      return new Uint8Array([0x30, body.length, ...body])
    }

    // Valid minimal positive integers: r = 0x01, s = 0x81 (encoded with single sign-pad 0x00)
    const valid = derToRawEcdsa(seq([0x02, 0x01, 0x01], [0x02, 0x02, 0x00, 0x81]), 32)
    expect(valid[31]).toBe(0x01)
    expect(valid[63]).toBe(0x81)

    // Non-minimal positive integer: 02 02 00 01 (unnecessary leading 0x00 before < 0x80)
    expect(() => derToRawEcdsa(seq([0x02, 0x02, 0x00, 0x01], [0x02, 0x01, 0x01]), 32)).toThrow(/prunelle:/)
    expect(() => derToRawEcdsa(seq([0x02, 0x01, 0x01], [0x02, 0x02, 0x00, 0x7F]), 32)).toThrow(/prunelle:/)
    expect(() => derToRawEcdsa(seq([0x02, 0x03, 0x00, 0x00, 0x81], [0x02, 0x01, 0x01]), 32)).toThrow(/prunelle:/)

    // Negative DER integer: 02 01 81 (MSB set without leading 0x00)
    expect(() => derToRawEcdsa(seq([0x02, 0x01, 0x81], [0x02, 0x01, 0x01]), 32)).toThrow(/prunelle:/)
    expect(() => derToRawEcdsa(seq([0x02, 0x01, 0x01], [0x02, 0x01, 0x80]), 32)).toThrow(/prunelle:/)

    // Zero DER integer: 02 01 00 or 02 02 00 00
    expect(() => derToRawEcdsa(seq([0x02, 0x01, 0x00], [0x02, 0x01, 0x01]), 32)).toThrow(/prunelle:/)
    expect(() => derToRawEcdsa(seq([0x02, 0x02, 0x00, 0x00], [0x02, 0x01, 0x01]), 32)).toThrow(/prunelle:/)

    // Non-minimal long-form DER length (0x81 0x06 for length 6)
    expect(() => derToRawEcdsa(new Uint8Array([0x30, 0x81, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]), 32)).toThrow(/prunelle:/)

    // End-to-end verifyWebAuthnSignature rejects a malleable re-encoding of a genuine P-256 signature
    const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const pubJwk = JSON.stringify(await crypto.subtle.exportKey('jwk', keyPair.publicKey))
    const authData = new Uint8Array(37)
    const clientData = new TextEncoder().encode('{"type":"webauthn.get"}')
    const clientHash = new Uint8Array(new Bun.CryptoHasher('sha256').update(clientData).digest())
    const signedData = concatBytes(authData, clientHash)
    const rawSig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, new Uint8Array(signedData)))
    const canonicalDer = rawEcdsaToDer(rawSig)
    expect(await verifyWebAuthnSignature(pubJwk, COSE_ALG_ES256, canonicalDer, authData, clientData)).toBe(true)

    // Mutate r into either negative (strip required 0x00) or non-minimal (prepend extra 0x00)
    const rLen = canonicalDer[3]!
    const rBytes = canonicalDer.subarray(4, 4 + rLen)
    const sPart = canonicalDer.subarray(4 + rLen)
    const badRBytes = rBytes[0] === 0x00
      ? rBytes.subarray(1) // stripped required 0x00 -> negative
      : concatBytes(new Uint8Array([0x00]), rBytes) // unnecessary 0x00 -> non-minimal
    const mutatedDer = concatBytes(new Uint8Array([0x30, 2 + badRBytes.length + sPart.length, 0x02, badRBytes.length]), badRBytes, sPart)
    await expect(verifyWebAuthnSignature(pubJwk, COSE_ALG_ES256, mutatedDer, authData, clientData)).rejects.toThrow(/prunelle:/)
  })
})

test('#313 a passkey challenge lives in the auth store: it survives a restart and is used once across instances', async () => {
  const appDir = minimalApp()
  const dbPath = join(makeTemp('challenge-store-'), 'auth.db')
  const instance = async () => {
    const auth = createAuth({ store: sqliteAuthStore(dbPath), secret: 'challenge-store-313-secret-at-least-32-bytes!', requireEmailVerification: false, rateLimit: false, passkeys: {} })
    return { auth, app: await testApp({ root: appDir, plugins: [auth] }) }
  }
  const origin = 'http://localhost'
  const post = (app: Awaited<ReturnType<typeof testApp>>, path: string, body: unknown, cookie?: string) => app.fetch(path, { method: 'POST', headers: { ...(cookie ? { cookie } : {}), 'accept': 'application/json', 'content-type': 'application/json', origin }, body: JSON.stringify(body) })
  const authenticator = await createVirtualP256Authenticator()

  const first = await instance()
  let loginOpts: { options: { challenge: string } }
  let challengeCookie: string
  try {
    await first.auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
    const session = extractCookie(await first.app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' }), 'pru_session')!
    first.app.clearCookies()
    const regOpts = await post(first.app, '/auth/passkeys/register/options', {}, session)
    const { options } = await regOpts.json() as { options: { challenge: string } }
    const registered = await post(first.app, '/auth/passkeys/register/verify', await authenticator.createRegistration(options.challenge, origin, 'localhost', 1), `${session}; ${extractCookie(regOpts, 'pru_session_webauthn')!}`)
    expect(registered.status).toBe(201)
    const loginRes = await post(first.app, '/auth/passkeys/login/options', {})
    loginOpts = await loginRes.json() as { options: { challenge: string } }
    challengeCookie = extractCookie(loginRes, 'pru_session_webauthn')!
  }
  finally {
    await first.app.dispose()
    first.auth.dispose()
  }

  const second = await instance()
  const third = await instance()
  try {
    const assertion = await authenticator.createAssertion(loginOpts.options.challenge, origin, 'localhost', 2)
    expect((await post(second.app, '/auth/passkeys/login/verify', assertion, challengeCookie)).status).toBe(200)
    const replay = await authenticator.createAssertion(loginOpts.options.challenge, origin, 'localhost', 3)
    const refused = await post(third.app, '/auth/passkeys/login/verify', replay, challengeCookie)
    expect([refused.status, (await refused.json() as { error: string }).error]).toEqual([400, 'Passkey challenge expired or already used'])
  }
  finally {
    await second.app.dispose()
    second.auth.dispose()
    await third.app.dispose()
    third.auth.dispose()
  }
})

test('#313 registration refuses a malformed passkey: off-curve EC point, small RSA key, duplicate CBOR keys, trailing bytes', async () => {
  const appDir = minimalApp()
  const auth = createAuth({ secret: 'malformed-313-secret-at-least-32-bytes-long!', requireEmailVerification: false, rateLimit: false, passkeys: {} })
  const app = await testApp({ root: appDir, plugins: [auth] })
  const origin = 'http://localhost'
  const sha256 = (data: string | Uint8Array) => new Uint8Array(new Bun.CryptoHasher('sha256').update(data).digest())
  const post = (path: string, body: unknown, cookie: string) => app.fetch(path, { method: 'POST', headers: { cookie, 'accept': 'application/json', 'content-type': 'application/json', origin }, body: JSON.stringify(body) })
  try {
    const alice = await auth.createUser({ email: 'alice@example.com', password: 'strong-password-alice-123', emailVerified: true })
    let session = extractCookie(await app.post('/auth/signin', { email: 'alice@example.com', password: 'strong-password-alice-123' }), 'pru_session')!
    app.clearCookies()
    const register = async (coseKey: Uint8Array, tamper: { authData?: Uint8Array, attestation?: Uint8Array } = {}) => {
      const opts = await post('/auth/passkeys/register/options', {}, session)
      const { options } = await opts.json() as { options: { challenge: string } }
      const credId = crypto.getRandomValues(new Uint8Array(16))
      const credLen = new Uint8Array([0, credId.length])
      const authData = concatBytes(sha256('localhost'), new Uint8Array([0x45]), new Uint8Array(4), new Uint8Array(16), credLen, credId, coseKey, tamper.authData ?? new Uint8Array())
      const attestation = concatBytes(cborMap([[cborText('fmt'), cborText('none')], [cborText('attStmt'), cborMap([])], [cborText('authData'), cborBytes(authData)]]), tamper.attestation ?? new Uint8Array())
      const clientData = new TextEncoder().encode(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin }))
      const res = await post('/auth/passkeys/register/verify', { id: toB64Url(credId), rawId: toB64Url(credId), response: { clientDataJSON: toB64Url(clientData), attestationObject: toB64Url(attestation) } }, `${session}; ${extractCookie(opts, 'pru_session_webauthn')!}`)
      session = extractCookie(res, 'pru_session') ?? session
      return res.status
    }
    const ecKey = async () => {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
      const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
      return [fromB64Url(jwk.x!), fromB64Url(jwk.y!)] as const
    }
    const ec2 = (x: Uint8Array, y: Uint8Array, extra: Array<[Uint8Array, Uint8Array]> = []) => cborMap([[cborInt(1), cborInt(2)], [cborInt(3), cborInt(-7)], [cborInt(-1), cborInt(1)], [cborInt(-2), cborBytes(x)], [cborInt(-3), cborBytes(y)], ...extra])
    const [x, y] = await ecKey()
    const [x2] = await ecKey()

    const smallModulus = crypto.getRandomValues(new Uint8Array(128))
    smallModulus[0] = 0xC1
    expect({
      offCurve: await register(ec2(new Uint8Array(32).fill(1), new Uint8Array(32).fill(1))),
      rsa1024: await register(cborMap([[cborInt(1), cborInt(3)], [cborInt(3), cborInt(-257)], [cborInt(-1), cborBytes(smallModulus)], [cborInt(-2), cborBytes(new Uint8Array([1, 0, 1]))]])),
      duplicateKey: await register(ec2(x, y, [[cborInt(-2), cborBytes(x2)]])),
      trailingAuthData: await register(ec2(x, y), { authData: new Uint8Array([0]) }),
      trailingAttestation: await register(ec2(x, y), { attestation: new Uint8Array([0]) }),
    }).toEqual({ offCurve: 400, rsa1024: 400, duplicateKey: 400, trailingAuthData: 400, trailingAttestation: 400 })
    expect(await auth.listPasskeys(alice.id)).toEqual([])
    expect(await register(ec2(x, y))).toBe(201)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})
