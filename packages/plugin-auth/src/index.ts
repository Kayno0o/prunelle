// @prunellejs/auth — Zero-dependency Bun-native authentication plugin for Prunelle.
// Built strictly on the public PrunellePlugin API (`api.use` + `api.route`).
// Supports Argon2id passwords, hashed DB sessions with sliding renewal, email verification,
// magic links, OAuth 2.0 + PKCE (S256), role/route guards, RGPD helpers, and memory or `bun:sqlite` stores.

import type { PrunellePlugin, RequiresPluginContext, ServerPluginAPI } from 'prunelle/config'
import type { Middleware, PrunelleLocals, RequestContext, TrustProxy } from 'prunelle/server'
import type { AuthFormMessage } from './form-messages'
import type { AccountHook, OAuthSignInEvent, SignUpEvent } from './hooks'
import type { BanInput } from './admin'
import type { AuthBan, AuthEvent, ListEventsOptions } from './events'
import type { InactivityOptions, InactivityPeriod } from './inactivity'
import type { ActivityLogOptions, SecurityNoticeKind, SecurityNotices, SecurityService } from './security'
import type { OAuthProvider } from './oauth'
import type { CreateOrgInput, InviteToOrgInput, OrgManager } from './orgs'
import type { PasskeyOptions } from './passkeys'
import type { RoleHierarchy } from './roles'
import type {
  AuthSession,
  AuthStore,
  AuthUser,
  Organization,
  OrgInvitation,
  OrgMembership,
  PasskeySummary,
  PruneOptions,
  PublicUser,
  UserExport,
  UserOrgSummary,
} from './store'
import type { TotpOptions } from './totp'
import { definePlugin, USER_DATA_SERVICE } from 'prunelle/config'
import { isHttpsRequest, nodeEnv, SHARED_STORE } from 'prunelle/server'
import { unverifiedClaimer } from './claim'
import { authCookieList } from './cookie-list'
import { authProcessingList } from './processing-list'
import { registerUser, userInserter } from './create-user'
import { createPruneTimers } from './prune-timer'
import { isTlsProxyOverHttp, linkOrigin, TLS_PROXY_WARNING } from './http'
import { buildMailDeliverer, createLinkService } from './links'
import { createAuthGuard, createOrgManager } from './orgs'
import { createAccountService } from './account'
import { ADMIN_ROLE, createAdminService } from './admin'
import { activityRetentionDays, createSecurity } from './security'
import { createInactivityPurge, inactivityPeriod, inactivityProblems, warnIfAccountsKeptForever } from './inactivity'
import { createPasskeyManager } from './passkeys'
import { createPasswordService } from './password'
import { roleChecker } from './roles'
import { configuredSecrets, lazySecrets, secretProblem } from './secrets'
import { SPA_SKIP_PATHS_SERVICE, spaSkipPaths } from './spa-skip'
import { authFormMessages, readFormMessage } from './form-messages'

import { registerServerRoutes } from './register'
import type { SessionManager } from './session'
import { reportSessionFailure } from './session-core'
import { createSessionManager } from './session'
import { deferredAuthStore, isKeptInMemory, isKnownAtomicStore } from './store'
import { createTotpManager } from './totp'

declare module 'prunelle/config' {
  interface PrunellePluginRules {
    'auth/store-not-atomic': true
    'auth/no-inactivity': true
  }
}

declare module 'prunelle/server' {
  interface PrunelleLocals {
    user?: PublicUser | undefined
    session?: AuthSession | undefined
    org?: Organization | undefined
    orgMembership?: OrgMembership | undefined
  }
}

export interface RateLimitOptions {
  /** Attempts per window, per scope and address (default: 15). */
  max?: number | undefined
  /** Window duration in ms (default: 60_000). */
  windowMs?: number | undefined
  /** Mails sent to one address per 10 minutes for each purpose (verification, magic link, password reset, org invite), so one kind never uses up another's (default: 3). */
  mailsPerAddress?: number | undefined
  /** Wrong passwords one account takes across all addresses per hour before it lets only one password attempt per 30 seconds through (default: 100); one address is refused on its own after 10. */
  failuresPerAccount?: number | undefined
  /** Wrong TOTP codes, recovery codes and passkey assertions one account takes across all addresses per hour before its second-factor step refuses it (default: 10). */
  twoFactorFailuresPerAccount?: number | undefined
}

export { FRESH_SIGNIN_MS } from './account'
export type { AdminError, BanInput } from './admin'
export type { AuthBan, AuthEvent, AuthEventKind, ListEventsOptions } from './events'
export { AuthBanned } from './events'
export type { ActivityLogOptions, SecurityNoticeKind, SecurityNotices } from './security'
export { safeRedirect } from 'prunelle/server'
export type { AuthFormCode, AuthFormMessage } from './form-messages'
export type { AccountFields, AccountHook, OAuthSignInEvent, SignUpEvent } from './hooks'
export { AuthRefusal } from './hooks'
export type { RoleHierarchy } from './roles'
export type { UsernameProblem } from './username'
export { normalizeUsername, USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH, usernameKey, usernameProblem } from './username'
export { discord, github, google, oauthProvider } from './oauth'
export type { OAuthPresetConfig, OAuthProfile, OAuthProvider } from './oauth'
export type { InactivityOptions } from './inactivity'
export type { CreateOrgInput, InviteToOrgInput } from './orgs'
export type { PasskeyOptions, PasskeyUserVerification } from './passkeys'
export { memoryAuthStore, normalizeEmail, toPasskeySummary, toPublicUser } from './store'
export type {
  AuthSession,
  AuthStore,
  AuthStoreExt,
  AuthUser,
  InactiveUser,
  OAuthAccount,
  Organization,
  OrgInvitation,
  OrgMembership,
  PasskeyRecord,
  PasskeySummary,
  PruneOptions,
  PublicUser,
  RecoveryCodeRecord,
  TokenKind,
  TotpRecord,
  UserExport,
  UserExportExt,
  UserOrgSummary,
  VerificationToken,
} from './store'
export { buildOtpauthUrl, generateTotpCode, generateTotpSecret } from './totp'
export type { TotpOptions, TwoFactorMethod } from './totp'

