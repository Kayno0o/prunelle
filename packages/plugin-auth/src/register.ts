// Registers every auth route (sign-in, TOTP, passkeys, organizations, account, OAuth) from the pieces `createAuth` has built.

import type { ServerPluginAPI } from 'prunelle/config'
import type { TrustProxy } from 'prunelle/server'
import type { AccountService } from './account'
import type { AdminService } from './admin'
import type { SecurityService } from './security'
import type { AuthOptions } from './index'
import type { OAuthRouteDeps } from './oauth-routes'
import type { OrgManager } from './orgs'
import type { PasskeyManager } from './passkeys'
import type { PasswordService } from './password'
import type { AuthRoutesDeps } from './routes'
import type { SessionManager } from './session'
import type { AuthUser } from './store'
import type { TotpManager } from './totp'
import { registerAccountRoutes } from './account'
import { registerAdminRoutes } from './admin'
import { registerChangeEmailRoutes } from './change-email'
import { createStepUp } from './step-up'
import { createLinkBinder } from './link-binder'
import { authLimits, createAuthLimiters, createAuthRouteRegistrar } from './http'
import { registerOAuthRoutes } from './oauth-routes'
import { registerOrgRoutes } from './org-routes'
import { registerPasskeyRoutes } from './passkey-routes'
import { registerPasswordRoutes } from './password'
import { registerProviderRoutes } from './provider-link'
import { registerAuthRoutes } from './routes'
import { registerTotpRoutes } from './totp-routes'

/** What `createAuth` has settled by the time the server starts; `site` and `trustProxy` may still change before it does, so they are read here, not copied. */
export interface AuthWiring<TUser extends AuthUser> {
  options: AuthOptions<TUser>
  basePath: string
  authRouteOpts: Parameters<typeof createAuthRouteRegistrar>[2]
  getTrustProxy: () => TrustProxy
  hasMailTransport: boolean
  store: AuthRoutesDeps<TUser>['store']
  sessions: SessionManager<TUser>
  security: SecurityService
  admin: AdminService
  hasRole: (user: Pick<AuthUser, 'roles'> | undefined, role: string) => boolean
  totp: TotpManager
  passkeys: PasskeyManager
  orgs: OrgManager
  password: PasswordService<TUser>
  totpEnabled: boolean
  passkeysEnabled: boolean
  orgsEnabled: boolean
  account: AccountService<TUser>
  providers: OAuthRouteDeps<TUser>['providers']
  secrets: OAuthRouteDeps<TUser>['secrets']
  site: string | undefined
  oauthCookieName: string
  linkCookieName: string
  tokenTtlMs: number
  twoFactorRedirect: string
  defaultRedirect: string
  minPasswordLength: number
  maxPasswordLength: number
  messages: AuthRoutesDeps<TUser>['messages']
  requireEmailVerification: boolean
  isSecureCookie: OAuthRouteDeps<TUser>['isSecureCookie']
  mailedLinkOrigin: (url: URL) => string | undefined
  createUser: AuthRoutesDeps<TUser>['createUser']
  insertUser: AuthRoutesDeps<TUser>['insertUser']
  claimUnverified: AuthRoutesDeps<TUser>['claimUnverified']
  issueLink: AuthRoutesDeps<TUser>['issueLink']
  consumeLink: AuthRoutesDeps<TUser>['consumeLink']
  isLive: AuthRoutesDeps<TUser>['isLive']
  sendMagicLink: AuthRoutesDeps<TUser>['sendMagicLink']
}

