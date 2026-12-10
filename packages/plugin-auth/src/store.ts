// Clean pluggable AuthStore contract + zero-setup in-memory store for dev & tests.

import type { AuthBan, AuthEvent, ListEventsOptions, MemorySecurity } from './events'
import type { AuthStoreExt, PasskeyRecord, UserExportExt } from './store-ext'
import { createMemorySecurity } from './events'
import { createMemoryStoreExt } from './store-ext'
import { duplicate, missingParent } from './store-errors'
import { normalizeUsername, usernameKey } from './username'

export type {
  AuthStoreExt,
  Organization,
  OrgInvitation,
  OrgMembership,
  PasskeyRecord,
  PasskeySummary,
  RecoveryCodeRecord,
  TotpRecord,
  UserExportExt,
  UserOrgSummary,
} from './store-ext'
export { toPasskeySummary } from './store-ext'

export interface AuthUser {
  id: string
  email: string
  /** Unique whatever its case, stored as `normalizeUsername` gives it; an account may have none. */
  username?: string | undefined
  name?: string | undefined
  avatarUrl?: string | undefined
  /** The roles the account holds, each also granting those the `roles` hierarchy says it includes. */
  roles: string[]
  emailVerified: boolean
  passwordHash?: string | undefined
  createdAt: number
  updatedAt: number
}

export type PublicUser<TUser extends AuthUser = AuthUser> = Omit<TUser, 'passwordHash'>

export interface AuthSession {
  /** SHA-256 hex digest of the raw session cookie token (never store raw tokens!). */
  id: string
  userId: string
  expiresAt: number
  createdAt: number
  userAgent?: string | undefined
  ip?: string | undefined
  /** The admin who started this session by acting as the account; it ends within an hour and refuses sensitive changes. */
  impersonatorId?: string | undefined
}

/** An account no session was opened or renewed for since `activeAt` (else since it was created), as `listInactiveUsers` gives it. */
export interface InactiveUser {
  id: string
  email: string
  activeAt: number
  /** The purge's stamp: when its owner was mailed that the account will be deleted, or a claim of that mail or of the deletion (a negative number, or one above 2^50), which a run that dies leaves to lapse. Kept as given and cleared by the next sign-in. */
  warnedAt?: number | undefined
}

export interface OAuthAccount {
  provider: string
  providerAccountId: string
  userId: string
  createdAt: number
}

/** Verification token purposes. `'reset-password'` powers `/forgot-password` & `/reset-password`; `'change-email'` holds the new address of a signed-in account until its owner opens the link mailed there; `'passkey-challenge'` holds a WebAuthn challenge, with no user and an empty email, for 5 minutes. */
export type TokenKind = 'magic-link' | 'verify-email' | 'reset-password' | 'change-email' | 'passkey-challenge'

export interface VerificationToken {
  tokenHash: string
  userId?: string | undefined
  email: string
  kind: TokenKind
  expiresAt: number
}

export interface UserExport<TUser extends AuthUser = AuthUser> extends UserExportExt {
  user: PublicUser<TUser>
  sessions: AuthSession[]
  oauthAccounts: Array<{ provider: string, providerAccountId: string, createdAt: number }>
  /** Unexpired sign-in, verification and reset links mailed to the user, without their token. */
  pendingTokens?: Array<{ kind: TokenKind, expiresAt: number }> | undefined
  /** The account's activity log, newest first, when the log is on. */
  events?: AuthEvent[] | undefined
  /** What `onExportUser` returned for this user. */
  app?: unknown
  /** The rows other plugins keep about the user, such as the tables `@prunellejs/db` ties to them, keyed by table. */
  data?: Record<string, unknown> | undefined
  exportedAt: number
}

export type DeleteUserResult
  = | { status: 'deleted' }
    | { status: 'last-owner', orgName: string }

export type UnlinkOAuthResult = 'unlinked' | 'not-linked' | 'last-way-in'
export type RemovePasskeyResult = 'deleted' | 'not-found' | 'last-way-in'

