// The account activity log and the bans an admin sets: their types, the memory store's share of them, and the error a banned sign-in throws.

/** What an event records: a sign-in, a change of how the account signs in, or something an admin did to it. */
export type AuthEventKind
  = | 'signin'
    | 'password.changed'
    | 'email.changed'
    | 'totp.enabled'
    | 'totp.disabled'
    | 'recovery-codes.regenerated'
    | 'passkey.added'
    | 'passkey.removed'
    | 'oauth.linked'
    | 'oauth.unlinked'
    | 'account.banned'
    | 'account.unbanned'
    | 'act-as.started'
    | 'act-as.stopped'

export interface AuthEvent {
  id: string
  userId: string
  kind: AuthEventKind
  at: number
  /** The client address, cut as `storeIp` says; left out when it is not stored. */
  ip?: string | undefined
  /** The `User-Agent` header; left out when `storeUserAgent` is off. */
  userAgent?: string | undefined
  /** The admin behind an admin action, on the account it was done to. */
  actorId?: string | undefined
  /** What the kind needs said: a ban's reason, the account an admin acted as, the provider linked or unlinked. */
  detail?: string | undefined
}

export interface ListEventsOptions {
  /** At most this many, newest first (default 100). */
  limit?: number | undefined
  /** Only events before this time (ms), to page back. */
  before?: number | undefined
  kind?: AuthEventKind | undefined
}

/** A ban an admin set: the account cannot sign in until `until`, or until it is lifted when there is none. */
export interface AuthBan {
  userId: string
  reason: string
  bannedAt: number
  until?: number | undefined
  /** The admin who set it. */
  by?: string | undefined
}

export const DEFAULT_LIST_LIMIT = 100

/** Whether the ban still holds at `now`. */
export function isBanActive(ban: AuthBan | undefined, now = Date.now()): ban is AuthBan {
  return ban !== undefined && (ban.until === undefined || ban.until > now)
}

/** A sign-in refused because an admin banned the account: the auth routes answer `403` with `signin.banned`. */
export class AuthBanned extends Error {
  readonly code = 'signin.banned'
  readonly until: number | undefined

  constructor(ban: AuthBan) {
    super('prunelle: this account is banned, so no sign-in opens a session for it')
    this.name = 'AuthBanned'
    this.until = ban.until
  }
}

export interface MemorySecurity {
  recordEvent: (event: AuthEvent) => void
  listEvents: (userId: string, options?: ListEventsOptions) => AuthEvent[]
  getBan: (userId: string) => AuthBan | undefined
  setBan: (ban: AuthBan) => void
  clearBan: (userId: string) => void
  pruneEvents: (before: number) => void
  deleteUser: (userId: string) => void
}

export function createMemorySecurity(): MemorySecurity {
  const events = new Map<string, AuthEvent[]>()
  const bans = new Map<string, AuthBan>()
  return {
    recordEvent(event) {
      const own = events.get(event.userId) ?? []
      own.push({ ...event })
      events.set(event.userId, own)
    },
    listEvents(userId, { limit = DEFAULT_LIST_LIMIT, before = Infinity, kind } = {}) {
      // Reversed first, so events of the same millisecond come newest first too.
      return (events.get(userId) ?? []).toReversed()
        .filter(event => event.at < before && (kind === undefined || event.kind === kind))
        .toSorted((a, b) => b.at - a.at)
        .slice(0, limit)
        .map(event => ({ ...event }))
    },
    getBan: userId => bans.get(userId),
    setBan: ban => void bans.set(ban.userId, { ...ban }),
    clearBan: userId => void bans.delete(userId),
    pruneEvents(before) {
      for (const [userId, own] of events) {
        const kept = own.filter(event => event.at >= before)
        if (kept.length === 0)
          events.delete(userId)
        else
          events.set(userId, kept)
      }
    },
    deleteUser(userId) {
      events.delete(userId)
      bans.delete(userId)
    },
  }
}
