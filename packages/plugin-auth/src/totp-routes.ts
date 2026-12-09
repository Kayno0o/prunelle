// HTTP routes for TOTP second factor setup, confirmation, verification (2FA), and disabling.
// Works both with JSON clients and with zero-JS HTML forms.

import type { RequestContext } from 'prunelle/server'
import type { AuthFormMessages } from './form-messages'
import type { AuthLimits, AuthRouteRegistrar } from './http'
import type { SessionManager } from './session'
import type { AuthStore, AuthUser } from './store'
import type { TotpManager } from './totp'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { freshSignin, keepOnlyThisSession } from './account'
import { readFormMessage } from './form-messages'
import { escapeHtml, fail, respondAuthError } from './http'
import { toPublicUser } from './store'

export interface TotpRoutesDeps<TUser extends AuthUser = AuthUser> {
  authRoute: AuthRouteRegistrar
  limits: AuthLimits
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  totp: TotpManager
  basePath: string
  defaultRedirect: string
  messages: AuthFormMessages
}

function renderHtmlPage(title: string, bodyHtml: string): Response {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="same-origin"><title>${escapeHtml(title)}</title></head><body><main>${bodyHtml}</main></body></html>`
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

/** The refusal when the account has TOTP and `code` is not a current code or an unused recovery code, counted against its second-factor limit; `undefined` when it has no TOTP or the code checks. A change to how the account signs in asks for it, so a hijacked session alone cannot make one. */
export async function requireStepUp(ctx: RequestContext, limits: AuthLimits, totp: TotpManager, userId: string, code: string | undefined): Promise<Response | undefined> {
  if (!(await totp.getTwoFactorMethods(userId)).includes('totp'))
    return undefined
  const locked = await limits.refuseLockedSecondFactor(ctx, userId)
  if (locked)
    return locked
  const trimmed = (code ?? '').trim()
  if (!trimmed)
    return fail(ctx, 400, 'Verification code is required')
  if ((await totp.verifyTotp(userId, trimmed)).valid)
    return undefined
  return (await limits.countFailedSecondFactor(ctx, userId)) ?? fail(ctx, 401, 'Invalid verification code')
}

export function registerTotpRoutes<TUser extends AuthUser = AuthUser>(deps: TotpRoutesDeps<TUser>): void {
  const { authRoute, limits, store, sessions, totp, basePath, defaultRedirect, messages } = deps

  authRoute('POST', '/totp/setup', { limit: 'totp-setup', readBody: true }, async (ctx, body) => {
    const resolved = await freshSignin(ctx, sessions)
    if (resolved instanceof Response)
      return resolved

    try {
      const setup = await totp.setupTotp(resolved.user.id, body.issuer ? { issuer: body.issuer } : undefined)
      if (wantsJson(ctx.request))
        return ctx.json({ ok: true, secret: setup.secret, otpauthUrl: setup.otpauthUrl }, { status: 200 })
      const redirect = safeRedirect(body.redirect ?? body.next, '')
      const redirectInput = redirect ? `<input type="hidden" name="redirect" value="${escapeHtml(redirect)}">` : ''
      return renderHtmlPage(
        'Set up two-factor authentication',
        `<h1>Set up two-factor authentication</h1><p>Secret: <code>${escapeHtml(setup.secret)}</code></p><p>URI: <code>${escapeHtml(setup.otpauthUrl)}</code></p><form method="post" action="${escapeHtml(`${basePath}/totp/confirm`)}">${redirectInput}<label>Verification code <input type="text" name="code" inputmode="numeric" autocomplete="one-time-code" required></label><button type="submit">Enable 2FA</button></form>`,
      )
    }
    catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to start TOTP setup'
      const status = msg.includes('already enabled') ? 409 : 400
      return fail(ctx, status, msg)
    }
  })

  authRoute('POST', '/totp/confirm', { limit: 'totp-confirm', readBody: true }, async (ctx, body) => {
    const resolved = await freshSignin(ctx, sessions)
    if (resolved instanceof Response)
      return resolved

    const code = (body.code ?? '').trim()
    if (!code)
      return fail(ctx, 400, 'Verification code is required')

    try {
      const result = await totp.confirmTotp(resolved.user.id, code)
      await keepOnlyThisSession(ctx, sessions, store, resolved.user.id)
      if (wantsJson(ctx.request))
        return ctx.json({ ok: true, enabled: true, recoveryCodes: result.recoveryCodes }, { status: 200 })
      if (body.redirect || body.next)
        return ctx.redirect(safeRedirect(body.redirect ?? body.next, defaultRedirect), 303)
      const list = result.recoveryCodes.map(c => `<li><code>${escapeHtml(c)}</code></li>`).join('')
      return renderHtmlPage(
        'Two-factor authentication enabled',
        `<h1>Two-factor authentication enabled</h1><p>Save these single-use recovery codes in a safe place:</p><ul>${list}</ul>`,
      )
    }
    catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid verification code'
      const status = msg.includes('already enabled') ? 409 : 400
      return fail(ctx, status, msg)
    }
  })

  authRoute('GET', '/totp/verify', { limit: 'totp-verify' }, (ctx: RequestContext) => {
    const pending = totp.readPendingCookie(ctx)
    if (!pending)
      return fail(ctx, 401, 'Two-factor session expired or invalid')
    const redirect = safeRedirect(ctx.url.searchParams.get('next') ?? ctx.url.searchParams.get('redirect') ?? pending.redirect, defaultRedirect)
    const message = readFormMessage(messages, ctx.url)
    const error = message?.form === 'totp' ? message.text : undefined
    const described = error !== undefined ? ' aria-invalid="true" aria-describedby="code-error"' : ''
    return renderHtmlPage(
      'Two-factor verification',
      `<h1>Two-factor verification</h1><form method="post" action="${escapeHtml(`${basePath}/totp/verify`)}"><input type="hidden" name="redirect" value="${escapeHtml(redirect)}"><label>Authentication or recovery code <input type="text" name="code" autocomplete="one-time-code" required${described}></label>${error !== undefined ? `<p id="code-error" role="alert">${escapeHtml(error)}</p>` : ''}<button type="submit">Verify</button></form>`,
    )
  })

  authRoute('POST', '/totp/verify', { limit: 'totp-verify', readBody: true }, async (ctx, body) => {
    const pending = totp.readPendingCookie(ctx)
    if (!pending)
      return fail(ctx, 401, 'Two-factor session expired or invalid')
    const locked = await limits.refuseLockedSecondFactor(ctx, pending.userId)
    if (locked) {
      totp.clearPendingCookie(ctx)
      return locked
    }

    const code = (body.code ?? '').trim()
    if (!code)
      return respondAuthError(ctx, 400, messages['totp.code-required'])

    const check = await totp.verifyTotp(pending.userId, code)
    if (!check.valid) {
      const refused = await limits.countFailedSecondFactor(ctx, pending.userId)
      if (refused)
        totp.clearPendingCookie(ctx)
      return refused ?? respondAuthError(ctx, 401, messages['totp.invalid-code'])
    }

    const userRecord = await sessions.observeAsync(store.getUserById(pending.userId))
    if (!userRecord) {
      totp.clearPendingCookie(ctx)
      return fail(ctx, 401, 'Unable to resolve user account')
    }

    totp.clearPendingCookie(ctx)
    const pub = toPublicUser(userRecord)
    await sessions.createSessionForUser(userRecord.id, ctx, pub)
    const redirectTarget = safeRedirect(body.redirect ?? body.next ?? pending.redirect, defaultRedirect)

    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, user: pub, usedRecoveryCode: check.method === 'recovery' }, { status: 200 })
    return ctx.redirect(redirectTarget, 303)
  })

  authRoute('POST', '/totp/disable', { limit: 'totp-disable', readBody: true }, async (ctx, body) => {
    const resolved = await freshSignin(ctx, sessions)
    if (resolved instanceof Response)
      return resolved

    const locked = await limits.refuseLockedSecondFactor(ctx, resolved.user.id)
    if (locked)
      return locked

    const code = (body.code ?? '').trim()
    if (!code)
      return fail(ctx, 400, 'Verification code is required')

    const disabled = await totp.disableTotp(resolved.user.id, code)
    if (!disabled) {
      const refused = await limits.countFailedSecondFactor(ctx, resolved.user.id)
      return refused ?? fail(ctx, 401, 'Invalid verification code')
    }
    await keepOnlyThisSession(ctx, sessions, store, resolved.user.id)

    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, enabled: false }, { status: 200 })
    return ctx.redirect(safeRedirect(body.redirect ?? body.next, defaultRedirect), 303)
  })

  authRoute('POST', '/totp/recovery-codes', { limit: 'totp-recovery-codes', readBody: true }, async (ctx, body) => {
    const resolved = await freshSignin(ctx, sessions)
    if (resolved instanceof Response)
      return resolved
    if (!(await totp.getTwoFactorMethods(resolved.user.id)).includes('totp'))
      return fail(ctx, 400, 'Two-factor authentication is not enabled')
    const refused = await requireStepUp(ctx, limits, totp, resolved.user.id, body.code)
    if (refused)
      return refused

    const recoveryCodes = await totp.regenerateRecoveryCodes(resolved.user.id)
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, recoveryCodes }, { status: 200 })
    const list = recoveryCodes.map(c => `<li><code>${escapeHtml(c)}</code></li>`).join('')
    return renderHtmlPage(
      'New recovery codes',
      `<h1>New recovery codes</h1><p>Your earlier recovery codes no longer work. Save these single-use codes in a safe place:</p><ul>${list}</ul>`,
    )
  })
}
