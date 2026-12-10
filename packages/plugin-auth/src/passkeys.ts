// WebAuthn L2 passkey registration and assertion verification (passwordless sign-in + 2FA).

import type { RequestContext } from 'prunelle/server'
import type { SessionManager } from './session'
import type { AuthStore, AuthUser, PasskeyRecord, PasskeySummary, RemovePasskeyResult } from './store'
import { safeEqual } from 'prunelle/server'
import { fromBase64Url, randomToken, sha256Bytes, sha256Hex, signJson, toBase64Url, verifyJson } from './crypto'
import { linkOrigin } from './http'
import { createScopedCookie } from './session-cookie'
import { normalizeEmail, toPasskeySummary } from './store'
import { AuthStoreConflict } from './store-errors'
import { createKeyedLock, waysInLockFor } from './store-ext'
import { COSE_ALG_EDDSA, COSE_ALG_ES256, COSE_ALG_RS256, coseKeyToJwk, decodeCborExact, importPasskeyKey, parseAuthenticatorData, verifyWebAuthnSignature } from './webauthn-crypto'

export const CHALLENGE_TTL_MS = 5 * 60 * 1000
const UTF8_ENCODER = new TextEncoder()
const UTF8_DECODER = new TextDecoder()

export type PasskeyUserVerification = 'required' | 'preferred' | 'discouraged'

export interface PasskeyOptions {
  /** Relying Party ID (defaults to `site` or request hostname). */
  rpId?: string | undefined
  /** Relying Party display name (defaults to `rpId`). */
  rpName?: string | undefined
  /** Expected WebAuthn origin (defaults to `site` or request origin). */
  origin?: string | undefined
  /** Authenticator user verification requirement (default: `'required'` for registration and passwordless login, `'preferred'` for 2FA). */
  userVerification?: PasskeyUserVerification | undefined
}

export interface PasskeyError extends Error {
  status: number
}

function passkeyError(status: number, message: string): PasskeyError {
  const err = new Error(message) as PasskeyError
  err.status = status
  return err
}

interface ChallengeCookiePayload {
  challenge: string
  purpose: 'register' | 'login' | '2fa'
  userId?: string | undefined
  exp: number
}

interface ClientDataPayload {
  type?: unknown
  challenge?: unknown
  origin?: unknown
  crossOrigin?: unknown
}

export interface RegisterVerifyInput {
  id?: string | undefined
  rawId?: string | undefined
  name?: string | undefined
  response: {
    clientDataJSON: string
    attestationObject: string
    transports?: string[] | undefined
  }
}

export interface AssertionVerifyInput {
  id?: string | undefined
  rawId?: string | undefined
  response: {
    clientDataJSON: string
    authenticatorData: string
    signature: string
    userHandle?: string | undefined
  }
}

export interface PasskeyManagerDeps<TUser extends AuthUser = AuthUser> {
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  /** The app's signing secrets, current first, resolved at first use. */
  secrets: () => readonly string[]
  challengeCookieName: string
  getSite: () => string | undefined
  options?: PasskeyOptions | undefined
  isSecureCookie: (ctx: RequestContext) => boolean
  /** Whether a mailer is set, so a verified email is a way in by magic link. */
  emailSignIn?: boolean | undefined
}

export interface PasskeyManager {
  createRegisterOptions(ctx: RequestContext, user: { id: string, email: string, name?: string | undefined }): Promise<Record<string, unknown>>
  verifyRegistration(ctx: RequestContext, userId: string, input: RegisterVerifyInput): Promise<PasskeySummary>
  createAssertionOptions(ctx: RequestContext, purpose: 'login' | '2fa', opts?: { userId?: string | undefined, email?: string | undefined }): Promise<Record<string, unknown>>
  verifyAssertion(ctx: RequestContext, purpose: 'login' | '2fa', input: AssertionVerifyInput, expectedUserId?: string): Promise<{ passkey: PasskeyRecord, userId: string }>
  listPasskeys(userId: string): Promise<PasskeySummary[]>
  deletePasskey(userId: string, credentialId: string): Promise<boolean>
  /** `deletePasskey` unless it is the account's last way in (no password, provider link, other passkey, or verified email with a mailer), checked and removed in one step. */
  removePasskey(userId: string, credentialId: string): Promise<RemovePasskeyResult>
}