const DEFAULT_PRUNE_INTERVAL_MS = 15 * 60 * 1000
const DEFAULT_MAX_PASSWORD_LENGTH = 1024


// Mailed links and OAuth callbacks start with `site`, so anything but an http(s) origin is a config mistake.
function siteOrigin(value: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error(`[prunelle/auth] \`site\` must be an http or https origin, got ${value}`)
  return url.origin
}

export interface AuthMailPayload {
  to: string
  subject: string
  text: string
  html?: string | undefined
  url: string
  /** `inactive-account` warns that the account will be deleted, its `url` the page to sign in from; `change-email` goes to the new address, its `url` the link that confirms it. The security notices (`new-signin`, `password-changed`, `factor-added`, `factor-removed`, `email-changed`, the last sent to the old address) carry the `event` behind them and a `url` that is the `defaultRedirect` page on the `site`, empty without one. */
  kind: 'magic-link' | 'verify-email' | 'reset-password' | 'change-email' | 'org-invite' | 'inactive-account' | SecurityNoticeKind
  /** The event a security notice is about: when, from which address and device. */
  event?: AuthEvent | undefined
}

/** Structural interface matching `@prunellejs/mail`'s `Mailer` so `createAuth({ mailer })` needs no glue callback. */
export interface AuthMailer {
  send(message: {
    to: string
    subject: string
    text?: string | undefined
    html?: string | undefined
  }): unknown
}

export type CreateUserInput<TUser extends AuthUser = AuthUser> = {
  email: string
  password?: string | undefined
  username?: string | undefined
  name?: string | undefined
  avatarUrl?: string | undefined
  roles?: readonly string[] | undefined
  emailVerified?: boolean | undefined
} & Omit<TUser, keyof AuthUser>

