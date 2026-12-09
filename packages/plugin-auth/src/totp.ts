// Pure RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30s period, ±1 step window), AES-256-GCM secret encryption,
// single-use recovery codes, and signed pending-2FA cookie helpers.

import type { RequestContext } from 'prunelle/server'
import type { SessionManager } from './session'
import type { AuthStore, AuthUser, RecoveryCodeRecord } from './store'
import { safeEqual, wantsJson } from 'prunelle/server'
import { decryptSecret, encryptSecret, needsReencryption, randomToken, sha256Hex, signJson, verifyJson } from './crypto'
import { createScopedCookie } from './session-cookie'
import { createKeyedLock } from './store-ext'

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const TOTP_PERIOD_SECONDS = 30
const TOTP_DIGITS = 6
const RECOVERY_CODE_COUNT = 10
export const PENDING_2FA_TTL_MS = 5 * 60 * 1000

export type TwoFactorMethod = 'totp' | 'passkey'

export interface TotpOptions {
  /** Issuer label displayed in authenticator apps (defaults to `site` hostname or `'Prunelle'`). */
  issuer?: string | undefined
  /** Path HTML form sign-ins redirect to when 2FA is required (default: `${basePath}/totp/verify`). */
  verifyPath?: string | undefined
}

export interface PendingTwoFactor {
  userId: string
  redirect: string
  methods: TwoFactorMethod[]
  exp: number
}

export function base32Encode(bytes: Uint8Array): string {
  let out = ''
  let bits = 0
  let value = 0
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!
      bits -= 5
    }
  }
  if (bits > 0)
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!
  return out
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/[\s=-]+/g, '')
  const out: number[] = []
  let bits = 0
  let value = 0
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]!)
    if (idx === -1)
      throw new Error('prunelle: invalid base32 character in TOTP secret')
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xFF)
      bits -= 8
    }
  }
  return new Uint8Array(out)
}

export function generateTotpSecret(): string {
  const bytes = new Uint8Array(20)
  crypto.getRandomValues(bytes)
  return base32Encode(bytes)
}

export function generateTotpCode(secretBase32: string, timestampMs = Date.now()): string {
  const key = base32Decode(secretBase32)
  const step = Math.floor(timestampMs / 1000 / TOTP_PERIOD_SECONDS)
  const counter = new Uint8Array(8)
  const view = new DataView(counter.buffer)
  view.setUint32(0, Math.floor(step / 0x1_0000_0000), false)
  view.setUint32(4, step >>> 0, false)

  const digest = new Uint8Array(new Bun.CryptoHasher('sha1', key).update(counter).digest())
  const offset = digest[19]! & 0x0F
  const binary = ((digest[offset]! & 0x7F) << 24)
    | ((digest[offset + 1]! & 0xFF) << 16)
    | ((digest[offset + 2]! & 0xFF) << 8)
    | (digest[offset + 3]! & 0xFF)
  const code = binary % (10 ** TOTP_DIGITS)
  return String(code).padStart(TOTP_DIGITS, '0')
}

