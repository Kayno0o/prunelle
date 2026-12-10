// Sessions, OAuth links, sign-in tokens and the activity `inactivity` reads, for `postgresAuthStore`.

import type { SQL } from 'bun'
import type { AuthSession, AuthStore, InactiveUser, OAuthAccount, RemovePasskeyResult, TokenKind, UnlinkOAuthResult, VerificationToken } from './store'
import { normalizeEmail } from './store'

export interface SessionRow {
  id: string
  user_id: string
  expires_at: number | string
  created_at: number | string
  user_agent: string | null
  ip: string | null
  impersonator_id: string | null
}

export interface OAuthRow {
  provider: string
  provider_account_id: string
  user_id: string
  created_at: number | string
}

export interface TokenRow {
  token_hash: string
  user_id: string | null
  email: string
  kind: TokenKind
  expires_at: number | string
}

export function toSession(row: SessionRow): AuthSession {
  return {
    id: row.id,
    userId: row.user_id,
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
    ...(row.user_agent !== null ? { userAgent: row.user_agent } : {}),
    ...(row.ip !== null ? { ip: row.ip } : {}),
    ...(row.impersonator_id !== null ? { impersonatorId: row.impersonator_id } : {}),
  }
}

export type Using = <T>(work: (sql: SQL) => Promise<T>) => Promise<T>

async function listInactiveUsers(sql: SQL, before: number): Promise<InactiveUser[]> {
  // An account signed in to before the activity table existed has no row, and counts its latest session.
  const rows: Array<{ id: string, email: string, warned_at: number | string | null, last_active: number | string }> = await sql`
    select id, email, warned_at, last_active from (
      select u.id, u.email, a.warned_at,
        greatest(u.created_at, coalesce(a.active_at, 0), coalesce((select max(s.created_at) from prunelle_auth_sessions s where s.user_id = u.id and s.impersonator_id is null), 0)) as last_active
      from prunelle_auth_users u left join prunelle_auth_activity a on a.user_id = u.id
    ) idle where last_active <= ${before} order by last_active`
  return rows.map(row => ({
    id: row.id,
    email: row.email,
    activeAt: Number(row.last_active),
    ...row.warned_at !== null ? { warnedAt: Number(row.warned_at) } : {},
  }))
}

type SessionMethods = Pick<AuthStore, 'getSession' | 'listSessions' | 'createSession' | 'updateSessionExpiry' | 'listInactiveUsers' | 'markInactivityWarned' | 'deleteSession' | 'deleteUserSessions' | 'getOAuthAccount' | 'linkOAuthAccount' | 'deleteUserOAuthAccounts' | 'listOAuthAccounts' | 'deleteOAuthAccount' | 'deleteOAuthAccountIfOtherWayIn' | 'deletePasskeyIfOtherWayIn' | 'createToken' | 'hasToken' | 'consumeToken' | 'deleteUserTokens'>

