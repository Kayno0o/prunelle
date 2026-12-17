// Zero-dependency production SQLite AuthStore built natively on `bun:sqlite`.
// Works out-of-the-box in single-binary `prunelle build --compile` deployments.

import type { AuthSession, AuthStore, AuthUser, DeleteUserResult, OAuthAccount, PasskeyRecord, RemovePasskeyResult, TokenKind, UnlinkOAuthResult, UserExport, VerificationToken } from './store'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { constants, Database } from 'bun:sqlite'
import { getAppContext } from 'prunelle/server'
import type { SqliteActivity } from './sqlite-activity'
import { sqliteActivity } from './sqlite-activity'
import { sqliteSecurity } from './sqlite-security'
import { createSqliteStoreExt } from './sqlite-ext'
import { keptInMemory, markAtomicStore, markSyncStore, normalizeEmail, toPublicUser } from './store'
import { withStoreConflicts } from './store-errors'
import { normalizeUsername, usernameKey } from './username'

interface UserRow {
  id: string
  email: string
  username: string | null
  name: string | null
  avatar_url: string | null
  roles: string | null
  email_verified: number
  password_hash: string | null
  created_at: number
  updated_at: number
}

interface SessionRow {
  id: string
  user_id: string
  expires_at: number
  created_at: number
  user_agent: string | null
  ip: string | null
  impersonator_id: string | null
}

interface OAuthRow {
  provider: string
  provider_account_id: string
  user_id: string
  created_at: number
}

interface TokenRow {
  token_hash: string
  user_id: string | null
  email: string
  kind: TokenKind
  expires_at: number
}

