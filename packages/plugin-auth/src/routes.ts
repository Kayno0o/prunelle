// Auth HTTP routes: /session, /signup, /verify-email, /signin, /signout, /magic-link, /magic-link/verify.

import type { RequestContext } from 'prunelle/server'
import type { AuthFormMessage, AuthFormMessages } from './form-messages'
import type { AuthLimits, AuthRouteRegistrar } from './http'
import type { CreateUserInput } from './index'
import type { MailInBackground } from './links'
import type { SessionManager } from './session'
import type { AuthStore, AuthUser, PublicUser } from './store'
import type { TotpManager } from './totp'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { hashPassword, verifyPassword } from './crypto'
import { fail, formPagePath, isValidEmail, linkConfirmPage, respondAuthError } from './http'
import { normalizeEmail, toPublicUser } from './store'
import { respondTwoFactorChallenge } from './totp'

const LINK_PAGES = {
  'magic-link': { title: 'Sign in', button: 'Sign in' },
  'verify-email': { title: 'Confirm your email address', button: 'Confirm' },
}

function isPasswordTooLong(password: string, max: number): boolean {
  return password.length > max || Buffer.byteLength(password, 'utf8') > max
}

// A form goes back to its page to say a link was sent: the redirect target is for after the link, and a guard would bounce an unverified visitor from it.
function respondVerificationAccepted(ctx: RequestContext, redirectTarget: string, sent: AuthFormMessage): Response {
  if (wantsJson(ctx.request))
    return ctx.json({ ok: true, verificationRequired: true, message: sent.text }, { status: 202 })
  return ctx.redirect(formPagePath(ctx, 'notice', sent.code) ?? redirectTarget, 303)
}

type UnverifiedPatch<TUser extends AuthUser> = Partial<Omit<TUser, 'id' | 'createdAt' | 'email'>>

// The sign-up rollback's writes, which must lose to a verification: atomic through the store's own methods, else a read then a write.
async function updateIfUnverified<TUser extends AuthUser>({ store, sessions }: AuthRoutesDeps<TUser>, id: string, updatedAt: number, patch: UnverifiedPatch<TUser>): Promise<void> {
  if (store.updateUserIfUnverified) {
    await sessions.observeAsync(store.updateUserIfUnverified(id, updatedAt, patch))
    return
  }
  const cur = await sessions.observeAsync(store.getUserById(id))
  if (cur && !cur.emailVerified && cur.updatedAt === updatedAt)
    await sessions.observeAsync(store.updateUser(id, patch as Partial<Omit<TUser, 'id' | 'createdAt'>>))
}

async function deleteIfUnverified<TUser extends AuthUser>({ store, sessions }: AuthRoutesDeps<TUser>, id: string, updatedAt: number): Promise<void> {
  if (store.deleteUserIfUnverified) {
    await sessions.observeAsync(store.deleteUserIfUnverified(id, updatedAt))
    return
  }
  const cur = await sessions.observeAsync(store.getUserById(id))
  if (cur && !cur.emailVerified && cur.updatedAt === updatedAt)
    await sessions.observeAsync(store.deleteUser(id))
}

// A second sign-up on an unverified address contests it: the mailbox owner cannot tell whose mailed link they click, so neither party's password or name is kept, and the link alone signs the owner in (#75).
async function reRegisterUnverified<TUser extends AuthUser>(
  deps: AuthRoutesDeps<TUser>,
  existing: TUser,
  password: string,
  linkOrigin: string | undefined,
  redirectTarget: string,
): Promise<boolean> {
  const { store, sessions, issueLink } = deps
  // Same Argon2id cost as a first sign-up, so timing does not reveal a pending account.
  await hashPassword(password)
  const latest = await sessions.observeAsync(store.getUserById(existing.id))
  if (!latest || latest.emailVerified)
    return true
  const prevHash = latest.passwordHash
  const prevName = latest.name
  await sessions.observeAsync(store.deleteUserSessions(existing.id))
  await sessions.observeAsync(store.deleteUserOAuthAccounts(existing.id))
  const patch = { passwordHash: undefined, name: undefined } as Partial<Omit<TUser, 'id' | 'createdAt'>>
  // A store's updateUser may return nothing, so the cleared state is read back for the rollback to compare against.
  const cleared = await sessions.observeAsync(store.updateUser(existing.id, patch)) ?? await sessions.observeAsync(store.getUserById(existing.id))
  const restore = async (): Promise<void> => {
    if (cleared)
      await updateIfUnverified(deps, existing.id, cleared.updatedAt, { passwordHash: prevHash, name: prevName } as UnverifiedPatch<TUser>)
  }
  try {
    await issueLink('verify-email', existing.id, existing.email, linkOrigin, redirectTarget, { onFailure: restore })
    return true
  }
  catch {
    try {
      await restore()
    }
    catch (rollbackErr) {
      console.error('[prunelle/auth] failed to roll back unverified signup update:', rollbackErr)
    }
    return false
  }
}