export interface AuthOptions<TUser extends AuthUser = AuthUser> {
  /** Storage adapter (defaults to `memoryAuthStore()`). Use `sqliteAuthStore()` for production SQLite. */
  store?: AuthStore<TUser> | undefined
  /** Default custom fields merged into users created by signup, magic-link, or OAuth flows. */
  defaultUserFields?: Omit<TUser, keyof AuthUser> | (() => Omit<TUser, keyof AuthUser>) | undefined
  /**
   * Secret used to sign short-lived OAuth state/PKCE cookies, encrypt TOTP seeds and key recovery code hashes.
   * Defaults to `AUTH_SECRET` env, or a random per-process key in development.
   * In `NODE_ENV=production`, a non-empty secret of at least 32 UTF-8 bytes is required.
   * A list rotates it: the current secret first, then the ones it replaces, which still open what they made (`AUTH_SECRET_PREVIOUS`, comma separated, adds to it). A TOTP seed is written again under the current one when it is used.
   */
  secret?: string | readonly string[] | undefined
  /** Route prefix (default: '/auth'). */
  basePath?: string | undefined
  /** Session cookie name (default: 'pru_session'). Over https the cookie is sent as `__Host-<name>`. */
  cookieName?: string | undefined
  /** Accept and migrate sessions still sent under the unprefixed `cookieName` over https (default: `false`). Enable temporarily when upgrading existing apps so sibling subdomains cannot fixate sessions. */
  acceptLegacyCookie?: boolean | undefined
  /** Session lifetime in seconds (default: 30 days). */
  sessionTtlSeconds?: number | undefined
  /** Longest a session lives, counted from sign-in however often it is used (default: 90 days, never less than `sessionTtlSeconds`; `false` lets renewal go on forever). */
  absoluteTtlSeconds?: number | false | undefined
  /** Minimum interval in seconds between sliding-expiry DB writes for the same session (default: up to 1 hour). */
  renewalIntervalSeconds?: number | undefined
  /** Magic-link / verification token lifetime in seconds (default: 15 minutes). */
  tokenTtlSeconds?: number | undefined
  /** Seconds a sign-up whose email was never verified is kept before the prune deletes it with its data (default: 7 days; `false` keeps it). Applies only while `requireEmailVerification` is on. */
  unverifiedTtlSeconds?: number | false | undefined
  /** Minimum password length (default: 12, aligned with CNIL guidance). */
  minPasswordLength?: number | undefined
  /** Maximum password length in characters / UTF-8 bytes before Argon2id hashing (default: 1024). */
  maxPasswordLength?: number | undefined
  /** Whether `POST /auth/signup` refuses a form without a `username` (default: `false`, a username being taken when given). OAuth and magic-link sign-ups create accounts without one, unless `onSignUp` sets it. */
  requireUsername?: boolean | undefined
  /** The roles a new account holds (default: `['user']`), unless `auth.createUser` or `onSignUp` sets others. */
  defaultRoles?: readonly string[] | undefined
  /** Each role and the roles it includes, declared once: `{ super_admin: ['admin'], admin: ['user'] }` lets a super admin pass `guard({ role: 'admin' })` and `auth.hasRole(user, 'admin')`, never the reverse. A role it does not name grants only itself; a loop throws at `createAuth`. */
  roles?: RoleHierarchy | undefined
  /** Default redirect after successful form login/signup/OAuth (default: '/'). */
  defaultRedirect?: string | undefined
  /** Additional trusted cross-origin origins merged with `PrunelleConfig.trustedOrigins` for auth POST routes. */
  trustedOrigins?: string[] | undefined
  /** Public origin of the site (`https://example.com`), defaults to `PrunelleConfig.site`. Without it, mailed links are only built for a loopback host. */
  site?: string | undefined
  /** OAuth 2.0 providers (e.g. `[github(...), discord(...), google(...)]`). */
  providers?: OAuthProvider[] | undefined
  /** Pass a `@prunellejs/mail` `Mailer` instance directly for magic links & verification emails (shorthand for `sendMail`). */
  mailer?: AuthMailer | undefined
  /** Custom mail sender for magic links / verification emails (overrides `mailer` when both are provided). */
  sendMail?: ((mail: AuthMailPayload) => void | Promise<void>) | undefined
  /** Adds the app's own data about a user to `GET /auth/me/export` and `auth.exportUser()`, under `app`. */
  onExportUser?: ((user: PublicUser<TUser>) => unknown) | undefined
  /** Runs before an account is stored, however it is created (password or magic-link sign-up, OAuth, `auth.createUser`), with `provider` and `profile` on an OAuth sign-up. The fields it returns are set on the account; a throw refuses the sign-up as `signup.refused`, and `auth.createUser` rejects with an `AuthRefusal`. */
  onSignUp?: AccountHook<SignUpEvent<TUser>, TUser> | undefined
  /** Runs on every OAuth sign-in, the first included, with the provider's profile. The fields it returns are written to the account (an avatar refreshed, a role granted); a throw refuses the sign-in as `signin.refused`. */
  onOAuthSignIn?: AccountHook<OAuthSignInEvent<TUser>, TUser> | undefined
  /** Erases the app's own data about a user before `POST /auth/me/delete` or `auth.deleteUser()` deletes the account; a throw keeps the account. */
  onDeleteUser?: ((user: PublicUser<TUser>) => void | Promise<void>) | undefined
  /** Deletes an account nobody signed in to for `days` (default: 730), through the same path as `auth.deleteUser()`, after mailing its owner `warnDays` before (default: 30). A sign-in in between keeps it. `true` takes the defaults; `false` keeps accounts until their owner deletes them, silencing the `prunelle check` warning. Needs a mailer and the site's address. */
  inactivity?: boolean | InactivityOptions | undefined
  /**
   * Require email verification before opening a session on password sign-up / sign-in (default: `true`).
   * Set explicitly to `false` only when you intentionally allow unverified password sessions (e.g. local dev without mail).
   */
  requireEmailVerification?: boolean | undefined
  /**
   * Trust `X-Forwarded-For` / `X-Real-IP` headers as a fallback when `ctx.ip` is not populated by the server (default: `false`).
   * When `ctx.ip` is provided by Prunelle's `trustProxy`-aware server, `ctx.ip` is always used.
   */
  trustProxy?: TrustProxy | undefined
  /** Whether a session older than 10 minutes can prove a sensitive change (exporting or deleting the account, changing its email, adding or removing a sign-in factor) with the current password as `currentPassword`, or a current 2FA code as `code`, sent with it, instead of signing in again (default: `false`, a fresh sign-in only). Wrong ones count in the sign-in and second-factor limits. */
  stepUp?: boolean | undefined
  /** Optional per-key rate limit on auth endpoints (`false` disables). */
  rateLimit?: RateLimitOptions | false | undefined
  /** Periodic interval in ms to purge expired sessions and tokens (default: 15 minutes; `false` disables). */
  pruneIntervalMs?: number | false | undefined
  /**
   * Control recording of client IP addresses on sessions (RGPD data minimization):
   * - `'truncate'`: anonymize IPv4 to /24 (`a.b.c.0`) and IPv6 to /48 (`a:b:c::`) (default)
   * - `true`: store full client IP
   * - `false`: do not record IP on sessions
   */
  storeIp?: boolean | 'truncate' | undefined
  /** Whether an OAuth sign-up keeps the provider's display name and avatar URL on the new account (default: `false`, RGPD data minimisation: the account holds the email alone). */
  storeOAuthProfile?: boolean | undefined
  /** Whether to record the `User-Agent` header on sessions (default: `true`). */
  storeUserAgent?: boolean | undefined
  /** The account activity log (sign-ins, password and factor changes, admin actions: when, address, device), listed at `GET /auth/me/activity`, for admins at `GET /auth/admin/users/:id/activity`, and in the account export. `{ retentionDays }` sets how long an event is kept (default: 180); `false` keeps no log. */
  activityLog?: boolean | ActivityLogOptions | undefined
  /** Which events mail the account's owner through `mailer` or `sendMail`: `new-signin` (a device that has not signed in before), `password-changed`, `factor-added`, `factor-removed`, `email-changed` (to the old address). `false` sends none, an object turns single kinds off (default: all on). */
  securityNotices?: SecurityNotices | undefined
  /** Enable TOTP second-factor routes (`true`, or `{ issuer?, verifyPath? }`; default: `false`). */
  totp?: boolean | TotpOptions | undefined
  /** Redirect path for HTML form sign-ins when 2FA is required (overrides `totp.verifyPath`, defaults to `${basePath}/totp/verify`). */
  twoFactorRedirect?: string | undefined
  /** Enable WebAuthn Passkeys routes (`true`, or `{ rpId?, rpName?, origin?, userVerification? }`; default: `false`). */
  passkeys?: boolean | PasskeyOptions | undefined
  /** Enable multi-tenant Organization routes and `org`/`orgMembership` locals (default: `false`). */
  orgs?: boolean | undefined
  /** Organization invitation lifetime in seconds (default: 7 days). */
  orgInviteTtlSeconds?: number | undefined
}

