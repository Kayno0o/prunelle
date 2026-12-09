// The activity log and the bans, for `postgresAuthStore`: both tables go with the account they belong to.

import type { AuthBan, AuthEvent, ListEventsOptions } from './events'
import type { Using } from './postgres-sessions'
import type { AuthStore } from './store'
import { DEFAULT_LIST_LIMIT } from './events'

interface EventRow {
  id: string
  user_id: string
  kind: AuthEvent['kind']
  at: number | string
  ip: string | null
  user_agent: string | null
  actor_id: string | null
  detail: string | null
}

interface BanRow {
  user_id: string
  reason: string
  banned_at: number | string
  until: number | string | null
  by_id: string | null
}

export const POSTGRES_SECURITY_SCHEMA = [
  `create table if not exists prunelle_auth_events (
    id text primary key,
    seq bigint generated always as identity,
    user_id text not null references prunelle_auth_users (id) on delete cascade,
    kind text not null,
    at bigint not null,
    ip text,
    user_agent text,
    actor_id text,
    detail text
  )`,
  'create index if not exists idx_prunelle_auth_events_user on prunelle_auth_events (user_id, at)',
  'create index if not exists idx_prunelle_auth_events_at on prunelle_auth_events (at)',
  `create table if not exists prunelle_auth_bans (
    user_id text primary key references prunelle_auth_users (id) on delete cascade,
    reason text not null,
    banned_at bigint not null,
    until bigint,
    by_id text
  )`,
  'alter table prunelle_auth_sessions add column if not exists impersonator_id text',
]

const toEvent = (row: EventRow): AuthEvent => ({
  id: row.id,
  userId: row.user_id,
  kind: row.kind,
  at: Number(row.at),
  ...row.ip !== null ? { ip: row.ip } : {},
  ...row.user_agent !== null ? { userAgent: row.user_agent } : {},
  ...row.actor_id !== null ? { actorId: row.actor_id } : {},
  ...row.detail !== null ? { detail: row.detail } : {},
})

export function postgresSecurityMethods(using: Using): Required<Pick<AuthStore, 'recordEvent' | 'listEvents' | 'getBan' | 'setBan' | 'clearBan'>> {
  return {
    recordEvent: async (e: AuthEvent) => using(async (sql) => {
      await sql`insert into prunelle_auth_events (id, user_id, kind, at, ip, user_agent, actor_id, detail) values (${e.id}, ${e.userId}, ${e.kind}, ${e.at}, ${e.ip ?? null}, ${e.userAgent ?? null}, ${e.actorId ?? null}, ${e.detail ?? null})`
    }),
    listEvents: async (userId: string, { limit = DEFAULT_LIST_LIMIT, before = Number.MAX_SAFE_INTEGER, kind }: ListEventsOptions = {}) => using(async (sql) => {
      const rows: EventRow[] = await sql`select * from prunelle_auth_events where user_id = ${userId} and at < ${before} and (${kind ?? null}::text is null or kind = ${kind ?? null}) order by at desc, seq desc limit ${limit}`
      return rows.map(toEvent)
    }),
    getBan: async userId => using(async (sql) => {
      const [row]: BanRow[] = await sql`select * from prunelle_auth_bans where user_id = ${userId}`
      return row && { userId: row.user_id, reason: row.reason, bannedAt: Number(row.banned_at), ...row.until !== null ? { until: Number(row.until) } : {}, ...row.by_id !== null ? { by: row.by_id } : {} }
    }),
    setBan: async (ban: AuthBan) => using(async (sql) => {
      await sql`insert into prunelle_auth_bans (user_id, reason, banned_at, until, by_id) values (${ban.userId}, ${ban.reason}, ${ban.bannedAt}, ${ban.until ?? null}, ${ban.by ?? null}) on conflict (user_id) do update set reason = excluded.reason, banned_at = excluded.banned_at, until = excluded.until, by_id = excluded.by_id`
    }),
    clearBan: async userId => using(async (sql) => {
      await sql`delete from prunelle_auth_bans where user_id = ${userId}`
    }),
  }
}
