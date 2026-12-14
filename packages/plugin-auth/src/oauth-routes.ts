// OAuth 2.0 authorization-code + PKCE routes: provider redirect and callback with a signed, short-lived state cookie.

import type { RequestContext } from 'prunelle/server'
import { safeEqual, safeRedirect, wantsJson } from 'prunelle/server'
import type { AuthFormMessages } from './form-messages'
import type { AccountHook, InsertUser, OAuthSignInEvent } from './hooks'
import type { AuthLimits } from './http'
import type { LinkBinder } from './link-binder'
import type { OAuthProfile, OAuthProvider } from './oauth'
import type { SecurityService } from './security'
import type { SessionManager } from './session'
import type { StepUp } from './step-up'
import type { AuthStore, AuthUser, PublicUser } from './store'
import type { TotpManager } from './totp'
import { pkceChallenge, randomToken, signJson, verifyJson } from './crypto'
import { AuthBanned } from './events'
import { AuthRefusal, runAccountHook } from './hooks'
import { fail, parseBody, withNoStore, withQueryParam } from './http'
import { OAUTH_FETCH_TIMEOUT_MS } from './oauth'
import { completeProviderLink } from './provider-link'
import { createScopedCookie } from './session-cookie'
import { normalizeEmail, toPublicUser } from './store'
import { respondTwoFactorChallenge } from './totp'

export const OAUTH_STATE_TTL_S = 600

interface OAuthStateCookie {
  provider: string
  state: string
  verifier?: string | undefined
  redirect: string
  /** The signed-in account this flow links the provider to, instead of signing in. */
  link?: string | undefined
  exp: number
}

export interface OAuthRouteDeps<TUser extends AuthUser = AuthUser> {
  route: (method: string, path: string, handler: (ctx: RequestContext) => Response | Promise<Response>) => void
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  security: SecurityService
  stepUp: StepUp<TUser>
  providers: ReadonlyMap<string, OAuthProvider>
  /** The app's signing secrets, current first, resolved at first use. */
  secrets: () => readonly string[]
  site: string | undefined
  basePath: string
  stateCookieName: string
  defaultRedirect: string
  requireEmailVerification: boolean
  hasMailTransport: boolean
  mailedLinkOrigin: (url: URL) => string | undefined
  issueLink: (kind: 'magic-link' | 'verify-email', userId: string | undefined, email: string, origin: string | undefined, redirectTo: string | undefined, background?: undefined, binder?: string) => Promise<string>
  linkBinder: Pick<LinkBinder, 'bindingFor'>
  limitIp: (ctx: RequestContext, scope: string) => Promise<Response | undefined>
  limitMail: AuthLimits['limitMail']
  messages: AuthFormMessages
  isSecureCookie: (ctx: RequestContext) => boolean
  claimUnverified: (user: TUser) => Promise<TUser>
  insertUser: InsertUser<TUser>
  onOAuthSignIn: AccountHook<OAuthSignInEvent<TUser>, TUser> | undefined
  /** Keep the provider's name and avatar URL on a new account. */
  storeProfile: boolean
  totp: Pick<TotpManager, 'getTwoFactorMethods' | 'issuePendingCookie'>
  twoFactorRedirect: string
  createSessionForUser: (userId: string, ctx: RequestContext, knownUser?: PublicUser<TUser>) => Promise<unknown>
  observeAsync: <T>(value: T | Promise<T>) => T | Promise<T>
}

// The provider's name and avatar belong to the account only when the app asked to keep them.
function profileFields(deps: Pick<OAuthRouteDeps, 'storeProfile'>, profile: OAuthProfile): { name?: string, avatarUrl?: string } {
  if (!deps.storeProfile)
    return {}
  return {
    ...(profile.name !== undefined ? { name: profile.name } : {}),
    ...(profile.avatarUrl !== undefined ? { avatarUrl: profile.avatarUrl } : {}),
  }
}