export function buildOtpauthUrl(issuer: string, email: string, secretBase32: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secretBase32)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`
}

function matchTotpStep(secretBase32: string, rawCode: string, nowMs: number, lastUsedStep?: number): number | undefined {
  const clean = rawCode.replace(/[\s-]+/g, '')
  if (!/^\d{6}$/.test(clean))
    return undefined
  const currentStep = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS)
  for (const offset of [-1, 0, 1]) {
    const step = currentStep + offset
    if (lastUsedStep !== undefined && step <= lastUsedStep)
      continue
    const expected = generateTotpCode(secretBase32, step * TOTP_PERIOD_SECONDS * 1000)
    if (safeEqual(clean, expected))
      return step
  }
  return undefined
}

function normalizeRecoveryCode(code: string): string {
  return code.replace(/[\s-]+/g, '').toUpperCase()
}

// A code has 40 bits, which a leaked salted SHA-256 gives up in hours: the hash is keyed with the app secret, so the database alone checks nothing. A salt without the prefix is a code stored before, hashed unkeyed.
const KEYED_SALT_PREFIX = 'k1.'

function recoveryCodeHash(secret: string, salt: string, normalized: string): string {
  if (!salt.startsWith(KEYED_SALT_PREFIX))
    return sha256Hex(`${salt}:${normalized}`)
  return new Bun.CryptoHasher('sha256', `prunelle-auth-recovery:${secret}`).update(`${salt}:${normalized}`).digest('hex')
}

function generateRecoveryCodeBatch(userId: string, secret: string): { plain: string[], records: RecoveryCodeRecord[] } {
  const now = Date.now()
  const plain: string[] = []
  const records: RecoveryCodeRecord[] = []
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) {
    const bytes = new Uint8Array(8)
    crypto.getRandomValues(bytes)
    let raw = ''
    for (let j = 0; j < 8; j++)
      raw += RECOVERY_ALPHABET[bytes[j]! & 31]!
    const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`
    const salt = `${KEYED_SALT_PREFIX}${randomToken(16)}`
    plain.push(formatted)
    records.push({
      id: crypto.randomUUID(),
      userId,
      codeHash: recoveryCodeHash(secret, salt, raw),
      salt,
      createdAt: now,
    })
  }
  return { plain, records }
}

export interface TotpManagerDeps<TUser extends AuthUser = AuthUser> {
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  /** The app's secrets, current first, resolved at first use: the current one makes, each one opens what it made. */
  secrets: () => readonly string[]
  twoFactorCookieName: string
  getDefaultIssuer: () => string
  isSecureCookie: (ctx: RequestContext) => boolean
  totpEnabled: boolean
  passkeysEnabled: boolean
}

export interface TotpManager {
  setupTotp(userId: string, opts?: { issuer?: string | undefined }): Promise<{ secret: string, otpauthUrl: string }>
  confirmTotp(userId: string, code: string): Promise<{ enabled: true, recoveryCodes: string[] }>
  verifyTotp(userId: string, code: string): Promise<{ valid: boolean, method?: 'totp' | 'recovery' | undefined }>
  disableTotp(userId: string, code: string): Promise<boolean>
  regenerateRecoveryCodes(userId: string): Promise<string[]>
  getTwoFactorMethods(userId: string): Promise<TwoFactorMethod[]>
  issuePendingCookie(ctx: RequestContext, userId: string, redirect: string, methods: TwoFactorMethod[]): void
  readPendingCookie(ctx: RequestContext): PendingTwoFactor | undefined
  clearPendingCookie(ctx: RequestContext): void
}

function requireTotpStore<TUser extends AuthUser>(store: AuthStore<TUser>) {
  if (!store.getTotp || !store.setTotp || !store.deleteTotp || !store.listRecoveryCodes || !store.setRecoveryCodes || !store.consumeRecoveryCode || !store.deleteRecoveryCodes)
    throw new Error('prunelle: configured AuthStore does not support TOTP')
  return {
    getTotp: store.getTotp.bind(store),
    setTotp: store.setTotp.bind(store),
    deleteTotp: store.deleteTotp.bind(store),
    listRecoveryCodes: store.listRecoveryCodes.bind(store),
    setRecoveryCodes: store.setRecoveryCodes.bind(store),
    consumeRecoveryCode: store.consumeRecoveryCode.bind(store),
    deleteRecoveryCodes: store.deleteRecoveryCodes.bind(store),
  }
}

export function respondTwoFactorChallenge(
  totp: Pick<TotpManager, 'issuePendingCookie'>,
  ctx: RequestContext,
  userId: string,
  redirectTarget: string,
  twoFactorRedirect: string,
  methods: TwoFactorMethod[],
  redirectStatus: 302 | 303 = 303,
): Response {
  totp.issuePendingCookie(ctx, userId, redirectTarget, methods)
  if (wantsJson(ctx.request))
    return ctx.json({ ok: true, twoFactorRequired: true, methods, userId }, { status: 200 })
  const sep = twoFactorRedirect.includes('?') ? '&' : '?'
  return ctx.redirect(`${twoFactorRedirect}${sep}next=${encodeURIComponent(redirectTarget)}`, redirectStatus)
}

