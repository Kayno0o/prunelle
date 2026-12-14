// Session resolution, sliding renewal, lazy/async locals binding, and sign-in/sign-out session lifecycle.

import type { PrunelleLocals, RequestContext, TrustProxy } from 'prunelle/server'
import type { SecurityService } from './security'
import type { OpenSessionOptions } from './session-lifecycle'
import type { AuthBan } from './events'
import type { AuthSession, AuthStore, AuthUser, PublicUser } from './store'
import { sha256Hex } from './crypto'
import { isBanActive } from './events'
import { createSessionCore, defineLocal, hasAsyncStoreMethods, isPromiseLike, reportSessionFailure } from './session-core'
import { createSessionLifecycle } from './session-lifecycle'
import { toPublicUser } from './store'

export { hasAsyncStoreMethods, isPromiseLike }

function isLiveSession(session: AuthSession, absoluteTtlMs: number | undefined): boolean {
  const now = Date.now()
  return session.expiresAt > now && (absoluteTtlMs === undefined || session.createdAt + absoluteTtlMs > now)
}

function defineLazyLocals<TUser extends AuthUser>(
  ctx: RequestContext,
  read: () => { user: PublicUser<TUser>, session: AuthSession } | undefined,
): void {
  Object.defineProperties(ctx.locals, {
    user: {
      configurable: true,
      enumerable: false,
      get() {
        return read()?.user
      },
      set(val: PublicUser<TUser> | undefined) {
        defineLocal(ctx.locals, 'user', val)
      },
    },
    session: {
      configurable: true,
      enumerable: false,
      get() {
        return read()?.session
      },
      set(val: AuthSession | undefined) {
        defineLocal(ctx.locals, 'session', val)
      },
    },
  })
}

export interface SessionManagerDeps<TUser extends AuthUser = AuthUser> {
  store: AuthStore<TUser>
  cookieName: string
  acceptLegacyCookie?: boolean | undefined
  sessionTtlMs: number
  /** A session older than this is refused however recently it was used; `undefined` lets renewal go on forever. */
  absoluteTtlMs: number | undefined
  renewalIntervalMs: number
  storeIp: boolean | 'truncate'
  storeUserAgent: boolean
  getTrustProxy: () => TrustProxy
  isSecureCookie: (ctx: RequestContext) => boolean
  /** Refuses a banned account a session, and logs the sign-in of one it opens. */
  security?: Pick<SecurityService, 'signedIn' | 'refuseBanned'> | undefined
  /** Whether an account may still act as others: a session opened by an admin who lost the role stops resolving. */
  isAdmin?: ((user: TUser) => boolean) | undefined
}

export interface SessionManager<TUser extends AuthUser = AuthUser> {
  isAsyncStore(): boolean
  syncStoreMode(target?: AuthStore<TUser>): void
  observeAsync<T>(value: T | Promise<T>): T | Promise<T>
  prepareRequest(ctx: RequestContext): Promise<unknown> | undefined
  attachLazy(ctx: RequestContext): void
  resolve(ctx: RequestContext): Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined>
  createSessionForUser(userId: string, ctx: RequestContext, knownUser?: PublicUser<TUser>, options?: OpenSessionOptions): Promise<AuthSession>
  signOut(ctx: RequestContext): Promise<void>
  setResolvedUser(ctx: RequestContext, pub: PublicUser<TUser>): void
  getUser(ctx: { locals: PrunelleLocals }): PublicUser<TUser> | undefined
  getSession(ctx: { locals: PrunelleLocals }): AuthSession | undefined
  sweepRenewedAt(): void
}

// An act-as session lasts while the admin who opened it exists, is not banned and still holds the admin role.
function actingSessionEnded<TUser extends AuthUser>(deps: SessionManagerDeps<TUser>, observeAsync: <T>(value: T | Promise<T>) => T | Promise<T>, session: AuthSession): boolean | Promise<boolean> {
  const adminId = session.impersonatorId
  if (adminId === undefined)
    return false
  const admin = observeAsync(deps.store.getUserById(adminId))
  const ban = observeAsync(deps.store.getBan?.(adminId))
  const ended = (user: TUser | undefined, banned: AuthBan | undefined): boolean => user === undefined || isBanActive(banned) || (deps.isAdmin !== undefined && !deps.isAdmin(user))
  if (isPromiseLike(admin) || isPromiseLike(ban))
    return Promise.all([admin, ban]).then(([user, banned]) => ended(user, banned))
  return ended(admin, ban)
}