export interface AuthRoutesDeps<TUser extends AuthUser = AuthUser> {
  authRoute: AuthRouteRegistrar
  limits: AuthLimits
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  totp: TotpManager
  twoFactorRedirect: string
  minPasswordLength: number
  maxPasswordLength: number
  messages: AuthFormMessages
  defaultRedirect: string
  requireEmailVerification: boolean
  hasMailTransport: boolean
  mailedLinkOrigin: (url: URL) => string | undefined
  createUser: (input: CreateUserInput<TUser>) => Promise<PublicUser<TUser>>
  insertUser: (fields: Pick<AuthUser, 'email' | 'emailVerified'> & Partial<TUser>) => Promise<TUser>
  claimUnverified: (user: TUser) => Promise<TUser>
  issueLink: (kind: 'magic-link' | 'verify-email', userId: string | undefined, email: string, origin: string | undefined, redirectTo: string | undefined, background?: MailInBackground) => Promise<string>
  consumeLink: (kind: 'magic-link' | 'verify-email', rawToken: string) => Promise<{ email: string, user: TUser | undefined } | undefined>
  sendMagicLink: (email: string, origin: string, redirectTo?: string) => Promise<string>
}

// A sign-up that waits for its mailed link: the answer is the same whether the address was new, unverified or taken, so it does not tell them apart.
async function signUpPendingVerification<TUser extends AuthUser>(
  deps: AuthRoutesDeps<TUser>,
  ctx: RequestContext,
  input: { email: string, password: string, name: string | undefined, redirectTarget: string },
): Promise<Response> {
  const { limits, store, sessions, messages, hasMailTransport, mailedLinkOrigin, createUser, issueLink } = deps
  const { email, password, name, redirectTarget } = input
  const linkOrigin = mailedLinkOrigin(ctx.url)
  if (hasMailTransport && linkOrigin === undefined) {
    console.error(`[prunelle/auth] refusing to mail a verification link for host ${ctx.url.host}: set the auth \`site\` option to the public origin`)
    return fail(ctx, 500, 'Verification links are not configured')
  }
  const limited = await limits.limitMail(ctx, email)
  if (limited)
    return limited

  const existing = await sessions.observeAsync(store.getUserByEmail(email))
  if (existing) {
    if (!existing.emailVerified) {
      const sent = await reRegisterUnverified(deps, existing, password, linkOrigin, redirectTarget)
      if (!sent)
        return fail(ctx, 500, 'Unable to send verification email')
    }
    else {
      // The same Argon2id cost as a new address, and no mail inside the request on either path, so timing does not reveal a verified account.
      await hashPassword(password)
    }
    return respondVerificationAccepted(ctx, redirectTarget, messages['signup.verification-sent'])
  }

  let user: PublicUser<TUser>
  try {
    user = await createUser({ email, password, name, emailVerified: false } as CreateUserInput<TUser>)
  }
  catch (err) {
    if (await sessions.observeAsync(store.getUserByEmail(email)))
      return respondVerificationAccepted(ctx, redirectTarget, messages['signup.verification-sent'])
    throw err
  }

  const deleteIfUnchanged = (): Promise<void> => deleteIfUnverified(deps, user.id, user.updatedAt)
  try {
    // A mail outage deletes the account once the send fails, so it does not lock the address out.
    await issueLink('verify-email', user.id, user.email, linkOrigin, redirectTarget, { onFailure: deleteIfUnchanged })
  }
  catch {
    try {
      await deleteIfUnchanged()
    }
    catch (rollbackErr) {
      console.error('[prunelle/auth] failed to roll back unverified signup after a mail error:', rollbackErr)
    }
    return fail(ctx, 500, 'Unable to send verification email')
  }

  return respondVerificationAccepted(ctx, redirectTarget, messages['signup.verification-sent'])
}

