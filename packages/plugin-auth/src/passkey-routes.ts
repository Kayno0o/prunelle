// HTTP routes for WebAuthn passkeys: registration, passwordless login, 2FA verification, listing, and deletion.

import type { RequestContext } from 'prunelle/server'
import type { AuthFormMessages } from './form-messages'
import type { AuthLimits, AuthRouteRegistrar } from './http'
import type { AssertionVerifyInput, PasskeyError, PasskeyManager, RegisterVerifyInput } from './passkeys'
import type { SecurityService } from './security'
import type { SessionManager } from './session'
import type { StepUp } from './step-up'
import type { AuthStore, AuthUser } from './store'
import type { TotpManager } from './totp'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { keepOnlyThisSession, refuse } from './account'
import { AuthBanned } from './events'
import { fail, parseJsonBody } from './http'
import { AuthRefusal } from './hooks'
import { toPublicUser } from './store'
import { respondTwoFactorChallenge } from './totp'

export interface PasskeyRoutesDeps<TUser extends AuthUser = AuthUser> {
  authRoute: AuthRouteRegistrar
  limits: AuthLimits
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  stepUp: StepUp<TUser>
  passkeys: PasskeyManager
  totp: TotpManager
  twoFactorRedirect: string
  defaultRedirect: string
  requireEmailVerification: boolean
  security: SecurityService
  messages: AuthFormMessages
}

// The step-up proof a JSON body carries next to the passkey's own fields.
function stringFields(body: Record<string, unknown>): { currentPassword?: string, code?: string } {
  return {
    ...(typeof body.currentPassword === 'string' ? { currentPassword: body.currentPassword } : {}),
    ...(typeof body.code === 'string' ? { code: body.code } : {}),
  }
}

function respondPasskeyErr(ctx: RequestContext, err: unknown): Response {
  // The route registrar answers a ban or a refusal like every other sign-in path.
  if (err instanceof AuthBanned || err instanceof AuthRefusal)
    throw err
  const pe = err as Partial<PasskeyError>
  const status = typeof pe?.status === 'number' ? pe.status : 400
  const message = err instanceof Error ? err.message : 'Passkey verification failed'
  return fail(ctx, status, message)
}

function asRegisterInput(body: Record<string, unknown>): RegisterVerifyInput | undefined {
  const resp = body.response
  if (resp === null || typeof resp !== 'object' || Array.isArray(resp))
    return undefined
  const r = resp as Record<string, unknown>
  if (typeof r.clientDataJSON !== 'string' || typeof r.attestationObject !== 'string')
    return undefined
  const transports = Array.isArray(r.transports) ? r.transports.filter((t): t is string => typeof t === 'string') : undefined
  return {
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
    ...(typeof body.rawId === 'string' ? { rawId: body.rawId } : {}),
    ...(typeof body.name === 'string' ? { name: body.name } : {}),
    response: {
      clientDataJSON: r.clientDataJSON,
      attestationObject: r.attestationObject,
      ...(transports !== undefined ? { transports } : {}),
    },
  }
}

function asAssertionInput(body: Record<string, unknown>): AssertionVerifyInput | undefined {
  const resp = body.response
  if (resp === null || typeof resp !== 'object' || Array.isArray(resp))
    return undefined
  const r = resp as Record<string, unknown>
  if (typeof r.clientDataJSON !== 'string' || typeof r.authenticatorData !== 'string' || typeof r.signature !== 'string')
    return undefined
  return {
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
    ...(typeof body.rawId === 'string' ? { rawId: body.rawId } : {}),
    response: {
      clientDataJSON: r.clientDataJSON,
      authenticatorData: r.authenticatorData,
      signature: r.signature,
      ...(typeof r.userHandle === 'string' ? { userHandle: r.userHandle } : {}),
    },
  }
}