export interface GuardOptions<TUser extends AuthUser = AuthUser> {
  /** Redirect unauthenticated HTML requests here (JSON/API requests always receive 401). */
  redirectTo?: string | undefined
  /** Required role(s): checks `orgMembership.role` when `org` is set, where `owner` outranks `admin`, which outranks `member`, and a custom role matches only itself; otherwise one of `user.roles`, or a role the `roles` hierarchy says includes it. */
  role?: string | string[] | undefined
  /**
   * Require organization membership and populate `ctx.locals.org` & `ctx.locals.orgMembership`:
   * - `true`: reads `ctx.params.org ?? ctx.params.orgId ?? ctx.params.slug`
   * - `string`: reads `ctx.params[org]`, answering `403` on a route without that param
   * - function: calls `await org(ctx)` to resolve the org id or slug
   */
  org?: boolean | string | ((ctx: RequestContext) => string | undefined | Promise<string | undefined>) | undefined
  /** Custom authorization predicate. */
  allow?: ((user: PublicUser<TUser>, ctx: RequestContext) => boolean | Promise<boolean>) | undefined
}

/** The plugin `prunelle.config.ts` registers, and the handle routes and actions call. */
export interface Auth<TUser extends AuthUser = AuthUser> extends PrunellePlugin {
  readonly store: AuthStore<TUser>
  readonly basePath: string
  getUser(ctx: { locals: PrunelleLocals }): PublicUser<TUser> | undefined
  getSession(ctx: { locals: PrunelleLocals }): AuthSession | undefined
  /** The error or notice a sign-in, sign-up or two-factor form post carried back to the page at `url`, for the page to show; `undefined` when there is none. */
  formMessage(url: URL): AuthFormMessage | undefined
  resolve(ctx: RequestContext): Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined>
  guard(options?: GuardOptions<TUser>): Middleware
  /** Whether `user` holds `role`, or a role the `roles` hierarchy says includes it; `false` for no user. */
  hasRole(user: Pick<AuthUser, 'roles'> | undefined, role: string): boolean
  createUser(input: CreateUserInput<TUser>): Promise<PublicUser<TUser>>
  /** Opens a session for the account and sets its cookie; throws `AuthBanned` while an admin's ban on it holds. */
  createSessionForUser(userId: string, ctx: RequestContext): Promise<AuthSession>
  /** The account's activity events, newest first. */
  listEvents(userId: string, options?: ListEventsOptions): Promise<AuthEvent[]>
  /** Bans the account: its sessions end and no sign-in opens one until `until` (or until `unbanUser`); the reason goes into its activity log. Rejects with an error carrying a `status` for an unknown account. */
  banUser(userId: string, input: BanInput): Promise<AuthBan>
  /** Lifts a ban; `false` when the account was not banned. */
  unbanUser(userId: string, by?: string): Promise<boolean>
  /** The ban holding on the account now, `undefined` for none or an ended one. */
  getBan(userId: string): Promise<AuthBan | undefined>
  /** The signed-in admin (the `admin` role) starts acting as another account that is not an admin: the cookie now carries a session of that account, `session.impersonatorId` the admin's id, for at most an hour, and sensitive changes are refused with `code: 'acting-as'`. */
  actAs(ctx: RequestContext, userId: string): Promise<AuthSession>
  /** Ends the acting session and signs the admin back in; `undefined` when the admin no longer holds the role. */
  stopActing(ctx: RequestContext): Promise<AuthSession | undefined>
  signOut(ctx: RequestContext): Promise<void>
  revokeAllSessions(userId: string): Promise<void>
  sendMagicLink(email: string, origin: string, redirectTo?: string): Promise<string>
  sendVerificationEmail(email: string, origin: string, redirectTo?: string): Promise<string>
  requestPasswordReset(email: string, origin: string, redirectTo?: string): Promise<string | undefined>
  resetPassword(token: string, newPassword: string): Promise<PublicUser<TUser>>
  changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void>
  setupTotp(userId: string, opts?: { issuer?: string | undefined }): Promise<{ secret: string, otpauthUrl: string }>
  confirmTotp(userId: string, code: string): Promise<{ enabled: true, recoveryCodes: string[] }>
  verifyTotp(userId: string, code: string): Promise<{ valid: boolean, method?: 'totp' | 'recovery' | undefined }>
  disableTotp(userId: string, code: string): Promise<boolean>
  regenerateRecoveryCodes(userId: string): Promise<string[]>
  listPasskeys(userId: string): Promise<PasskeySummary[]>
  deletePasskey(userId: string, credentialId: string): Promise<boolean>
  createOrg(ownerUserId: string, input: CreateOrgInput): Promise<Organization>
  getOrg(idOrSlug: string): Promise<Organization | undefined>
  listUserOrgs(userId: string): Promise<UserOrgSummary[]>
  listOrgMembers(orgId: string): Promise<OrgMembership[]>
  addOrgMember(orgId: string, userId: string, role?: string): Promise<OrgMembership>
  updateOrgMemberRole(orgId: string, userId: string, role: string): Promise<OrgMembership | undefined>
  removeOrgMember(orgId: string, userId: string): Promise<boolean>
  inviteToOrg(orgId: string, input: InviteToOrgInput): Promise<{ invitation: OrgInvitation, url: string }>
  acceptOrgInvite(token: string, userId: string): Promise<{ org: Organization, membership: OrgMembership }>
  revokeOrgInvite(orgId: string, inviteId: string): Promise<boolean>
  deleteOrg(orgId: string): Promise<void>
  listSessions(userId: string): Promise<AuthSession[]>
  exportUser(userId: string): Promise<UserExport<TUser> | null>
  exportUserZip(userId: string): Promise<Uint8Array<ArrayBuffer> | null>
  deleteUser(userId: string): Promise<void>
  pruneExpired(): Promise<void>
  /** Warns and deletes the accounts `inactivity` covers now, as its daily run does. */
  purgeInactive(): Promise<{ warned: number, deleted: number }>
  dispose(): void
}

