// Password reset (forgot-password + reset-password) and authenticated password change flows.

import type { RequestContext } from 'prunelle/server'
import type { AuthFormMessages } from './form-messages'
import type { AuthLimits, AuthRouteRegistrar } from './http'
import type { LinkBinder } from './link-binder'
import type { LinkKind, MailInBackground } from './links'
import type { SecurityService } from './security'
import type { SessionManager } from './session'
import type { StepUp } from './step-up'
import type { AuthStore, AuthUser, PublicUser } from './store'
import type { TotpManager } from './totp'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { keepOnlyThisSession, refusedWhileActing } from './account'
import { revokeSquatterAccess } from './claim'
import { hashPassword, verifyPassword } from './crypto'
import { readFormMessage } from './form-messages'
import { escapeHtml, fail, formPagePath, isPasswordTooLong, isValidEmail, linkConfirmPage, respondAuthError } from './http'
import { normalizeEmail, toPublicUser } from './store'
import { respondTwoFactorChallenge } from './totp'

export interface PasswordServiceDeps<TUser extends AuthUser = AuthUser> {
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  minPasswordLength: number
  maxPasswordLength: number
  sendPasswordResetEmail: (email: string, origin: string, redirectTo?: string, background?: MailInBackground, binder?: string) => Promise<string | undefined>
  consumeLink: (kind: LinkKind, rawToken: string) => Promise<{ email: string, user: TUser | undefined } | undefined>
}

export interface PasswordService<TUser extends AuthUser = AuthUser> {
  /** With `background`, the mail goes out after this resolves, so the mailer's delay does not tell a known address from an unknown one. */
  requestPasswordReset(email: string, origin: string, redirectTo?: string, background?: MailInBackground, binder?: string): Promise<string | undefined>
  resetPassword(token: string, newPassword: string): Promise<PublicUser<TUser>>
  changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void>
  applyReset(token: string, newPassword: string): Promise<TUser | undefined>
  applyChange(userId: string, currentPassword: string, newPassword: string): Promise<boolean>
}

export function createPasswordService<TUser extends AuthUser = AuthUser>(deps: PasswordServiceDeps<TUser>): PasswordService<TUser> {
  const { store, sessions, minPasswordLength, maxPasswordLength, sendPasswordResetEmail, consumeLink } = deps

  function assertPasswordLength(password: string): void {
    if (password.length < minPasswordLength)
      throw new Error(`prunelle: password must be at least ${minPasswordLength} characters`)
    if (isPasswordTooLong(password, maxPasswordLength))
      throw new Error(`prunelle: password must be at most ${maxPasswordLength} characters`)
  }

  async function applyReset(rawToken: string, newPassword: string): Promise<TUser | undefined> {
    const consumed = await consumeLink('reset-password', rawToken)
    const user = consumed?.user
    if (!user)
      return undefined
    const passwordHash = await hashPassword(newPassword)
    const setHash = { passwordHash } as Partial<Omit<TUser, 'id' | 'createdAt'>>
    let updated = (await sessions.observeAsync(store.updateUser(user.id, setHash))) ?? { ...user, ...setHash }
    await sessions.observeAsync(store.deleteUserSessions(user.id))
    if (!user.emailVerified) {
      // Verified last: a purge that throws leaves the account unverified, for the next claim to finish.
      await revokeSquatterAccess(store, sessions, user.id)
      const verified = { emailVerified: true } as Partial<Omit<TUser, 'id' | 'createdAt'>>
      updated = (await sessions.observeAsync(store.updateUser(user.id, verified))) ?? { ...updated, ...verified }
    }
    return updated
  }

  async function applyChange(userId: string, currentPassword: string, newPassword: string): Promise<boolean> {
    const user = await sessions.observeAsync(store.getUserById(userId))
    const valid = !isPasswordTooLong(currentPassword, maxPasswordLength)
      && await verifyPassword(currentPassword, user?.passwordHash)
    if (!user || !valid)
      return false
    const passwordHash = await hashPassword(newPassword)
    await sessions.observeAsync(store.updateUser(user.id, { passwordHash } as Partial<Omit<TUser, 'id' | 'createdAt'>>))
    return true
  }

  return {
    async requestPasswordReset(rawEmail, origin, redirectTo, background, binder) {
      const email = normalizeEmail(rawEmail)
      if (!isValidEmail(email))
        throw new Error('prunelle: invalid email address')
      return sendPasswordResetEmail(email, origin, redirectTo, background, binder)
    },

    async resetPassword(token, newPassword) {
      assertPasswordLength(newPassword)
      const trimmed = token.trim()
      if (!trimmed)
        throw new Error('prunelle: invalid or expired password reset token')
      const updated = await applyReset(trimmed, newPassword)
      if (!updated)
        throw new Error('prunelle: invalid or expired password reset token')
      return toPublicUser(updated)
    },

    async changePassword(userId, currentPassword, newPassword) {
      assertPasswordLength(newPassword)
      const ok = await applyChange(userId, currentPassword, newPassword)
      if (!ok)
        throw new Error('prunelle: current password is incorrect')
      await sessions.observeAsync(store.deleteUserSessions(userId))
    },

    applyReset,
    applyChange,
  }
}

