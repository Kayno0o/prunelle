// Binds a mailed sign-in or verification link to the browser that asked for it, so a link an attacker asked for and sent to someone else does not quietly sign that person in as the attacker.
// The browser keeps a random value in a cookie; the link's token carries a hash of it and the address it is for, both covered by the stored token hash. A link made without a request (or by 0.11) carries neither and works anywhere.

import type { RequestContext } from 'prunelle/server'
import { safeEqual } from 'prunelle/server'
import { randomToken, sha256Hex } from './crypto'
import { createScopedCookie } from './session-cookie'

const BINDING_LENGTH = 16
const BINDER_RE = /^[\w-]{20,64}$/

export interface LinkBinder {
  /** The value to bind a link to for this request's browser, keeping the one it already holds or giving it a new one in a cookie. */
  bindingFor: (ctx: RequestContext) => string
  /** The address `token` was bound for when this request's browser is not the one that asked for it, else `undefined`. */
  otherBrowserOf: (ctx: RequestContext, token: string) => string | undefined
}

/** `token` with the binding of `binder` and the address it is for appended. */
export function bindToken(token: string, binder: string, email: string): string {
  return `${token}.${sha256Hex(binder).slice(0, BINDING_LENGTH)}.${Buffer.from(email, 'utf8').toString('base64url')}`
}

/** The segment of a token after its random part, which carries the password tag (`random.tag`, or `random.tag.binding.email`). */
export function tokenTag(token: string): string | undefined {
  return token.split('.')[1]
}

export function createLinkBinder(cookieName: string, ttlMs: number, isSecureCookie: (ctx: RequestContext) => boolean): LinkBinder {
  const cookie = createScopedCookie(cookieName, isSecureCookie)
  return {
    bindingFor(ctx) {
      const held = cookie.read(ctx)
      const binder = held !== undefined && BINDER_RE.test(held) ? held : randomToken(24)
      cookie.set(ctx, binder, Math.ceil(ttlMs / 1000))
      return binder
    },
    otherBrowserOf(ctx, token) {
      const [, , binding, email] = token.split('.')
      if (binding === undefined || email === undefined)
        return undefined
      const held = cookie.read(ctx)
      if (held !== undefined && safeEqual(sha256Hex(held).slice(0, BINDING_LENGTH), binding))
        return undefined
      return Buffer.from(email, 'base64url').toString('utf8')
    },
  }
}