const NO_MAILER = '`requireEmailVerification` is on but no mailer is set, so no sign-up can ever be verified: pass `mailer` (`createMailer()` from `@prunellejs/mail`) or `sendMail`, or set `requireEmailVerification: false`.'
const DEFAULT_UNVERIFIED_TTL_SECONDS = 7 * 24 * 60 * 60
const DEFAULT_ABSOLUTE_TTL_SECONDS = 90 * 24 * 60 * 60

/** Session timings and cookie/privacy settings derived from `AuthOptions`. */
function sessionConfig(options: Pick<AuthOptions, 'sessionTtlSeconds' | 'absoluteTtlSeconds' | 'renewalIntervalSeconds' | 'acceptLegacyCookie' | 'storeIp' | 'storeUserAgent'>) {
  const sessionTtlSeconds = options.sessionTtlSeconds ?? 60 * 60 * 24 * 30
  const sessionTtlMs = sessionTtlSeconds * 1000
  return {
    sessionTtlMs,
    absoluteTtlMs: options.absoluteTtlSeconds === false ? undefined : Math.max(sessionTtlMs, (options.absoluteTtlSeconds ?? DEFAULT_ABSOLUTE_TTL_SECONDS) * 1000),
    renewalIntervalMs: Math.max(0, (options.renewalIntervalSeconds ?? Math.min(60 * 60, Math.max(1, Math.floor(sessionTtlSeconds / 4)))) * 1000),
    acceptLegacyCookie: options.acceptLegacyCookie === true,
    storeIp: options.storeIp ?? 'truncate' as const,
    storeUserAgent: options.storeUserAgent !== false,
  }
}

// What each prune deletes besides expired sessions and tokens: accounts left unverified, and activity events past their retention.
function pruneOptionsOf(ttlSeconds: number | false | undefined, requireEmailVerification: boolean, security: SecurityService): () => PruneOptions | undefined {
  const ttlMs = (ttlSeconds === false ? 0 : ttlSeconds ?? DEFAULT_UNVERIFIED_TTL_SECONDS) * 1000
  return () => {
    const eventsBefore = security.eventsBefore()
    const unverifiedCreatedBefore = requireEmailVerification && ttlSeconds !== false ? Date.now() - ttlMs : undefined
    return unverifiedCreatedBefore === undefined && eventsBefore === undefined ? undefined : { ...unverifiedCreatedBefore !== undefined ? { unverifiedCreatedBefore } : {}, ...eventsBefore !== undefined ? { eventsBefore } : {} }
  }
}

// What `<CookieTable>` and `prunelle rgpd --draft` say auth sets and stores.
function authDeclarations(options: Parameters<typeof sessionConfig>[0] & Pick<AuthOptions, 'site' | 'unverifiedTtlSeconds' | 'storeOAuthProfile' | 'activityLog'>, scope: { cookieName: string, basePath: string, providers: string[], sendsMail: boolean, linkTtlSeconds: number, requireEmailVerification: boolean, inactivity: InactivityPeriod | undefined, hasTotp: boolean, hasPasskeys: boolean }): Pick<PrunellePlugin, 'cookies' | 'processing'> {
  const session = sessionConfig(options)
  const sessionTtlSeconds = session.sessionTtlMs / 1000
  const unverifiedTtlSeconds = scope.requireEmailVerification && options.unverifiedTtlSeconds !== false ? options.unverifiedTtlSeconds ?? DEFAULT_UNVERIFIED_TTL_SECONDS : undefined
  return {
    cookies: app => authCookieList({ cookieName: scope.cookieName, sessionTtlSeconds, hasOAuth: scope.providers.length > 0, hasTotp: scope.hasTotp, hasPasskeys: scope.hasPasskeys, linkTtlSeconds: scope.sendsMail ? scope.linkTtlSeconds : undefined, https: (options.site ?? app.site)?.startsWith('https:') === true }),
    processing: authProcessingList({ ...scope, sessionTtlSeconds, absoluteTtlSeconds: session.absoluteTtlMs === undefined ? undefined : session.absoluteTtlMs / 1000, unverifiedTtlSeconds, storeIp: session.storeIp, storeUserAgent: session.storeUserAgent, storeOAuthProfile: options.storeOAuthProfile === true, activityRetentionDays: activityRetentionDays(options.activityLog) }),
  }
}

const STORE_IN_MEMORY = '`store` keeps accounts and sessions in memory, so a restart signs everyone out and loses every account: set `store: \'data/app.db\'` in prunelle.config.ts, or pass `store: sqliteAuthStore(\'data/auth.db\')` from `@prunellejs/auth/sqlite`, or your own `AuthStore`.'

function storeProblem(own: AuthStore<AuthUser> | undefined, ctx: RequiresPluginContext): string | undefined {
  if (own !== undefined)
    return isKeptInMemory(own) ? STORE_IN_MEMORY : undefined
  return ctx.store === undefined ? STORE_IN_MEMORY : undefined
}

// The store methods that make a check and its write one step; without one, prunelle reads then writes under an in-process lock.
function authChecks(store: AuthStore<AuthUser>, inactivity: AuthOptions['inactivity']): NonNullable<PrunellePlugin['check']> {
  return (ctx) => {
    warnIfStoreNotAtomic(store, ctx.warn)
    warnIfAccountsKeptForever(inactivity, ctx.warn)
  }
}

