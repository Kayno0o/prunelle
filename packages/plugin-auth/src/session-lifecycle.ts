// Opening a session at sign-in and closing it at sign-out.

import type { RequestContext } from 'prunelle/server'
import type { SessionCore } from './session-core'
import type { AuthSession, AuthUser, PublicUser } from './store'
import { randomToken, sha256Hex } from './crypto'
import { formatSessionIp, resolveClientIp } from './http'
import { toPublicUser } from './store'

/** How long a session an admin opened by acting as an account lasts, however it is used. */
export const ACT_AS_TTL_MS = 60 * 60 * 1000

export interface OpenSessionOptions {
  /** The admin acting as the account: the session ends within `ACT_AS_TTL_MS`, carries this id, and logs no sign-in. */
  impersonatorId?: string | undefined
  /** The session replaces one the same person already holds (a renewed cookie, the admin back from acting): no sign-in is logged or mailed. */
  silent?: boolean | undefined
  /** When the person signed in, for a session that continues one (acting as an account and stopping), so it neither gains a fresh sign-in nor a longer absolute lifetime. */
  signedInAt?: number | undefined
}

export interface SessionLifecycle<TUser extends AuthUser> {
  createSessionForUser: (userId: string, ctx: RequestContext, knownUser?: PublicUser<TUser>, options?: OpenSessionOptions) => Promise<AuthSession>
  signOut: (ctx: RequestContext) => Promise<void>
}

export function createSessionLifecycle<TUser extends AuthUser>(core: SessionCore<TUser>): SessionLifecycle<TUser> {
  const { store, sessionTtlMs, absoluteTtlMs, storeIp, storeUserAgent, getTrustProxy, security } = core.deps
  const { observeAsync, sessionCookie, renewedAt, resolvedContexts, resolvedUsers } = core

  async function createSessionForUser(userId: string, ctx: RequestContext, knownUser?: PublicUser<TUser>, options: OpenSessionOptions = {}): Promise<AuthSession> {
    await security?.refuseBanned(userId)
    // Revoke any prior session cookie in the store when opening a new session on the same browser.
    const prevToken = sessionCookie.read(ctx)
    if (prevToken) {
      const prevHash = sha256Hex(prevToken)
      renewedAt.delete(prevHash)
      await observeAsync(store.deleteSession(prevHash))
    }

    const rawToken = randomToken(32)
    const now = Date.now()
    const createdAt = options.signedInAt ?? now
    const recordedIp = formatSessionIp(resolveClientIp(ctx, getTrustProxy()), storeIp)
    const recordedUa = storeUserAgent ? (ctx.request.headers.get('user-agent') ?? undefined) : undefined
    const session: AuthSession = {
      id: sha256Hex(rawToken),
      userId,
      createdAt,
      expiresAt: now + Math.min(sessionTtlMs, absoluteTtlMs === undefined ? Infinity : createdAt + absoluteTtlMs - now, options.impersonatorId === undefined ? Infinity : ACT_AS_TTL_MS),
      ...(options.impersonatorId !== undefined ? { impersonatorId: options.impersonatorId } : {}),
      ...(recordedUa !== undefined ? { userAgent: recordedUa } : {}),
      ...(recordedIp !== undefined ? { ip: recordedIp } : {}),
    }
    await observeAsync(store.createSession(session))
    // A ban set while the session was being stored found nothing to delete, so the ban is read again once the session exists.
    try {
      await security?.refuseBanned(userId)
    }
    catch (err) {
      await observeAsync(store.deleteSession(session.id))
      throw err
    }
    if (options.impersonatorId !== undefined && (await observeAsync(store.getSession(session.id)))?.impersonatorId !== options.impersonatorId) {
      await observeAsync(store.deleteSession(session.id))
      throw new Error('prunelle: the AuthStore did not keep `impersonatorId` on the session it was given, so an act-as session would pass for an ordinary one: make `createSession` and `getSession` store and return it, or use memoryAuthStore, sqliteAuthStore or postgresAuthStore.')
    }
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
    if (options.silent !== true && options.impersonatorId === undefined)
      await security?.signedIn(ctx, userId)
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
