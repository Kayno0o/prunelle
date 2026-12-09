// Postgres AuthStore through `Bun.SQL`, for several machines sharing one database: it takes the app's `store` URL, or its own.
// Every method is asynchronous; the checks that must be one step (a verification landing first, the last owner, a TOTP step) are one statement or one transaction.

import type { SQL } from 'bun'
import type { AuthStore, AuthUser, DeleteUserResult, TokenKind, UserExport } from './store'
import { postgresStoreExt, POSTGRES_EXT_SCHEMA } from './postgres-ext'
import { POSTGRES_SECURITY_SCHEMA, postgresSecurityMethods } from './postgres-security'
import type { OAuthRow, SessionRow } from './postgres-sessions'
import { postgresSessionMethods, toSession } from './postgres-sessions'
import { markAtomicStore, normalizeEmail, toPublicUser } from './store'
import { withStoreConflicts } from './store-errors'
import { normalizeUsername, usernameKey } from './username'

interface UserRow {
  id: string
  email: string
  username: string | null
  name: string | null
  avatar_url: string | null
  roles: string[] | null
  email_verified: boolean
  password_hash: string | null
  created_at: number | string
  updated_at: number | string
}

function toUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    email: row.email,
    ...(row.username !== null ? { username: row.username } : {}),
    ...(row.name !== null ? { name: row.name } : {}),
    ...(row.avatar_url !== null ? { avatarUrl: row.avatar_url } : {}),
    roles: row.roles ?? [],
    emailVerified: row.email_verified,
    ...(row.password_hash !== null ? { passwordHash: row.password_hash } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

const SCHEMA = [
  `create table if not exists prunelle_auth_users (
    id text primary key,
    email text not null unique,
    name text,
    avatar_url text,
    role text not null default 'user',
    email_verified boolean not null default false,
    password_hash text,
    created_at bigint not null,
    updated_at bigint not null
  )`,
  'create index if not exists idx_prunelle_auth_users_unverified on prunelle_auth_users (created_at) where not email_verified',
  // Columns added after a release: a database an older version made gains them. The `role` column a single role lived in stays, unread, so an older version still opens the database.
  'alter table prunelle_auth_users add column if not exists username text',
  'alter table prunelle_auth_users add column if not exists username_key text unique',
  'alter table prunelle_auth_users add column if not exists roles text[]',
  'update prunelle_auth_users set roles = array[role] where roles is null',
  `create table if not exists prunelle_auth_sessions (
    id text primary key,
    user_id text not null references prunelle_auth_users (id) on delete cascade,
    expires_at bigint not null,
    created_at bigint not null,
    user_agent text,
    ip text
  )`,
  'create index if not exists idx_prunelle_auth_sessions_user on prunelle_auth_sessions (user_id)',
  'create index if not exists idx_prunelle_auth_sessions_exp on prunelle_auth_sessions (expires_at)',
  `create table if not exists prunelle_auth_oauth (
    provider text not null,
    provider_account_id text not null,
    user_id text not null references prunelle_auth_users (id) on delete cascade,
    created_at bigint not null,
    primary key (provider, provider_account_id)
  )`,
  'create index if not exists idx_prunelle_auth_oauth_user on prunelle_auth_oauth (user_id)',
  `create table if not exists prunelle_auth_tokens (
    token_hash text primary key,
    user_id text references prunelle_auth_users (id) on delete cascade,
    email text not null,
    kind text not null,
    expires_at bigint not null
  )`,
  'create index if not exists idx_prunelle_auth_tokens_exp on prunelle_auth_tokens (expires_at)',
  `create table if not exists prunelle_auth_activity (
    user_id text primary key references prunelle_auth_users (id) on delete cascade,
    active_at bigint not null,
    warned_at bigint
  )`,
  ...POSTGRES_EXT_SCHEMA,
  ...POSTGRES_SECURITY_SCHEMA,
]

// Two machines starting together create the tables one after the other: the lock holds the second until the first has committed.
const SCHEMA_LOCK = 'prunelle_auth_schema'

export type PostgresAuthStore<TUser extends AuthUser = AuthUser> = AuthStore<TUser> & { readonly sql: SQL }

/** An `AuthStore` on Postgres: pass the app's SQL client, or a `postgres://` URL it opens and closes itself. */
export function postgresAuthStore(source: string | SQL): PostgresAuthStore {
  const owned = typeof source === 'string'
  let client: SQL | undefined = owned ? undefined : source
  let ready: Promise<SQL> | undefined
  let closed = false

  // The client opens at first use, so a build importing prunelle.config.ts opens no connection.
  function open(): Promise<SQL> {
    return ready ??= (async () => {
      client ??= new Bun.SQL(source as string)
      const sql = client
      await sql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtext(${SCHEMA_LOCK}))`
        for (const statement of SCHEMA)
          await tx.unsafe(statement)
      })
      return sql
    })().catch((err: unknown) => {
      // A failed creation (Postgres not up yet at boot) is forgotten, so the next call tries again.
      ready = undefined
      throw err
    })
  }

  // Runs `work` on the client once the tables exist.
  async function using<T>(work: (sql: SQL) => Promise<T>): Promise<T> {
    if (closed)
      throw new Error('prunelle: the auth store is closed.')
    return work(await open())
  }

  const ext = postgresStoreExt(using)

  async function deleteUserIn(tx: SQL, userId: string): Promise<void> {
    const [user]: UserRow[] = await tx`select email from prunelle_auth_users where id = ${userId}`
    await tx`delete from prunelle_auth_sessions where user_id = ${userId}`
    await tx`delete from prunelle_auth_oauth where user_id = ${userId}`
    await tx`delete from prunelle_auth_tokens where user_id = ${userId}`
    if (user)
      await tx`delete from prunelle_auth_tokens where email = ${user.email}`
    await ext.deleteUserExt(tx, userId, user?.email)
    await tx`delete from prunelle_auth_activity where user_id = ${userId}`
    await tx`delete from prunelle_auth_users where id = ${userId}`
  }

  // Locks the row, so a verification landing in between waits for this write and the compare sees it.
  async function patchUserIn(tx: SQL, id: string, patch: Partial<AuthUser>, guard?: (cur: AuthUser) => boolean): Promise<AuthUser | undefined> {
    const [row]: UserRow[] = await tx`select * from prunelle_auth_users where id = ${id} for update`
    if (!row)
      return undefined
    const cur = toUser(row)
    if (guard !== undefined && !guard(cur))
      return undefined
    const next: AuthUser = {
      ...cur,
      ...patch,
      email: patch.email !== undefined && guard === undefined ? normalizeEmail(patch.email) : cur.email,
      username: patch.username !== undefined ? normalizeUsername(patch.username) : Object.hasOwn(patch, 'username') ? undefined : cur.username,
      updatedAt: patch.updatedAt ?? Date.now(),
    }
    await tx`update prunelle_auth_users set email = ${next.email}, username = ${next.username ?? null}, username_key = ${next.username === undefined ? null : usernameKey(next.username)}, name = ${next.name ?? null}, avatar_url = ${next.avatarUrl ?? null}, roles = ${next.roles}, email_verified = ${next.emailVerified}, password_hash = ${next.passwordHash ?? null}, updated_at = ${next.updatedAt} where id = ${id}`
    return next
  }

  async function exportUser(sql: SQL, userId: string): Promise<UserExport | null> {
    const [row]: UserRow[] = await sql`select * from prunelle_auth_users where id = ${userId}`
    if (!row)
      return null
    const user = toUser(row)
    const now = Date.now()
    const [sessions, oauth, pending, extra]: [SessionRow[], OAuthRow[], Array<{ kind: TokenKind, expires_at: number | string }>, Awaited<ReturnType<typeof ext.exportUserExt>>] = await Promise.all([
      sql`select * from prunelle_auth_sessions where user_id = ${userId} and expires_at > ${now} order by created_at desc`,
      sql`select * from prunelle_auth_oauth where user_id = ${userId} order by created_at asc`,
      sql`select kind, expires_at from prunelle_auth_tokens where (user_id = ${userId} or email = ${user.email}) and expires_at > ${now} order by expires_at`,
      ext.exportUserExt(sql, userId, user.email, now),
    ])
    return {
      user: toPublicUser(user),
      sessions: sessions.map(toSession),
      oauthAccounts: oauth.map(r => ({ provider: r.provider, providerAccountId: r.provider_account_id, createdAt: Number(r.created_at) })),
      pendingTokens: pending.map(r => ({ kind: r.kind, expiresAt: Number(r.expires_at) })),
      ...extra,
      exportedAt: now,
    }
  }

  return markAtomicStore(withStoreConflicts({
    ...ext.methods(),
    ...postgresSessionMethods(using),
    ...postgresSecurityMethods(using),
    get sql(): SQL {
      if (client === undefined)
        throw new Error('prunelle: the auth store has not been used yet, so it has no SQL client.')
      return client
    },
    async close() {
      if (closed)
        return
      closed = true
      if (owned && client !== undefined)
        await client.close()
    },
    pruneExpired: async options => using(async (sql) => {
      const now = Date.now()
      await sql`delete from prunelle_auth_sessions where expires_at <= ${now}`
      await sql`delete from prunelle_auth_tokens where expires_at <= ${now}`
      await ext.pruneExpiredExt(sql, now)
      if (options?.eventsBefore !== undefined)
        await sql`delete from prunelle_auth_events where at < ${options.eventsBefore}`
      const cutoff = options?.unverifiedCreatedBefore
      if (cutoff === undefined)
        return
      const stale: Array<{ id: string }> = await sql`select id from prunelle_auth_users where not email_verified and created_at < ${cutoff}`
      for (const { id } of stale)
        await sql.begin(async tx => deleteUserIn(tx, id))
    }),
    getUserById: async id => using(async (sql) => {
      const [row]: UserRow[] = await sql`select * from prunelle_auth_users where id = ${id}`
      return row && toUser(row)
    }),
    getUserByEmail: async email => using(async (sql) => {
      const [row]: UserRow[] = await sql`select * from prunelle_auth_users where email = ${normalizeEmail(email)}`
      return row && toUser(row)
    }),
    getUserByUsername: async username => using(async (sql) => {
      const [row]: UserRow[] = await sql`select * from prunelle_auth_users where username_key = ${usernameKey(username)}`
      return row && toUser(row)
    }),
    createUser: async user => using(async (sql) => {
      const norm: AuthUser = { ...user, email: normalizeEmail(user.email), ...user.username !== undefined ? { username: normalizeUsername(user.username) } : {} }
      await sql`insert into prunelle_auth_users (id, email, username, username_key, name, avatar_url, roles, email_verified, password_hash, created_at, updated_at) values (${norm.id}, ${norm.email}, ${norm.username ?? null}, ${norm.username === undefined ? null : usernameKey(norm.username)}, ${norm.name ?? null}, ${norm.avatarUrl ?? null}, ${norm.roles}, ${norm.emailVerified}, ${norm.passwordHash ?? null}, ${norm.createdAt}, ${norm.updatedAt})`
      return norm
    }),
    updateUser: async (id, patch) => using(async sql => sql.begin(async tx => patchUserIn(tx, id, patch))),
    deleteUser: async userId => using(async sql => sql.begin(async tx => deleteUserIn(tx, userId))),
    deleteUserIfNotLastOwner: async userId => using(async sql => sql.begin(async (tx): Promise<DeleteUserResult> => {
      const [user]: UserRow[] = await tx`select email from prunelle_auth_users where id = ${userId} for update`
      if (!user)
        return { status: 'deleted' }
      const plan = await ext.prepareDeleteUserOrgsIn(tx, userId)
      if (plan.status === 'last-owner')
        return plan
      for (const orgId of plan.soloOrgIds)
        await tx`delete from prunelle_auth_orgs where id = ${orgId}`
      await deleteUserIn(tx, userId)
      return { status: 'deleted' }
    })),
    updateUserIfUnverified: async (id, updatedAt, patch) => using(async sql => sql.begin(async tx => await patchUserIn(tx, id, patch, cur => !cur.emailVerified && cur.updatedAt === updatedAt) !== undefined)),
    updatePasswordHashIf: async (id, expected, next) => using(async sql => sql.begin(async tx => await patchUserIn(tx, id, { passwordHash: next }, cur => cur.passwordHash === expected) !== undefined)),
    deleteUserIfUnverified: async (id, updatedAt) => using(async sql => sql.begin(async (tx) => {
      const [row]: UserRow[] = await tx`select * from prunelle_auth_users where id = ${id} for update`
      if (!row || row.email_verified || Number(row.updated_at) !== updatedAt)
        return false
      await deleteUserIn(tx, id)
      return true
    })),
    exportUser: async userId => using(async sql => exportUser(sql, userId)),
  }))
}
