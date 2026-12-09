// The state every session path shares: the store's sync or async mode, which requests are resolved, renewal bookkeeping, and the locals a resolved request carries.

import type { PrunelleLocals, RequestContext } from 'prunelle/server'
import type { SessionCookie } from './session-cookie'
import type { SessionManagerDeps } from './session'
import type { AuthSession, AuthStore, AuthUser, PublicUser } from './store'
import { createSessionCookie } from './session-cookie'
import { isKnownSyncStore } from './store'

const AsyncFunctionCtor = Object.getPrototypeOf(async () => {}).constructor
const MAX_RENEWED_AT_ENTRIES = 10_000

export type ResolvedSession<TUser extends AuthUser> = { user: PublicUser<TUser>, session: AuthSession }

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

/** A rejection from a store call nobody awaits: the visitor's request already has its answer, so it is logged for the developer, without the token. */
export function reportSessionFailure(what: string): (err: unknown) => void {
  return err => console.error(`[prunelle/auth] ${what}:`, err)
}

export function defineLocal(locals: PrunelleLocals, key: 'user' | 'session', value: unknown): void {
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

function sweepRenewedMap(renewedAt: Map<string, number>, renewalIntervalMs: number): void {
  if (renewedAt.size === 0)
    return
  const cutoff = Date.now() - Math.max(renewalIntervalMs, 1000)
  for (const [k, ts] of renewedAt) {
    if (ts <= cutoff)
      renewedAt.delete(k)
  }
}

export interface SessionCore<TUser extends AuthUser> {
  readonly deps: SessionManagerDeps<TUser>
  readonly resolvedContexts: WeakSet<object>
  readonly resolvedUsers: WeakMap<object, PublicUser<TUser>>
  readonly renewedAt: Map<string, number>
  readonly sessionCookie: SessionCookie
  storeMode: () => 'unknown' | 'sync' | 'async'
  syncStoreMode: (target?: AuthStore<TUser>) => void
  observeAsync: <T>(value: T | Promise<T>) => T | Promise<T>
  endResolution: (ctx: RequestContext, clearCookie?: boolean) => void
  setResolvedUser: (ctx: RequestContext, pub: PublicUser<TUser>) => void
  setResolvedSession: (ctx: RequestContext, session: AuthSession) => void
  sweepRenewedAt: () => void
  maybeRenewSession: (ctx: RequestContext, rawToken: string, tokenHash: string, session: AuthSession) => void | Promise<void>
}

export function createSessionCore<TUser extends AuthUser>(deps: SessionManagerDeps<TUser>): SessionCore<TUser> {
  const { store, cookieName, acceptLegacyCookie, sessionTtlMs, absoluteTtlMs, renewalIntervalMs, isSecureCookie } = deps

  const modeFor = (target: AuthStore<TUser>): 'unknown' | 'sync' | 'async' =>
    isKnownSyncStore(target) ? 'sync' : (hasAsyncStoreMethods(target) ? 'async' : 'unknown')
  let storeMode: 'unknown' | 'sync' | 'async' = modeFor(store)
  const resolvedContexts = new WeakSet<object>()
  const resolvedUsers = new WeakMap<object, PublicUser<TUser>>()
  const renewedAt = new Map<string, number>()
  const sessionCookie = createSessionCookie(cookieName, isSecureCookie, acceptLegacyCookie === true)

  function observeAsync<T>(value: T | Promise<T>): T | Promise<T> {
    if (isPromiseLike(value))
      storeMode = 'async'
    else if (storeMode === 'unknown')
      storeMode = 'sync'
    return value
  }

  function clearLazyLocals(locals: PrunelleLocals): void {
    resolvedUsers.delete(locals)
    delete locals.user
    delete locals.session
  }

  // This request has no session (any more): its locals stay empty, and the cookie goes when it was refused.
  function endResolution(ctx: RequestContext, clearCookie = false): void {
    resolvedContexts.add(ctx.locals)
    clearLazyLocals(ctx.locals)
    if (clearCookie)
      sessionCookie.clear(ctx)
  }

  function setResolvedUser(ctx: RequestContext, pub: PublicUser<TUser>): void {
    resolvedUsers.set(ctx.locals, pub)
    defineLocal(ctx.locals, 'user', pub)
  }

  function setResolvedSession(ctx: RequestContext, session: AuthSession): void {
    defineLocal(ctx.locals, 'session', session)
  }

  const sweepRenewedAt = (): void => sweepRenewedMap(renewedAt, renewalIntervalMs)

  function maybeRenewSession(ctx: RequestContext, rawToken: string, tokenHash: string, session: AuthSession): void | Promise<void> {
    const now = Date.now()
    sessionCookie.moveLegacy(ctx, rawToken, session.expiresAt)
    if (session.expiresAt - now >= sessionTtlMs / 2 || session.impersonatorId !== undefined)
      return
    const nextExpiry = Math.min(now + sessionTtlMs, absoluteTtlMs === undefined ? Infinity : session.createdAt + absoluteTtlMs)
    if (nextExpiry <= session.expiresAt)
      return
    const prev = renewedAt.get(tokenHash)
    if (prev !== undefined && now - prev < renewalIntervalMs)
      return
    renewedAt.delete(tokenHash)
    while (renewedAt.size >= MAX_RENEWED_AT_ENTRIES) {
      const oldest = renewedAt.keys().next().value
      if (oldest === undefined)
        break
      renewedAt.delete(oldest)
    }
    renewedAt.set(tokenHash, now)
    session.expiresAt = nextExpiry
    sessionCookie.set(ctx, rawToken, nextExpiry)
    return observeAsync(store.updateSessionExpiry(tokenHash, nextExpiry))
  }

  return {
    deps,
    resolvedContexts,
    resolvedUsers,
    renewedAt,
    sessionCookie,
    storeMode: () => storeMode,
    syncStoreMode(target = store) {
      storeMode = modeFor(target)
    },
    observeAsync,
    endResolution,
    setResolvedUser,
    setResolvedSession,
    sweepRenewedAt,
    maybeRenewSession,
  }
}