function requirePasskeyStore<TUser extends AuthUser>(store: AuthStore<TUser>) {
  if (!store.getPasskey || !store.listPasskeys || !store.createPasskey || !store.updatePasskeyUsage || !store.deletePasskey)
    throw passkeyError(500, 'prunelle: configured AuthStore does not support passkeys')
  return {
    getPasskey: store.getPasskey.bind(store),
    listPasskeys: store.listPasskeys.bind(store),
    createPasskey: store.createPasskey.bind(store),
    updatePasskeyUsage: store.updatePasskeyUsage.bind(store),
    deletePasskey: store.deletePasskey.bind(store),
  }
}

const passkeyLocks = new WeakMap<object, ReturnType<typeof createKeyedLock>>()

function passkeyLockFor(store: object): ReturnType<typeof createKeyedLock> {
  let lock = passkeyLocks.get(store)
  if (lock === undefined) {
    lock = createKeyedLock()
    passkeyLocks.set(store, lock)
  }
  return lock
}

async function claimPasskeyUsage<TUser extends AuthUser>(
  store: AuthStore<TUser>,
  sessions: SessionManager<TUser>,
  credentialId: string,
  signCount: number,
  lastUsedAt: number,
): Promise<boolean> {
  if (store.advancePasskeyUsage)
    return await sessions.observeAsync(store.advancePasskeyUsage(credentialId, signCount, lastUsedAt))
  const ps = requirePasskeyStore(store)
  return passkeyLockFor(store)(credentialId, async () => {
    const latest = await sessions.observeAsync(ps.getPasskey(credentialId))
    if (!latest || (latest.signCount > 0 ? signCount <= latest.signCount : signCount < 0))
      return false
    await sessions.observeAsync(ps.updatePasskeyUsage(credentialId, signCount, lastUsedAt))
    return true
  })
}

function parseClientData(clientDataB64: string, expectedType: string, expectedChallenge: string, expectedOrigin: string): Uint8Array {
  let bytes: Uint8Array
  let parsed: ClientDataPayload
  try {
    bytes = fromBase64Url(clientDataB64)
    parsed = JSON.parse(UTF8_DECODER.decode(bytes)) as ClientDataPayload
  }
  catch {
    throw passkeyError(400, 'Invalid clientDataJSON')
  }
  if (!parsed || typeof parsed !== 'object')
    throw passkeyError(400, 'Invalid clientDataJSON')
  if (parsed.type !== expectedType)
    throw passkeyError(400, `Unexpected WebAuthn ceremony type: expected ${expectedType}`)
  if (typeof parsed.challenge !== 'string' || !safeEqual(parsed.challenge, expectedChallenge))
    throw passkeyError(400, 'WebAuthn challenge mismatch')
  if (typeof parsed.origin !== 'string' || parsed.origin !== expectedOrigin)
    throw passkeyError(400, 'WebAuthn origin mismatch')
  if (parsed.crossOrigin !== undefined && parsed.crossOrigin !== false)
    throw passkeyError(400, 'WebAuthn cross-origin ceremonies are not allowed')
  return bytes
}

function verifyRpIdAndFlags(rpIdHash: Uint8Array, rpId: string, up: boolean, uv: boolean, userVerification: PasskeyUserVerification): void {
  const expectedHash = sha256Bytes(rpId)
  if (!safeEqual(toBase64Url(rpIdHash), toBase64Url(expectedHash)))
    throw passkeyError(400, 'WebAuthn rpIdHash mismatch')
  if (!up)
    throw passkeyError(400, 'WebAuthn user presence flag not set')
  if (userVerification === 'required' && !uv)
    throw passkeyError(400, 'WebAuthn user verification required')
}

interface CeremonyContext {
  expectedChallenge: string
  expectedOrigin: string
  expectedRpId: string
  userVerification: PasskeyUserVerification
}