export function createSessionManager<TUser extends AuthUser = AuthUser>(deps: SessionManagerDeps<TUser>): SessionManager<TUser> {
  const { store, absoluteTtlMs } = deps
  const core = createSessionCore(deps)
  const { observeAsync, resolvedContexts, resolvedUsers, sessionCookie, endResolution, setResolvedUser, setResolvedSession, maybeRenewSession } = core
  const { createSessionForUser, signOut } = createSessionLifecycle(core)
  const readToken = sessionCookie.read
  const pendingContexts = new WeakMap<object, Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined>>()

  // A store that fails to drop a dead session or extend a live one leaves the request's answer as it was; the failure is for the developer.
  const dropSession = (tokenHash: string): void => {
    void Promise.resolve(observeAsync(store.deleteSession(tokenHash))).catch(reportSessionFailure('could not delete a refused session'))
  }

  const actingEnded = (session: AuthSession): boolean | Promise<boolean> => actingSessionEnded(deps, observeAsync, session)

  function finalizeResolved(ctx: RequestContext, rawToken: string, tokenHash: string, session: AuthSession, userRecord: TUser): { user: PublicUser<TUser>, session: AuthSession } {
    const pub = toPublicUser(userRecord)
    resolvedContexts.add(ctx.locals)
    setResolvedUser(ctx, pub)
    setResolvedSession(ctx, session)
    const renew = maybeRenewSession(ctx, rawToken, tokenHash, session)
    if (isPromiseLike(renew))
      void renew.catch(reportSessionFailure('could not extend a session'))
    return { user: pub, session }
  }

  async function resolveRequestSession(
    ctx: RequestContext,
    preloadedSession?: Promise<AuthSession | undefined>,
    preloadedUser?: Promise<TUser | undefined>,
    preloadedEnded?: boolean | Promise<boolean>,
  ): Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined> {
    if (resolvedContexts.has(ctx.locals)) {
      const user = resolvedUsers.get(ctx.locals) ?? (ctx.locals.user as PublicUser<TUser> | undefined)
      const session = ctx.locals.session
      return user && session ? { user, session } : undefined
    }
    const inFlight = pendingContexts.get(ctx.locals)
    if (inFlight !== undefined)
      return inFlight

    const run = (async (): Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined> => {
      const rawToken = readToken(ctx)
      if (!rawToken) {
        endResolution(ctx)
        return undefined
      }

      const tokenHash = sha256Hex(rawToken)
      const session = preloadedSession !== undefined ? await preloadedSession : await observeAsync(store.getSession(tokenHash))
      if (!session || !isLiveSession(session, absoluteTtlMs)) {
        endResolution(ctx, true)
        if (session)
          await observeAsync(store.deleteSession(tokenHash))
        return undefined
      }

      // Both are awaited together so a rejection of either is seen.
      const [userRecord, acting] = await Promise.all([
        preloadedUser ?? observeAsync(store.getUserById(session.userId)),
        preloadedEnded ?? actingEnded(session),
      ])
      if (!userRecord || acting) {
        endResolution(ctx, true)
        await observeAsync(store.deleteSession(tokenHash))
        return undefined
      }

      const pub = toPublicUser(userRecord)
      resolvedContexts.add(ctx.locals)
      setResolvedUser(ctx, pub)
      setResolvedSession(ctx, session)
      await maybeRenewSession(ctx, rawToken, tokenHash, session)
      return { user: pub, session }
    })()

    pendingContexts.set(ctx.locals, run)
    try {
      return await run
    }
    finally {
      pendingContexts.delete(ctx.locals)
    }
  }

  type SyncResolveResult =
    | { pending: Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined> }
    | { pending?: undefined, resolved: { user: PublicUser<TUser>, session: AuthSession } | undefined }

  function tryResolveSync(ctx: RequestContext): SyncResolveResult {
    if (resolvedContexts.has(ctx.locals)) {
      const user = resolvedUsers.get(ctx.locals) ?? (ctx.locals.user as PublicUser<TUser> | undefined)
      const session = ctx.locals.session
      return { resolved: user && session ? { user, session } : undefined }
    }
    const rawToken = readToken(ctx)
    if (!rawToken) {
      endResolution(ctx)
      return { resolved: undefined }
    }
    const tokenHash = sha256Hex(rawToken)
    const maybeSession = observeAsync(store.getSession(tokenHash))
    if (isPromiseLike(maybeSession))
      return { pending: resolveRequestSession(ctx, maybeSession) }
    if (!maybeSession || !isLiveSession(maybeSession, absoluteTtlMs)) {
      endResolution(ctx, true)
      if (maybeSession)
        dropSession(tokenHash)
      return { resolved: undefined }
    }
    const maybeUser = observeAsync(store.getUserById(maybeSession.userId))
    const ended = actingEnded(maybeSession)
    if (isPromiseLike(maybeUser) || isPromiseLike(ended))
      return { pending: resolveRequestSession(ctx, Promise.resolve(maybeSession), Promise.resolve(maybeUser), ended) }
    if (!maybeUser || ended) {
      endResolution(ctx, true)
      dropSession(tokenHash)
      return { resolved: undefined }
    }
    return { resolved: finalizeResolved(ctx, rawToken, tokenHash, maybeSession, maybeUser) }
  }

  function readSyncLazy(ctx: RequestContext): { user: PublicUser<TUser>, session: AuthSession } | undefined {
    const out = tryResolveSync(ctx)
    if (out.pending !== undefined) {
      void out.pending.catch(reportSessionFailure('could not read a session'))
      return undefined
    }
    return out.resolved
  }

  function attachLazy(ctx: RequestContext): void {
    if (resolvedContexts.has(ctx.locals) || !readToken(ctx))
      return
    defineLazyLocals(ctx, () => readSyncLazy(ctx))
  }

  function prepareRequest(ctx: RequestContext): Promise<unknown> | undefined {
    if (!readToken(ctx))
      return undefined
    if (core.storeMode() === 'async')
      return resolveRequestSession(ctx)
    if (core.storeMode() === 'unknown')
      return tryResolveSync(ctx).pending
    attachLazy(ctx)
    return undefined
  }

  return {
    isAsyncStore: () => core.storeMode() === 'async',
    syncStoreMode: target => core.syncStoreMode(target),
    observeAsync,
    prepareRequest,
    attachLazy,
    resolve: ctx => resolveRequestSession(ctx),
    createSessionForUser,
    signOut,
    setResolvedUser,
    getUser(ctx) {
      const cached = resolvedUsers.get(ctx.locals)
      if (cached !== undefined)
        return cached
      return ctx.locals.user as PublicUser<TUser> | undefined
    },
    getSession(ctx) {
      return ctx.locals.session
    },
    sweepRenewedAt: core.sweepRenewedAt,
  }
}