async function handleUnverifiedOAuthSignup<TUser extends AuthUser>(
  deps: OAuthRouteDeps<TUser>,
  ctx: RequestContext,
  providerId: string,
  profile: OAuthProfile,
  redirectTarget: string,
): Promise<Response> {
  const linkOrigin = deps.mailedLinkOrigin(ctx.url)
  if (deps.hasMailTransport && linkOrigin === undefined) {
    console.error(`[prunelle/auth] refusing to mail a verification link for host ${ctx.url.host}: set the auth \`site\` option to the public origin`)
    return fail(ctx, 500, 'Verification links are not configured')
  }
  const limited = await deps.limitMail(ctx, profile.email, 'verify-email')
  if (limited)
    return limited
  const created = await deps.insertUser({ ...profileFields(deps, profile), email: profile.email, emailVerified: false } as Pick<AuthUser, 'email' | 'emailVerified'> & Partial<TUser>, { provider: providerId, profile })
  try {
    await deps.issueLink('verify-email', created.id, created.email, linkOrigin, redirectTarget, undefined, deps.linkBinder.bindingFor(ctx))
  }
  catch {
    try {
      await deps.observeAsync(deps.store.deleteUser(created.id))
    }
    catch (rollbackErr) {
      console.error('[prunelle/auth] failed to roll back unverified OAuth user:', rollbackErr)
    }
    return fail(ctx, 500, 'Unable to send verification email')
  }
  return ctx.redirect(withQueryParam(redirectTarget, 'notice', 'signup.verification-sent'), 302)
}

async function resolveOAuthUser<TUser extends AuthUser>(
  deps: OAuthRouteDeps<TUser>,
  ctx: RequestContext,
  provider: OAuthProvider,
  profile: OAuthProfile,
  redirectTarget: string,
): Promise<TUser | Response> {
  const { store, observeAsync, requireEmailVerification } = deps
  const existingLink = await observeAsync(store.getOAuthAccount(provider.id, profile.id))

  if (existingLink) {
    let userRecord = await observeAsync(store.getUserById(existingLink.userId))
    if (!userRecord)
      return fail(ctx, 500, 'Unable to resolve user account')
    if (requireEmailVerification && !userRecord.emailVerified) {
      if (profile.emailVerified && normalizeEmail(profile.email) === userRecord.email) {
        userRecord = await deps.claimUnverified(userRecord)
        await observeAsync(store.linkOAuthAccount({
          provider: provider.id,
          providerAccountId: profile.id,
          userId: userRecord.id,
          createdAt: Date.now(),
        }))
        return userRecord
      }
      return fail(ctx, 403, 'Email not verified')
    }
    return userRecord
  }

  const byEmail = await observeAsync(store.getUserByEmail(profile.email))
  let userRecord: TUser | undefined
  if (byEmail && profile.emailVerified) {
    userRecord = byEmail.emailVerified ? byEmail : await deps.claimUnverified(byEmail)
  }
  else if (!byEmail) {
    if (requireEmailVerification && !profile.emailVerified)
      return handleUnverifiedOAuthSignup(deps, ctx, provider.id, profile, redirectTarget)
    userRecord = await deps.insertUser({ ...profileFields(deps, profile), email: profile.email, emailVerified: profile.emailVerified } as Pick<AuthUser, 'email' | 'emailVerified'> & Partial<TUser>, { provider: provider.id, profile })
  }
  else {
    return fail(ctx, 409, 'An account with this email already exists; verify email to link')
  }

  await observeAsync(store.linkOAuthAccount({
    provider: provider.id,
    providerAccountId: profile.id,
    userId: userRecord.id,
    createdAt: Date.now(),
  }))
  if (byEmail)
    await deps.security.record(userRecord.id, 'oauth.linked', { ctx, detail: provider.id })
  return userRecord
}

// The app's `onOAuthSignIn` sees every OAuth sign-in, and what it returns is written before the session opens.
async function applySignInHook<TUser extends AuthUser>(deps: OAuthRouteDeps<TUser>, user: TUser, provider: string, profile: OAuthProfile): Promise<TUser> {
  const set = await runAccountHook(deps.onOAuthSignIn, { user: toPublicUser(user), provider, profile }, 'signin.refused')
  if (set === undefined || Object.keys(set).length === 0)
    return user
  const patch = set as Partial<Omit<TUser, 'id' | 'createdAt'>>
  return (await deps.observeAsync(deps.store.updateUser(user.id, patch))) ?? { ...user, ...patch }
}