export function postgresSessionMethods(using: Using): Required<SessionMethods> {
  return {
    getSession: async tokenHash => using(async (sql) => {
      const [row]: SessionRow[] = await sql`select * from prunelle_auth_sessions where id = ${tokenHash}`
      if (!row)
        return undefined
      const session = toSession(row)
      if (session.expiresAt <= Date.now()) {
        await sql`delete from prunelle_auth_sessions where id = ${tokenHash}`
        return undefined
      }
      return session
    }),
    listSessions: async userId => using(async (sql) => {
      const rows: SessionRow[] = await sql`select * from prunelle_auth_sessions where user_id = ${userId} and expires_at > ${Date.now()} order by created_at desc`
      return rows.map(toSession)
    }),
    createSession: async session => using(async (sql) => {
      await sql.begin(async (tx) => {
        await tx`insert into prunelle_auth_sessions (id, user_id, expires_at, created_at, user_agent, ip, impersonator_id) values (${session.id}, ${session.userId}, ${session.expiresAt}, ${session.createdAt}, ${session.userAgent ?? null}, ${session.ip ?? null}, ${session.impersonatorId ?? null})`
        if (session.impersonatorId === undefined)
          await tx`insert into prunelle_auth_activity (user_id, active_at) values (${session.userId}, ${session.createdAt}) on conflict (user_id) do update set active_at = greatest(prunelle_auth_activity.active_at, excluded.active_at), warned_at = null`
      })
    }),
    updateSessionExpiry: async (tokenHash, expiresAt) => using(async (sql) => {
      await sql.begin(async (tx) => {
        await tx`update prunelle_auth_sessions set expires_at = ${expiresAt} where id = ${tokenHash}`
        await tx`insert into prunelle_auth_activity (user_id, active_at) select user_id, ${Date.now()} from prunelle_auth_sessions where id = ${tokenHash} and impersonator_id is null on conflict (user_id) do update set active_at = excluded.active_at, warned_at = null`
      })
    }),
    listInactiveUsers: async before => using(async sql => listInactiveUsers(sql, before)),
    markInactivityWarned: async (userId, at, expected) => using(async (sql) => {
      const next = at ?? null
      const rows: unknown[] = expected === undefined
        ? await sql`insert into prunelle_auth_activity (user_id, active_at, warned_at) select id, created_at, ${next}::bigint from prunelle_auth_users where id = ${userId} on conflict (user_id) do update set warned_at = ${next}::bigint where prunelle_auth_activity.warned_at is null returning user_id`
        : await sql`update prunelle_auth_activity set warned_at = ${next}::bigint where user_id = ${userId} and warned_at = ${expected} returning user_id`
      return rows.length > 0
    }),
    deleteSession: async tokenHash => using(async (sql) => {
      await sql`delete from prunelle_auth_sessions where id = ${tokenHash}`
    }),
    deleteUserSessions: async userId => using(async (sql) => {
      await sql`delete from prunelle_auth_sessions where user_id = ${userId}`
    }),
    getOAuthAccount: async (provider, providerAccountId) => using(async (sql) => {
      const [row]: OAuthRow[] = await sql`select * from prunelle_auth_oauth where provider = ${provider} and provider_account_id = ${providerAccountId}`
      return row && { provider: row.provider, providerAccountId: row.provider_account_id, userId: row.user_id, createdAt: Number(row.created_at) }
    }),
    linkOAuthAccount: async (account: OAuthAccount) => using(async (sql) => {
      await sql`insert into prunelle_auth_oauth (provider, provider_account_id, user_id, created_at) values (${account.provider}, ${account.providerAccountId}, ${account.userId}, ${account.createdAt}) on conflict (provider, provider_account_id) do update set user_id = excluded.user_id, created_at = excluded.created_at`
    }),
    deleteUserOAuthAccounts: async userId => using(async (sql) => {
      await sql`delete from prunelle_auth_oauth where user_id = ${userId}`
    }),
    listOAuthAccounts: async userId => using(async (sql) => {
      const rows: OAuthRow[] = await sql`select * from prunelle_auth_oauth where user_id = ${userId} order by created_at asc`
      return rows.map(row => ({ provider: row.provider, providerAccountId: row.provider_account_id, userId: row.user_id, createdAt: Number(row.created_at) }))
    }),
    deleteOAuthAccount: async (userId, provider) => using(async (sql) => {
      const rows: unknown[] = await sql`delete from prunelle_auth_oauth where user_id = ${userId} and provider = ${provider} returning provider`
      return rows.length > 0
    }),
    // The user row stays locked until the commit, so unlinks of one account run one after the other.
    deleteOAuthAccountIfOtherWayIn: async (userId, provider, { passkeys, email }) => using(async sql => sql.begin(async (tx): Promise<UnlinkOAuthResult> => {
      const [user]: Array<{ password_hash: string | null, email_verified: boolean }> = await tx`select password_hash, email_verified from prunelle_auth_users where id = ${userId} for update`
      const own: Array<{ provider: string }> = await tx`select provider from prunelle_auth_oauth where user_id = ${userId}`
      if (!own.some(row => row.provider === provider))
        return 'not-linked'
      const [{ count }] = await tx`select count(*) as count from prunelle_auth_passkeys where user_id = ${userId}` as [{ count: number | string }]
      const otherWay = own.length > 1 || user?.password_hash != null || (email && user?.email_verified === true) || (passkeys && Number(count) > 0)
      if (!otherWay)
        return 'last-way-in'
      await tx`delete from prunelle_auth_oauth where user_id = ${userId} and provider = ${provider}`
      return 'unlinked'
    })),
    deletePasskeyIfOtherWayIn: async (userId, credentialId, { email }) => using(async sql => sql.begin(async (tx): Promise<RemovePasskeyResult> => {
      const [user]: Array<{ password_hash: string | null, email_verified: boolean }> = await tx`select password_hash, email_verified from prunelle_auth_users where id = ${userId} for update`
      const own: Array<{ id: string }> = await tx`select id from prunelle_auth_passkeys where user_id = ${userId}`
      if (!own.some(row => row.id === credentialId))
        return 'not-found'
      const [{ count }] = await tx`select count(*) as count from prunelle_auth_oauth where user_id = ${userId}` as [{ count: number | string }]
      if (own.length < 2 && user?.password_hash == null && !(email && user?.email_verified === true) && Number(count) === 0)
        return 'last-way-in'
      await tx`delete from prunelle_auth_passkeys where user_id = ${userId} and id = ${credentialId}`
      return 'deleted'
    })),
    createToken: async (token: VerificationToken) => using(async (sql) => {
      await sql`insert into prunelle_auth_tokens (token_hash, user_id, email, kind, expires_at) values (${token.tokenHash}, ${token.userId ?? null}, ${normalizeEmail(token.email)}, ${token.kind}, ${token.expiresAt})`
    }),
    deleteUserTokens: async (userId, kind, expiresBefore = Number.MAX_SAFE_INTEGER) => using(async (sql) => {
      await sql`delete from prunelle_auth_tokens where user_id = ${userId} and kind = ${kind} and expires_at < ${expiresBefore}`
    }),
    hasToken: async (tokenHash, kind) => using(async (sql) => {
      const [row] = await sql`select expires_at from prunelle_auth_tokens where token_hash = ${tokenHash} and kind = ${kind}`
      return row !== undefined && Number(row.expires_at) > Date.now()
    }),
    consumeToken: async (tokenHash, kind) => using(async (sql) => {
      const [row]: TokenRow[] = await sql`delete from prunelle_auth_tokens where token_hash = ${tokenHash} and kind = ${kind} returning *`
      if (!row || Number(row.expires_at) <= Date.now())
        return undefined
      return {
        tokenHash: row.token_hash,
        ...(row.user_id !== null ? { userId: row.user_id } : {}),
        email: row.email,
        kind: row.kind,
        expiresAt: Number(row.expires_at),
      }
    }),
  }
}
