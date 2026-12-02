// Opening a session at sign-in and closing it at sign-out.

import type { RequestContext } from 'prunelle/server'
import type { SessionCore } from './session-core'
import type { AuthSession, AuthUser, PublicUser } from './store'
import { randomToken, sha256Hex } from './crypto'
import { formatSessionIp, resolveClientIp } from './http'
import { toPublicUser } from './store'

export interface SessionLifecycle<TUser extends AuthUser> {
  createSessionForUser: (userId: string, ctx: RequestContext, knownUser?: PublicUser<TUser>) => Promise<AuthSession>
  signOut: (ctx: RequestContext) => Promise<void>
}

export function createSessionLifecycle<TUser extends AuthUser>(core: SessionCore<TUser>): SessionLifecycle<TUser> {
  const { store, sessionTtlMs, absoluteTtlMs, storeIp, storeUserAgent, getTrustProxy } = core.deps
  const { observeAsync, sessionCookie, renewedAt, resolvedContexts, resolvedUsers } = core

  async function createSessionForUser(userId: string, ctx: RequestContext, knownUser?: PublicUser<TUser>): Promise<AuthSession> {
    // Revoke any prior session cookie in the store when opening a new session on the same browser.
    const prevToken = sessionCookie.read(ctx)
    if (prevToken) {
      const prevHash = sha256Hex(prevToken)
      renewedAt.delete(prevHash)
      await observeAsync(store.deleteSession(prevHash))
    }

    const rawToken = randomToken(32)
    const now = Date.now()
    const recordedIp = formatSessionIp(resolveClientIp(ctx, getTrustProxy()), storeIp)
    const recordedUa = storeUserAgent ? (ctx.request.headers.get('user-agent') ?? undefined) : undefined
    const session: AuthSession = {
      id: sha256Hex(rawToken),
      userId,
      createdAt: now,
      expiresAt: absoluteTtlMs === undefined ? now + sessionTtlMs : now + Math.min(sessionTtlMs, absoluteTtlMs),
      ...(recordedUa !== undefined ? { userAgent: recordedUa } : {}),
      ...(recordedIp !== undefined ? { ip: recordedIp } : {}),
    }
    await observeAsync(store.createSession(session))
    sessionCookie.set(ctx, rawToken, session.expiresAt)
    resolvedContexts.delete(ctx.locals)
    resolvedUsers.delete(ctx.locals)
    delete ctx.locals.user
    core.setResolvedSession(ctx, session)
    const pub = knownUser ?? await (async () => {
      const rec = await observeAsync(store.getUserById(userId))
      return rec ? toPublicUser(rec) : undefined
    })()
    if (pub !== undefined) {
      resolvedContexts.add(ctx.locals)
      core.setResolvedUser(ctx, pub)
    }
    return session
  }

  async function signOut(ctx: RequestContext): Promise<void> {
    const rawToken = sessionCookie.read(ctx)
    if (rawToken) {
      const tokenHash = sha256Hex(rawToken)
      renewedAt.delete(tokenHash)
      await observeAsync(store.deleteSession(tokenHash))
    }
    core.endResolution(ctx, true)
  }

  return { createSessionForUser, signOut }
}