async function performRegistrationVerify<TUser extends AuthUser>(
  store: AuthStore<TUser>,
  sessions: SessionManager<TUser>,
  userId: string,
  input: RegisterVerifyInput,
  ceremony: CeremonyContext,
): Promise<PasskeySummary> {
  const ps = requirePasskeyStore(store)
  parseClientData(input.response.clientDataJSON, 'webauthn.create', ceremony.expectedChallenge, ceremony.expectedOrigin)

  let authDataBytes: Uint8Array
  try {
    const decoded = decodeCborExact(fromBase64Url(input.response.attestationObject))
    if (!(decoded instanceof Map))
      throw new Error('attestationObject must be a CBOR map')
    const rawAuthData = decoded.get('authData')
    if (!(rawAuthData instanceof Uint8Array))
      throw new Error('attestationObject missing authData')
    authDataBytes = rawAuthData
  }
  catch (err) {
    throw passkeyError(400, err instanceof Error ? err.message : 'Invalid attestationObject')
  }

  let parsed
  try {
    parsed = parseAuthenticatorData(authDataBytes)
  }
  catch (err) {
    throw passkeyError(400, err instanceof Error ? err.message : 'Invalid authenticatorData')
  }

  verifyRpIdAndFlags(parsed.rpIdHash, ceremony.expectedRpId, parsed.up, parsed.uv, ceremony.userVerification)
  if (!parsed.at || !parsed.credentialId || !parsed.cosePublicKey)
    throw passkeyError(400, 'Attested credential data missing from registration')

  let keyInfo: { algorithm: number, jwk: JsonWebKey }
  try {
    keyInfo = coseKeyToJwk(parsed.cosePublicKey)
  }
  catch (err) {
    throw passkeyError(400, err instanceof Error ? err.message : 'Unsupported COSE public key')
  }
  try {
    await importPasskeyKey(keyInfo.jwk, keyInfo.algorithm)
  }
  catch {
    throw passkeyError(400, 'Passkey public key is not a valid key for its algorithm, such as an EC point off the curve')
  }

  const credentialId = toBase64Url(parsed.credentialId)
  const providedId = input.id ?? input.rawId
  if (providedId !== undefined && providedId !== credentialId)
    throw passkeyError(400, 'Credential ID does not match attested credential data')

  const duplicate = await sessions.observeAsync(ps.getPasskey(credentialId))
  if (duplicate)
    throw passkeyError(409, 'Passkey is already registered')

  const transports = Array.isArray(input.response.transports)
    ? input.response.transports.filter((t): t is string => typeof t === 'string')
    : undefined
  const record: PasskeyRecord = {
    id: credentialId,
    userId,
    publicKeyJwk: JSON.stringify(keyInfo.jwk),
    algorithm: keyInfo.algorithm,
    signCount: parsed.signCount,
    ...(transports && transports.length > 0 ? { transports } : {}),
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    ...(parsed.aaguid !== undefined ? { aaguid: parsed.aaguid } : {}),
    createdAt: Date.now(),
  }
  try {
    await sessions.observeAsync(ps.createPasskey(record))
  }
  catch (err) {
    // The same credential registered twice at once passes the check above; the store refuses the second.
    throw err instanceof AuthStoreConflict ? passkeyError(409, 'Passkey is already registered') : err
  }
  return toPasskeySummary(record)
}

async function performAssertionVerify<TUser extends AuthUser>(
  store: AuthStore<TUser>,
  sessions: SessionManager<TUser>,
  input: AssertionVerifyInput,
  ceremony: CeremonyContext,
  expectedUserId?: string,
): Promise<{ passkey: PasskeyRecord, userId: string }> {
  const ps = requirePasskeyStore(store)
  const credentialId = input.id ?? input.rawId
  if (!credentialId)
    throw passkeyError(400, 'Missing credential ID')

  const passkey = await sessions.observeAsync(ps.getPasskey(credentialId))
  if (!passkey)
    throw passkeyError(401, 'Unknown passkey credential')
  if (expectedUserId !== undefined && passkey.userId !== expectedUserId)
    throw passkeyError(401, 'Passkey does not belong to this account')

  const clientDataBytes = parseClientData(input.response.clientDataJSON, 'webauthn.get', ceremony.expectedChallenge, ceremony.expectedOrigin)
  const authDataBytes = fromBase64Url(input.response.authenticatorData)
  const signatureBytes = fromBase64Url(input.response.signature)

  let parsed
  try {
    parsed = parseAuthenticatorData(authDataBytes)
  }
  catch (err) {
    throw passkeyError(400, err instanceof Error ? err.message : 'Invalid authenticatorData')
  }

  verifyRpIdAndFlags(parsed.rpIdHash, ceremony.expectedRpId, parsed.up, parsed.uv, ceremony.userVerification)

  let signatureValid = false
  try {
    signatureValid = await verifyWebAuthnSignature(passkey.publicKeyJwk, passkey.algorithm, signatureBytes, authDataBytes, clientDataBytes)
  }
  catch {
    signatureValid = false
  }
  if (!signatureValid)
    throw passkeyError(401, 'Invalid passkey signature')

  const now = Date.now()
  const advanced = await claimPasskeyUsage(store, sessions, passkey.id, parsed.signCount, now)
  if (!advanced)
    throw passkeyError(401, 'Passkey signature counter mismatch (possible cloned authenticator)')
  return { passkey: { ...passkey, signCount: parsed.signCount, lastUsedAt: now }, userId: passkey.userId }
}

