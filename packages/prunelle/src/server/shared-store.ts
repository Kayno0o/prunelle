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
  /** Counts `cost` hits (default 1) of `key` together unless they would pass `max` within the window; returns 0, or the whole seconds until they would pass. */
  hit(scope: string, key: string, max: number, windowMs: number, cost?: number): Promise<number>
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
const MESSAGE_TTL_MS = 60_000
const SWEEP_MS = 60_000
const START_RETRY_BASE_MS = 200
const START_RETRY_MAX_MS = 30_000
const NOTIFY_CHANNEL = 'prunelle_store'
export const POSTGRES_RE = /^postgres(?:ql)?:\/\//i

export interface SharedStoreOptions {
  pollMs?: number | undefined
  retryBaseMs?: number | undefined
  sweepMs?: number | undefined
  sql?: SQL | undefined
}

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

interface MessageRow { id: number | string, channel: string, payload: string, origin: string }

function rateCounter(sql: SQL, kind: Kind, prepare: () => Promise<void>): Pick<SharedStore, 'hit' | 'peek'> {
  // `slots` is how many hits may stay in the window for the request to fit: `max` for one hit, `max - cost + 1` for a batch.
  async function secondsUntilFree(scope: string, key: string, slots: number, windowMs: number, now: number): Promise<number> {
    const rows: { at: number | string }[] = await sql`select at from prunelle_rate_hits where scope = ${scope} and key = ${key} and at > ${now - windowMs} order by at desc limit ${slots}`
    return rows.length < slots ? 0 : Math.max(1, Math.ceil((Number(rows[slots - 1]!.at) + windowMs - now) / 1000))
  }

  return {
    async hit(scope, key, max, windowMs, cost = 1) {
      if (cost > max)
        return Math.ceil(windowMs / 1000)
      await prepare()
      const now = Date.now()
      // One statement, which SQLite's single writer runs alone; Postgres runs them side by side, so a lock on the key makes the count and the insert one step there.
      const counted = async (tx: SQL): Promise<number> => {
        const inserted = await tx`insert into prunelle_rate_hits (scope, key, at, expires) with recursive n(i) as (select 1 union all select i + 1 from n where i < ${cost}) select ${scope}, ${key}, ${now}, ${now + windowMs} from n where (select count(*) from prunelle_rate_hits where scope = ${scope} and key = ${key} and at > ${now - windowMs}) + ${cost} <= ${max}`
        return inserted.count
      }
      const count = kind === 'sqlite'
        ? await counted(sql)
        : await sql.begin(async (tx) => {
          await tx`select pg_advisory_xact_lock(hashtextextended(${`${scope}\n${key}`}, 0))`
          return counted(tx)
        })
      return count > 0 ? 0 : secondsUntilFree(scope, key, max - cost + 1, windowMs, now)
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

// The newest message stamped before `sinceMs` on this process's clock. Postgres stamps with its own clock, so the offset of the two is read first.
// The local clock is read after the answer, so the delay of the query can only make the offset too low: a message stamped a few ms before the subscribe may arrive, and none stamped after it is dropped.
// Unlike `max(id)`, this trusts the clock: a message stamped in the very millisecond of the subscribe arrives, and a clock stepped back replays what the TTL still keeps.
async function newestBefore(sql: SQL, kind: Kind, sinceMs: number): Promise<number | string> {
  let threshold = sinceMs
  if (kind === 'postgres') {
    const [clock] = await sql`select (extract(epoch from clock_timestamp()) * 1000)::bigint as now` as [{ now: number | string }]
    // Both clocks are floored to the millisecond, so the offset may read 1 ms high.
    threshold += Number(clock.now) - Date.now() - 1
  }
  const [row] = await sql`select coalesce(max(id), 0) as id from prunelle_messages where at < ${threshold}` as [{ id: number | string }]
  return row.id
}

interface BackoffRetry {
  readonly pending: boolean
  schedule(): void
  reset(): void
  clear(): void
}

function createBackoffRetry(baseMs: number, run: () => void): BackoffRetry {
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  return {
    get pending() { return timer !== undefined },
    schedule() {
      if (timer !== undefined)
        return
      const delay = Math.min(START_RETRY_MAX_MS, baseMs * 2 ** Math.min(attempt++, 8))
      timer = setTimeout(() => {
        timer = undefined
        run()
      }, delay)
      timer.unref()
    },
    reset() {
      attempt = 0
    },
    clear() {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      attempt = 0
    },
  }
}

interface ReaderHandle {
  stop: () => Promise<void> | void
}

async function connectPostgresReader(sql: SQL, onTrigger: () => void, isClosed: () => boolean): Promise<ReaderHandle> {
  let listened = false
  const onListen = (): void => {
    listened = true
    onTrigger()
  }
  const registration = await sql.listen(NOTIFY_CHANNEL, onTrigger, onListen)
  // Fallback when a mocked `sql.listen` does not invoke `onlisten`: still catch up once after LISTEN.
  if (!listened)
    onTrigger()
  return {
    stop: async () => {
      try {
        await registration.unlisten()
      }
      catch (error) {
        if (!isClosed())
          console.error('prunelle: the shared store could not stop listening for messages from other processes.', error)
      }
    },
  }
}

function connectSqliteReader(
  sql: SQL,
  initialVersion: number,
  pollMs: number,
  onChange: () => Promise<void>,
  inBackground: (task: () => Promise<unknown>) => void,
): ReaderHandle {
  let version = initialVersion
  const timer = setInterval(() => inBackground(async () => {
    const current = await dataVersion(sql)
    if (current === version)
      return
    await onChange()
    version = current
  }), pollMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}

async function publishMessage(sql: SQL, kind: Kind, origin: string, channel: string, payload: string): Promise<void> {
  if (kind === 'sqlite') {
    await sql`insert into prunelle_messages (channel, payload, origin, at) values (${channel}, ${payload}, ${origin}, ${Date.now()})`
    return
  }
  await sql`insert into prunelle_messages (channel, payload, origin) values (${channel}, ${payload}, ${origin})`
  await sql.notify(NOTIFY_CHANNEL, '')
}

// Each process reads the rows the others insert: on a NOTIFY on Postgres, on a change of `PRAGMA data_version` on SQLite, and only while something subscribes.
function messageChannel(sql: SQL, kind: Kind, prepare: () => Promise<void>, options?: SharedStoreOptions): Pick<SharedStore, 'publish' | 'subscribe'> & { stop: () => Promise<void> } {
  const pollMs = options?.pollMs ?? SQLITE_POLL_MS
  const retryBaseMs = options?.retryBaseMs ?? START_RETRY_BASE_MS
  const origin = crypto.randomUUID()
  const listeners = new Map<string, Set<(payload: string) => void>>()
  let lastId: number | undefined
  let subscribedAt: number | undefined
  let session = 0
  let reading: ReaderHandle | undefined
  let starting: Promise<ReaderHandle> | undefined
  let drainFailing = false
  let startFailing = false
  let draining: Promise<void> | undefined
  let again = false
  let closed = false
  const inBackground = backgroundTask('read the messages of the other processes')
  const startRetry = createBackoffRetry(retryBaseMs, () => ensureReading())
  const drainRetry = createBackoffRetry(retryBaseMs, () => triggerPostgresDrain(session))

  function deliver(channel: string, payload: string): void {
    for (const onMessage of [...listeners.get(channel) ?? []])
      callListener(channel, onMessage, payload)
  }

  async function readNew(mySession: number): Promise<void> {
    if (closed || mySession !== session || lastId === undefined)
      return
    const rows: MessageRow[] = await sql`select id, channel, payload, origin from prunelle_messages where id > ${lastId} order by id`
    if (closed || mySession !== session)
      return
    for (const row of rows) {
      if (closed || mySession !== session)
        return
      const id = Number(row.id)
      if (id <= lastId)
        continue
      lastId = id
      if (row.origin !== origin)
        deliver(row.channel, row.payload)
    }
  }

  // One read at a time; a signal during a read runs one more after it.
  function drain(mySession: number): Promise<void> {
    if (draining !== undefined) {
      again = true
      return draining
    }
    draining = (async () => {
      do {
        again = false
        await readNew(mySession)
      } while (again && !closed && mySession === session)
    })().finally(() => {
      draining = undefined
    })
    return draining
  }

  // Postgres has no polling loop, so a transient read failure on NOTIFY or LISTEN reconnect retries with bounded backoff.
  function triggerPostgresDrain(mySession: number): void {
    if (closed || mySession !== session || listeners.size === 0)
      return
    drainRetry.clear()
    void drain(mySession).then(() => {
      drainFailing = false
      drainRetry.reset()
    }, (error: unknown) => {
      if (!drainFailing && !closed)
        console.error('prunelle: the shared store could not read the messages of the other processes; it tries again.', error)
      drainFailing = true
      if (!closed && mySession === session && listeners.size > 0)
        drainRetry.schedule()
    })
  }

  async function startReading(mySession: number): Promise<ReaderHandle> {
    await prepare()
    // Read before the newest message, so a commit landing in between still changes the version the poll compares.
    const version = kind === 'sqlite' ? await dataVersion(sql) : 0
    // Initialize the cursor once per subscription session so retries/reconnects catch up everything published since start.
    // The cursor sits before the first message stamped at or after the call to `subscribe`, which starts reading in the background: a message published in between is new to that subscriber.
    if (lastId === undefined) {
      const newest = await newestBefore(sql, kind, subscribedAt ?? Date.now())
      if (mySession !== session || closed)
        return { stop: () => undefined }
      lastId = Number(newest)
    }
    if (kind === 'postgres')
      return connectPostgresReader(sql, () => triggerPostgresDrain(mySession), () => closed)
    return connectSqliteReader(sql, version, pollMs, () => drain(mySession), inBackground)
  }

  function ensureReading(): void {
    if (reading !== undefined || starting !== undefined || startRetry.pending || closed || listeners.size === 0)
      return
    const mySession = session
    starting = startReading(mySession)
    void starting.then((handle) => {
      starting = undefined
      startRetry.reset()
      startFailing = false
      if (mySession !== session || listeners.size === 0 || closed) {
        void handle.stop()
        if (!closed && listeners.size > 0)
          ensureReading()
      }
      else {
        reading = handle
      }
    }, (error: unknown) => {
      starting = undefined
      if (!startFailing && !closed)
        console.error('prunelle: the shared store could not start reading messages from other processes; it tries again.', error)
      startFailing = true
      if (closed || listeners.size === 0)
        return
      if (mySession !== session)
        ensureReading()
      else
        startRetry.schedule()
    })
  }

  function resetSession(): ReaderHandle | undefined {
    session++
    lastId = undefined
    subscribedAt = undefined
    startRetry.clear()
    drainRetry.clear()
    const active = reading
    reading = undefined
    return active
  }

  return {
    async publish(channel, payload) {
      await prepare()
      await publishMessage(sql, kind, origin, channel, payload)
    },
    subscribe(channel, onMessage) {
      subscribedAt ??= Date.now()
      const set = listeners.get(channel) ?? new Set<(payload: string) => void>()
      listeners.set(channel, set.add(onMessage))
      ensureReading()
      return () => {
        set.delete(onMessage)
        if (set.size === 0)
          listeners.delete(channel)
        if (listeners.size === 0)
          void resetSession()?.stop()
      }
    },
    async stop() {
      closed = true
      const active = resetSession()
      listeners.clear()
      await active?.stop()
      await starting?.then(handle => handle.stop(), () => undefined)
    },
  }
}

export function openSharedStore(spec: string, root: string, options?: SharedStoreOptions): SharedStore {
  const parsed = parseStoreSpec(spec, root)
  if (parsed.kind === 'sqlite' && options?.sql === undefined)
    mkdirSync(dirname(parsed.file), { recursive: true })
  // Through `Bun.SQL`, not an import of it: an import loads Bun's SQL client in every server, a store or not (0.8 MiB).
  const sql = options?.sql ?? (parsed.kind === 'sqlite' ? new Bun.SQL({ adapter: 'sqlite', filename: parsed.file }) : new Bun.SQL(parsed.url))
  const sweepMs = options?.sweepMs ?? SWEEP_MS
  let ready: Promise<void> | undefined
  let sweeper: ReturnType<typeof setInterval> | undefined
  let closed = false

  // Two processes creating the tables at once on Postgres can race on its catalog: the loser finds them made on its second try.
  async function createSchema(): Promise<void> {
    for (const statement of [...parsed.kind === 'sqlite' ? SQLITE_SCHEMA : POSTGRES_SCHEMA, ...INDEXES])
      await sql.unsafe(statement).catch(async () => sql.unsafe(statement))
    if (closed)
      return
    const sweep = backgroundTask('delete its expired rate hits and messages')
    sweeper = setInterval(() => sweep(async () => {
      const now = Date.now()
      await sql`delete from prunelle_rate_hits where expires < ${now}`
      if (parsed.kind === 'postgres')
        await sql`delete from prunelle_messages where at < (extract(epoch from clock_timestamp()) * 1000)::bigint - ${MESSAGE_TTL_MS}`
      else
        await sql`delete from prunelle_messages where at < ${now - MESSAGE_TTL_MS}`
    }), sweepMs)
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
      closed = true
      clearInterval(sweeper)
      await messages.stop()
      await sql.close()
    },
  }
}