function warnIfStoreNotAtomic(store: AuthStore<AuthUser>, warn: (message: string) => void): void {
  if (isKnownAtomicStore(store))
    return
  const methods = [
    'updateUserIfUnverified',
    'deleteUserIfUnverified',
    ...(store.setTotp ? ['advanceTotpStep'] as const : []),
    ...(store.createPasskey ? ['advancePasskeyUsage'] as const : []),
    ...(store.deleteOAuthAccount ? ['deleteOAuthAccountIfOtherWayIn'] as const : []),
    ...(store.createPasskey ? ['deletePasskeyIfOtherWayIn'] as const : []),
    ...(store.createOrg ? ['updateOrgMemberRoleIfNotLastOwner', 'removeOrgMemberIfNotLastOwner', 'deleteUserIfNotLastOwner'] as const : []),
  ] as const
  const missing = methods.filter(name => typeof store[name] !== 'function')
  if (missing.length > 0)
    warn(`[auth/store-not-atomic] the AuthStore has no ${missing.join(', ')}, so prunelle checks then writes under a lock that only holds within one process: a second instance or a write from outside the app can slip between (a verification overwritten by the sign-up rollback, a TOTP code accepted twice, an org left with no owner). Implement them in the store, each as one transaction, as memoryAuthStore and sqliteAuthStore do.`)
}

function routeOriginOptions(options: Pick<AuthOptions, 'trustedOrigins' | 'trustProxy'>) {
  return {
    ...(options.trustedOrigins !== undefined ? { trustedOrigins: options.trustedOrigins } : {}),
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
  }
}

function isSecureRequest(ctx: RequestContext, trustProxy: Parameters<typeof isHttpsRequest>[1], httpsSite: boolean): boolean {
  return ctx.url.protocol === 'https:' || isHttpsRequest(ctx.request, trustProxy) || httpsSite
}

function pruneStore<TUser extends AuthUser>(store: AuthStore<TUser>, options: PruneOptions | undefined, sessions: SessionManager<TUser>): void {
  try {
    void Promise.resolve(store.pruneExpired?.(options)).catch(reportSessionFailure('could not prune expired sessions and tokens'))
    sessions.sweepRenewedAt()
  }
  catch (err) {
    reportSessionFailure('could not prune expired sessions and tokens')(err)
  }
}

interface RunningServer<TUser extends AuthUser> {
  readonly store: AuthStore<TUser> | undefined
  readonly isDev: boolean
  readonly trustProxy: ServerPluginAPI['trustProxy']
  readonly site: string | undefined
}

// Without a store of its own, auth keeps its tables in the app's `store`, a SQLite file or a Postgres database, or in memory.
async function sharedStore<TUser extends AuthUser>(api: ServerPluginAPI): Promise<AuthStore<TUser> | undefined> {
  const shared = api.inject(SHARED_STORE)
  if (shared === undefined)
    return undefined
  if (shared.file === undefined)
    return (await import('./postgres')).postgresAuthStore(shared.sql) as unknown as AuthStore<TUser>
  return (await import('./sqlite')).sqliteAuthStore(shared.file) as unknown as AuthStore<TUser>
}

// The organization methods `Auth` exposes; `getOrgMember` stays inside the guard.
function orgApi(orgs: OrgManager): Pick<Auth, 'createOrg' | 'getOrg' | 'listUserOrgs' | 'listOrgMembers' | 'addOrgMember' | 'updateOrgMemberRole' | 'removeOrgMember' | 'inviteToOrg' | 'acceptOrgInvite' | 'revokeOrgInvite' | 'deleteOrg'> {
  return {
    createOrg: orgs.createOrg,
    getOrg: orgs.getOrg,
    listUserOrgs: orgs.listUserOrgs,
    listOrgMembers: orgs.listOrgMembers,
    addOrgMember: orgs.addOrgMember,
    updateOrgMemberRole: orgs.updateOrgMemberRole,
    removeOrgMember: orgs.removeOrgMember,
    inviteToOrg: orgs.inviteToOrg,
    acceptOrgInvite: orgs.acceptOrgInvite,
    revokeOrgInvite: orgs.revokeOrgInvite,
    deleteOrg: orgs.deleteOrg,
  }
}

// Sync stores resolve lazily on first read of ctx.locals.user/session; async or unknown Promise-returning stores await before next().
function useSessionLocals<TUser extends AuthUser>(api: ServerPluginAPI, sessions: SessionManager<TUser>): void {
  const internalPrefix = `${api.assetPrefix.replace(/\/$/, '')}/`
  const actionPrefix = `${internalPrefix}action/`
  api.use((ctx, next) => {
    const p = ctx.url.pathname
    if (!p.startsWith(internalPrefix) || p.startsWith(actionPrefix)) {
      const pending = sessions.prepareRequest(ctx)
      if (pending !== undefined)
        return pending.then(() => next())
    }
    return next()
  }, { scope: 'rendered' })
}

