// The session cookie's name and lifetime: `__Host-` prefixed over https, with opt-in migration from the plain name.

import type { RequestContext } from 'prunelle/server'
import { authCookie } from './http'

const HOST_PREFIX = '__Host-'
const SECURE_PREFIX = '__Secure-'

export interface SessionCookie {
  /** The session token the request carries, under the https name (or plain name when `acceptLegacyCookie` is enabled). */
  read: (ctx: RequestContext) => string | undefined
  /** Sets the cookie to expire with the session, and drops the plain name when migrating a legacy cookie. */
  set: (ctx: RequestContext, rawToken: string, expiresAt: number) => void
  /** Sets the cookie under its https name when the request carried the plain one. */
  moveLegacy: (ctx: RequestContext, rawToken: string, expiresAt: number) => void
  clear: (ctx: RequestContext) => void
}

/** The name the session cookie takes over https; a name that starts with `__` carries its own prefix rules and is used as given. */
export function hostCookieName(cookieName: string): string {
  return cookieName.startsWith('__') ? cookieName : `${HOST_PREFIX}${cookieName}`
}

export interface ScopedCookie {
  read: (ctx: RequestContext) => string | undefined
  set: (ctx: RequestContext, value: string, maxAgeSeconds: number) => void
  clear: (ctx: RequestContext) => void
}

/** A short-lived auth cookie (`_oauth`, `_2fa`, `_webauthn`): `__Host-` prefixed over https, plain over http. */
export function createScopedCookie(
  cookieName: string,
  isSecureCookie: (ctx: RequestContext) => boolean,
): ScopedCookie {
  const hostName = cookieName.startsWith('__') ? undefined : hostCookieName(cookieName)
  const requiresSecure = cookieName.startsWith(HOST_PREFIX) || cookieName.startsWith(SECURE_PREFIX)
  const currentName = (ctx: RequestContext): string => hostName !== undefined && isSecureCookie(ctx) ? hostName : cookieName

  return {
    read: ctx => ctx.cookies.get(currentName(ctx)),
    set(ctx, value, maxAgeSeconds) {
      const name = currentName(ctx)
      ctx.cookies.set(name, value, authCookie(requiresSecure || isSecureCookie(ctx), maxAgeSeconds))
    },
    clear(ctx) {
      const secure = isSecureCookie(ctx)
      if (hostName !== undefined && secure)
        ctx.cookies.delete(hostName, { path: '/', secure: true })
      else
        ctx.cookies.delete(cookieName, requiresSecure ? { path: '/', secure: true } : { path: '/' })
    },
  }
}

export function createSessionCookie(
  cookieName: string,
  isSecureCookie: (ctx: RequestContext) => boolean,
  acceptLegacyCookie = false,
): SessionCookie {
  // Contexts whose session came in under the plain name over https.
  const legacy = new WeakSet<object>()
  const hostName = cookieName.startsWith('__') ? undefined : hostCookieName(cookieName)
  const requiresSecure = cookieName.startsWith(HOST_PREFIX) || cookieName.startsWith(SECURE_PREFIX)
  const currentName = (ctx: RequestContext): string => hostName !== undefined && isSecureCookie(ctx) ? hostName : cookieName

  const set: SessionCookie['set'] = (ctx, rawToken, expiresAt) => {
    const name = currentName(ctx)
    ctx.cookies.set(name, rawToken, authCookie(requiresSecure || isSecureCookie(ctx), Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))))
    legacy.delete(ctx.locals)
    if (name !== cookieName && acceptLegacyCookie)
      ctx.cookies.delete(cookieName, { path: '/' })
  }

  return {
    read(ctx) {
      const name = currentName(ctx)
      const token = ctx.cookies.get(name)
      if (token !== undefined || name === cookieName || !acceptLegacyCookie)
        return token
      const old = ctx.cookies.get(cookieName)
      if (old)
        legacy.add(ctx.locals)
      return old
    },
    set,
    moveLegacy(ctx, rawToken, expiresAt) {
      if (legacy.has(ctx.locals))
        set(ctx, rawToken, expiresAt)
    },
    clear(ctx) {
      if (hostName === undefined || !isSecureCookie(ctx) || acceptLegacyCookie)
        ctx.cookies.delete(cookieName, requiresSecure ? { path: '/', secure: true } : { path: '/' })
      if (hostName !== undefined && isSecureCookie(ctx))
        ctx.cookies.delete(hostName, { path: '/', secure: true })
    },
  }
}