// Adding a passkey: a fresh sign-in, and for an account with TOTP a current code too.
function registerEnrollmentRoutes<TUser extends AuthUser>({ authRoute, store, sessions, stepUp, passkeys, security }: PasskeyRoutesDeps<TUser>): void {
  authRoute('POST', '/passkeys/register/options', { limit: 'passkey-reg' }, async (ctx) => {
    const raw = await parseJsonBody(ctx)
    if (raw instanceof Response)
      return raw
    // A code proves one call, and `/register/verify` checks it, so a code sent here is not spent on a session that is not fresh.
    const resolved = await stepUp(ctx, stringFields(raw), { codeChecked: true })
    if (resolved instanceof Response)
      return resolved
    try {
      const options = await passkeys.createRegisterOptions(ctx, resolved.user)
      return ctx.json({ ok: true, options }, { status: 200 })
    }
    catch (err) {
      return respondPasskeyErr(ctx, err)
    }
  })

  authRoute('POST', '/passkeys/register/verify', { limit: 'passkey-reg' }, async (ctx) => {
    const raw = await parseJsonBody(ctx)
    if (raw instanceof Response)
      return raw
    const resolved = await stepUp(ctx, stringFields(raw), { secondFactor: true })
    if (resolved instanceof Response)
      return resolved
    const input = asRegisterInput(raw)
    if (!input)
      return fail(ctx, 400, 'Invalid passkey registration payload')
    try {
      const passkey = await passkeys.verifyRegistration(ctx, resolved.user.id, input)
      await security.record(resolved.user.id, 'passkey.added', { ctx })
      await keepOnlyThisSession(ctx, sessions, store, resolved.user.id)
      return ctx.json({ ok: true, passkey }, { status: 201 })
    }
    catch (err) {
      return respondPasskeyErr(ctx, err)
    }
  })
}

