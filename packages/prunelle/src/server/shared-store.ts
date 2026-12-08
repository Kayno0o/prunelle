// The store every process of one app shares, named once by `store` in prunelle.config.ts: rate limits, and messages from one process to the others.

import type { SQL } from 'bun'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { serviceKey } from '../plugins/services'

export interface SharedStore {
  readonly kind: 'sqlite' | 'postgres'
  /** The SQLite file, for a plugin that opens it itself (auth, jobs); `undefined` on Postgres. */
  readonly file: string | undefined
  readonly sql: SQL
  /** Counts a hit of `key` unless `max` hits already fall within the window; returns 0, or the whole seconds until a hit would pass. */
  hit(scope: string, key: string, max: number, windowMs: number): Promise<number>
  /** The seconds `hit` would answer, counting nothing. */
  peek(scope: string, key: string, max: number, windowMs: number): Promise<number>
  /** Hands `payload` to the subscribers of `channel` in every other process, as they read it: the caller acts on it in its own process itself. */
  publish(channel: string, payload: string): Promise<void>
  /** Returns the unsubscribe. */
  subscribe(channel: string, onMessage: (payload: string) => void): () => void
  close(): Promise<void>
}

export const SHARED_STORE = serviceKey<SharedStore>('prunelle.store')

/** How often a SQLite store looks for another process's messages, while something subscribes. */
export const SQLITE_POLL_MS = 200
// A message committed late (a slow transaction, a clock a little behind) is still read if it lands within this of the newest one read.
const LOOKBACK_MS = 2000
const MESSAGE_TTL_MS = 60_000
const SWEEP_MS = 60_000
const START_RETRY_BASE_MS = 200
const START_RETRY_MAX_MS = 30_000
const NOTIFY_CHANNEL = 'prunelle_store'
const POSTGRES_RE = /^postgres(?:ql)?:\/\//i

/** `'data/app.db'`, `'sqlite:data/app.db'` or `'postgres://...'`, a path resolved against the app root. */
export function parseStoreSpec(spec: string, root: string): { kind: 'sqlite', file: string } | { kind: 'postgres', url: string } {
  if (POSTGRES_RE.test(spec))
    return { kind: 'postgres', url: spec }
  const path = spec.replace(/^sqlite:(?:\/\/)?/i, '')
  if (path.trim() === '' || path === ':memory:')
    throw new Error(`prunelle: store is "${spec}", which no other process can open: name a SQLite file such as 'data/app.db', or a postgres:// URL.`)
  return { kind: 'sqlite', file: resolve(root, path) }
}

const SQLITE_SCHEMA = [
  'pragma journal_mode = wal',
  'pragma busy_timeout = 5000',
  'create table if not exists prunelle_rate_hits (scope text not null, key text not null, at integer not null, expires integer not null)',
  'create table if not exists prunelle_messages (id integer primary key autoincrement, channel text not null, payload text not null, origin text not null, at integer not null)',
]
const POSTGRES_SCHEMA = [
  'create table if not exists prunelle_rate_hits (scope text not null, key text not null, at bigint not null, expires bigint not null)',
  'create table if not exists prunelle_messages (id bigserial primary key, channel text not null, payload text not null, origin text not null, at bigint not null default (extract(epoch from clock_timestamp()) * 1000)::bigint)',
]
const INDEXES = [
  'create index if not exists prunelle_rate_hits_key on prunelle_rate_hits (scope, key, at)',
  'create index if not exists prunelle_rate_hits_expires on prunelle_rate_hits (expires)',
  'create index if not exists prunelle_messages_at on prunelle_messages (at)',
]

type Kind = SharedStore['kind']

// Logs a background task's failure once, and again only after it worked in between, so a store that stays down does not log every 200 ms.
function backgroundTask(what: string): (task: () => Promise<unknown>) => void {
  let failing = false
  return (task) => {
    task().then(() => {
      failing = false
    }, (error: unknown) => {
      if (!failing)
        console.error(`prunelle: the shared store could not ${what}; it tries again.`, error)
      failing = true
    })
  }
}

function callListener(channel: string, onMessage: (payload: string) => void, payload: string): void {
  try {
    onMessage(payload)
  }
  catch (error) {
    console.error(`prunelle: a listener of the shared store channel "${channel}" threw; the other listeners still got the message.`, error)
  }
}

interface MessageRow { id: number | string, channel: string, payload: string, origin: string, at: number | string }