export interface AuthStore<TUser extends AuthUser = AuthUser> extends AuthStoreExt {
  getUserById(id: string): TUser | undefined | Promise<TUser | undefined>
  getUserByEmail(email: string): TUser | undefined | Promise<TUser | undefined>
  /** The account holding `username`, matched whatever its case (`usernameKey`). */
  getUserByUsername(username: string): TUser | undefined | Promise<TUser | undefined>
  /** Stores the account; a username another account holds, whatever its case, is refused as a duplicate. */
  createUser(user: TUser): TUser | Promise<TUser>
  updateUser(id: string, patch: Partial<Omit<TUser, 'id' | 'createdAt'>>): TUser | undefined | Promise<TUser | undefined>
  deleteUser(userId: string): void | Promise<void>
  /** Atomically verifies the user is not the last owner of any multi-member org, deletes their solo orgs, and deletes the user in one transaction. */
  deleteUserIfNotLastOwner?(userId: string): DeleteUserResult | Promise<DeleteUserResult>
  /** Applies `patch` only while the user is unverified and was last updated at `updatedAt`, in one step, so a verification landing first wins; `true` when it wrote. Optional: without it the sign-up rollback reads then writes, and can overwrite a verification landing in between. */
  updateUserIfUnverified?(id: string, updatedAt: number, patch: Partial<Omit<TUser, 'id' | 'createdAt' | 'email'>>): boolean | Promise<boolean>
  /** Sets the password hash to `next` only while it is still `expected`, in one step, so a reset or password change landing first wins; `true` when it wrote. Optional: without it a sign-in that rehashes a weak hash re-reads then writes, and a change landing in that gap can be overwritten. */
  updatePasswordHashIf?(id: string, expected: string, next: string): boolean | Promise<boolean>
  /** Deletes the user only while unverified and last updated at `updatedAt`, in one step; `true` when it deleted. Optional, like `updateUserIfUnverified`. */
  deleteUserIfUnverified?(id: string, updatedAt: number): boolean | Promise<boolean>
  exportUser(userId: string): UserExport<TUser> | null | Promise<UserExport<TUser> | null>

  getSession(tokenHash: string): AuthSession | undefined | Promise<AuthSession | undefined>
  listSessions(userId: string): AuthSession[] | Promise<AuthSession[]>
  createSession(session: AuthSession): void | Promise<void>
  updateSessionExpiry(tokenHash: string, expiresAt: number): void | Promise<void>
  deleteSession(tokenHash: string): void | Promise<void>
  deleteUserSessions(userId: string): void | Promise<void>

  getOAuthAccount(provider: string, providerAccountId: string): OAuthAccount | undefined | Promise<OAuthAccount | undefined>
  linkOAuthAccount(account: OAuthAccount): void | Promise<void>
  deleteUserOAuthAccounts(userId: string): void | Promise<void>
  /** The provider links of the account, oldest first. Optional: without it and `deleteOAuthAccount`, a signed-in account cannot list or unlink its providers. */
  listOAuthAccounts?(userId: string): OAuthAccount[] | Promise<OAuthAccount[]>
  /** Removes the account's link to `provider`; `true` when it had one. */
  deleteOAuthAccount?(userId: string, provider: string): boolean | Promise<boolean>
  /** Removes the account's link to `provider` unless that leaves no way in (no password, no other link, with `passkeys` no passkey, and with `email` no verified email), checking and removing in one step so two unlinks cannot each leave the other as the way in. Optional: without it prunelle checks then removes under a lock that only holds within one process. */
  deleteOAuthAccountIfOtherWayIn?(userId: string, provider: string, options: { passkeys: boolean, email: boolean }): UnlinkOAuthResult | Promise<UnlinkOAuthResult>

  /** Removes the passkey unless that leaves the account with no way in (no password, no provider link, no other passkey, and with `email` no verified email), checking and removing in one step, so it and `deleteOAuthAccountIfOtherWayIn` cannot each leave the other as the way in. Optional: without it prunelle checks then removes under a lock that only holds within one process. */
  deletePasskeyIfOtherWayIn?(userId: string, credentialId: string, options: { email: boolean }): RemovePasskeyResult | Promise<RemovePasskeyResult>