export function registerPasskeyRoutes<TUser extends AuthUser = AuthUser>(deps: PasskeyRoutesDeps<TUser>): void {
  const { authRoute, limits, store, sessions, stepUp, passkeys, totp, twoFactorRedirect, defaultRedirect, requireEmailVerification } = deps

  registerEnrollmentRoutes(deps)

  authRoute('POST', '/passkeys/login/options', { limit: 'passkey-login' }, async (ctx) => {
    const raw = await parseJsonBody(ctx)
    if (raw instanceof Response)
      return raw
    const email = typeof raw.email === 'string' && raw.email.trim() ? raw.email.trim() : undefined
    try {
      const options = await passkeys.createAssertionOptions(ctx, 'login', { email })
      return ctx.json({ ok: true, options }, { status: 200 })
    }
    catch (err) {
      return respondPasskeyErr(ctx, err)
    }
  })

  authRoute('POST', '/passkeys/login/verify', { limit: 'passkey-login' }, async (ctx) => {
    const raw = await parseJsonBody(ctx)
    if (raw instanceof Response)
      return raw
    const input = asAssertionInput(raw)
    if (!input)
      return fail(ctx, 400, 'Invalid passkey assertion payload')
    try {
      const { userId } = await passkeys.verifyAssertion(ctx, 'login', input)
      const userRecord = await sessions.observeAsync(store.getUserById(userId))
      if (!userRecord)
        return fail(ctx, 401, 'Unable to resolve user account')
      if (requireEmailVerification && !userRecord.emailVerified)
        return fail(ctx, 403, 'Email not verified')

      const redirect = safeRedirect(typeof raw.redirect === 'string' ? raw.redirect : (typeof raw.next === 'string' ? raw.next : undefined), defaultRedirect)
      const twoFactorMethods = (await totp.getTwoFactorMethods(userRecord.id)).filter(m => m !== 'passkey')
      if (twoFactorMethods.length > 0)
        return respondTwoFactorChallenge(totp, ctx, userRecord.id, redirect, twoFactorRedirect, twoFactorMethods)

      const pub = toPublicUser(userRecord)
      await sessions.createSessionForUser(userRecord.id, ctx, pub)
      if (wantsJson(ctx.request))
        return ctx.json({ ok: true, user: pub }, { status: 200 })
      return ctx.redirect(redirect, 303)
    }
    catch (err) {
      return respondPasskeyErr(ctx, err)
    }
  })

  authRoute('POST', '/passkeys/2fa/options', { limit: 'passkey-2fa' }, async (ctx) => {
    const pending = totp.readPendingCookie(ctx)
    if (!pending)
      return fail(ctx, 401, 'Two-factor session expired or invalid')
    if (!pending.methods.includes('passkey'))
      return fail(ctx, 403, 'Passkey cannot be used as second factor for this sign-in')
    try {
      const options = await passkeys.createAssertionOptions(ctx, '2fa', { userId: pending.userId })
      return ctx.json({ ok: true, options }, { status: 200 })
    }
    catch (err) {
      return respondPasskeyErr(ctx, err)
    }
  })

  authRoute('POST', '/passkeys/2fa/verify', { limit: 'passkey-2fa' }, async (ctx) => {
    const pending = totp.readPendingCookie(ctx)
    if (!pending)
      return fail(ctx, 401, 'Two-factor session expired or invalid')
    const locked = await limits.refuseLockedSecondFactor(ctx, pending.userId)
    if (locked) {
      totp.clearPendingCookie(ctx)
      return locked
    }
    if (!pending.methods.includes('passkey'))
      return fail(ctx, 403, 'Passkey cannot be used as second factor for this sign-in')
    const raw = await parseJsonBody(ctx)
    if (raw instanceof Response)
      return raw
    const input = asAssertionInput(raw)
    if (!input)
      return fail(ctx, 400, 'Invalid passkey assertion payload')
    try {
      await passkeys.verifyAssertion(ctx, '2fa', input, pending.userId)
    }
    catch (err) {
      const refused = await limits.countFailedSecondFactor(ctx, pending.userId)
      if (refused)
        totp.clearPendingCookie(ctx)
      return refused ?? respondPasskeyErr(ctx, err)
    }
    const userRecord = await sessions.observeAsync(store.getUserById(pending.userId))
    totp.clearPendingCookie(ctx)
    if (!userRecord)
      return fail(ctx, 401, 'Unable to resolve user account')
    const pub = toPublicUser(userRecord)
    await sessions.createSessionForUser(userRecord.id, ctx, pub)
    const redirect = safeRedirect(typeof raw.redirect === 'string' ? raw.redirect : (typeof raw.next === 'string' ? raw.next : pending.redirect), defaultRedirect)
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, user: pub }, { status: 200 })
    return ctx.redirect(redirect, 303)
  })

  authRoute('GET', '/passkeys', {}, async (ctx) => {
    const resolved = await sessions.resolve(ctx)
    if (!resolved)
      return fail(ctx, 401, 'Authentication required')
    const list = await passkeys.listPasskeys(resolved.user.id)
    return ctx.json({ ok: true, passkeys: list }, { status: 200 })
  })

  authRoute('POST', '/passkeys/delete', { limit: 'passkey-del', readBody: true }, async (ctx, body) => {
    const resolved = await stepUp(ctx, body)
    if (resolved instanceof Response)
      return resolved
    const credentialId = (body.id ?? body.credentialId ?? '').trim()
    if (!credentialId)
      return fail(ctx, 400, 'Passkey id is required')
    const outcome = await passkeys.removePasskey(resolved.user.id, credentialId)
    if (outcome === 'not-found')
      return fail(ctx, 404, 'Passkey not found')
    if (outcome === 'last-way-in')
      return refuse(ctx, 'account.last-signin-method', () => ctx.json({ ok: false, error: deps.messages['account.last-signin-method'].text, code: 'account.last-signin-method' }, { status: 409 }))
    await deps.security.record(resolved.user.id, 'passkey.removed', { ctx })
    await keepOnlyThisSession(ctx, sessions, store, resolved.user.id)
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true }, { status: 200 })
    return ctx.redirect(safeRedirect(body.redirect ?? body.next, defaultRedirect), 303)
  })
}
