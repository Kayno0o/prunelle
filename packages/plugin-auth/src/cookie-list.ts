// The cookies auth sets, as `<CookieTable>` lists them: all essential, since no one can sign in without them.

import type { CookieDeclaration } from 'prunelle/config'
import { OAUTH_STATE_TTL_S } from './oauth-routes'
import { CHALLENGE_TTL_MS } from './passkeys'
import { hostCookieName } from './session-cookie'
import { PENDING_2FA_TTL_MS } from './totp'

export interface AuthCookieListOptions {
  cookieName: string
  sessionTtlSeconds: number
  hasOAuth: boolean
  hasTotp: boolean
  hasPasskeys: boolean
  /** How long a mailed link lives, when the app mails any: the cookie that ties a link to the browser that asked for it lives as long. */
  linkTtlSeconds: number | undefined
  /** The site is served over https, so auth cookies take their `__Host-` names. */
  https: boolean
}

export function authCookieList({ cookieName, sessionTtlSeconds, hasOAuth, hasTotp, hasPasskeys, linkTtlSeconds, https }: AuthCookieListOptions): CookieDeclaration[] {
  const name = (base: string): string => https ? hostCookieName(base) : base
  const cookies: CookieDeclaration[] = [
    { name: name(cookieName), purpose: { en: 'Keeps you signed in.', fr: 'Vous garde connecté.' }, category: 'essential', maxAge: sessionTtlSeconds },
  ]
  if (hasTotp)
    cookies.push({ name: name(`${cookieName}_2fa`), purpose: { en: 'Remembers the first step of a two-step sign-in.', fr: 'Retient la première étape d\'une connexion en deux étapes.' }, category: 'essential', maxAge: PENDING_2FA_TTL_MS / 1000 })
  if (hasPasskeys)
    cookies.push({ name: name(`${cookieName}_webauthn`), purpose: { en: 'Checks a sign-in with a passkey.', fr: 'Vérifie une connexion par clé d\'accès.' }, category: 'essential', maxAge: CHALLENGE_TTL_MS / 1000 })
  if (hasOAuth)
    cookies.push({ name: name(`${cookieName}_oauth`), purpose: { en: 'Ties a sign-in through another service back to this visit.', fr: 'Relie une connexion par un autre service à cette visite.' }, category: 'essential', maxAge: OAUTH_STATE_TTL_S })
  if (linkTtlSeconds !== undefined)
    cookies.push({ name: name(`${cookieName}_link`), purpose: { en: 'Ties a sign-in or verification link to the browser that asked for it.', fr: 'Lie un lien de connexion ou de vérification au navigateur qui l\'a demandé.' }, category: 'essential', maxAge: linkTtlSeconds })
  return cookies
}
