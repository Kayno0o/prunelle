// The one check every sensitive route runs: a fresh sign-in, or with `stepUp` on the current password or a 2FA code sent with the request.

import type { RequestContext } from 'prunelle/server'
import type { AuthFormMessages } from './form-messages'
import type { AuthLimits } from './http'
import type { SessionManager } from './session'
import type { AuthSession, AuthStore, AuthUser, PublicUser } from './store'
import type { TotpManager } from './totp'
import { FRESH_SIGNIN_MS, refuse, REAUTH_REQUIRED, refusedWhileActing } from './account'
import { verifyPassword } from './crypto'
import { fail, isPasswordTooLong, respondAuthError } from './http'
import { lockKey } from './routes'

export interface StepUpOptions {
  /** The route verifies `body.code` itself (disabling TOTP), so a code present on a stale session is enough to let it through. */
  codeChecked?: boolean
  /** The account's TOTP code is required whatever else proves the session, when the account has TOTP (recovery codes, adding a passkey). */
  secondFactor?: boolean
}

/** The signed-in user and session once the request is proven, else the refusal: `401` signed out, `403` `reauth-required` on a stale session with no proof, `400`/`401`/`429` for a missing, wrong or over-counted password or code. Call it first in a route that changes how the account signs in or reads or removes its data; `body` carries `currentPassword` and `code`. */
export type StepUp<TUser extends AuthUser> = (ctx: RequestContext, body: { currentPassword?: string | undefined, code?: string | undefined }, options?: StepUpOptions) => Promise<{ user: PublicUser<TUser>, session: AuthSession } | Response>

interface StepUpDeps<TUser extends AuthUser> {
  sessions: SessionManager<TUser>
  store: AuthStore<TUser>
  limits: AuthLimits
  totp: TotpManager
  messages: AuthFormMessages
  maxPasswordLength: number
  /** `stepUp: true`: a stale session may prove itself with a password or code. */
  enabled: boolean
}

export function createStepUp<TUser extends AuthUser>(deps: StepUpDeps<TUser>): StepUp<TUser> {
  const { sessions, store, limits, totp, messages, maxPasswordLength, enabled } = deps

  // `undefined` when the code is a current TOTP or an unused recovery code; the refusal otherwise, a wrong one counted in the second-factor limit.
  async function checkCode(ctx: RequestContext, userId: string, code: string | undefined): Promise<Response | undefined> {
    const locked = await limits.refuseLockedSecondFactor(ctx, userId)
    if (locked)
      return locked
    if (!code)
      return fail(ctx, 400, 'Verification code is required')
    if ((await totp.verifyTotp(userId, code)).valid)
      return undefined
    return (await limits.countFailedSecondFactor(ctx, userId)) ?? fail(ctx, 401, 'Invalid verification code')
  }

  async function checkPassword(ctx: RequestContext, userId: string, password: string): Promise<Response | undefined> {
    const record = await sessions.observeAsync(store.getUserById(userId))
    const key = record === undefined ? '' : lockKey(record.email, record)
    const locked = await limits.refuseLockedAccount(ctx, key)
    if (locked)
      return locked
    if (!isPasswordTooLong(password, maxPasswordLength) && await verifyPassword(password, record?.passwordHash))
      return undefined
    await limits.countFailedSignin(ctx, key)
    return respondAuthError(ctx, 401, messages['password.current-invalid'])
  }

  return async (ctx, body, options = {}) => {
    const resolved = await sessions.resolve(ctx)
    if (!resolved)
      return fail(ctx, 401, 'Authentication required')
    if (resolved.session.impersonatorId !== undefined)
      return refusedWhileActing(ctx)
    const userId = resolved.user.id
    const code = body.code?.trim() || undefined
    const password = body.currentPassword || undefined
    const hasTotp = (await totp.getTwoFactorMethods(userId)).includes('totp')
    const fresh = Date.now() - resolved.session.createdAt <= FRESH_SIGNIN_MS
    const proof = enabled && (password !== undefined || (code !== undefined && hasTotp))

    if (!fresh && !proof) {
      const methods = enabled ? ['currentPassword', ...hasTotp ? ['code'] : []] : undefined
      return refuse(ctx, 'account.reauth-required', () => ctx.json({ ok: false, error: REAUTH_REQUIRED, code: 'reauth-required', ...methods ? { methods } : {} }, { status: 403 }))
    }
    if (hasTotp && (options.secondFactor || (!fresh && code !== undefined))) {
      if (options.codeChecked)
        return resolved
      return await checkCode(ctx, userId, code) ?? resolved
    }
    if (fresh || options.codeChecked && hasTotp && code !== undefined)
      return resolved
    return await checkPassword(ctx, userId, password!) ?? resolved
  }
}