  createToken(token: VerificationToken): void | Promise<void>
  consumeToken(tokenHash: string, kind: TokenKind): VerificationToken | undefined | Promise<VerificationToken | undefined>
  /** Whether a live token of `kind` is stored, leaving it in place: the page of a link opened in another browser is shown only for one. Optional: without it that page is shown for any link. */
  hasToken?(tokenHash: string, kind: TokenKind): boolean | Promise<boolean>
  /** Deletes every token of `kind` issued for the user that expires before `expiresBefore` (every one without it), so a new link replaces the older ones. Optional: without it older reset and verification links stay valid until they expire. */
  deleteUserTokens?(userId: string, kind: TokenKind, expiresBefore?: number): void | Promise<void>

  pruneExpired(options?: PruneOptions): void | Promise<void>
  close?(): void | Promise<void>

  /** The accounts last active (a session opened or renewed, else created) at or before `before`, oldest first. `createSession` and `updateSessionExpiry` record the activity, never moving it back, and clear the warning. Optional: `inactivity` needs it. */
  listInactiveUsers?(before: number): InactiveUser[] | Promise<InactiveUser[]>
  /** Sets the account's deletion warning to `at` (none for `undefined`) only while it is `expected` (none when omitted), in one step, and returns whether it did: of several processes running the purge, one wins each account. A store returning nothing is taken to have won. */
  markInactivityWarned?(userId: string, at: number | undefined, expected?: number): boolean | void | Promise<boolean | void>

  /** Appends an event to the account's activity log. Optional: without it nothing is logged, and a new-device notice cannot tell the device. */
  recordEvent?(event: AuthEvent): void | Promise<void>
  /** The account's events, newest first. Deleting the account deletes them; `pruneExpired({ eventsBefore })` deletes older ones. */
  listEvents?(userId: string, options?: ListEventsOptions): AuthEvent[] | Promise<AuthEvent[]>
  /** The ban set on the account, expired or not. Optional: without `getBan`, `setBan` and `clearBan` an account cannot be banned. */
  getBan?(userId: string): AuthBan | undefined | Promise<AuthBan | undefined>
  setBan?(ban: AuthBan): void | Promise<void>
  clearBan?(userId: string): void | Promise<void>
}