export function registerAuthRoutes<TUser extends AuthUser = AuthUser>(deps: AuthRoutesDeps<TUser>): void {
  const {
    authRoute,
    limits,
    store,
    sessions,
    totp,
    twoFactorRedirect,
    minPasswordLength,
    maxPasswordLength,
    messages,
    defaultRedirect,
    requireEmailVerification,
    mailedLinkOrigin,
    createUser,
    insertUser,
    claimUnverified,
    consumeLink,
    sendMagicLink,
  } = deps

  // GET on a mailed link: the token stays unused until the page's button posts it, and the POST checks the redirect.
  function confirmLinkRoute(kind: 'magic-link' | 'verify-email', path: string, limit: string): void {
    authRoute('GET', path, { limit }, (ctx) => {
      const token = ctx.url.searchParams.get('token') ?? ''
      if (!token)
        return fail(ctx, 400, 'Missing token')
      return linkConfirmPage(LINK_PAGES[kind], { token, redirect: ctx.url.searchParams.get('redirect') ?? '' })
    })
  }

  // POST from the confirm page (form) or a client (JSON): consumes the token, then `signIn` picks the user to open a session for.
  function consumeLinkRoute(kind: 'magic-link' | 'verify-email', path: string, limit: string, invalid: string, signIn: (consumed: { email: string, user: TUser | undefined }) => Promise<TUser | undefined>): void {
    authRoute('POST', path, { limit, readBody: true }, async (ctx, body) => {
      const rawToken = body.token ?? ctx.url.searchParams.get('token') ?? ''
      const redirectTarget = safeRedirect(body.redirect ?? body.next ?? ctx.url.searchParams.get('redirect'), defaultRedirect)
      if (!rawToken)
        return fail(ctx, 400, 'Missing token')

      const consumed = await consumeLink(kind, rawToken)
      const userRecord = consumed && await signIn(consumed)
      if (!userRecord)
        return fail(ctx, 400, invalid)

      const twoFactorMethods = await totp.getTwoFactorMethods(userRecord.id)
      if (twoFactorMethods.length > 0)
        return respondTwoFactorChallenge(totp, ctx, userRecord.id, redirectTarget, twoFactorRedirect, twoFactorMethods)

      const pub = toPublicUser(userRecord)
      await sessions.createSessionForUser(userRecord.id, ctx, pub)
      if (wantsJson(ctx.request))
        return ctx.json({ ok: true, user: pub }, { status: 200 })
      return ctx.redirect(redirectTarget, 303)
    })
  }

  authRoute('GET', '/session', {}, async (ctx) => {
    const resolved = await sessions.resolve(ctx)
    return ctx.json({
      user: resolved?.user ?? null,
      session: resolved ? { id: resolved.session.id, expiresAt: resolved.session.expiresAt } : null,
    })
  })

  authRoute('POST', '/signup', { limit: 'signup', readBody: true }, async (ctx, body) => {
    const email = normalizeEmail(body.email ?? '')
    const password = body.password ?? ''
    const name = body.name?.trim() || undefined
    const redirectTarget = safeRedirect(body.redirect ?? body.next, defaultRedirect)

    if (!isValidEmail(email))
      return respondAuthError(ctx, 400, messages['signup.invalid-email'])
    if (password.length < minPasswordLength)
      return respondAuthError(ctx, 400, messages['signup.password-too-short'])
    if (isPasswordTooLong(password, maxPasswordLength))
      return respondAuthError(ctx, 400, messages['signup.password-too-long'])

    if (requireEmailVerification)
      return signUpPendingVerification(deps, ctx, { email, password, name, redirectTarget })

    if (await sessions.observeAsync(store.getUserByEmail(email)))
      return respondAuthError(ctx, 409, messages['signup.email-taken'])

    let user: PublicUser<TUser>
    try {
      user = await createUser({ email, password, name } as CreateUserInput<TUser>)
    }
    catch (err) {
      if (await sessions.observeAsync(store.getUserByEmail(email)))
        return respondAuthError(ctx, 409, messages['signup.email-taken'])
      throw err
    }
    await sessions.createSessionForUser(user.id, ctx, user)

    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, user }, { status: 201 })
    return ctx.redirect(redirectTarget, 303)
  })

  confirmLinkRoute('verify-email', '/verify-email', 'verify-email')
  consumeLinkRoute('verify-email', '/verify-email', 'verify-email', 'Invalid or expired verification link', async ({ user }) => {
    if (!user)
      return undefined
    if (!user.emailVerified) {
      await sessions.observeAsync(store.deleteUserSessions(user.id))
      await sessions.observeAsync(store.deleteUserOAuthAccounts(user.id))
    }
    return (await sessions.observeAsync(store.updateUser(user.id, { emailVerified: true } as Partial<Omit<TUser, 'id' | 'createdAt'>>))) ?? { ...user, emailVerified: true }
  })

  authRoute('POST', '/signin', { limit: 'signin', readBody: true }, async (ctx, body) => {
    const email = normalizeEmail(body.email ?? '')
    const password = body.password ?? ''
    const redirectTarget = safeRedirect(body.redirect ?? body.next, defaultRedirect)

    if (isPasswordTooLong(password, maxPasswordLength))
      return respondAuthError(ctx, 400, messages['signin.password-too-long'])

    const locked = await limits.refuseLockedAccount(ctx, email)
    if (locked)
      return locked

    const userRecord = email ? await sessions.observeAsync(store.getUserByEmail(email)) : undefined
    const valid = await verifyPassword(password, userRecord?.passwordHash)
    if (!userRecord || !valid) {
      await limits.countFailedSignin(email)
      return respondAuthError(ctx, 401, messages['signin.invalid-credentials'])
    }

    if (requireEmailVerification && !userRecord.emailVerified)
      return respondAuthError(ctx, 403, messages['signin.email-not-verified'])

    const twoFactorMethods = await totp.getTwoFactorMethods(userRecord.id)
    if (twoFactorMethods.length > 0)
      return respondTwoFactorChallenge(totp, ctx, userRecord.id, redirectTarget, twoFactorRedirect, twoFactorMethods)

    const pub = toPublicUser(userRecord)
    await sessions.createSessionForUser(userRecord.id, ctx, pub)

    if (wantsJson(ctx.request))
      return ctx.json({ ok: true, user: pub }, { status: 200 })
    return ctx.redirect(redirectTarget, 303)
  })

  authRoute('POST', '/signout', {}, async (ctx) => {
    totp.clearPendingCookie(ctx)
    await sessions.signOut(ctx)
    if (wantsJson(ctx.request))
      return ctx.json({ ok: true })
    return ctx.redirect(safeRedirect(ctx.url.searchParams.get('redirect'), defaultRedirect), 303)
  })

  authRoute('POST', '/magic-link', { limit: 'magic', readBody: true }, async (ctx, body) => {
    const email = normalizeEmail(body.email ?? '')
    if (!isValidEmail(email))
      return fail(ctx, 400, 'Please enter a valid email address')

    const linkOrigin = mailedLinkOrigin(ctx.url)
    if (linkOrigin === undefined) {
      console.error(`[prunelle/auth] refusing to mail a sign-in link for host ${ctx.url.host}: set the auth \`site\` option to the public origin`)
      return fail(ctx, 500, 'Sign-in links are not configured')
    }
    const limited = await limits.limitMail(ctx, email)
    if (limited)
      return limited
    await sendMagicLink(email, linkOrigin, body.redirect ?? body.next)
    return ctx.json({ ok: true, message: 'If that address can sign in, a link has been sent.' })
  })

  confirmLinkRoute('magic-link', '/magic-link/verify', 'magic-verify')
  consumeLinkRoute('magic-link', '/magic-link/verify', 'magic-verify', 'Invalid or expired sign-in link', async ({ email, user }) => {
    if (!user)
      return insertUser({ email, emailVerified: true } as Pick<AuthUser, 'email' | 'emailVerified'> & Partial<TUser>)
    return user.emailVerified ? user : claimUnverified(user)
  })
}