async function signInWithProfile<TUser extends AuthUser>(
  deps: OAuthRouteDeps<TUser>,
  ctx: RequestContext,
  provider: OAuthProvider,
  profile: OAuthProfile,
  redirectTarget: string,
): Promise<Response> {
  const resolved = await resolveOAuthUser(deps, ctx, provider, profile, redirectTarget)
  if (resolved instanceof Response)
    return resolved
  const user = await applySignInHook(deps, resolved, provider.id, profile)

  const twoFactorMethods = await deps.totp.getTwoFactorMethods(user.id)
  if (twoFactorMethods.length > 0)
    return respondTwoFactorChallenge(deps.totp, ctx, user.id, redirectTarget, deps.twoFactorRedirect, twoFactorMethods, 302)

  await deps.createSessionForUser(user.id, ctx, toPublicUser(user))
  return ctx.redirect(redirectTarget, 302)
}

// A refusal by an app hook goes back where the sign-in was headed, with its code, as a cancelled sign-in does.
function respondOAuthError(ctx: RequestContext, messages: AuthFormMessages, code: 'signin.oauth-cancelled' | 'signin.oauth-failed' | AuthRefusal['code'] | AuthBanned['code'], target: string): Response {
  const msg = messages[code]
  if (wantsJson(ctx.request))
    return ctx.json({ ok: false, error: msg.text, code: msg.code }, { status: code === 'signin.oauth-cancelled' || code === 'signin.oauth-failed' ? 400 : 403 })
  return ctx.redirect(withQueryParam(target, 'error', msg.code), 302)
}