// Builds the feature managers (`totp`, `passkeys`, `orgs`, `account`, `inactivity`, `links`, `password`) from settled auth options.
function buildAuthServices<TUser extends AuthUser>(cfg: {
  options: AuthOptions<TUser>
  store: AuthStore<TUser>
  sessions: SessionManager<TUser>
  security: SecurityService
  hasRole: Auth['hasRole']
  secrets: () => readonly string[]
  basePath: string
  cookieName: string
  defaultRedirect: string
  tokenTtlMs: number
  minPasswordLength: number
  maxPasswordLength: number
  requireEmailVerification: boolean
  period: InactivityPeriod | undefined
  deliverMail: ((mail: AuthMailPayload) => void | Promise<void>) | undefined
  getSite: () => string | undefined
  isSecureCookie: (ctx: RequestContext) => boolean
}) {
  const { options, store, sessions, security, hasRole, secrets, basePath, cookieName, defaultRedirect, tokenTtlMs, minPasswordLength, maxPasswordLength, requireEmailVerification, period, deliverMail, getSite, isSecureCookie } = cfg
  const totpEnabled = options.totp !== undefined && options.totp !== false
  const totpOptions = typeof options.totp === 'object' ? options.totp : undefined
  const passkeysEnabled = options.passkeys !== undefined && options.passkeys !== false
  const passkeyOptions = typeof options.passkeys === 'object' ? options.passkeys : undefined
  const orgsEnabled = options.orgs === true
  const twoFactorRedirect = options.twoFactorRedirect ?? totpOptions?.verifyPath ?? `${basePath}/totp/verify`

  const totp = createTotpManager({
    store,
    sessions,
    secrets,
    twoFactorCookieName: `${cookieName}_2fa`,
    getDefaultIssuer: () => {
      const site = getSite()
      return totpOptions?.issuer ?? (site ? new URL(site).hostname : 'Prunelle')
    },
    isSecureCookie,
    totpEnabled,
    passkeysEnabled,
  })
  const account = createAccountService(store, sessions, options, security)
  const inactivity = createInactivityPurge({
    store,
    account,
    period,
    deliverMail,
    signInUrl: () => {
      const site = getSite()
      return site === undefined ? undefined : new URL(defaultRedirect, site).href
    },
  })
  const passkeys = createPasskeyManager({ store, sessions, secrets, challengeCookieName: `${cookieName}_webauthn`, getSite, options: passkeyOptions, isSecureCookie, emailSignIn: deliverMail !== undefined })
  const orgs = createOrgManager({
    store,
    sessions,
    basePath,
    defaultRedirect,
    requireEmailVerification,
    orgInviteTtlMs: options.orgInviteTtlSeconds !== undefined ? options.orgInviteTtlSeconds * 1000 : undefined,
    deliverMail,
  })
  const links = createLinkService({ store, sessions, basePath, defaultRedirect, tokenTtlMs, deliverMail })
  const password = createPasswordService({ store, sessions, minPasswordLength, maxPasswordLength, sendPasswordResetEmail: links.sendPasswordResetEmail, consumeLink: links.consumeLink })

  const admin = createAdminService({ store, sessions, security, hasRole })

  return { totpEnabled, passkeysEnabled, orgsEnabled, twoFactorRedirect, totp, account, admin, inactivity, passkeys, orgs, links, password }
}

