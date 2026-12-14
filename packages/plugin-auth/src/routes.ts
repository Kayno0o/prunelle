// Auth HTTP routes: /session, /signup, /verify-email, /signin, /signout, /magic-link, /magic-link/verify.

import type { RequestContext } from 'prunelle/server'
import type { AuthFormMessage, AuthFormMessages } from './form-messages'
import type { InsertUser } from './hooks'
import type { LinkBinder } from './link-binder'
import type { AuthLimits, AuthRouteRegistrar } from './http'
import type { CreateUserInput } from './index'
import type { LinkKind, MailInBackground } from './links'
import type { SessionManager } from './session'
import type { AuthStore, AuthUser, PublicUser } from './store'
import type { TotpManager } from './totp'
import { safeRedirect, wantsJson } from 'prunelle/server'
import { revokeSquatterAccess } from './claim'
import { hashPassword, hmacSha256Bytes, passwordNeedsRehash, sha256Hex, verifyPassword } from './crypto'
import { fail, formPagePath, isPasswordTooLong, isValidEmail, linkConfirmPage, respondAuthError } from './http'
import { normalizeEmail, toPublicUser } from './store'
import { usernameKey, usernameProblem } from './username'
import { respondTwoFactorChallenge } from './totp'

const LINK_PAGES = {
  'magic-link': { title: 'Sign in', button: 'Sign in' },
  'verify-email': { title: 'Confirm your email address', button: 'Confirm' },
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
  binder: string,
): Promise<boolean> {
  const { store, sessions, issueLink } = deps
  // Same Argon2id cost as a first sign-up, so timing does not reveal a pending account.
  await hashPassword(password)
  const latest = await sessions.observeAsync(store.getUserById(existing.id))
  if (!latest || latest.emailVerified)
    return true
  const prevHash = latest.passwordHash
  const prevName = latest.name
  const prevUsername = latest.username
  await revokeSquatterAccess(store, sessions, existing.id)
  const patch = { passwordHash: undefined, name: undefined, username: undefined } as Partial<Omit<TUser, 'id' | 'createdAt'>>
  // A store's updateUser may return nothing, so the cleared state is read back for the rollback to compare against.
  const cleared = await sessions.observeAsync(store.updateUser(existing.id, patch)) ?? await sessions.observeAsync(store.getUserById(existing.id))
  const restore = async (): Promise<void> => {
    if (cleared)
      await updateIfUnverified(deps, existing.id, cleared.updatedAt, { passwordHash: prevHash, name: prevName, username: prevUsername } as UnverifiedPatch<TUser>)
  }
  try {
    await issueLink('verify-email', existing.id, existing.email, linkOrigin, redirectTarget, { onFailure: restore }, binder)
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
  insertUser: InsertUser<TUser>
  claimUnverified: (user: TUser) => Promise<TUser>
  linkBinder: LinkBinder
  issueLink: (kind: LinkKind, userId: string | undefined, email: string, origin: string | undefined, redirectTo: string | undefined, background?: MailInBackground, binder?: string) => Promise<string>
  consumeLink: (kind: LinkKind, rawToken: string) => Promise<{ email: string, user: TUser | undefined } | undefined>
  isLive: (kind: LinkKind, rawToken: string) => Promise<boolean>
  sendMagicLink: (email: string, origin: string, redirectTo?: string, binder?: string) => Promise<string>
  requireUsername: boolean
  secrets: () => readonly string[]
}

// A sign-up's username, refused when missing while required, unusable, or held by another address (an unverified sign-up on the same address contests it instead).
async function usernameRefusal<TUser extends AuthUser>(deps: AuthRoutesDeps<TUser>, username: string | undefined, email: string): Promise<AuthFormMessage | undefined> {
  if (username === undefined)
    return deps.requireUsername ? deps.messages['signup.invalid-username'] : undefined
  if (usernameProblem(username) !== undefined)
    return deps.messages['signup.invalid-username']
  const holder = await deps.sessions.observeAsync(deps.store.getUserByUsername(username))
  return holder !== undefined && holder.email !== email ? deps.messages['signup.username-taken'] : undefined
}

// Failed passwords count under the account's email and a tag of its current password hash, so a completed reset starts them from zero.
export function lockKey(email: string, user: AuthUser | undefined): string {
  return user?.passwordHash ? `${email}:${sha256Hex(user.passwordHash).slice(0, 8)}` : email
}

// Logins that name no account share a fixed number of keys, so someone sending thousands of made-up addresses cannot push a real account's count out of the limiter (it keeps 10 000 keys), yet a made-up address still locks like a real one and the answers stay alike.
const UNKNOWN_LOGIN_KEYS = 1024

// The bucket comes from an HMAC under the auth secret, so a client cannot pick made-up addresses that share a bucket with a target and lock it to tell it from a real account. A rotation moves the buckets, which only restarts the counts of logins that name no account.
function unknownLoginKey(secret: string, login: string): string {
  const [high = 0, low = 0] = hmacSha256Bytes(secret, login.trim().toLowerCase())
  return `unknown:${(high * 256 + low) % UNKNOWN_LOGIN_KEYS}`
}

// The account a sign-in names by its email or, with no `@`, its username, and the key its failed attempts count under.
async function signInAccount<TUser extends AuthUser>({ store, sessions, secrets }: AuthRoutesDeps<TUser>, login: string): Promise<{ user: TUser | undefined, key: string }> {
  if (login === '')
    return { user: undefined, key: '' }
  if (login.includes('@')) {
    const email = normalizeEmail(login)
    const user = await sessions.observeAsync(store.getUserByEmail(email))
    return { user, key: user ? lockKey(email, user) : unknownLoginKey(secrets()[0]!, email) }
  }
  const user = await sessions.observeAsync(store.getUserByUsername(login))
  return { user, key: user ? lockKey(user.email, user) : unknownLoginKey(secrets()[0]!, usernameKey(login)) }
}

// A sign-up that waits for its mailed link: the answer is the same whether the address was new, unverified or taken, so it does not tell them apart.
async function signUpPendingVerification<TUser extends AuthUser>(
  deps: AuthRoutesDeps<TUser>,
  ctx: RequestContext,
  input: { email: string, password: string, name: string | undefined, username: string | undefined, redirectTarget: string },
): Promise<Response> {
  const { limits, store, sessions, messages, hasMailTransport, mailedLinkOrigin, createUser, issueLink } = deps
  const binder = deps.linkBinder.bindingFor(ctx)
  const { email, password, name, username, redirectTarget } = input
  const linkOrigin = mailedLinkOrigin(ctx.url)
  if (hasMailTransport && linkOrigin === undefined) {
    console.error(`[prunelle/auth] refusing to mail a verification link for host ${ctx.url.host}: set the auth \`site\` option to the public origin`)
    return fail(ctx, 500, 'Verification links are not configured')
  }
  const limited = await limits.limitMail(ctx, email, 'verify-email')
  if (limited)
    return limited

  const existing = await sessions.observeAsync(store.getUserByEmail(email))
  if (existing) {
    if (!existing.emailVerified) {
      const sent = await reRegisterUnverified(deps, existing, password, linkOrigin, redirectTarget, binder)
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
    user = await createUser({ email, password, name, username, emailVerified: false } as CreateUserInput<TUser>)
  }
  catch (err) {
    if (await sessions.observeAsync(store.getUserByEmail(email)))
      return respondVerificationAccepted(ctx, redirectTarget, messages['signup.verification-sent'])
    throw err
  }

  const deleteIfUnchanged = (): Promise<void> => deleteIfUnverified(deps, user.id, user.updatedAt)
  try {
    // A mail outage deletes the account once the send fails, so it does not lock the address out.
    await issueLink('verify-email', user.id, user.email, linkOrigin, redirectTarget, { onFailure: deleteIfUnchanged }, binder)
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

// The end of a sign-in: the second-factor challenge when the account has one, else its session and the redirect.
async function finishSignIn<TUser extends AuthUser>({ totp, twoFactorRedirect, sessions }: AuthRoutesDeps<TUser>, ctx: RequestContext, user: TUser, redirectTarget: string): Promise<Response> {
  const twoFactorMethods = await totp.getTwoFactorMethods(user.id)
  if (twoFactorMethods.length > 0)
    return respondTwoFactorChallenge(totp, ctx, user.id, redirectTarget, twoFactorRedirect, twoFactorMethods)
  const pub = toPublicUser(user)
  await sessions.createSessionForUser(user.id, ctx, pub)
  if (wantsJson(ctx.request))
    return ctx.json({ ok: true, user: pub }, { status: 200 })
  return ctx.redirect(redirectTarget, 303)
}

// A right password hashed with Argon2id below the current parameters is hashed again, so raising the cost reaches accounts as they sign in; a failure leaves the old hash. `false` when the hash changed since it was verified (a reset or a password change landed meanwhile), so the old password must not open a session.
async function upgradePasswordHash<TUser extends AuthUser>({ store, sessions }: AuthRoutesDeps<TUser>, user: TUser, password: string): Promise<boolean> {
  const verified = user.passwordHash
  if (!verified || !passwordNeedsRehash(verified))
    return true
  try {
    const next = await hashPassword(password)
    if (store.updatePasswordHashIf)
      return await sessions.observeAsync(store.updatePasswordHashIf(user.id, verified, next))
    // Without the store's compare-and-set this re-reads right before writing, which narrows the gap but leaves it open across instances.
    if ((await sessions.observeAsync(store.getUserById(user.id)))?.passwordHash !== verified)
      return false
    await sessions.observeAsync(store.updateUser(user.id, { passwordHash: next } as Partial<Omit<TUser, 'id' | 'createdAt'>>))
  }
  catch (err) {
    console.error('[prunelle/auth] could not upgrade a password hash:', err)
  }
  return true
}

// A password sign-in, naming the account by its email or its username.
function registerSignInRoute<TUser extends AuthUser>(deps: AuthRoutesDeps<TUser>): void {
  const { authRoute, limits, maxPasswordLength, messages, defaultRedirect, requireEmailVerification } = deps
  authRoute('POST', '/signin', { limit: 'signin', readBody: true }, async (ctx, body) => {
    const password = body.password ?? ''
    const redirectTarget = safeRedirect(body.redirect ?? body.next, defaultRedirect)

    if (isPasswordTooLong(password, maxPasswordLength))
      return respondAuthError(ctx, 400, messages['signin.password-too-long'])

    const { user: userRecord, key } = await signInAccount(deps, (body.login ?? body.email ?? '').trim())
    const locked = await limits.refuseLockedAccount(ctx, key)
    if (locked)
      return locked

    const valid = await verifyPassword(password, userRecord?.passwordHash)
    if (!userRecord || !valid) {
      await limits.countFailedSignin(ctx, key)
      return respondAuthError(ctx, 401, messages['signin.invalid-credentials'])
    }

    if (requireEmailVerification && !userRecord.emailVerified)
      return respondAuthError(ctx, 403, messages['signin.email-not-verified'])
    if (!await upgradePasswordHash(deps, userRecord, password))
      return respondAuthError(ctx, 401, messages['signin.invalid-credentials'])
    return finishSignIn(deps, ctx, userRecord, redirectTarget)
  })
}

export function registerAuthRoutes<TUser extends AuthUser = AuthUser>(deps: AuthRoutesDeps<TUser>): void {
  const {
    authRoute,
    limits,
    store,
    sessions,
    totp,
    minPasswordLength,
    maxPasswordLength,
    messages,
    defaultRedirect,
    requireEmailVerification,
    mailedLinkOrigin,
    hasMailTransport,
    createUser,
    insertUser,
    claimUnverified,
    consumeLink,
    sendMagicLink,
  } = deps

  // GET on a mailed link: the token stays unused until the page's button posts it, and the POST checks the redirect.
  function confirmLinkRoute(kind: 'magic-link' | 'verify-email', path: string, limit: string): void {
    authRoute('GET', path, { limit }, async (ctx) => {
      const token = ctx.url.searchParams.get('token') ?? ''
      if (!token)
        return fail(ctx, 400, 'Missing token')
      const otherBrowser = deps.linkBinder.otherBrowserOf(ctx, token)
      return linkConfirmPage(LINK_PAGES[kind], { token, redirect: ctx.url.searchParams.get('redirect') ?? '' }, otherBrowser !== undefined && await deps.isLive(kind, token) ? otherBrowser : undefined)
    })
  }

  // POST from the confirm page (form) or a client (JSON): consumes the token, then `signIn` picks the user to open a session for.
  function consumeLinkRoute(kind: 'magic-link' | 'verify-email', path: string, limit: string, invalid: string, signIn: (consumed: { email: string, user: TUser | undefined }) => Promise<TUser | undefined>): void {
    authRoute('POST', path, { limit, readBody: true }, async (ctx, body) => {
      const rawToken = body.token ?? ctx.url.searchParams.get('token') ?? ''
      const redirectTarget = safeRedirect(body.redirect ?? body.next ?? ctx.url.searchParams.get('redirect'), defaultRedirect)
      if (!rawToken)
        return fail(ctx, 400, 'Missing token')
      // A link asked for in another browser signs nobody in until its owner has seen which account it opens; the token stays unused meanwhile.
      const otherBrowser = deps.linkBinder.otherBrowserOf(ctx, rawToken)
      if (otherBrowser !== undefined && body.confirm !== 'other-browser' && await deps.isLive(kind, rawToken)) {
        return wantsJson(ctx.request)
          ? ctx.json({ ok: false, error: `This link was asked for in another browser and opens ${otherBrowser}: send confirm=other-browser to use it`, code: 'link.other-browser', email: otherBrowser }, { status: 409 })
          : linkConfirmPage(LINK_PAGES[kind], { token: rawToken, redirect: body.redirect ?? ctx.url.searchParams.get('redirect') ?? '' }, otherBrowser)
      }

      const consumed = await consumeLink(kind, rawToken)
      const userRecord = consumed && await signIn(consumed)
      if (!userRecord)
        return fail(ctx, 400, invalid)
      return finishSignIn(deps, ctx, userRecord, redirectTarget)
    })
  }

  authRoute('GET', '/session', {}, async (ctx) => {
    const resolved = await sessions.resolve(ctx)
    return ctx.json({
      user: resolved?.user ?? null,
      session: resolved ? { id: resolved.session.id, expiresAt: resolved.session.expiresAt, ...resolved.session.impersonatorId !== undefined ? { impersonatorId: resolved.session.impersonatorId } : {} } : null,
    })
  })

  authRoute('POST', '/signup', { limit: 'signup', readBody: true }, async (ctx, body) => {
    const email = normalizeEmail(body.email ?? '')
    const password = body.password ?? ''
    const name = body.name?.trim() || undefined
    const username = body.username?.trim() || undefined
    const redirectTarget = safeRedirect(body.redirect ?? body.next, defaultRedirect)

    if (!isValidEmail(email))
      return respondAuthError(ctx, 400, messages['signup.invalid-email'])
    if (password.length < minPasswordLength)
      return respondAuthError(ctx, 400, messages['signup.password-too-short'])
    if (isPasswordTooLong(password, maxPasswordLength))
      return respondAuthError(ctx, 400, messages['signup.password-too-long'])
    const refused = await usernameRefusal(deps, username, email)
    if (refused !== undefined)
      return respondAuthError(ctx, refused.code === 'signup.username-taken' ? 409 : 400, refused)

    if (requireEmailVerification)
      return signUpPendingVerification(deps, ctx, { email, password, name, username, redirectTarget })

    if (await sessions.observeAsync(store.getUserByEmail(email)))
      return respondAuthError(ctx, 409, messages['signup.email-taken'])

    let user: PublicUser<TUser>
    try {
      user = await createUser({ email, password, name, username } as CreateUserInput<TUser>)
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
    if (!user.emailVerified)
      await revokeSquatterAccess(store, sessions, user.id)
    return (await sessions.observeAsync(store.updateUser(user.id, { emailVerified: true } as Partial<Omit<TUser, 'id' | 'createdAt'>>))) ?? { ...user, emailVerified: true }
  })

  registerSignInRoute(deps)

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
    const limited = await limits.limitMail(ctx, email, 'magic-link')
    if (limited)
      return limited
    await sendMagicLink(email, linkOrigin, body.redirect ?? body.next, hasMailTransport ? deps.linkBinder.bindingFor(ctx) : undefined)
    return ctx.json({ ok: true, message: 'If that address can sign in, a link has been sent.' })
  })

  confirmLinkRoute('magic-link', '/magic-link/verify', 'magic-verify')
  consumeLinkRoute('magic-link', '/magic-link/verify', 'magic-verify', 'Invalid or expired sign-in link', async ({ email, user }) => {
    if (!user)
      return insertUser({ email, emailVerified: true } as Pick<AuthUser, 'email' | 'emailVerified'> & Partial<TUser>)
    return user.emailVerified ? user : claimUnverified(user)
  })
}