function rateCounter(sql: SQL, kind: Kind, prepare: () => Promise<void>): Pick<SharedStore, 'hit' | 'peek'> {
  async function secondsUntilFree(scope: string, key: string, max: number, windowMs: number, now: number): Promise<number> {
    const rows: { at: number | string }[] = await sql`select at from prunelle_rate_hits where scope = ${scope} and key = ${key} and at > ${now - windowMs} order by at desc limit ${max}`
    return rows.length < max ? 0 : Math.max(1, Math.ceil((Number(rows[max - 1]!.at) + windowMs - now) / 1000))
  }

  return {
    async hit(scope, key, max, windowMs) {
      await prepare()
      const now = Date.now()
      // One statement, which SQLite's single writer runs alone; Postgres runs them side by side, so a lock on the key makes the count and the insert one step there.
      const counted = async (tx: SQL): Promise<number> => {
        const inserted = await tx`insert into prunelle_rate_hits (scope, key, at, expires) select ${scope}, ${key}, ${now}, ${now + windowMs} where (select count(*) from prunelle_rate_hits where scope = ${scope} and key = ${key} and at > ${now - windowMs}) < ${max}`
        return inserted.count
      }
      const count = kind === 'sqlite'
        ? await counted(sql)
        : await sql.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtext(${`${scope}\n${key}`}))`
          return counted(tx)
        })
      return count > 0 ? 0 : secondsUntilFree(scope, key, max, windowMs, now)
    },
    async peek(scope, key, max, windowMs) {
      await prepare()
      return secondsUntilFree(scope, key, max, windowMs, Date.now())
    },
  }
}

async function dataVersion(sql: SQL): Promise<number> {
  const [row] = await sql`pragma data_version` as [{ data_version: number }]
  return row.data_version
}

// Each process reads the rows the others insert: on a NOTIFY on Postgres, on a change of `PRAGMA data_version` on SQLite, and only while something subscribes.
function messageChannel(sql: SQL, kind: Kind, prepare: () => Promise<void>, options?: { pollMs?: number | undefined, retryBaseMs?: number | undefined }): Pick<SharedStore, 'publish' | 'subscribe'> & { stop: () => Promise<void> } {
  const pollMs = options?.pollMs ?? SQLITE_POLL_MS
  const retryBaseMs = options?.retryBaseMs ?? START_RETRY_BASE_MS
  const origin = crypto.randomUUID()
  const listeners = new Map<string, Set<(payload: string) => void>>()
  const seen = new Map<number, number>()
  let since = 0
  let reading: { stop: () => void } | undefined
  let starting: Promise<{ stop: () => void }> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryAttempt = 0
  let startFailing = false
  let draining: Promise<void> | undefined
  let again = false
  let closed = false
  const inBackground = backgroundTask('read the messages of the other processes')

  function deliver(channel: string, payload: string): void {
    for (const onMessage of [...listeners.get(channel) ?? []])
      callListener(channel, onMessage, payload)
  }

  async function readNew(): Promise<void> {
    const rows: MessageRow[] = await sql`select id, channel, payload, origin, at from prunelle_messages where at >= ${since - LOOKBACK_MS} order by id`
    for (const row of rows) {
      const id = Number(row.id)
      const at = Number(row.at)
      if (seen.has(id))
        continue
      seen.set(id, at)
      since = Math.max(since, at)
      if (row.origin !== origin)
        deliver(row.channel, row.payload)
    }
    for (const [id, at] of seen) {
      if (at < since - LOOKBACK_MS)
        seen.delete(id)
    }
  }

  // One read at a time; a signal during a read runs one more after it.
  function drain(): Promise<void> {
    if (draining !== undefined) {
      again = true
      return draining
    }
    draining = (async () => {
      do {
        again = false
        await readNew()
      } while (again && !closed)
    })().finally(() => {
      draining = undefined
    })
    return draining
  }

  async function startReading(): Promise<{ stop: () => void }> {
    await prepare()
    // Read before the newest message, so a commit landing in between still changes the version the poll compares.
    let version = kind === 'sqlite' ? await dataVersion(sql) : 0
    // The messages of the lookback window were published before this subscriber, so they count as read.
    const recent: Pick<MessageRow, 'id' | 'at'>[] = await sql`select id, at from prunelle_messages where at >= (select coalesce(max(at), 0) from prunelle_messages) - ${LOOKBACK_MS}`
    seen.clear()
    since = 0
    for (const row of recent) {
      seen.set(Number(row.id), Number(row.at))
      since = Math.max(since, Number(row.at))
    }
    if (kind === 'postgres') {
      const registration = await sql.listen(NOTIFY_CHANNEL, () => inBackground(drain))
      // A message committed between the read above and the LISTEN sent no NOTIFY this process heard.
      inBackground(drain)
      return { stop: () => inBackground(async () => registration.unlisten()) }
    }
    const timer = setInterval(() => inBackground(async () => {
      const current = await dataVersion(sql)
      if (current === version)
        return
      await drain()
      version = current
    }), pollMs)
    timer.unref()
    return { stop: () => clearInterval(timer) }
  }

  function clearRetry(): void {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    retryAttempt = 0
  }

  function ensureReading(): void {
    if (reading !== undefined || starting !== undefined || retryTimer !== undefined || closed || listeners.size === 0)
      return
    starting = startReading()
    void starting.then((handle) => {
      starting = undefined
      retryAttempt = 0
      startFailing = false
      if (listeners.size === 0 || closed)
        handle.stop()
      else
        reading = handle
    }, (error: unknown) => {
      starting = undefined
      if (!startFailing)
        console.error('prunelle: the shared store could not start reading messages from other processes; it tries again.', error)
      startFailing = true
      if (closed || listeners.size === 0)
        return
      const delay = Math.min(START_RETRY_MAX_MS, retryBaseMs * 2 ** Math.min(retryAttempt++, 8))
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        ensureReading()
      }, delay)
      retryTimer.unref()
    })
  }

  return {
    async publish(channel, payload) {
      await prepare()
      if (kind === 'sqlite') {
        await sql`insert into prunelle_messages (channel, payload, origin, at) values (${channel}, ${payload}, ${origin}, ${Date.now()})`
        return
      }
      await sql`insert into prunelle_messages (channel, payload, origin) values (${channel}, ${payload}, ${origin})`
      await sql.notify(NOTIFY_CHANNEL, '')
    },
    subscribe(channel, onMessage) {
      let set = listeners.get(channel)
      if (set === undefined)
        listeners.set(channel, set = new Set())
      set.add(onMessage)
      ensureReading()
      return () => {
        set.delete(onMessage)
        if (set.size === 0)
          listeners.delete(channel)
        if (listeners.size === 0) {
          clearRetry()
          reading?.stop()
          reading = undefined
        }
      }
    },
    async stop() {
      closed = true
      clearRetry()
      reading?.stop()
      reading = undefined
      listeners.clear()
      await starting?.then(handle => handle.stop(), () => undefined)
    },
  }
}

export function openSharedStore(spec: string, root: string, options?: { pollMs?: number | undefined, retryBaseMs?: number | undefined }): SharedStore {
  const parsed = parseStoreSpec(spec, root)
  if (parsed.kind === 'sqlite')
    mkdirSync(dirname(parsed.file), { recursive: true })
  // Through `Bun.SQL`, not an import of it: an import loads Bun's SQL client in every server, a store or not (0.8 MiB).
  const sql = parsed.kind === 'sqlite' ? new Bun.SQL({ adapter: 'sqlite', filename: parsed.file }) : new Bun.SQL(parsed.url)
  let ready: Promise<void> | undefined
  let sweeper: ReturnType<typeof setInterval> | undefined

  // Two processes creating the tables at once on Postgres can race on its catalog: the loser finds them made on its second try.
  async function createSchema(): Promise<void> {
    for (const statement of [...parsed.kind === 'sqlite' ? SQLITE_SCHEMA : POSTGRES_SCHEMA, ...INDEXES])
      await sql.unsafe(statement).catch(async () => sql.unsafe(statement))
    const sweep = backgroundTask('delete its expired rate hits and messages')
    sweeper = setInterval(() => sweep(async () => {
      const now = Date.now()
      await sql`delete from prunelle_rate_hits where expires < ${now}`
      await sql`delete from prunelle_messages where at < ${now - MESSAGE_TTL_MS}`
    }), SWEEP_MS)
    sweeper.unref()
  }

  // A failed creation (Postgres not up yet at boot) is forgotten, so the next call tries again.
  const prepare = (): Promise<void> => ready ??= createSchema().catch((err: unknown) => {
    ready = undefined
    throw err
  })
  const messages = messageChannel(sql, parsed.kind, prepare, options)
  return {
    kind: parsed.kind,
    file: parsed.kind === 'sqlite' ? parsed.file : undefined,
    sql,
    ...rateCounter(sql, parsed.kind, prepare),
    publish: messages.publish,
    subscribe: messages.subscribe,
    async close() {
      clearInterval(sweeper)
      await messages.stop()
      await sql.close()
    },
  }
}
