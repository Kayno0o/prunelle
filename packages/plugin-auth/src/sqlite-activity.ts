// When each account was last active, for `inactivity`: a session opened or renewed records it, and clears the deletion warning.

import type { Database } from 'bun:sqlite'
import type { InactiveUser } from './store'

export interface SqliteActivity {
  signedIn: (userId: string, at: number) => void
  renewed: (sessionId: string, at: number) => void
  deleteUser: (userId: string) => void
  listInactiveUsers: (before: number) => InactiveUser[]
  markInactivityWarned: (userId: string, at: number | undefined, expected?: number) => boolean
}

interface InactiveRow { id: string, email: string, last_active: number, warned_at: number | null }

const UPSERT = 'ON CONFLICT(user_id) DO UPDATE SET active_at = max(active_at, excluded.active_at), warned_at = NULL'

export function sqliteActivity(db: Database): SqliteActivity {
  db.run(`CREATE TABLE IF NOT EXISTS prunelle_auth_activity (
    user_id TEXT PRIMARY KEY REFERENCES prunelle_auth_users(id) ON DELETE CASCADE,
    active_at INTEGER NOT NULL,
    warned_at INTEGER
  )`)
  const qSignedIn = db.query<null, [string, number]>(`INSERT INTO prunelle_auth_activity (user_id, active_at) VALUES (?, ?) ${UPSERT}`)
  const qRenewed = db.query<null, [number, string]>(`INSERT INTO prunelle_auth_activity (user_id, active_at) SELECT user_id, ? FROM prunelle_auth_sessions WHERE id = ? AND impersonator_id IS NULL ${UPSERT}`)
  const qDelete = db.query<null, [string]>('DELETE FROM prunelle_auth_activity WHERE user_id = ?')
  // An account signed in to before this table existed has no row, and counts its latest session.
  const qInactive = db.query<InactiveRow, [number]>(`SELECT u.id, u.email, a.warned_at,
      max(u.created_at, coalesce(a.active_at, 0), coalesce((SELECT max(s.created_at) FROM prunelle_auth_sessions s WHERE s.user_id = u.id AND s.impersonator_id IS NULL), 0)) AS last_active
    FROM prunelle_auth_users u LEFT JOIN prunelle_auth_activity a ON a.user_id = u.id
    WHERE last_active <= ? ORDER BY last_active`)
  const qWarned = db.query<null, [number | null, string]>(`INSERT INTO prunelle_auth_activity (user_id, active_at, warned_at) SELECT id, created_at, ?1 FROM prunelle_auth_users WHERE id = ?2
    ON CONFLICT(user_id) DO UPDATE SET warned_at = ?1 WHERE warned_at IS NULL`)
  const qWarnedFrom = db.query<null, [number | null, string, number]>('UPDATE prunelle_auth_activity SET warned_at = ?1 WHERE user_id = ?2 AND warned_at = ?3')
  return {
    signedIn: (userId, at) => void qSignedIn.run(userId, at),
    renewed: (sessionId, at) => void qRenewed.run(at, sessionId),
    deleteUser: userId => void qDelete.run(userId),
    listInactiveUsers: before => qInactive.all(before).map(row => ({
      id: row.id,
      email: row.email,
      activeAt: row.last_active,
      ...row.warned_at !== null ? { warnedAt: row.warned_at } : {},
    })),
    markInactivityWarned: (userId, at, expected) => (expected === undefined ? qWarned.run(at ?? null, userId) : qWarnedFrom.run(at ?? null, userId, expected)).changes > 0,
  }
}
