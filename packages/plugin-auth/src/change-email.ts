// A signed-in account changes its email through a link mailed to the new address: `POST /change-email` asks, `GET|POST /change-email/confirm` completes.

import type { RequestContext } from 'prunelle/server'
import type { LinkBinder } from './link-binder'
import type { AuthFormMessages } from './form-messages'
import type { AuthLimits, AuthRouteRegistrar } from './http'
import type { LinkKind, MailInBackground } from './links'
import type { SecurityService } from './security'
import type { SessionManager } from './session'
import type { StepUp } from './step-up'
import type { AuthStore, AuthUser, TokenKind } from './store'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { keepOnlyThisSession } from './account'
import { fail, formPagePath, isValidEmail, linkConfirmPage, respondAuthError, withQueryParam } from './http'
import { normalizeEmail } from './store'
import { conflictOf } from './store-errors'

export interface ChangeEmailRoutesDeps<TUser extends AuthUser> {
  authRoute: AuthRouteRegistrar
  limits: AuthLimits
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  stepUp: StepUp<TUser>
  security: SecurityService
  messages: AuthFormMessages
  linkBinder: LinkBinder
  defaultRedirect: string
  hasMailTransport: boolean
  mailedLinkOrigin: (url: URL) => string | undefined
  issueLink: (kind: LinkKind, userId: string | undefined, email: string, origin: string | undefined, redirectTo: string | undefined, background?: MailInBackground, binder?: string) => Promise<string>
  consumeLink: (kind: LinkKind, rawToken: string) => Promise<{ email: string, user: TUser | undefined } | undefined>
  isLive: (kind: LinkKind, rawToken: string) => Promise<boolean>
}

const CONFIRM_PAGE = { title: 'Confirm your new email address', button: 'Confirm', otherBrowser: 'changes the email address of an account to' }
// Every mailed link of the account goes with the old address: one for it must not sign in or reset after the change.
const LINKS_ENDED: readonly TokenKind[] = ['magic-link', 'verify-email', 'reset-password', 'change-email']

export function registerChangeEmailRoutes<TUser extends AuthUser>(deps: ChangeEmailRoutesDeps<TUser>): void {
  const { authRoute, limits, store, sessions, stepUp, security, messages, defaultRedirect } = deps

  authRoute('POST', '/change-email', { limit: 'change-email', readBody: true }, async (ctx, body) => {
    const resolved = await stepUp(ctx, body)
    if (resolved instanceof Response)
      return resolved
    const email = normalizeEmail(body.email ?? body.newEmail ?? body.new_email ?? '')
    if (!isValidEmail(email))
      return respondAuthError(ctx, 400, messages['signup.invalid-email'])
    if (email === normalizeEmail(resolved.user.email))
      return respondAuthError(ctx, 400, messages['account.email-unchanged'])
    const origin = deps.mailedLinkOrigin(ctx.url)
    if (!deps.hasMailTransport || origin === undefined) {
      console.error('[prunelle/auth] cannot mail an email change link: pass `mailer` or `sendMail`, and set the auth `site` option to the public origin')
      return fail(ctx, 500, 'Email changes are not configured')
    }
    const limited = await limits.limitMail(ctx, email, 'change-email')
    if (limited)
      return limited

    // The answer is the same for an address another account holds, which gets no mail, so the form does not tell a signed-in user whether an address has an account.
    if (await sessions.observeAsync(store.getUserByEmail(email)) === undefined) {
      const redirectTarget = safeRedirect(body.redirect ?? body.next, defaultRedirect)
      await deps.issueLink('change-email', resolved.user.id, email, origin, redirectTarget, { onFailure: () => {} }, deps.linkBinder.bindingFor(ctx))
    }
    const sent = messages['account.email-change-sent']
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, message: sent.text }, { status: 200 })
    return ctx.redirect(formPagePath(ctx, 'notice', sent.code) ?? defaultRedirect, 303)
  })

  // GET on the mailed link shows a button and leaves the token unused, so a mail scanner's visit does not spend it.
  authRoute('GET', '/change-email/confirm', { limit: 'change-email-confirm' }, async (ctx) => {
    const token = ctx.url.searchParams.get('token') ?? ''
    if (!token)
      return fail(ctx, 400, 'Missing token')
    const otherBrowser = deps.linkBinder.otherBrowserOf(ctx, token)
    return linkConfirmPage(CONFIRM_PAGE, { token, redirect: ctx.url.searchParams.get('redirect') ?? '' }, otherBrowser !== undefined && await deps.isLive('change-email', token) ? otherBrowser : undefined)
  })

  authRoute('POST', '/change-email/confirm', { limit: 'change-email-confirm', readBody: true }, async (ctx, body) => {
    const rawToken = body.token ?? ctx.url.searchParams.get('token') ?? ''
    if (!rawToken)
      return fail(ctx, 400, 'Missing token')
    const redirect = body.redirect ?? body.next ?? ctx.url.searchParams.get('redirect')
    const otherBrowser = deps.linkBinder.otherBrowserOf(ctx, rawToken)
    if (otherBrowser !== undefined && body.confirm !== 'other-browser' && await deps.isLive('change-email', rawToken)) {
      return wantsJson(ctx.request)
        ? ctx.json({ ok: false, error: `This link was asked for in another browser and changes an account's email address to ${otherBrowser}: send confirm=other-browser to use it`, code: 'link.other-browser', email: otherBrowser }, { status: 409 })
        : linkConfirmPage(CONFIRM_PAGE, { token: rawToken, redirect: redirect ?? '' }, otherBrowser)
    }
    const changed = await applyChange(ctx, rawToken)
    if (changed === undefined)
      return fail(ctx, 400, 'Invalid or expired email change link')
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true })
    return ctx.redirect(withQueryParam(safeRedirect(redirect, defaultRedirect), 'notice', messages['account.email-changed'].code), 303)
  })

  // The new address goes on the account (proven by the link), its old one is told, and every session but the one confirming ends. `undefined` for a link that is spent, expired, for a password since changed, or for an address another account has taken meanwhile.
  async function applyChange(ctx: RequestContext, rawToken: string): Promise<true | undefined> {
    const consumed = await deps.consumeLink('change-email', rawToken)
    const user = consumed?.user
    if (consumed === undefined || user === undefined)
      return undefined
    if (await sessions.observeAsync(store.getUserByEmail(consumed.email)) !== undefined)
      return undefined
    try {
      await sessions.observeAsync(store.updateUser(user.id, { email: consumed.email, emailVerified: true } as Partial<Omit<TUser, 'id' | 'createdAt'>>))
    }
    catch (err) {
      if (conflictOf(err) !== undefined)
        return undefined
      throw err
    }
    await security.record(user.id, 'email.changed', { ctx, noticeTo: user.email })
    for (const kind of LINKS_ENDED)
      await sessions.observeAsync(store.deleteUserTokens?.(user.id, kind))
    const current = await sessions.resolve(ctx)
    if (current?.user.id === user.id)
      await keepOnlyThisSession(ctx, sessions, store, user.id)
    else
      await sessions.observeAsync(store.deleteUserSessions(user.id))
    return true
  }
}
