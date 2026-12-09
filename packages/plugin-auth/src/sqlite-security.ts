// The activity log and the bans, for `sqliteAuthStore`: both tables go with the account they belong to.

import type { Database } from 'bun:sqlite'
import type { AuthBan, AuthEvent, ListEventsOptions } from './events'
import { DEFAULT_LIST_LIMIT } from './events'

interface EventRow {
  id: string
  user_id: string
  kind: AuthEvent['kind']
  at: number
  ip: string | null
  user_agent: string | null
  actor_id: string | null
  detail: string | null
}

interface BanRow {
  user_id: string
  reason: string
  banned_at: number
  until: number | null
  by_id: string | null
}

export interface SqliteSecurity {
  methods: {
    recordEvent: (event: AuthEvent) => void
    listEvents: (userId: string, options?: ListEventsOptions) => AuthEvent[]
    getBan: (userId: string) => AuthBan | undefined
    setBan: (ban: AuthBan) => void
    clearBan: (userId: string) => void
  }
  pruneEvents: (before: number) => void
}

export function sqliteSecurity(db: Database): SqliteSecurity {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prunelle_auth_events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      at INTEGER NOT NULL,
      ip TEXT,
      user_agent TEXT,
      actor_id TEXT,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_events_user ON prunelle_auth_events(user_id, at);
    CREATE INDEX IF NOT EXISTS idx_prunelle_auth_events_at ON prunelle_auth_events(at);
    CREATE TABLE IF NOT EXISTS prunelle_auth_bans (
      user_id TEXT PRIMARY KEY REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      banned_at INTEGER NOT NULL,
      until INTEGER,
      by_id TEXT
    );
  `)
  const qInsert = db.query<null, [string, string, string, number, string | null, string | null, string | null, string | null]>(
    'INSERT INTO prunelle_auth_events (id, user_id, kind, at, ip, user_agent, actor_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
  const qList = db.query<EventRow, [string, number, string | null, string | null, number]>(
    'SELECT * FROM prunelle_auth_events WHERE user_id = ? AND at < ? AND (? IS NULL OR kind = ?) ORDER BY at DESC, rowid DESC LIMIT ?',
  )
  const qPrune = db.query<null, [number]>('DELETE FROM prunelle_auth_events WHERE at < ?')
  const qGetBan = db.query<BanRow, [string]>('SELECT * FROM prunelle_auth_bans WHERE user_id = ?')
  const qSetBan = db.query<null, [string, string, number, number | null, string | null]>(
    'INSERT OR REPLACE INTO prunelle_auth_bans (user_id, reason, banned_at, until, by_id) VALUES (?, ?, ?, ?, ?)',
  )
  const qClearBan = db.query<null, [string]>('DELETE FROM prunelle_auth_bans WHERE user_id = ?')
  const methods: SqliteSecurity['methods'] = {
    recordEvent: e => void qInsert.run(e.id, e.userId, e.kind, e.at, e.ip ?? null, e.userAgent ?? null, e.actorId ?? null, e.detail ?? null),
    listEvents: (userId, { limit = DEFAULT_LIST_LIMIT, before = Number.MAX_SAFE_INTEGER, kind } = {}) =>
      qList.all(userId, before, kind ?? null, kind ?? null, limit).map(row => ({
        id: row.id,
        userId: row.user_id,
        kind: row.kind,
        at: row.at,
        ...row.ip !== null ? { ip: row.ip } : {},
        ...row.user_agent !== null ? { userAgent: row.user_agent } : {},
        ...row.actor_id !== null ? { actorId: row.actor_id } : {},
        ...row.detail !== null ? { detail: row.detail } : {},
      })),
    getBan(userId) {
      const row = qGetBan.get(userId)
      return row === null ? undefined : { userId: row.user_id, reason: row.reason, bannedAt: row.banned_at, ...row.until !== null ? { until: row.until } : {}, ...row.by_id !== null ? { by: row.by_id } : {} }
    },
    setBan: ban => void qSetBan.run(ban.userId, ban.reason, ban.bannedAt, ban.until ?? null, ban.by ?? null),
    clearBan: userId => void qClearBan.run(userId),
  }
  return { methods, pruneEvents: before => void qPrune.run(before) }
}