function rowToUser(row: UserRow | null): AuthUser | undefined {
  if (!row)
    return undefined
  return {
    id: row.id,
    email: row.email,
    ...(row.username !== null ? { username: row.username } : {}),
    ...(row.name !== null ? { name: row.name } : {}),
    ...(row.avatar_url !== null ? { avatarUrl: row.avatar_url } : {}),
    roles: row.roles === null ? [] : JSON.parse(row.roles) as string[],
    emailVerified: row.email_verified === 1,
    ...(row.password_hash !== null ? { passwordHash: row.password_hash } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToSession(row: SessionRow | null): AuthSession | undefined {
  if (!row)
    return undefined
  return {
    id: row.id,
    userId: row.user_id,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    ...(row.user_agent !== null ? { userAgent: row.user_agent } : {}),
    ...(row.ip !== null ? { ip: row.ip } : {}),
    ...(row.impersonator_id !== null ? { impersonatorId: row.impersonator_id } : {}),
  }
}

const AUTH_TABLES = ['users', 'sessions', 'oauth', 'tokens']
const KAY_INDEXES = ['sessions_user', 'sessions_exp', 'oauth_user', 'tokens_exp']

// A database kay created keeps its accounts: its kay_auth_* tables take prunelle's names, SQLite moving the foreign keys with them.
function adoptKayTables(db: Database): void {
  const tables = new Set(db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map(row => row.name))
  if (!tables.has('kay_auth_users') || tables.has('prunelle_auth_users'))
    return
  db.transaction(() => {
    for (const table of AUTH_TABLES) {
      if (tables.has(`kay_auth_${table}`))
        db.exec(`ALTER TABLE kay_auth_${table} RENAME TO prunelle_auth_${table}`)
    }
    for (const index of KAY_INDEXES)
      db.exec(`DROP INDEX IF EXISTS idx_kay_auth_${index}`)
  })()
}

// Columns added after a release, created on a database an older version made. The `role` column a single role lived in stays, unread, so an older version still opens the file.
const ADDED_USER_COLUMNS = ['username TEXT', 'username_key TEXT', 'roles TEXT']

function addUserColumns(db: Database): void {
  const present = new Set(db.query<{ name: string }, []>('PRAGMA table_info(prunelle_auth_users)').all().map(column => column.name))
  for (const column of ADDED_USER_COLUMNS) {
    if (!present.has(column.slice(0, column.indexOf(' '))))
      db.exec(`ALTER TABLE prunelle_auth_users ADD COLUMN ${column}`)
  }
  if (!present.has('roles'))
    db.exec('UPDATE prunelle_auth_users SET roles = json_array(role)')
}

function createSchema(db: Database): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA secure_delete = ON;
  `)
  adoptKayTables(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS prunelle_auth_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT,
      avatar_url TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      email_verified INTEGER NOT NULL DEFAULT 0,
      password_hash TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_users_unverified ON prunelle_auth_users(created_at) WHERE email_verified = 0;
  `)
  addUserColumns(db)
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_prunelle_auth_users_username ON prunelle_auth_users(username_key);

    CREATE TABLE IF NOT EXISTS prunelle_auth_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      user_agent TEXT,
      ip TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_sessions_user ON prunelle_auth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_sessions_exp ON prunelle_auth_sessions(expires_at);

    CREATE TABLE IF NOT EXISTS prunelle_auth_oauth (
      provider TEXT NOT NULL,
      provider_account_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (provider, provider_account_id)
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_oauth_user ON prunelle_auth_oauth(user_id);

    CREATE TABLE IF NOT EXISTS prunelle_auth_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      kind TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_tokens_exp ON prunelle_auth_tokens(expires_at);
  `)
  // Added after 0.11: a session an admin opened by acting as an account.
  if (!db.query<{ name: string }, []>('PRAGMA table_info(prunelle_auth_sessions)').all().some(column => column.name === 'impersonator_id'))
    db.exec('ALTER TABLE prunelle_auth_sessions ADD COLUMN impersonator_id TEXT')
}

function prepareCoreQueries(db: Database) {
  return {
    qUserById: db.query<UserRow, [string]>('SELECT * FROM prunelle_auth_users WHERE id = ?'),
    qUnverifiedUserIds: db.query<{ id: string }, [number]>('SELECT id FROM prunelle_auth_users WHERE email_verified = 0 AND created_at < ?'),
    qUserByEmail: db.query<UserRow, [string]>('SELECT * FROM prunelle_auth_users WHERE email = ?'),
    qUserByUsername: db.query<UserRow, [string]>('SELECT * FROM prunelle_auth_users WHERE username_key = ?'),
    qInsertUser: db.query<null, [string, string, string | null, string | null, string | null, string | null, string, number, string | null, number, number]>(
      'INSERT INTO prunelle_auth_users (id, email, username, username_key, name, avatar_url, roles, email_verified, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    qUpdateUser: db.query<null, [string, string | null, string | null, string | null, string | null, string, number, string | null, number, string]>(
      'UPDATE prunelle_auth_users SET email = ?, username = ?, username_key = ?, name = ?, avatar_url = ?, roles = ?, email_verified = ?, password_hash = ?, updated_at = ? WHERE id = ?',
    ),
    qDelUser: db.query<null, [string]>('DELETE FROM prunelle_auth_users WHERE id = ?'),
    qGetSession: db.query<SessionRow, [string]>('SELECT * FROM prunelle_auth_sessions WHERE id = ?'),
    qListUserSessions: db.query<SessionRow, [string, number]>(
      'SELECT * FROM prunelle_auth_sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC',
    ),
    qInsertSession: db.query<null, [string, string, number, number, string | null, string | null, string | null]>(
      'INSERT INTO prunelle_auth_sessions (id, user_id, expires_at, created_at, user_agent, ip, impersonator_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    qTouchSession: db.query<null, [number, string]>('UPDATE prunelle_auth_sessions SET expires_at = ? WHERE id = ?'),
    qDelSession: db.query<null, [string]>('DELETE FROM prunelle_auth_sessions WHERE id = ?'),
    qDelUserSessions: db.query<null, [string]>('DELETE FROM prunelle_auth_sessions WHERE user_id = ?'),
    qGetOAuth: db.query<OAuthRow, [string, string]>('SELECT * FROM prunelle_auth_oauth WHERE provider = ? AND provider_account_id = ?'),
    qListUserOAuth: db.query<OAuthRow, [string]>('SELECT * FROM prunelle_auth_oauth WHERE user_id = ? ORDER BY created_at ASC'),
    qListPendingTokens: db.query<{ kind: TokenKind, expires_at: number }, [string, string, number]>(
      'SELECT kind, expires_at FROM prunelle_auth_tokens WHERE (user_id = ? OR email = ?) AND expires_at > ? ORDER BY expires_at',
    ),
    qLinkOAuth: db.query<null, [string, string, string, number]>(
      'INSERT OR REPLACE INTO prunelle_auth_oauth (provider, provider_account_id, user_id, created_at) VALUES (?, ?, ?, ?)',
    ),
    qDelUserOAuth: db.query<null, [string]>('DELETE FROM prunelle_auth_oauth WHERE user_id = ?'),
    qDelUserProviderOAuth: db.query<null, [string, string]>('DELETE FROM prunelle_auth_oauth WHERE user_id = ? AND provider = ?'),
    qInsertToken: db.query<null, [string, string | null, string, TokenKind, number]>(
      'INSERT INTO prunelle_auth_tokens (token_hash, user_id, email, kind, expires_at) VALUES (?, ?, ?, ?, ?)',
    ),
    qConsumeToken: db.query<TokenRow, [string, TokenKind]>(
      'DELETE FROM prunelle_auth_tokens WHERE token_hash = ? AND kind = ? RETURNING *',
    ),
    qHasToken: db.query<{ expires_at: number }, [string, TokenKind]>('SELECT expires_at FROM prunelle_auth_tokens WHERE token_hash = ? AND kind = ?'),
    qDelUserTokens: db.query<null, [string]>('DELETE FROM prunelle_auth_tokens WHERE user_id = ?'),
    qDelUserKindTokens: db.query<null, [string, TokenKind, number]>('DELETE FROM prunelle_auth_tokens WHERE user_id = ? AND kind = ? AND expires_at < ?'),
    qDelEmailTokens: db.query<null, [string]>('DELETE FROM prunelle_auth_tokens WHERE email = ?'),
  }
}

/** Deletes a user with its sessions, OAuth links, tokens and extension rows, in one transaction, plus a guarded variant that enforces org last-owner invariants atomically. */
function userDeletion(
  db: Database,
  q: ReturnType<typeof prepareCoreQueries>,
  ext: ReturnType<typeof createSqliteStoreExt>,
  activity: SqliteActivity,
) {
  function deleteBody(userId: string): void {
    const user = q.qUserById.get(userId)
    q.qDelUserSessions.run(userId)
    q.qDelUserOAuth.run(userId)
    q.qDelUserTokens.run(userId)
    if (user)
      q.qDelEmailTokens.run(user.email)
    ext.deleteUserExt(userId, user?.email)
    activity.deleteUser(userId)
    q.qDelUser.run(userId)
  }
  return {
    delUserTx: db.transaction(deleteBody),
    delUserIfNotLastOwnerTx: db.transaction((userId: string): DeleteUserResult => {
      if (!q.qUserById.get(userId))
        return { status: 'deleted' }
      const plan = ext.prepareDeleteUserOrgs(userId)
      if (plan.status === 'last-owner')
        return plan
      ext.deleteSoloOrgs(plan.soloOrgIds)
      deleteBody(userId)
      return { status: 'deleted' }
    }),
  }
}

/** A user's updates: a plain patch, and the sign-up rollback's conditional ones, whose compare and write run in one immediate transaction so a verification from another connection lands before or after, never between. */
function userWrites(
  db: Database,
  q: ReturnType<typeof prepareCoreQueries>,
  delUserTx: (userId: string) => void,
) {
  function writeUserPatch(id: string, patch: Partial<AuthUser>): AuthUser | undefined {
    const cur = rowToUser(q.qUserById.get(id))
    if (!cur)
      return undefined
    const next: AuthUser = {
      ...cur,
      ...patch,
      email: patch.email !== undefined ? normalizeEmail(patch.email) : cur.email,
      username: patch.username !== undefined ? normalizeUsername(patch.username) : Object.hasOwn(patch, 'username') ? undefined : cur.username,
      updatedAt: patch.updatedAt ?? Date.now(),
    }
    q.qUpdateUser.run(next.email, next.username ?? null, next.username === undefined ? null : usernameKey(next.username), next.name ?? null, next.avatarUrl ?? null, JSON.stringify(next.roles), next.emailVerified ? 1 : 0, next.passwordHash ?? null, next.updatedAt, id)
    return next
  }
  const isUnchangedUnverified = (id: string, updatedAt: number): boolean => {
    const cur = rowToUser(q.qUserById.get(id))
    return cur !== undefined && !cur.emailVerified && cur.updatedAt === updatedAt
  }
  return {
    writeUserPatch,
    updateIfUnverifiedTx: db.transaction((id: string, updatedAt: number, patch: Partial<Omit<AuthUser, 'id' | 'createdAt' | 'email'>>) =>
      isUnchangedUnverified(id, updatedAt) && writeUserPatch(id, patch) !== undefined),
    updatePasswordHashIfTx: db.transaction((id: string, expected: string, next: string) =>
      rowToUser(q.qUserById.get(id))?.passwordHash === expected && writeUserPatch(id, { passwordHash: next }) !== undefined),
    deleteIfUnverifiedTx: db.transaction((id: string, updatedAt: number) => {
      if (!isUnchangedUnverified(id, updatedAt))
        return false
      delUserTx(id)
      return true
    }),
  }
}

function exportSqliteUser(
  q: ReturnType<typeof prepareCoreQueries>,
  ext: ReturnType<typeof createSqliteStoreExt>,
  userId: string,
): UserExport | null {
  const user = rowToUser(q.qUserById.get(userId))
  if (!user)
    return null
  const now = Date.now()
  return {
    user: toPublicUser(user),
    sessions: q.qListUserSessions.all(userId, now).map(row => rowToSession(row)!),
    oauthAccounts: q.qListUserOAuth.all(userId).map(r => ({ provider: r.provider, providerAccountId: r.provider_account_id, createdAt: r.created_at })),
    pendingTokens: q.qListPendingTokens.all(userId, user.email, now).map(r => ({ kind: r.kind, expiresAt: r.expires_at })),
    ...ext.exportUserExt(userId, user.email, now),
    exportedAt: now,
  }
}

interface SqlitePasskeys {
  list: (userId: string) => PasskeyRecord[]
  remove: (userId: string, credentialId: string) => void
}

function oauthMethods(db: Database, q: ReturnType<typeof prepareCoreQueries>, passkeyStore: SqlitePasskeys): Required<Pick<AuthStore, 'getOAuthAccount' | 'linkOAuthAccount' | 'deleteUserOAuthAccounts' | 'listOAuthAccounts' | 'deleteOAuthAccount' | 'deleteOAuthAccountIfOtherWayIn' | 'deletePasskeyIfOtherWayIn'>> {
  // A password, or a verified email when a mailer lets it sign in by magic link.
  const hasLogin = (userId: string, email: boolean): boolean => {
    const user = rowToUser(q.qUserById.get(userId))
    return user?.passwordHash !== undefined || (email && user?.emailVerified === true)
  }
  const unlinkTx = db.transaction((userId: string, provider: string, passkeys: boolean, email: boolean): UnlinkOAuthResult => {
    const own = q.qListUserOAuth.all(userId)
    if (!own.some(r => r.provider === provider))
      return 'not-linked'
    const otherWay = own.length > 1 || hasLogin(userId, email) || (passkeys && passkeyStore.list(userId).length > 0)
    if (!otherWay)
      return 'last-way-in'
    q.qDelUserProviderOAuth.run(userId, provider)
    return 'unlinked'
  })
  const removePasskeyTx = db.transaction((userId: string, credentialId: string, email: boolean): RemovePasskeyResult => {
    const own = passkeyStore.list(userId)
    if (!own.some(p => p.id === credentialId))
      return 'not-found'
    if (own.length < 2 && !hasLogin(userId, email) && q.qListUserOAuth.all(userId).length === 0)
      return 'last-way-in'
    passkeyStore.remove(userId, credentialId)
    return 'deleted'
  })
  return {
    deleteOAuthAccountIfOtherWayIn: (userId, provider, { passkeys, email }) => unlinkTx.immediate(userId, provider, passkeys, email),
    deletePasskeyIfOtherWayIn: (userId, credentialId, { email }) => removePasskeyTx.immediate(userId, credentialId, email),
    getOAuthAccount(provider, providerAccountId) {
      const r = q.qGetOAuth.get(provider, providerAccountId)
      return r === null ? undefined : { provider: r.provider, providerAccountId: r.provider_account_id, userId: r.user_id, createdAt: r.created_at }
    },
    linkOAuthAccount(account: OAuthAccount) {
      q.qLinkOAuth.run(account.provider, account.providerAccountId, account.userId, account.createdAt)
    },
    deleteUserOAuthAccounts(userId) {
      q.qDelUserOAuth.run(userId)
    },
    listOAuthAccounts: userId => q.qListUserOAuth.all(userId).map(r => ({ provider: r.provider, providerAccountId: r.provider_account_id, userId: r.user_id, createdAt: r.created_at })),
    deleteOAuthAccount: (userId, provider) => q.qDelUserProviderOAuth.run(userId, provider).changes > 0,
  }
}

type SqliteAuthStore = AuthStore & { readonly db: Database }

function isInMemorySqlitePath(path: string): boolean {
  if (path === '' || path === ':memory:')
    return true
  if (!path.startsWith('file:'))
    return false
  const rest = path.slice('file:'.length)
  const qIdx = rest.indexOf('?')
  const target = (qIdx === -1 ? rest : rest.slice(0, qIdx)).split('#', 1)[0]!
  if (target === '' || target === ':memory:')
    return true
  if (qIdx === -1)
    return false
  const query = rest.slice(qIdx + 1).split('#', 1)[0]!
  return new URLSearchParams(query).get('mode') === 'memory'
}

export function sqliteAuthStore(dbOrPath: string | Database = ':memory:'): SqliteAuthStore {
  if (typeof dbOrPath !== 'string' || isInMemorySqlitePath(dbOrPath))
    return openSqliteAuthStore(dbOrPath)
  // A file opens at first use, so a build importing prunelle.config.ts creates no database.
  let opened: SqliteAuthStore | undefined
  const open = (): SqliteAuthStore => (opened ??= openSqliteAuthStore(appPath(dbOrPath)))
  const target = Object.create(null) as SqliteAuthStore
  return markAtomicStore(markSyncStore(new Proxy(target, {
    get: (_, key) => {
      if (key === 'close') {
        return () => {
          const current = opened
          opened = undefined
          current?.close?.()
        }
      }
      if (opened === undefined && (key === 'then' || typeof key === 'symbol'))
        return undefined
      return Reflect.get(open(), key)
    },
    has: (_, key) => {
      if (opened === undefined && (key === 'then' || typeof key === 'symbol'))
        return false
      return Reflect.has(open(), key)
    },
  })))
}

const SQLITE_URI_FLAGS = constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_URI

function splitFileUri(uri: string): { path: string, suffix: string } {
  const rest = uri.slice('file:'.length)
  const sepIdx = rest.search(/[?#]/)
  return sepIdx === -1 ? { path: rest, suffix: '' } : { path: rest.slice(0, sepIdx), suffix: rest.slice(sepIdx) }
}

function fileUriFsPath(uri: string): string | undefined {
  const { path } = splitFileUri(uri)
  if (path === '' || path === ':memory:')
    return undefined
  let raw = path
  if (raw.startsWith('//')) {
    const slash = raw.indexOf('/', 2)
    if (slash === -1)
      return undefined
    const authority = raw.slice(2, slash).toLowerCase()
    if (authority !== '' && authority !== 'localhost')
      return undefined
    raw = raw.slice(slash)
  }
  try {
    return decodeURIComponent(raw)
  }
  catch {
    return raw
  }
}

function encodeUriPath(fsPath: string): string {
  return fsPath.replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23')
}

// A relative path (or relative disk `file:` URI) belongs to the app: under its root, wherever the server was started from.
function appPath(path: string): string {
  if (path.startsWith('file:')) {
    const { path: uriPath, suffix } = splitFileUri(path)
    if (uriPath === '' || uriPath === ':memory:' || uriPath.startsWith('/'))
      return path
    const fsPath = fileUriFsPath(path)
    if (fsPath === undefined)
      return path
    const resolved = resolve(getAppContext()?.root ?? process.cwd(), fsPath)
    return `file:${encodeUriPath(resolved)}${suffix}`
  }
  if (isAbsolute(path))
    return path
  return resolve(getAppContext()?.root ?? process.cwd(), path)
}

// SQLite gives the -wal and -shm files the mode of the main file: accounts, hashes and sessions are for the server's user alone.
function ensurePrivateDbFile(dbPath: string): void {
  mkdirSync(dirname(dbPath), { recursive: true })
  try {
    writeFileSync(dbPath, '', { mode: 0o600, flag: 'wx' })
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST')
      throw err
  }
}

function openSqliteAuthStore(dbOrPath: string | Database): SqliteAuthStore {
  const ownsDb = typeof dbOrPath === 'string'
  const inMemory = ownsDb && isInMemorySqlitePath(dbOrPath)
  if (ownsDb && !inMemory) {
    const fsPath = dbOrPath.startsWith('file:') ? fileUriFsPath(dbOrPath) : dbOrPath
    if (fsPath !== undefined)
      ensurePrivateDbFile(fsPath)
  }
  const db = ownsDb ? new Database(dbOrPath, dbOrPath.startsWith('file:') ? SQLITE_URI_FLAGS : { create: true }) : dbOrPath
  let closed = false

  createSchema(db)
  const queries = prepareCoreQueries(db)
  const {
    qUserById, qUnverifiedUserIds, qUserByEmail, qUserByUsername, qInsertUser,
    qGetSession, qListUserSessions, qInsertSession, qTouchSession, qDelSession, qDelUserSessions,
    qInsertToken, qConsumeToken, qHasToken, qDelUserKindTokens,
  } = queries

  const ext = createSqliteStoreExt(db)
  const activity = sqliteActivity(db)
  const security = sqliteSecurity(db)

  const { delUserTx, delUserIfNotLastOwnerTx } = userDeletion(db, queries, ext, activity)
  const { writeUserPatch, updateIfUnverifiedTx, updatePasswordHashIfTx, deleteIfUnverifiedTx } = userWrites(db, queries, delUserTx)

  function listActiveSessions(userId: string): AuthSession[] {
    return qListUserSessions.all(userId, Date.now()).map(row => rowToSession(row)!)
  }

  return markAtomicStore(markSyncStore(keptInMemory(inMemory || isInMemorySqlitePath(db.filename), withStoreConflicts({
    ...ext.methods,
    ...security.methods,
    db,
    close() {
      if (closed)
        return
      closed = true
      if (ownsDb)
        db.close()
    },
    pruneExpired(options) {
      const now = Date.now()
      db.run('DELETE FROM prunelle_auth_sessions WHERE expires_at <= ?', [now])
      db.run('DELETE FROM prunelle_auth_tokens WHERE expires_at <= ?', [now])
      ext.pruneExpiredExt(now)
      if (options?.eventsBefore !== undefined)
        security.pruneEvents(options.eventsBefore)
      const cutoff = options?.unverifiedCreatedBefore
      if (cutoff !== undefined) {
        for (const { id } of qUnverifiedUserIds.all(cutoff))
          delUserTx(id)
      }
    },
    getUserById(id) {
      return rowToUser(qUserById.get(id))
    },
    getUserByEmail(email) {
      return rowToUser(qUserByEmail.get(normalizeEmail(email)))
    },
    getUserByUsername(username) {
      return rowToUser(qUserByUsername.get(usernameKey(username)))
    },
    createUser(user) {
      const norm: AuthUser = { ...user, email: normalizeEmail(user.email), ...user.username !== undefined ? { username: normalizeUsername(user.username) } : {} }
      qInsertUser.run(
        norm.id,
        norm.email,
        norm.username ?? null,
        norm.username === undefined ? null : usernameKey(norm.username),
        norm.name ?? null,
        norm.avatarUrl ?? null,
        JSON.stringify(norm.roles),
        norm.emailVerified ? 1 : 0,
        norm.passwordHash ?? null,
        norm.createdAt,
        norm.updatedAt,
      )
      return norm
    },
    updateUser(id, patch) {
      return writeUserPatch(id, patch)
    },
    deleteUser(userId) {
      delUserTx(userId)
    },
    deleteUserIfNotLastOwner(userId) {
      return delUserIfNotLastOwnerTx.immediate(userId)
    },
    updateUserIfUnverified: (id, updatedAt, patch) => updateIfUnverifiedTx.immediate(id, updatedAt, patch),
    updatePasswordHashIf: (id, expected, next) => updatePasswordHashIfTx.immediate(id, expected, next),
    deleteUserIfUnverified: (id, updatedAt) => deleteIfUnverifiedTx.immediate(id, updatedAt),
    exportUser(userId): UserExport | null {
      return exportSqliteUser(queries, ext, userId)
    },
    getSession(tokenHash) {
      const s = rowToSession(qGetSession.get(tokenHash))
      if (!s)
        return undefined
      if (s.expiresAt <= Date.now()) {
        qDelSession.run(tokenHash)
        return undefined
      }
      return s
    },
    listSessions(userId) {
      return listActiveSessions(userId)
    },
    createSession(session) {
      qInsertSession.run(session.id, session.userId, session.expiresAt, session.createdAt, session.userAgent ?? null, session.ip ?? null, session.impersonatorId ?? null)
      if (session.impersonatorId === undefined)
        activity.signedIn(session.userId, session.createdAt)
    },
    updateSessionExpiry(tokenHash, expiresAt) {
      qTouchSession.run(expiresAt, tokenHash)
      activity.renewed(tokenHash, Date.now())
    },
    listInactiveUsers: activity.listInactiveUsers,
    markInactivityWarned: activity.markInactivityWarned,
    deleteSession(tokenHash) {
      qDelSession.run(tokenHash)
    },
    deleteUserSessions(userId) {
      qDelUserSessions.run(userId)
    },
    ...oauthMethods(db, queries, {
      list: userId => ext.methods.listPasskeys(userId) as PasskeyRecord[],
      remove: (userId, credentialId) => void ext.methods.deletePasskey(userId, credentialId),
    }),
    createToken(token: VerificationToken) {
      qInsertToken.run(token.tokenHash, token.userId ?? null, normalizeEmail(token.email), token.kind, token.expiresAt)
    },
    deleteUserTokens(userId, kind, expiresBefore = Number.MAX_SAFE_INTEGER) {
      qDelUserKindTokens.run(userId, kind, expiresBefore)
    },
    hasToken(tokenHash, kind) {
      const row = qHasToken.get(tokenHash, kind)
      return row !== null && row.expires_at > Date.now()
    },
    consumeToken(tokenHash, kind) {
      const row = qConsumeToken.get(tokenHash, kind)
      if (!row)
        return undefined
      if (row.expires_at <= Date.now())
        return undefined
      return {
        tokenHash: row.token_hash,
        ...(row.user_id !== null ? { userId: row.user_id } : {}),
        email: row.email,
        kind: row.kind,
        expiresAt: row.expires_at,
      }
    },
  }))))
}