export function registerServerRoutes<TUser extends AuthUser>(api: ServerPluginAPI, w: AuthWiring<TUser>): void {
  const { options, basePath, store, sessions, totp, passkeys, orgs, account, twoFactorRedirect, defaultRedirect, messages, hasMailTransport, mailedLinkOrigin, requireEmailVerification, issueLink, insertUser, claimUnverified, isSecureCookie } = w
  const authLimitsObj = authLimits(createAuthLimiters(api, options.rateLimit), w.getTrustProxy)
  const authRoute = createAuthRouteRegistrar(api, basePath, w.authRouteOpts, authLimitsObj, messages)
  const limits = authLimitsObj
  const stepUp = createStepUp({ sessions, store, limits, totp, messages, maxPasswordLength: w.maxPasswordLength, enabled: options.stepUp === true })

  const linkBinder = createLinkBinder(w.linkCookieName, w.tokenTtlMs, isSecureCookie)
  registerChangeEmailRoutes({ authRoute, limits, store, sessions, stepUp, security: w.security, messages, linkBinder, defaultRedirect, hasMailTransport, mailedLinkOrigin, issueLink, consumeLink: w.consumeLink, isLive: w.isLive })
  registerAuthRoutes({
    linkBinder,
    authRoute,
    limits,
    store,
    sessions,
    totp,
    twoFactorRedirect,
    minPasswordLength: w.minPasswordLength,
    maxPasswordLength: w.maxPasswordLength,
    messages,
    defaultRedirect,
    requireEmailVerification,
    hasMailTransport,
    mailedLinkOrigin,
    createUser: w.createUser,
    insertUser,
    claimUnverified,
    issueLink,
    consumeLink: w.consumeLink,
    isLive: w.isLive,
    sendMagicLink: w.sendMagicLink,
    requireUsername: options.requireUsername === true,
    secrets: w.secrets,
  })
  registerPasswordRoutes({
    authRoute,
    limits,
    store,
    sessions,
    totp,
    password: w.password,
    basePath,
    twoFactorRedirect,
    defaultRedirect,
    minPasswordLength: w.minPasswordLength,
    maxPasswordLength: w.maxPasswordLength,
    messages,
    hasMailTransport,
    mailedLinkOrigin,
    security: w.security,
    stepUp,
    linkBinder,
    isLive: w.isLive,
  })
  if (w.totpEnabled)
    registerTotpRoutes({ authRoute, limits, store, sessions, stepUp, totp, basePath, defaultRedirect, messages, security: w.security })
  if (w.passkeysEnabled)
    registerPasskeyRoutes({ authRoute, limits, store, sessions, stepUp, passkeys, totp, twoFactorRedirect, defaultRedirect, requireEmailVerification, security: w.security, messages })
  registerAdminRoutes({ authRoute, sessions, admin: w.admin, hasRole: w.hasRole })
  if (w.orgsEnabled)
    registerOrgRoutes({ authRoute, limits, sessions, orgs, defaultRedirect, hasMailTransport, mailedLinkOrigin })
  registerAccountRoutes({ authRoute, sessions, stepUp, account, clearPendingCookie: ctx => totp.clearPendingCookie(ctx) })
  if (w.providers.size > 0)
    registerProviderRoutes({ authRoute, store, sessions, security: w.security, messages, stepUp, providers: w.providers, defaultRedirect, passkeysEnabled: w.passkeysEnabled, emailSignIn: hasMailTransport })
  registerOAuthRoutes({
    route: (method, path, handler) => api.route(method, path, handler, method === 'POST' ? w.authRouteOpts : undefined),
    store,
    sessions,
    security: w.security,
    stepUp,
    providers: w.providers,
    secrets: w.secrets,
    site: w.site,
    basePath,
    stateCookieName: w.oauthCookieName,
    defaultRedirect,
    requireEmailVerification,
    hasMailTransport,
    mailedLinkOrigin,
    issueLink,
    linkBinder,
    limitIp: limits.limitIp,
    limitMail: limits.limitMail,
    messages,
    isSecureCookie,
    claimUnverified,
    insertUser,
    onOAuthSignIn: options.onOAuthSignIn,
    storeProfile: options.storeOAuthProfile === true,
    totp,
    twoFactorRedirect,
    createSessionForUser: sessions.createSessionForUser,
    observeAsync: sessions.observeAsync,
  })
}
