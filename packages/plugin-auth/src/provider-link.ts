// Linking a sign-in provider to a signed-in account (the end of the OAuth flow `GET|POST /oauth/:provider/link` starts), listing the links, and unlinking one.

import type { RequestContext } from 'prunelle/server'
import type { AuthFormCode, AuthFormMessages } from './form-messages'
import type { AuthRouteRegistrar } from './http'
import type { OAuthProfile, OAuthProvider } from './oauth'
import type { SecurityService } from './security'
import type { SessionManager } from './session'
import type { StepUp } from './step-up'
import type { AuthStore, AuthUser, UnlinkOAuthResult } from './store'
import { wantsJson } from 'prunelle/server'
import { keepOnlyThisSession, refuse } from './account'
import { fail, formPagePath, respondAuthError, withQueryParam } from './http'
import { waysInLockFor } from './store-ext'

interface ProviderLinkDeps<TUser extends AuthUser> {
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  security: SecurityService
  messages: AuthFormMessages
}

// The callback is a navigation, so an outcome goes back to the page the link began from with its code, and a JSON caller gets it as a body.
function respondLinkOutcome(ctx: RequestContext, messages: AuthFormMessages, code: AuthFormCode, target: string, status: number): Response {
  const message = messages[code]
  if (wantsJson(ctx.request))
    return ctx.json({ ok: message.tone === 'success', ...message.tone === 'success' ? {} : { error: message.text }, code }, { status })
  return ctx.redirect(withQueryParam(target, message.tone === 'success' ? 'notice' : 'error', code), 302)
}

/** The end of a link flow: puts the provider account the callback fetched on the account that began it, unless another account holds that identity or this one holds another of the provider. */
export async function completeProviderLink<TUser extends AuthUser>(deps: ProviderLinkDeps<TUser>, ctx: RequestContext, provider: OAuthProvider, profile: OAuthProfile, userId: string, target: string): Promise<Response> {
  const { store, sessions, security, messages } = deps
  const signedIn = await sessions.resolve(ctx)
  if (signedIn?.user.id !== userId || signedIn.session.impersonatorId !== undefined)
    return respondLinkOutcome(ctx, messages, 'account.reauth-required', target, 403)
  const existing = await sessions.observeAsync(store.getOAuthAccount(provider.id, profile.id))
  if (existing !== undefined && existing.userId !== userId)
    return respondLinkOutcome(ctx, messages, 'account.oauth-already-linked', target, 409)
  if (existing !== undefined)
    return respondLinkOutcome(ctx, messages, 'account.oauth-linked', target, 200)
  const own = await sessions.observeAsync(store.listOAuthAccounts?.(userId)) ?? []
  if (own.some(link => link.provider === provider.id))
    return respondLinkOutcome(ctx, messages, 'account.oauth-provider-linked', target, 409)
  await sessions.observeAsync(store.linkOAuthAccount({ provider: provider.id, providerAccountId: profile.id, userId, createdAt: Date.now() }))
  await security.record(userId, 'oauth.linked', { ctx, detail: provider.id })
  await keepOnlyThisSession(ctx, sessions, store, userId)
  return respondLinkOutcome(ctx, messages, 'account.oauth-linked', target, 200)
}

interface ProviderRoutesDeps<TUser extends AuthUser> extends ProviderLinkDeps<TUser> {
  authRoute: AuthRouteRegistrar
  stepUp: StepUp<TUser>
  providers: ReadonlyMap<string, OAuthProvider>
  defaultRedirect: string
  passkeysEnabled: boolean
  /** Whether a mailer is set, so a verified email is a way in by magic link. */
  emailSignIn: boolean
}

export function registerProviderRoutes<TUser extends AuthUser>(deps: ProviderRoutesDeps<TUser>): void {
  const { authRoute, store, sessions, security, messages, stepUp, defaultRedirect } = deps

  authRoute('GET', '/me/providers', {}, async (ctx) => {
    const resolved = await sessions.resolve(ctx)
    if (!resolved)
      return fail(ctx, 401, 'Authentication required')
    const links = await sessions.observeAsync(store.listOAuthAccounts?.(resolved.user.id)) ?? []
    return ctx.json({ ok: true, providers: links.map(link => ({ provider: link.provider, createdAt: link.createdAt })) })
  })

  // An account keeps a way in: a password, a verified email with a mailer, a passkey or another provider besides the one going. The store does check and removal in one step; without that they run under a lock held within this process.
  const unlinkLock = waysInLockFor(store)
  async function unlinkKeepingAWayIn(userId: string, providerId: string): Promise<UnlinkOAuthResult> {
    const options = { passkeys: deps.passkeysEnabled, email: deps.emailSignIn }
    if (store.deleteOAuthAccountIfOtherWayIn)
      return await sessions.observeAsync(store.deleteOAuthAccountIfOtherWayIn(userId, providerId, options))
    return unlinkLock(userId, async () => {
      const links = await sessions.observeAsync(store.listOAuthAccounts!(userId))
      if (!links.some(link => link.provider === providerId))
        return 'not-linked'
      const user = await sessions.observeAsync(store.getUserById(userId))
      const otherWay = links.length > 1
        || user?.passwordHash !== undefined
        || (options.email && user?.emailVerified === true)
        || (options.passkeys && ((await sessions.observeAsync(store.listPasskeys?.(userId))) ?? []).length > 0)
      if (!otherWay)
        return 'last-way-in'
      await sessions.observeAsync(store.deleteOAuthAccount!(userId, providerId))
      return 'unlinked'
    })
  }

  authRoute('POST', '/oauth/:provider/unlink', { limit: 'oauth-unlink', readBody: true }, async (ctx, body) => {
    const resolved = await stepUp(ctx, body)
    if (resolved instanceof Response)
      return resolved
    const providerId = ctx.params.provider ?? ''
    if (store.listOAuthAccounts === undefined || store.deleteOAuthAccount === undefined)
      return fail(ctx, 501, 'This store cannot unlink a provider: it has no listOAuthAccounts and deleteOAuthAccount')
    const userId = resolved.user.id
    const outcome = await unlinkKeepingAWayIn(userId, providerId)
    if (outcome === 'not-linked')
      return respondAuthError(ctx, 404, messages['account.oauth-not-linked'])
    if (outcome === 'last-way-in')
      return refuse(ctx, 'account.last-signin-method', () => ctx.json({ ok: false, error: messages['account.last-signin-method'].text, code: 'account.last-signin-method' }, { status: 409 }))
    await security.record(userId, 'oauth.unlinked', { ctx, detail: providerId })
    await keepOnlyThisSession(ctx, sessions, store, userId)
    const done = messages['account.oauth-unlinked']
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, message: done.text })
    return ctx.redirect(formPagePath(ctx, 'notice', done.code) ?? defaultRedirect, 303)
  })
}
