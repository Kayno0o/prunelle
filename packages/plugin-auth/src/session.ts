// Session resolution, sliding renewal, lazy/async locals binding, and sign-in/sign-out session lifecycle.

import type { PrunelleLocals, RequestContext, TrustProxy } from 'prunelle/server'
import type { AuthSession, AuthStore, AuthUser, PublicUser } from './store'
import { randomToken, sha256Hex } from './crypto'
import { formatSessionIp, resolveClientIp } from './http'
import { createSessionCookie } from './session-cookie'
import { isKnownSyncStore, toPublicUser } from './store'

const AsyncFunctionCtor = Object.getPrototypeOf(async () => {}).constructor

function defineLocal(locals: PrunelleLocals, key: 'user' | 'session', value: unknown): void {
  if (value === undefined) {
    delete locals[key]
    return
  }
  Object.defineProperty(locals, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

function isLiveSession(session: AuthSession, absoluteTtlMs: number | undefined): boolean {
  const now = Date.now()
  return session.expiresAt > now && (absoluteTtlMs === undefined || session.createdAt + absoluteTtlMs > now)
}

function sweepRenewedMap(renewedAt: Map<string, number>, renewalIntervalMs: number): void {
  if (renewedAt.size === 0)
    return
  const cutoff = Date.now() - Math.max(renewalIntervalMs, 1000)
  for (const [k, ts] of renewedAt) {
    if (ts <= cutoff)
      renewedAt.delete(k)
  }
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

export function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<T>).then === 'function'
}

export function hasAsyncStoreMethods<TUser extends AuthUser>(store: AuthStore<TUser>): boolean {
  const methods = [
    store.getSession,
    store.listSessions,
    store.getUserById,
    store.getUserByEmail,
    store.createUser,
    store.createSession,
    store.updateUser,
    store.updateSessionExpiry,
    store.deleteSession,
    store.deleteUser,
    store.exportUser,
    store.deleteUserSessions,
    store.getOAuthAccount,
    store.linkOAuthAccount,
    store.deleteUserOAuthAccounts,
    store.createToken,
    store.consumeToken,
    store.pruneExpired,
  ]
  return methods.some(fn => typeof fn === 'function' && fn instanceof AsyncFunctionCtor)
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
}

export interface SessionManager<TUser extends AuthUser = AuthUser> {
  isAsyncStore(): boolean
  observeAsync<T>(value: T | Promise<T>): T | Promise<T>
  prepareRequest(ctx: RequestContext): Promise<unknown> | undefined
  attachLazy(ctx: RequestContext): void
  resolve(ctx: RequestContext): Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined>
  createSessionForUser(userId: string, ctx: RequestContext, knownUser?: PublicUser<TUser>): Promise<AuthSession>
  signOut(ctx: RequestContext): Promise<void>
  setResolvedUser(ctx: RequestContext, pub: PublicUser<TUser>): void
  getUser(ctx: { locals: PrunelleLocals }): PublicUser<TUser> | undefined
  getSession(ctx: { locals: PrunelleLocals }): AuthSession | undefined
  sweepRenewedAt(): void
}

export function createSessionManager<TUser extends AuthUser = AuthUser>(deps: SessionManagerDeps<TUser>): SessionManager<TUser> {
  const { store, cookieName, acceptLegacyCookie, sessionTtlMs, absoluteTtlMs, renewalIntervalMs, storeIp, storeUserAgent, getTrustProxy, isSecureCookie } = deps

  let storeMode: 'unknown' | 'sync' | 'async' = isKnownSyncStore(store)
    ? 'sync'
    : (hasAsyncStoreMethods(store) ? 'async' : 'unknown')
  const resolvedContexts = new WeakSet<object>()
  const resolvedUsers = new WeakMap<object, PublicUser<TUser>>()
  const pendingContexts = new WeakMap<object, Promise<{ user: PublicUser<TUser>, session: AuthSession } | undefined>>()
  const renewedAt = new Map<string, number>()
  const sessionCookie = createSessionCookie(cookieName, isSecureCookie, acceptLegacyCookie === true)
  const { read: readToken, clear: clearCookies } = sessionCookie

  // This request has no session (any more): its locals stay empty, and the cookie goes when it was refused.
  function endResolution(ctx: RequestContext, clearCookie = false): void {
    resolvedContexts.add(ctx.locals)
    clearLazyLocals(ctx.locals)
    if (clearCookie)
      clearCookies(ctx)
  }

  function observeAsync<T>(value: T | Promise<T>): T | Promise<T> {
    if (isPromiseLike(value))
      storeMode = 'async'
    else if (storeMode === 'unknown')
      storeMode = 'sync'
    return value
  }

  function setResolvedUser(ctx: RequestContext, pub: PublicUser<TUser>): void {
    resolvedUsers.set(ctx.locals, pub)
    defineLocal(ctx.locals, 'user', pub)
  }

  function setResolvedSession(ctx: RequestContext, session: AuthSession): void {
    defineLocal(ctx.locals, 'session', session)
  }

  function clearLazyLocals(locals: PrunelleLocals): void {
    resolvedUsers.delete(locals)
    delete locals.user
    delete locals.session
  }

  const sweepRenewedAt = (): void => sweepRenewedMap(renewedAt, renewalIntervalMs)

  function maybeRenewSession(ctx: RequestContext, rawToken: string, tokenHash: string, session: AuthSession): void | Promise<void> {
    const now = Date.now()
    sessionCookie.moveLegacy(ctx, rawToken, session.expiresAt)
    if (session.expiresAt - now >= sessionTtlMs / 2)
      return
    const nextExpiry = Math.min(now + sessionTtlMs, absoluteTtlMs === undefined ? Infinity : session.createdAt + absoluteTtlMs)
    if (nextExpiry <= session.expiresAt)
      return
    const prev = renewedAt.get(tokenHash)
    if (prev !== undefined && now - prev < renewalIntervalMs)
      return
    if (renewedAt.size >= 10_000)
      sweepRenewedAt()
    renewedAt.set(tokenHash, now)
    session.expiresAt = nextExpiry
    sessionCookie.set(ctx, rawToken, nextExpiry)
    return observeAsync(store.updateSessionExpiry(tokenHash, nextExpiry))
  }

  function finalizeResolved(ctx: RequestContext, rawToken: string, tokenHash: string, session: AuthSession, userRecord: TUser): { user: PublicUser<TUser>, session: AuthSession } {
    const pub = toPublicUser(userRecord)
    resolvedContexts.add(ctx.locals)
    setResolvedUser(ctx, pub)
    setResolvedSession(ctx, session)
    const renew = maybeRenewSession(ctx, rawToken, tokenHash, session)
    if (isPromiseLike(renew))
      void renew.catch(() => {})
    return { user: pub, session }
  }

  async function resolveRequestSession(
    ctx: RequestContext,
    preloadedSession?: Promise<AuthSession | undefined>,
    preloadedUser?: Promise<TUser | undefined>,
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

      const userRecord = preloadedUser !== undefined ? await preloadedUser : await observeAsync(store.getUserById(session.userId))
      if (!userRecord) {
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
        void Promise.resolve(observeAsync(store.deleteSession(tokenHash))).catch(() => {})
      return { resolved: undefined }
    }
    const maybeUser = observeAsync(store.getUserById(maybeSession.userId))
    if (isPromiseLike(maybeUser))
      return { pending: resolveRequestSession(ctx, Promise.resolve(maybeSession), maybeUser) }
    if (!maybeUser) {
      endResolution(ctx, true)
      void Promise.resolve(observeAsync(store.deleteSession(tokenHash))).catch(() => {})
      return { resolved: undefined }
    }
    return { resolved: finalizeResolved(ctx, rawToken, tokenHash, maybeSession, maybeUser) }
  }

  function readSyncLazy(ctx: RequestContext): { user: PublicUser<TUser>, session: AuthSession } | undefined {
    const out = tryResolveSync(ctx)
    if (out.pending !== undefined) {
      void out.pending.catch(() => {})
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
    if (storeMode === 'async')
      return resolveRequestSession(ctx)
    if (storeMode === 'unknown')
      return tryResolveSync(ctx).pending
    attachLazy(ctx)
    return undefined
  }

  async function createSessionForUser(userId: string, ctx: RequestContext, knownUser?: PublicUser<TUser>): Promise<AuthSession> {
    // Revoke any prior session cookie in the store when opening a new session on the same browser.
    const prevToken = readToken(ctx)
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
    setResolvedSession(ctx, session)
    const pub = knownUser ?? await (async () => {
      const rec = await observeAsync(store.getUserById(userId))
      return rec ? toPublicUser(rec) : undefined
    })()
    if (pub !== undefined) {
      resolvedContexts.add(ctx.locals)
      setResolvedUser(ctx, pub)
    }
    return session
  }

  async function signOut(ctx: RequestContext): Promise<void> {
    const rawToken = readToken(ctx)
    if (rawToken) {
      const tokenHash = sha256Hex(rawToken)
      renewedAt.delete(tokenHash)
      await observeAsync(store.deleteSession(tokenHash))
    }
    endResolution(ctx, true)
  }

  return {
    isAsyncStore: () => storeMode === 'async',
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
    sweepRenewedAt,
  }
}