export function registerOAuthRoutes<TUser extends AuthUser = AuthUser>(deps: OAuthRouteDeps<TUser>): void {
  const { route, providers, secrets, basePath, stateCookieName, defaultRedirect, limitIp, messages } = deps
  const stateCookie = createScopedCookie(stateCookieName, deps.isSecureCookie)
  const callbackUrlFor = (ctx: RequestContext, provider: OAuthProvider): string | undefined => {
    const origin = deps.mailedLinkOrigin(ctx.url)
    return origin === undefined ? undefined : `${origin}${basePath}/oauth/${encodeURIComponent(provider.id)}/callback`
  }

  const noStoreRoute = (method: string, path: string, handler: (ctx: RequestContext) => Response | Promise<Response>): void => {
    route(method, path, async ctx => withNoStore(await handler(ctx)))
  }

  // The redirect to the provider with a fresh state and PKCE verifier kept in a signed cookie; `link` is the signed-in account the flow ends by linking the provider to, instead of signing in.
  const begin = (ctx: RequestContext, link?: string): Response => {
    const provider = providers.get(ctx.params.provider ?? '')
    if (!provider)
      return fail(ctx, 404, 'Unknown OAuth provider')

    const callbackUrl = callbackUrlFor(ctx, provider)
    if (callbackUrl === undefined) {
      console.error(`[prunelle/auth] refusing OAuth callback URL for host ${ctx.url.host}: set the auth \`site\` option to the public origin`)
      return fail(ctx, 500, 'OAuth callbacks are not configured')
    }

    const state = randomToken(24)
    const verifier = provider.pkce !== false ? randomToken(32) : undefined
    const redirectTarget = safeRedirect(ctx.url.searchParams.get('redirect') ?? ctx.url.searchParams.get('next'), defaultRedirect)

    const cookieVal = signJson(secrets()[0]!, 'oauth', {
      provider: provider.id,
      state,
      verifier,
      redirect: redirectTarget,
      ...link !== undefined ? { link } : {},
      exp: Date.now() + OAUTH_STATE_TTL_S * 1000,
    } satisfies OAuthStateCookie)

    stateCookie.set(ctx, cookieVal, OAUTH_STATE_TTL_S)

    const authUrl = new URL(provider.authorizeUrl)
    authUrl.searchParams.set('client_id', provider.clientId)
    authUrl.searchParams.set('redirect_uri', callbackUrl)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('scope', provider.scopes.join(' '))
    authUrl.searchParams.set('state', state)
    if (verifier !== undefined) {
      authUrl.searchParams.set('code_challenge', pkceChallenge(verifier))
      authUrl.searchParams.set('code_challenge_method', 'S256')
    }
    return ctx.redirect(authUrl.toString(), 302, { external: true })
  }

  noStoreRoute('GET', `${basePath}/oauth/:provider`, async (ctx) => {
    const limited = await limitIp(ctx, 'oauth-start')
    return limited ?? begin(ctx)
  })

  // Linking goes through the same check as the other sign-in changes, so a stolen session cannot add a provider of its own; a form posts the proof a stale session needs.
  for (const method of ['GET', 'POST'] as const) {
    noStoreRoute(method, `${basePath}/oauth/:provider/link`, async (ctx) => {
      const limited = await limitIp(ctx, 'oauth-start')
      if (limited)
        return limited
      const body = method === 'POST' ? await parseBody(ctx) : {}
      if (body instanceof Response)
        return body
      const resolved = await deps.stepUp(ctx, body)
      return resolved instanceof Response ? resolved : begin(ctx, resolved.user.id)
    })
  }

  noStoreRoute('GET', `${basePath}/oauth/:provider/callback`, async (ctx) => {
    const limited = await limitIp(ctx, 'oauth-cb')
    if (limited)
      return limited

    const provider = providers.get(ctx.params.provider ?? '')
    if (!provider)
      return fail(ctx, 404, 'Unknown OAuth provider')

    const code = ctx.url.searchParams.get('code')
    const returnedState = ctx.url.searchParams.get('state')
    const oauthError = ctx.url.searchParams.get('error')
    const rawCookie = stateCookie.read(ctx)
    stateCookie.clear(ctx)

    const saved = rawCookie ? verifyJson<OAuthStateCookie>(secrets(), 'oauth', rawCookie) : undefined
    const stateValid = saved !== undefined && saved.exp > Date.now() && saved.provider === provider.id && returnedState !== null && safeEqual(saved.state, returnedState)

    if (!code && oauthError)
      return respondOAuthError(ctx, messages, oauthError === 'access_denied' ? 'signin.oauth-cancelled' : 'signin.oauth-failed', stateValid ? safeRedirect(saved.redirect, defaultRedirect) : defaultRedirect)

    if (!code || !returnedState || !rawCookie)
      return fail(ctx, 400, 'Invalid OAuth callback parameters')

    if (!stateValid)
      return fail(ctx, 400, 'Invalid or expired OAuth state')

    const callbackUrl = callbackUrlFor(ctx, provider)
    if (callbackUrl === undefined) {
      console.error(`[prunelle/auth] refusing OAuth callback URL for host ${ctx.url.host}: set the auth \`site\` option to the public origin`)
      return fail(ctx, 500, 'OAuth callbacks are not configured')
    }
    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: callbackUrl,
      client_id: provider.clientId,
      client_secret: provider.clientSecret,
    })
    if (saved.verifier !== undefined)
      tokenBody.set('code_verifier', saved.verifier)

    let tokenData: { access_token?: string }
    try {
      const tokenRes = await fetch(provider.tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'accept': 'application/json',
        },
        body: tokenBody.toString(),
        signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
      })
      if (!tokenRes.ok)
        return fail(ctx, 502, 'OAuth token exchange failed')
      tokenData = await tokenRes.json() as { access_token?: string }
    }
    catch {
      return fail(ctx, 502, 'OAuth token exchange failed')
    }

    if (!tokenData?.access_token)
      return fail(ctx, 502, 'OAuth provider did not return an access token')

    let profile: OAuthProfile
    try {
      profile = await provider.fetchProfile(tokenData.access_token)
    }
    catch {
      return fail(ctx, 502, 'OAuth profile fetch failed')
    }
    if (!profile?.id || !profile.email)
      return fail(ctx, 502, 'OAuth profile fetch failed')

    const redirectTarget = safeRedirect(saved.redirect, defaultRedirect)
    if (saved.link !== undefined)
      return completeProviderLink(deps, ctx, provider, profile, saved.link, redirectTarget)
    try {
      return await signInWithProfile(deps, ctx, provider, profile, redirectTarget)
    }
    catch (err) {
      if (err instanceof AuthRefusal || err instanceof AuthBanned)
        return respondOAuthError(ctx, messages, err.code, redirectTarget)
      throw err
    }
  })
}