// A login by email lists at least this many credentials, decoys filling up what the account lacks, so the count tells no one an account with up to this many passkeys from one with none; an account with more shows its real count.
const LOGIN_ENTRIES = 4

// A credential id no authenticator holds, the same on every call for one email, 32 bytes or 64 like the ids platform and security-key authenticators issue (not the 16 few do).
function decoyCredentialId(secret: string, email: string, index = 0): string {
  const digest = (part: number): Uint8Array => new Bun.CryptoHasher('sha256', secret).update(`passkey-decoy:${index}:${part}:${normalizeEmail(email)}`).digest()
  const first = digest(0)
  return toBase64Url(first[0]! % 4 === 0 ? Buffer.concat([first, digest(1)]) : first)
}

export function createPasskeyManager<TUser extends AuthUser = AuthUser>(deps: PasskeyManagerDeps<TUser>): PasskeyManager {
  const { store, sessions, secrets, challengeCookieName, getSite, options, isSecureCookie, emailSignIn = false } = deps
  const challengeCookie = createScopedCookie(challengeCookieName, isSecureCookie)
  const userVerificationFor = (purpose: 'register' | 'login' | '2fa'): PasskeyUserVerification =>
    options?.userVerification ?? (purpose === '2fa' ? 'preferred' : 'required')

  function resolveExpectedOrigin(ctx: RequestContext): string {
    const origin = options?.origin ?? linkOrigin(getSite(), ctx.url)
    if (origin === undefined)
      throw passkeyError(500, 'prunelle: passkeys need the app\'s origin, which the Host header cannot be trusted for: set site in prunelle.config.ts (or passkeys.origin in createAuth())')
    return origin
  }

  function resolveRpId(ctx: RequestContext): string {
    return options?.rpId ?? new URL(resolveExpectedOrigin(ctx)).hostname
  }

  // The challenge is a single-use token of the store, so another instance or a restart sees it, and pruneExpired drops the unused ones.
  async function issueChallenge(ctx: RequestContext, purpose: 'register' | 'login' | '2fa', userId?: string): Promise<string> {
    const challenge = randomToken(32)
    const exp = Date.now() + CHALLENGE_TTL_MS
    await sessions.observeAsync(store.createToken({ tokenHash: sha256Hex(challenge), email: '', kind: 'passkey-challenge', expiresAt: exp }))
    const payload: ChallengeCookiePayload = {
      challenge,
      purpose,
      ...(userId !== undefined ? { userId } : {}),
      exp,
    }
    challengeCookie.set(ctx, signJson(secrets()[0]!, 'webauthn', payload), Math.floor(CHALLENGE_TTL_MS / 1000))
    return challenge
  }

  async function consumeChallenge(ctx: RequestContext, purpose: 'register' | 'login' | '2fa', expectedUserId?: string): Promise<string> {
    const raw = challengeCookie.read(ctx)
    challengeCookie.clear(ctx)
    if (!raw)
      throw passkeyError(400, 'Missing passkey challenge')
    const payload = verifyJson<ChallengeCookiePayload>(secrets(), 'webauthn', raw)
    const now = Date.now()
    if (!payload || payload.exp <= now || payload.purpose !== purpose)
      throw passkeyError(400, 'Invalid or expired passkey challenge')
    if (expectedUserId !== undefined && payload.userId !== expectedUserId)
      throw passkeyError(400, 'Passkey challenge does not match user')
    const stored = await sessions.observeAsync(store.consumeToken(sha256Hex(payload.challenge), 'passkey-challenge'))
    if (stored === undefined || stored.expiresAt <= now)
      throw passkeyError(400, 'Passkey challenge expired or already used')
    return payload.challenge
  }

  async function ceremonyFor(ctx: RequestContext, purpose: 'register' | 'login' | '2fa', expectedUserId?: string): Promise<CeremonyContext> {
    return {
      expectedChallenge: await consumeChallenge(ctx, purpose, expectedUserId),
      expectedOrigin: resolveExpectedOrigin(ctx),
      expectedRpId: resolveRpId(ctx),
      userVerification: userVerificationFor(purpose),
    }
  }

  return {
    async createRegisterOptions(ctx, user) {
      const ps = requirePasskeyStore(store)
      const existing = await sessions.observeAsync(ps.listPasskeys(user.id))
      const rpId = resolveRpId(ctx)
      const rpName = options?.rpName ?? rpId
      const challenge = await issueChallenge(ctx, 'register', user.id)
      return {
        challenge,
        rp: { name: rpName, id: rpId },
        user: {
          id: toBase64Url(UTF8_ENCODER.encode(user.id)),
          name: user.email,
          displayName: user.name ?? user.email,
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: COSE_ALG_ES256 },
          { type: 'public-key', alg: COSE_ALG_RS256 },
          { type: 'public-key', alg: COSE_ALG_EDDSA },
        ],
        timeout: CHALLENGE_TTL_MS,
        attestation: 'none',
        authenticatorSelection: {
          residentKey: 'preferred',
          userVerification: userVerificationFor('register'),
        },
        excludeCredentials: existing.map(p => ({
          type: 'public-key',
          id: p.id,
          ...(p.transports ? { transports: p.transports } : {}),
        })),
      }
    },

    async verifyRegistration(ctx, userId, input) {
      return performRegistrationVerify(store, sessions, userId, input, await ceremonyFor(ctx, 'register', userId))
    },

    async createAssertionOptions(ctx, purpose, opts) {
      const ps = requirePasskeyStore(store)
      const rpId = resolveRpId(ctx)
      let allowCredentials: Array<{ type: 'public-key', id: string, transports?: string[] | undefined }> | undefined

      if (purpose === '2fa' && opts?.userId !== undefined) {
        const list = await sessions.observeAsync(ps.listPasskeys(opts.userId))
        if (list.length === 0)
          throw passkeyError(400, 'No passkeys registered for this account')
        allowCredentials = list.map(p => ({
          type: 'public-key',
          id: p.id,
          ...(p.transports ? { transports: p.transports } : {}),
        }))
      }
      else if (opts?.email) {
        // The same shape whether the email has passkeys, has none or is unknown, so the answer never tells which: no transports, and decoy ids filling up to LOGIN_ENTRIES.
        const user = await sessions.observeAsync(store.getUserByEmail(opts.email))
        const list = user ? await sessions.observeAsync(ps.listPasskeys(user.id)) : []
        const ids = list.map(p => p.id)
        for (let index = 0; ids.length < LOGIN_ENTRIES; index++)
          ids.push(decoyCredentialId(secrets()[0]!, opts.email, index))
        allowCredentials = ids.map(id => ({ type: 'public-key', id }))
      }

      const challenge = await issueChallenge(ctx, purpose, opts?.userId)
      return {
        challenge,
        timeout: CHALLENGE_TTL_MS,
        rpId,
        userVerification: userVerificationFor(purpose),
        ...(allowCredentials !== undefined ? { allowCredentials } : {}),
      }
    },

    async verifyAssertion(ctx, purpose, input, expectedUserId) {
      return performAssertionVerify(store, sessions, input, await ceremonyFor(ctx, purpose, expectedUserId), expectedUserId)
    },

    async listPasskeys(userId) {
      const ps = requirePasskeyStore(store)
      const list = await sessions.observeAsync(ps.listPasskeys(userId))
      return list.map(toPasskeySummary)
    },

    async deletePasskey(userId, credentialId) {
      const ps = requirePasskeyStore(store)
      return await sessions.observeAsync(ps.deletePasskey(userId, credentialId))
    },

    async removePasskey(userId, credentialId) {
      const ps = requirePasskeyStore(store)
      if (store.deletePasskeyIfOtherWayIn)
        return await sessions.observeAsync(store.deletePasskeyIfOtherWayIn(userId, credentialId, { email: emailSignIn }))
      return waysInLockFor(store)(userId, async () => {
        const own = await sessions.observeAsync(ps.listPasskeys(userId))
        if (!own.some(p => p.id === credentialId))
          return 'not-found'
        const user = await sessions.observeAsync(store.getUserById(userId))
        const otherWay = own.length > 1 || user?.passwordHash !== undefined || (emailSignIn && user?.emailVerified === true)
          || ((await sessions.observeAsync(store.listOAuthAccounts?.(userId))) ?? []).length > 0
        if (!otherWay)
          return 'last-way-in'
        await sessions.observeAsync(ps.deletePasskey(userId, credentialId))
        return 'deleted'
      })
    },
  }
}