export function createAuth<TUser extends AuthUser = AuthUser>(options: AuthOptions<TUser> = {}): Auth<TUser> {
  const secrets = lazySecrets(options.secret)
  const deferred = options.store === undefined ? deferredAuthStore<TUser>() : undefined
  const store = options.store ?? deferred!.store
  const basePath = (options.basePath ?? '/auth').replace(/\/$/, '')
  const cookieName = options.cookieName ?? 'pru_session'
  const oauthCookieName = `${cookieName}_oauth`
  const tokenTtlMs = (options.tokenTtlSeconds ?? 60 * 15) * 1000
  const minPasswordLength = options.minPasswordLength ?? 12
  const maxPasswordLength = options.maxPasswordLength ?? DEFAULT_MAX_PASSWORD_LENGTH
  const hasRole = roleChecker(options.roles)
  const defaultRedirect = options.defaultRedirect ?? '/'
  const authRouteOpts = routeOriginOptions(options)
  let site = options.site !== undefined ? siteOrigin(options.site) : undefined
  const deliverMail = buildMailDeliverer(options.sendMail, options.mailer)
  const requireEmailVerification = options.requireEmailVerification !== false
  const period = inactivityPeriod(options.inactivity)
  let trustProxy = options.trustProxy ?? false
  let isDev = false

  const pruneIntervalMs = options.pruneIntervalMs === false ? undefined : (options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS)
  const providers = new Map<string, OAuthProvider>((options.providers ?? []).map(p => [p.id, p]))
  const messages = authFormMessages(minPasswordLength, maxPasswordLength)
  const isHttpsSite = (): boolean => !isDev && nodeEnv() !== 'development' && nodeEnv() !== 'test' && site?.startsWith('https://') === true
  let warnedTlsProxy = false
  const isSecureCookie = (ctx: RequestContext): boolean => {
    if (!warnedTlsProxy && !isDev && site === undefined && !trustProxy && isTlsProxyOverHttp(ctx)) {
      warnedTlsProxy = true
      console.warn(TLS_PROXY_WARNING)
    }
    return isSecureRequest(ctx, trustProxy, isHttpsSite())
  }

  const security = createSecurity({ store, options, getTrustProxy: () => trustProxy, deliverMail, getSite: () => site, defaultRedirect })
  const pruneOptions = pruneOptionsOf(options.unverifiedTtlSeconds, requireEmailVerification, security)
  const sessions = createSessionManager({ store, cookieName, ...sessionConfig(options), getTrustProxy: () => trustProxy, isSecureCookie, security, isAdmin: user => hasRole(user, ADMIN_ROLE) })
  const { totpEnabled, passkeysEnabled, orgsEnabled, twoFactorRedirect, totp, account, admin, inactivity, passkeys, orgs, links, password } = buildAuthServices({
    options, store, sessions, security, hasRole, secrets, basePath, cookieName, defaultRedirect, tokenTtlMs, minPasswordLength, maxPasswordLength, requireEmailVerification, period, deliverMail, getSite: () => site, isSecureCookie,
  })
  const { issueLink, sendVerificationEmail, sendMagicLink, consumeLink, isLive } = links

  const pruneTimers = createPruneTimers(pruneIntervalMs, () => pruneStore(store, pruneOptions(), sessions))
  let activeServers = 0
  const running: RunningServer<TUser>[] = []
  // Makes `next` (or, with no server left, the options and an in-memory store) what requests see.
  const select = (next: RunningServer<TUser> | undefined): void => {
    isDev = next?.isDev ?? false
    trustProxy = next?.trustProxy ?? options.trustProxy ?? false
    site = next !== undefined ? next.site : options.site !== undefined ? siteOrigin(options.site) : undefined
    if (deferred !== undefined) {
      deferred.use(next?.store)
      sessions.syncStoreMode(next?.store ?? store)
    }
  }
  const insertUser = userInserter(store, sessions.observeAsync, options.defaultRoles ?? ['user'], options)
  const createUser = (input: CreateUserInput<TUser>): Promise<PublicUser<TUser>> =>
    registerUser(store, sessions.observeAsync, insertUser, input)
  const mailedLinkOrigin = (url: URL): string | undefined => linkOrigin(site, url)
  const claimUnverified = unverifiedClaimer(store, sessions)
  const guard = (guardOpts?: GuardOptions<TUser>): Middleware => createAuthGuard(sessions.resolve, orgs, hasRole, guardOpts)

  const dispose = (): void => {
    pruneTimers.stopAll()
    activeServers = 0
    void Promise.resolve(store.close?.()).catch(reportSessionFailure('could not close the store'))
  }

  const plugin: PrunellePlugin = definePlugin({
    name: '@prunellejs/auth',
    enforce: 'pre',
    // Its daily purge of inactive accounts runs on the scheduler `@prunellejs/jobs` provides.
    after: ['@prunellejs/jobs'],
    providesLocals: orgsEnabled ? ['user', 'session', 'org', 'orgMembership'] : ['user', 'session'],
    requires: ctx => [storeProblem(options.store, ctx), requireEmailVerification && deliverMail === undefined ? NO_MAILER : undefined, secretProblem(configuredSecrets(options.secret)), ...inactivityProblems(period, options.store, deliverMail !== undefined, site ?? ctx.site)].filter(line => line !== undefined),
    check: authChecks(store, options.inactivity),
    ...authDeclarations(options, { cookieName, basePath, providers: [...providers.keys()], sendsMail: deliverMail !== undefined, requireEmailVerification, inactivity: period, hasTotp: totpEnabled, hasPasskeys: passkeysEnabled, linkTtlSeconds: tokenTtlMs / 1000 }),
    build: ctx => ctx.provide(SPA_SKIP_PATHS_SERVICE, spaSkipPaths(basePath)),
    async server(api) {
      const boundStore = deferred !== undefined ? await sharedStore<TUser>(api) : undefined
      // The newest server's settings and store are the ones in use; an older server still running keeps its own store open until it stops.
      const entry: RunningServer<TUser> = {
        store: boundStore,
        isDev: api.dev === true,
        trustProxy: options.trustProxy ?? api.trustProxy,
        site: options.site !== undefined ? siteOrigin(options.site) : api.site !== undefined ? siteOrigin(api.site) : undefined,
      }
      running.push(entry)
      select(entry)
      account.readUserDataFrom(() => api.inject(USER_DATA_SERVICE))
      activeServers++
      const stopPruneTimer = pruneTimers.start()
      inactivity.start(api)
      let stopped = false
      api.onShutdown(async () => {
        if (stopped)
          return
        stopped = true
        stopPruneTimer?.()
        activeServers = Math.max(0, activeServers - 1)
        const wasNewest = running.at(-1) === entry
        running.splice(running.indexOf(entry), 1)
        if (wasNewest)
          select(running.at(-1))
        if (activeServers === 0)
          await links.drain()
        // With a store of its own the last server closes it; otherwise each server closes the one it opened.
        if (deferred === undefined ? activeServers === 0 : entry.store !== undefined)
          await (deferred === undefined ? store : entry.store)?.close?.()
      })

      useSessionLocals(api, sessions)

      registerServerRoutes(api, {
        options, basePath, authRouteOpts, getTrustProxy: () => trustProxy, hasMailTransport: deliverMail !== undefined,
        store, sessions, security, admin, hasRole, totp, passkeys, orgs, password, totpEnabled, passkeysEnabled, orgsEnabled, account, providers, secrets, site, oauthCookieName,
        twoFactorRedirect, defaultRedirect, minPasswordLength, maxPasswordLength, messages, requireEmailVerification, isSecureCookie, linkCookieName: `${cookieName}_link`, tokenTtlMs,
        mailedLinkOrigin, createUser, insertUser, claimUnverified, issueLink, consumeLink, isLive, sendMagicLink,
      })
    },
  })

  return {
    ...plugin,
    store,
    basePath,
    getUser: sessions.getUser,
    getSession: sessions.getSession,
    formMessage: url => readFormMessage(messages, url),
    resolve: sessions.resolve,
    guard,
    hasRole,
    createUser,
    createSessionForUser: (userId, ctx) => sessions.createSessionForUser(userId, ctx),
    ...admin,
    signOut: sessions.signOut,
    revokeAllSessions: async (userId) => { await sessions.observeAsync(store.deleteUserSessions(userId)) },
    sendMagicLink,
    sendVerificationEmail,
    requestPasswordReset: password.requestPasswordReset,
    resetPassword: password.resetPassword,
    changePassword: password.changePassword,
    setupTotp: totp.setupTotp,
    confirmTotp: totp.confirmTotp,
    verifyTotp: totp.verifyTotp,
    disableTotp: totp.disableTotp,
    regenerateRecoveryCodes: totp.regenerateRecoveryCodes,
    listPasskeys: passkeys.listPasskeys,
    deletePasskey: passkeys.deletePasskey,
    ...orgApi(orgs),
    listSessions: async userId => await sessions.observeAsync(store.listSessions(userId)),
    exportUser: account.exportUser,
    exportUserZip: account.exportUserZip,
    deleteUser: account.deleteUser,
    async pruneExpired() {
      await store.pruneExpired?.(pruneOptions())
      sessions.sweepRenewedAt()
    },
    purgeInactive: inactivity.run,
    dispose,
  }
}