function createPendingCookieHelpers(
  secrets: () => readonly string[],
  twoFactorCookieName: string,
  isSecureCookie: (ctx: RequestContext) => boolean,
): Pick<TotpManager, 'issuePendingCookie' | 'readPendingCookie' | 'clearPendingCookie'> {
  const cookie = createScopedCookie(twoFactorCookieName, isSecureCookie)
  return {
    issuePendingCookie(ctx, userId, redirect, methods) {
      const payload: PendingTwoFactor = {
        userId,
        redirect,
        methods,
        exp: Date.now() + PENDING_2FA_TTL_MS,
      }
      cookie.set(ctx, signJson(secrets()[0]!, '2fa', payload), Math.floor(PENDING_2FA_TTL_MS / 1000))
    },

    readPendingCookie(ctx) {
      const raw = cookie.read(ctx)
      if (!raw)
        return undefined
      const parsed = verifyJson<PendingTwoFactor>(secrets(), '2fa', raw)
      if (!parsed || parsed.exp <= Date.now() || !parsed.userId)
        return undefined
      return parsed
    },

    clearPendingCookie(ctx) {
      cookie.clear(ctx)
    },
  }
}

export function createTotpManager<TUser extends AuthUser = AuthUser>(deps: TotpManagerDeps<TUser>): TotpManager {
  const { store, sessions, secrets, twoFactorCookieName, getDefaultIssuer, isSecureCookie, totpEnabled, passkeysEnabled } = deps
  const withUserLock = createKeyedLock()

  async function tryConsumeRecoveryCode(userId: string, rawCode: string): Promise<boolean> {
    const ts = requireTotpStore(store)
    const normalized = normalizeRecoveryCode(rawCode)
    if (normalized.length < 6)
      return false
    const records = await sessions.observeAsync(ts.listRecoveryCodes(userId))
    for (const rec of records) {
      // A code made before a rotation is keyed with a retired secret, so each one is tried.
      if (secrets().some(secret => safeEqual(recoveryCodeHash(secret, rec.salt, normalized), rec.codeHash))) {
        const consumed = await sessions.observeAsync(ts.consumeRecoveryCode(rec.id))
        if (consumed)
          return true
      }
    }
    return false
  }

  async function claimTotpStep(userId: string, encryptedSecret: string, matchedStep: number): Promise<boolean> {
    const now = Date.now()
    if (store.advanceTotpStep)
      return await sessions.observeAsync(store.advanceTotpStep(userId, matchedStep, now))
    return withUserLock(userId, async () => {
      const ts = requireTotpStore(store)
      const latest = await sessions.observeAsync(ts.getTotp(userId))
      if (!latest || !latest.enabled || latest.encryptedSecret !== encryptedSecret)
        return false
      if (latest.lastUsedStep !== undefined && matchedStep <= latest.lastUsedStep)
        return false
      await sessions.observeAsync(ts.setTotp({ ...latest, lastUsedStep: matchedStep, updatedAt: now }))
      return true
    })
  }

  // A seed made under a retired secret, or by 0.11 without the user bound in, is written again under the current one the first time it is used; a failure leaves it as it was, still readable.
  async function reencryptSeed(ts: ReturnType<typeof requireTotpStore>, userId: string, stored: string, plainSecret: string): Promise<void> {
    if (!needsReencryption(secrets()[0]!, stored))
      return
    try {
      const encryptedSecret = await encryptSecret(secrets()[0]!, plainSecret, userId)
      await withUserLock(userId, async () => {
        const latest = await sessions.observeAsync(ts.getTotp(userId))
        if (latest?.encryptedSecret === stored)
          await sessions.observeAsync(ts.setTotp({ ...latest, encryptedSecret, updatedAt: Date.now() }))
      })
    }
    catch (err) {
      console.error('[prunelle/auth] could not write a TOTP seed again under the current secret:', err)
    }
  }

  async function verifyTotp(userId: string, code: string): Promise<{ valid: boolean, method?: 'totp' | 'recovery' | undefined }> {
    const ts = requireTotpStore(store)
    const record = await sessions.observeAsync(ts.getTotp(userId))
    if (!record || !record.enabled)
      return { valid: false }

    const plainSecret = await decryptSecret(secrets(), record.encryptedSecret, userId)
    const matchedStep = matchTotpStep(plainSecret, code, Date.now(), record.lastUsedStep)
    if (matchedStep !== undefined) {
      const claimed = await claimTotpStep(userId, record.encryptedSecret, matchedStep)
      if (claimed)
        await reencryptSeed(ts, userId, record.encryptedSecret, plainSecret)
      return claimed ? { valid: true, method: 'totp' } : { valid: false }
    }

    if (await tryConsumeRecoveryCode(userId, code))
      return { valid: true, method: 'recovery' }

    return { valid: false }
  }

  return {
    async setupTotp(userId, opts) {
      const ts = requireTotpStore(store)
      const user = await sessions.observeAsync(store.getUserById(userId))
      if (!user)
        throw new Error('prunelle: user not found')
      const existing = await sessions.observeAsync(ts.getTotp(userId))
      if (existing?.enabled)
        throw new Error('prunelle: TOTP is already enabled for this account')

      const base32Secret = generateTotpSecret()
      const encryptedSecret = await encryptSecret(secrets()[0]!, base32Secret, userId)
      const now = Date.now()
      await sessions.observeAsync(ts.setTotp({
        userId,
        encryptedSecret,
        enabled: false,
        createdAt: now,
        updatedAt: now,
      }))
      const issuer = opts?.issuer?.trim() || getDefaultIssuer()
      return {
        secret: base32Secret,
        otpauthUrl: buildOtpauthUrl(issuer, user.email, base32Secret),
      }
    },

    async confirmTotp(userId, code) {
      const ts = requireTotpStore(store)
      const record = await sessions.observeAsync(ts.getTotp(userId))
      if (!record)
        throw new Error('prunelle: no pending TOTP enrollment found')
      if (record.enabled)
        throw new Error('prunelle: TOTP is already enabled for this account')

      const plainSecret = await decryptSecret(secrets(), record.encryptedSecret, userId)
      const matchedStep = matchTotpStep(plainSecret, code, Date.now())
      if (matchedStep === undefined)
        throw new Error('prunelle: invalid TOTP verification code')

      const { plain, records } = generateRecoveryCodeBatch(userId, secrets()[0]!)
      const confirmed = { ...record, enabled: true, lastUsedStep: matchedStep, updatedAt: Date.now() }
      if (store.enableTotp) {
        await sessions.observeAsync(store.enableTotp(confirmed, records))
      }
      else {
        // The codes go first: a failure between the two writes leaves the enrollment pending, not enabled without codes.
        await sessions.observeAsync(ts.setRecoveryCodes(userId, records))
        await sessions.observeAsync(ts.setTotp(confirmed))
      }
      return { enabled: true, recoveryCodes: plain }
    },

    verifyTotp,

    async disableTotp(userId, code) {
      const ts = requireTotpStore(store)
      const result = await verifyTotp(userId, code)
      if (!result.valid)
        return false
      await withUserLock(userId, async () => {
        await sessions.observeAsync(ts.deleteTotp(userId))
        await sessions.observeAsync(ts.deleteRecoveryCodes(userId))
      })
      return true
    },

    async regenerateRecoveryCodes(userId) {
      const ts = requireTotpStore(store)
      const record = await sessions.observeAsync(ts.getTotp(userId))
      if (!record || !record.enabled)
        throw new Error('prunelle: TOTP is not enabled for this account')
      const { plain, records } = generateRecoveryCodeBatch(userId, secrets()[0]!)
      await sessions.observeAsync(ts.setRecoveryCodes(userId, records))
      return plain
    },

    async getTwoFactorMethods(userId) {
      if (!totpEnabled || !store.getTotp)
        return []
      const record = await sessions.observeAsync(store.getTotp(userId))
      if (!record?.enabled)
        return []
      const methods: TwoFactorMethod[] = ['totp']
      if (passkeysEnabled && store.listPasskeys) {
        const passkeys = await sessions.observeAsync(store.listPasskeys(userId))
        if (passkeys.length > 0)
          methods.push('passkey')
      }
      return methods
    },

    ...createPendingCookieHelpers(secrets, twoFactorCookieName, isSecureCookie),
  }
}