export interface PasswordRoutesDeps<TUser extends AuthUser = AuthUser> {
  authRoute: AuthRouteRegistrar
  limits: AuthLimits
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  totp: TotpManager
  password: PasswordService<TUser>
  basePath: string
  twoFactorRedirect: string
  defaultRedirect: string
  minPasswordLength: number
  maxPasswordLength: number
  messages: AuthFormMessages
  hasMailTransport: boolean
  mailedLinkOrigin: (url: URL) => string | undefined
  security: SecurityService
  stepUp: StepUp<TUser>
  linkBinder: LinkBinder
  isLive: (kind: LinkKind, rawToken: string) => Promise<boolean>
}

const CONFIRM_PAGE = { title: 'Reset your password', button: 'Continue', otherBrowser: 'resets the password of' }

function renderResetPage(basePath: string, token: string, redirect: string, error: string | undefined, confirmed = false): Response {
  const described = error !== undefined ? ' aria-invalid="true" aria-describedby="password-error"' : ''
  const redirectInput = (redirect ? `<input type="hidden" name="redirect" value="${escapeHtml(redirect)}">` : '') + (confirmed ? '<input type="hidden" name="confirm" value="other-browser">' : '')
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>Reset your password</title></head><body><main><h1>Reset your password</h1><form method="post" action="${escapeHtml(`${basePath}/reset-password`)}"><input type="hidden" name="token" value="${escapeHtml(token)}">${redirectInput}<label>New password <input type="password" name="password" autocomplete="new-password" required${described}></label>${error !== undefined ? `<p id="password-error" role="alert">${escapeHtml(error)}</p>` : ''}<button type="submit">Reset password</button></form></main></body></html>`
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
}

export function registerPasswordRoutes<TUser extends AuthUser = AuthUser>(deps: PasswordRoutesDeps<TUser>): void {
  const {
    authRoute, limits, store, sessions, totp, password, basePath, twoFactorRedirect,
    defaultRedirect, minPasswordLength, maxPasswordLength, messages, hasMailTransport, mailedLinkOrigin, security,
  } = deps
  const settingPassword = new Set<string>()

  function checkNewPassword(ctx: RequestContext, value: string): Response | undefined {
    if (value.length < minPasswordLength)
      return respondAuthError(ctx, 400, messages['password.too-short'])
    if (isPasswordTooLong(value, maxPasswordLength))
      return respondAuthError(ctx, 400, messages['password.too-long'])
    return undefined
  }

  authRoute('POST', '/forgot-password', { limit: 'forgot-password', readBody: true }, async (ctx, body) => {
    if (!hasMailTransport)
      return fail(ctx, 500, 'Password reset is not configured')
    const email = normalizeEmail(body.email ?? '')
    if (!isValidEmail(email))
      return respondAuthError(ctx, 400, messages['password.invalid-email'])

    const linkOrigin = mailedLinkOrigin(ctx.url)
    if (linkOrigin === undefined) {
      console.error(`[prunelle/auth] refusing to mail a password reset link for host ${ctx.url.host}: set the auth \`site\` option to the public origin`)
      return fail(ctx, 500, 'Password reset links are not configured')
    }
    const limited = await limits.limitMail(ctx, email, 'reset-password')
    if (limited)
      return limited

    const redirectTarget = safeRedirect(body.redirect ?? body.next, defaultRedirect)
    try {
      // The mail goes out after the answer, so the mailer's delay does not tell an address with an account from one without (the token write still does, by one store round trip); a failure is logged.
      await password.requestPasswordReset(email, linkOrigin, redirectTarget, { onFailure: () => {} }, deps.linkBinder.bindingFor(ctx))
    }
    catch (err) {
      console.error('[prunelle/auth] could not send a password reset mail:', err)
      return fail(ctx, 500, 'Unable to send password reset email')
    }

    const sent = messages['password.reset-sent']
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, message: sent.text }, { status: 200 })
    return ctx.redirect(formPagePath(ctx, 'notice', sent.code) ?? defaultRedirect, 303)
  })

  authRoute('GET', '/reset-password', { limit: 'reset-password' }, async (ctx) => {
    const token = (ctx.url.searchParams.get('token') ?? '').trim()
    if (!token)
      return fail(ctx, 400, 'Missing token')
    // A link asked for in another browser shows which account it resets before the form; a spent or expired one gets the plain form, which refuses it on submit.
    const otherBrowser = deps.linkBinder.otherBrowserOf(ctx, token)
    if (otherBrowser !== undefined && await deps.isLive('reset-password', token))
      return linkConfirmPage(CONFIRM_PAGE, { token, redirect: ctx.url.searchParams.get('redirect') ?? '' }, otherBrowser)
    const message = readFormMessage(messages, ctx.url)
    const error = message?.form === 'password' && message.tone === 'danger' ? message.text : undefined
    return renderResetPage(basePath, token, ctx.url.searchParams.get('redirect') ?? '', error)
  })

  authRoute('POST', '/reset-password', { limit: 'reset-password', readBody: true }, async (ctx, body) => {
    const rawToken = (body.token ?? ctx.url.searchParams.get('token') ?? '').trim()
    const newPassword = body.password ?? body.newPassword ?? ''
    const redirectTarget = safeRedirect(body.redirect ?? body.next ?? ctx.url.searchParams.get('redirect'), defaultRedirect)

    if (!rawToken)
      return respondAuthError(ctx, 400, messages['password.invalid-token'])
    const otherBrowser = deps.linkBinder.otherBrowserOf(ctx, rawToken)
    if (otherBrowser !== undefined && await deps.isLive('reset-password', rawToken)) {
      if (body.confirm !== 'other-browser') {
        return wantsJson(ctx.request)
          ? ctx.json({ ok: false, error: `This link was asked for in another browser and resets the password of ${otherBrowser}: send confirm=other-browser to use it`, code: 'link.other-browser', email: otherBrowser }, { status: 409 })
          : linkConfirmPage(CONFIRM_PAGE, { token: rawToken, redirect: body.redirect ?? ctx.url.searchParams.get('redirect') ?? '' }, otherBrowser)
      }
      // The confirm page's button posts no password yet: it leads to the form.
      if (newPassword === '' && !wantsJson(ctx.request))
        return renderResetPage(basePath, rawToken, body.redirect ?? ctx.url.searchParams.get('redirect') ?? '', undefined, true)
    }

    const passwordErr = checkNewPassword(ctx, newPassword)
    if (passwordErr)
      return passwordErr

    const updated = await password.applyReset(rawToken, newPassword)
    if (!updated)
      return respondAuthError(ctx, 400, messages['password.invalid-token'])
    await security.record(updated.id, 'password.changed', { ctx })

    const twoFactorMethods = await totp.getTwoFactorMethods(updated.id)
    if (twoFactorMethods.length > 0)
      return respondTwoFactorChallenge(totp, ctx, updated.id, redirectTarget, twoFactorRedirect, twoFactorMethods)

    const pub = toPublicUser(updated)
    await sessions.createSessionForUser(updated.id, ctx, pub)
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, user: pub }, { status: 200 })
    return ctx.redirect(redirectTarget, 303)
  })

  authRoute('POST', '/change-password', { limit: 'change-password', readBody: true }, async (ctx, body) => {
    const resolved = await sessions.resolve(ctx)
    if (!resolved)
      return fail(ctx, 401, 'Authentication required')
    if (resolved.session.impersonatorId !== undefined)
      return refusedWhileActing(ctx)

    const currentPassword = body.currentPassword ?? body.current_password ?? ''
    const newPassword = body.newPassword ?? body.new_password ?? body.password ?? ''

    const passwordErr = checkNewPassword(ctx, newPassword)
    if (passwordErr)
      return passwordErr

    const changed = await password.applyChange(resolved.user.id, currentPassword, newPassword)
    if (!changed)
      return respondAuthError(ctx, 401, messages['password.current-invalid'])
    await security.record(resolved.user.id, 'password.changed', { ctx })

    await keepOnlyThisSession(ctx, sessions, store, resolved.user.id)

    if (wantsJson(ctx.request))
      return ctx.json({ ok: true }, { status: 200 })
    if (body.redirect || body.next)
      return ctx.redirect(safeRedirect(body.redirect ?? body.next, defaultRedirect), 303)
    return ctx.redirect(formPagePath(ctx, 'notice', messages['password.changed'].code) ?? defaultRedirect, 303)
  })

  // An account that signed up through a provider has no password: it sets its first one here, with no current password to prove, so the sign-in check stands in.
  authRoute('POST', '/set-password', { limit: 'change-password', readBody: true }, async (ctx, body) => {
    const resolved = await deps.stepUp(ctx, body)
    if (resolved instanceof Response)
      return resolved
    const newPassword = body.newPassword ?? body.new_password ?? body.password ?? ''
    const passwordErr = checkNewPassword(ctx, newPassword)
    if (passwordErr)
      return passwordErr
    const userId = resolved.user.id
    // The store has no compare-and-set for "no password yet", so a second request arriving while the first hashes is refused here.
    if (settingPassword.has(userId))
      return respondAuthError(ctx, 409, messages['password.exists'])
    settingPassword.add(userId)
    try {
      if ((await sessions.observeAsync(store.getUserById(userId)))?.passwordHash !== undefined)
        return respondAuthError(ctx, 409, messages['password.exists'])
      const passwordHash = await hashPassword(newPassword)
      await sessions.observeAsync(store.updateUser(userId, { passwordHash } as Partial<Omit<TUser, 'id' | 'createdAt'>>))
    }
    finally {
      settingPassword.delete(userId)
    }
    await security.record(userId, 'password.changed', { ctx })
    await keepOnlyThisSession(ctx, sessions, store, userId)
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true }, { status: 200 })
    return ctx.redirect(formPagePath(ctx, 'notice', messages['password.changed'].code) ?? defaultRedirect, 303)
  })
}