export interface PruneOptions {
  /** Also delete every user whose email was never verified and who was created before this time (ms), with all their data. */
  unverifiedCreatedBefore?: number | undefined
  /** Also delete the activity events older than this time (ms). */
  eventsBefore?: number | undefined
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function toPublicUser<TUser extends AuthUser = AuthUser>(user: TUser): PublicUser<TUser> {
  const { passwordHash: _hash, ...pub } = user
  return pub
}

interface MemoryState<TUser extends AuthUser = AuthUser> {
  users: Map<string, TUser>
  usersByEmail: Map<string, string>
  usersByUsername: Map<string, string>
  sessions: Map<string, AuthSession>
  oauth: Map<string, OAuthAccount>
  tokens: Map<string, VerificationToken>
  activity: Map<string, { activeAt: number, warnedAt?: number | undefined }>
  security: MemorySecurity
}

const inMemoryStores = new WeakSet<object>()
const syncStores = new WeakSet<object>()
const atomicStores = new WeakSet<object>()

/** Marks `store` as one whose data lives in the process alone when `inMemory`, for `requires` to refuse it in production. */
export function keptInMemory<T extends object>(inMemory: boolean, store: T): T {
  if (inMemory)
    inMemoryStores.add(store)
  return store
}

/** Whether the store loses every account and session when the process stops: `memoryAuthStore()`, or `sqliteAuthStore()` on `:memory:`. */
export function isKeptInMemory(store: object): boolean {
  return inMemoryStores.has(store)
}

/** Marks a built-in store whose methods are guaranteed synchronous, enabling lazy session resolution on the very first request. */
export function markSyncStore<T extends object>(store: T): T {
  syncStores.add(store)
  return store
}

/** Whether `store` is a known built-in synchronous `AuthStore`. */
export function isKnownSyncStore(store: object): boolean {
  return syncStores.has(store)
}

/** Marks a built-in store implementing all atomic compare-and-write and inactivity methods, so `check` and `requires` do not open lazy stores. */
export function markAtomicStore<T extends object>(store: T): T {
  atomicStores.add(store)
  return store
}

/** Whether `store` is a known built-in store implementing atomic compare-and-write and inactivity methods. */
export function isKnownAtomicStore(store: object): boolean {
  return atomicStores.has(store)
}

// Moves an account's entry in the username index, refusing a key another account holds before changing anything.
function claimUsername<TUser extends AuthUser>(state: MemoryState<TUser>, userId: string, prev: string | undefined, next: string | undefined): void {
  const prevKey = prev === undefined ? undefined : usernameKey(prev)
  const nextKey = next === undefined ? undefined : usernameKey(next)
  if (prevKey === nextKey)
    return
  if (nextKey !== undefined) {
    const owner = state.usersByUsername.get(nextKey)
    if (owner !== undefined && owner !== userId)
      throw duplicate('users.username_key')
    state.usersByUsername.set(nextKey, userId)
  }
  if (prevKey !== undefined)
    state.usersByUsername.delete(prevKey)
}

// The account after `patch`, its username normalised, and its index entry moved when the patch names one.
function patchMemoryUser<TUser extends AuthUser>(state: MemoryState<TUser>, cur: TUser, patch: Partial<TUser>): TUser {
  const next: TUser = { ...cur, ...patch, updatedAt: patch.updatedAt ?? Date.now() }
  if (Object.hasOwn(patch, 'username')) {
    next.username = patch.username === undefined ? undefined : normalizeUsername(patch.username)
    claimUsername(state, cur.id, cur.username, next.username)
  }
  return next
}

function deleteMemoryUser<TUser extends AuthUser>(
  state: MemoryState<TUser>,
  ext: ReturnType<typeof createMemoryStoreExt>,
  userId: string,
): void {
  const cur = state.users.get(userId)
  state.users.delete(userId)
  if (cur)
    state.usersByEmail.delete(cur.email)
  if (cur?.username !== undefined)
    state.usersByUsername.delete(usernameKey(cur.username))
  for (const [k, s] of state.sessions) {
    if (s.userId === userId)
      state.sessions.delete(k)
  }
  for (const [k, a] of state.oauth) {
    if (a.userId === userId)
      state.oauth.delete(k)
  }
  for (const [k, t] of state.tokens) {
    if (t.userId === userId || (cur && t.email === cur.email))
      state.tokens.delete(k)
  }
  state.activity.delete(userId)
  state.security.deleteUser(userId)
  ext.deleteUserExt(userId, cur?.email)
}

// A session opened or renewed records its user's activity, which clears the deletion warning.
function memoryActivity<TUser extends AuthUser>(state: MemoryState<TUser>): Required<Pick<AuthStore<TUser>, 'createSession' | 'updateSessionExpiry' | 'listInactiveUsers' | 'markInactivityWarned'>> {
  return {
    createSession(session) {
      if (!state.users.has(session.userId))
        throw missingParent()
      if (state.sessions.has(session.id))
        throw duplicate('sessions.id')
      state.sessions.set(session.id, session)
      // An admin acting as the account is not its owner being active.
      if (session.impersonatorId === undefined)
        state.activity.set(session.userId, { activeAt: Math.max(session.createdAt, state.activity.get(session.userId)?.activeAt ?? 0) })
    },
    updateSessionExpiry(tokenHash, expiresAt) {
      const s = state.sessions.get(tokenHash)
      if (s) {
        s.expiresAt = expiresAt
        if (s.impersonatorId === undefined)
          state.activity.set(s.userId, { activeAt: Date.now() })
      }
    },
    listInactiveUsers(before) {
      const idle: InactiveUser[] = []
      for (const user of state.users.values()) {
        const seen = state.activity.get(user.id)
        const activeAt = Math.max(seen?.activeAt ?? 0, user.createdAt)
        if (activeAt <= before)
          idle.push({ id: user.id, email: user.email, activeAt, ...seen?.warnedAt !== undefined ? { warnedAt: seen.warnedAt } : {} })
      }
      return idle.sort((a, b) => a.activeAt - b.activeAt)
    },
    markInactivityWarned(userId, at, expected) {
      const user = state.users.get(userId)
      if (!user || state.activity.get(userId)?.warnedAt !== expected)
        return false
      state.activity.set(userId, { activeAt: state.activity.get(userId)?.activeAt ?? user.createdAt, ...at !== undefined ? { warnedAt: at } : {} })
      return true
    },
  }
}

function exportMemoryUser<TUser extends AuthUser>(
  state: MemoryState<TUser>,
  ext: ReturnType<typeof createMemoryStoreExt>,
  userId: string,
): UserExport<TUser> | null {
  const cur = state.users.get(userId)
  if (!cur)
    return null
  const now = Date.now()
  const sessions: AuthSession[] = []
  for (const [k, s] of state.sessions) {
    if (s.expiresAt <= now) {
      state.sessions.delete(k)
      continue
    }
    if (s.userId === userId)
      sessions.push({ ...s })
  }
  sessions.sort((a, b) => b.createdAt - a.createdAt)
  const oauthAccounts: UserExport['oauthAccounts'] = []
  for (const a of state.oauth.values()) {
    if (a.userId === userId)
      oauthAccounts.push({ provider: a.provider, providerAccountId: a.providerAccountId, createdAt: a.createdAt })
  }
  oauthAccounts.sort((a, b) => a.createdAt - b.createdAt)
  const pendingTokens = [...state.tokens.values()]
    .filter(t => t.expiresAt > now && (t.userId === userId || t.email === cur.email))
    .sort((a, b) => a.expiresAt - b.expiresAt)
    .map(t => ({ kind: t.kind, expiresAt: t.expiresAt }))
  return {
    user: toPublicUser(cur),
    sessions,
    oauthAccounts,
    pendingTokens,
    ...ext.exportUserExt(userId, cur.email, now),
    exportedAt: now,
  }
}

// The memory store's account methods, each email and username index kept in step with the users.
function memoryUsers<TUser extends AuthUser>(
  state: MemoryState<TUser>,
  ext: ReturnType<typeof createMemoryStoreExt>,
): Pick<AuthStore<TUser>, 'getUserById' | 'getUserByEmail' | 'getUserByUsername' | 'createUser' | 'updateUser' | 'deleteUser' | 'deleteUserIfNotLastOwner' | 'updateUserIfUnverified' | 'updatePasswordHashIf' | 'deleteUserIfUnverified'> {
  return {
    getUserById(userId) {
      return state.users.get(userId)
    },
    getUserByEmail(email) {
      const uid = state.usersByEmail.get(normalizeEmail(email))
      return uid !== undefined ? state.users.get(uid) : undefined
    },
    getUserByUsername(username) {
      const uid = state.usersByUsername.get(usernameKey(username))
      return uid !== undefined ? state.users.get(uid) : undefined
    },
    createUser(user) {
      const norm: TUser = { ...user, email: normalizeEmail(user.email), ...user.username !== undefined ? { username: normalizeUsername(user.username) } : {} }
      if (state.users.has(norm.id))
        throw duplicate('users.id')
      if (state.usersByEmail.has(norm.email))
        throw duplicate('users.email')
      claimUsername(state, norm.id, undefined, norm.username)
      state.users.set(norm.id, norm)
      state.usersByEmail.set(norm.email, norm.id)
      return norm
    },
    updateUser(userId, patch) {
      const cur = state.users.get(userId)
      if (!cur)
        return undefined
      const nextEmail = patch.email !== undefined ? normalizeEmail(patch.email) : cur.email
      if (nextEmail !== cur.email) {
        const owner = state.usersByEmail.get(nextEmail)
        if (owner !== undefined && owner !== userId)
          throw duplicate('users.email')
      }
      const next = { ...patchMemoryUser(state, cur, patch as Partial<TUser>), email: nextEmail }
      if (nextEmail !== cur.email) {
        state.usersByEmail.delete(cur.email)
        state.usersByEmail.set(nextEmail, userId)
      }
      state.users.set(userId, next)
      return next
    },
    deleteUser(userId) {
      deleteMemoryUser(state, ext, userId)
    },
    deleteUserIfNotLastOwner(userId) {
      if (!state.users.has(userId))
        return { status: 'deleted' }
      const plan = ext.prepareDeleteUserOrgs(userId)
      if (plan.status === 'last-owner')
        return plan
      for (const orgId of plan.soloOrgIds)
        ext.methods.deleteOrg(orgId)
      deleteMemoryUser(state, ext, userId)
      return { status: 'deleted' }
    },
    updateUserIfUnverified(userId, updatedAt, patch) {
      const cur = state.users.get(userId)
      if (!cur || cur.emailVerified || cur.updatedAt !== updatedAt)
        return false
      state.users.set(userId, { ...patchMemoryUser(state, cur, patch as Partial<TUser>), email: cur.email })
      return true
    },
    updatePasswordHashIf(userId, expected, next) {
      const cur = state.users.get(userId)
      if (cur?.passwordHash !== expected)
        return false
      state.users.set(userId, { ...cur, passwordHash: next, updatedAt: Date.now() })
      return true
    },
    deleteUserIfUnverified(userId, updatedAt) {
      const cur = state.users.get(userId)
      if (!cur || cur.emailVerified || cur.updatedAt !== updatedAt)
        return false
      deleteMemoryUser(state, ext, userId)
      return true
    },
  }
}

export function memoryAuthStore<TUser extends AuthUser = AuthUser>(): AuthStore<TUser> {
  const state: MemoryState<TUser> = {
    users: new Map(),
    usersByEmail: new Map(),
    usersByUsername: new Map(),
    sessions: new Map(),
    oauth: new Map(),
    tokens: new Map(),
    activity: new Map(),
    security: createMemorySecurity(),
  }
  const ext = createMemoryStoreExt(userId => state.users.has(userId))

  return markAtomicStore(markSyncStore(keptInMemory(true, {
    ...ext.methods,
    ...memoryActivity(state),
    recordEvent: state.security.recordEvent,
    listEvents: state.security.listEvents,
    getBan: state.security.getBan,
    setBan: state.security.setBan,
    clearBan: state.security.clearBan,
    ...memoryUsers(state, ext),
    deleteOAuthAccountIfOtherWayIn(userId, provider, { passkeys, email }) {
      const own = [...state.oauth].filter(([, a]) => a.userId === userId)
      const found = own.find(([, a]) => a.provider === provider)
      if (found === undefined)
        return 'not-linked'
      const user = state.users.get(userId)
      const otherWay = own.length > 1 || user?.passwordHash !== undefined || (email && user?.emailVerified === true) || (passkeys && (ext.methods.listPasskeys(userId) as PasskeyRecord[]).length > 0)
      if (!otherWay)
        return 'last-way-in'
      state.oauth.delete(found[0])
      return 'unlinked'
    },
    deletePasskeyIfOtherWayIn(userId, credentialId, { email }) {
      const own = ext.methods.listPasskeys(userId) as PasskeyRecord[]
      if (!own.some(p => p.id === credentialId))
        return 'not-found'
      const user = state.users.get(userId)
      const otherWay = own.length > 1 || user?.passwordHash !== undefined || (email && user?.emailVerified === true) || [...state.oauth.values()].some(a => a.userId === userId)
      if (!otherWay)
        return 'last-way-in'
      ext.methods.deletePasskey(userId, credentialId)
      return 'deleted'
    },
    exportUser(userId) {
      return exportMemoryUser(state, ext, userId)
    },
    getSession(tokenHash) {
      const s = state.sessions.get(tokenHash)
      if (!s)
        return undefined
      if (s.expiresAt <= Date.now()) {
        state.sessions.delete(tokenHash)
        return undefined
      }
      return s
    },
    listSessions(userId) {
      const now = Date.now()
      const sessions: AuthSession[] = []
      for (const [k, s] of state.sessions) {
        if (s.expiresAt <= now) {
          state.sessions.delete(k)
          continue
        }
        if (s.userId === userId)
          sessions.push({ ...s })
      }
      sessions.sort((a, b) => b.createdAt - a.createdAt)
      return sessions
    },
    deleteSession(tokenHash) {
      state.sessions.delete(tokenHash)
    },
    deleteUserSessions(userId) {
      for (const [k, s] of state.sessions) {
        if (s.userId === userId)
          state.sessions.delete(k)
      }
    },
    getOAuthAccount(provider, providerAccountId) {
      return state.oauth.get(`${provider}:${providerAccountId}`)
    },
    linkOAuthAccount(account) {
      if (!state.users.has(account.userId))
        throw missingParent()
      state.oauth.set(`${account.provider}:${account.providerAccountId}`, account)
    },
    deleteUserOAuthAccounts(userId) {
      for (const [k, a] of state.oauth) {
        if (a.userId === userId)
          state.oauth.delete(k)
      }
    },
    listOAuthAccounts(userId) {
      return [...state.oauth.values()].filter(a => a.userId === userId).map(a => ({ ...a })).sort((a, b) => a.createdAt - b.createdAt)
    },
    deleteOAuthAccount(userId, provider) {
      const found = [...state.oauth].find(([, a]) => a.userId === userId && a.provider === provider)
      return found !== undefined && state.oauth.delete(found[0])
    },
    createToken(token) {
      if (token.userId !== undefined && !state.users.has(token.userId))
        throw missingParent()
      state.tokens.set(token.tokenHash, { ...token, email: normalizeEmail(token.email) })
    },
    deleteUserTokens(userId, kind, expiresBefore = Infinity) {
      for (const [hash, tok] of state.tokens) {
        if (tok.userId === userId && tok.kind === kind && tok.expiresAt < expiresBefore)
          state.tokens.delete(hash)
      }
    },
    hasToken(tokenHash, kind) {
      const tok = state.tokens.get(tokenHash)
      return tok !== undefined && tok.kind === kind && tok.expiresAt > Date.now()
    },
    consumeToken(tokenHash, kind) {
      const tok = state.tokens.get(tokenHash)
      if (!tok || tok.kind !== kind)
        return undefined
      state.tokens.delete(tokenHash)
      if (tok.expiresAt <= Date.now())
        return undefined
      return tok
    },
    pruneExpired(options) {
      const now = Date.now()
      for (const [k, s] of state.sessions) {
        if (s.expiresAt <= now)
          state.sessions.delete(k)
      }
      for (const [k, t] of state.tokens) {
        if (t.expiresAt <= now)
          state.tokens.delete(k)
      }
      ext.pruneExpiredExt(now)
      if (options?.eventsBefore !== undefined)
        state.security.pruneEvents(options.eventsBefore)
      const cutoff = options?.unverifiedCreatedBefore
      if (cutoff === undefined)
        return
      for (const user of [...state.users.values()]) {
        if (!user.emailVerified && user.createdAt < cutoff)
          deleteMemoryUser(state, ext, user.id)
      }
    },
  })))
}

/** The store `createAuth` uses when given none: memory, until `use` hands it the store the app's `store` setting opens, which every service already holding this one then reaches. */
export function deferredAuthStore<TUser extends AuthUser>(): { store: AuthStore<TUser>, use: (target: AuthStore<TUser> | undefined) => AuthStore<TUser> | undefined } {
  const memory = memoryAuthStore<TUser>()
  let current = memory
  // Not marked synchronous: the store it hands over may be Postgres, so the session manager learns from the first answer which it got.
  const store = markAtomicStore(new Proxy(memory, {
    get(_, key) {
      const value: unknown = Reflect.get(current, key)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(current) : value
    },
    has: (_, key) => Reflect.has(current, key),
  }))
  return {
    store,
    use(target) {
      const previous = current
      current = target ?? memory
      return previous !== memory && previous !== current ? previous : undefined
    },
  }
}
