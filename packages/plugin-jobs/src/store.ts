// Durable bun:sqlite store for @prunellejs/jobs (WAL, busy_timeout, BEGIN IMMEDIATE leases, dedup keys, schedule ticks).

import type { EnqueueResult, JobListFilter, JobRecord, JobStats, JobStatus } from './types'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'

interface JobRow {
  id: string
  queue: string
  payload: string
  dedup_key: string | null
  dedup_window_ms: number
  status: JobStatus
  attempts: number
  max_attempts: number
  run_at: number
  lease_owner: string | null
  lease_expires_at: number | null
  last_error: string | null
  created_at: number
  updated_at: number
  completed_at: number | null
}

interface ExistingDedupRow {
  id: string
  run_at: number
}

interface StatusCountRow {
  status: JobStatus
  count: number
}

export interface ClaimedJob {
  readonly id: string
  readonly queue: string
  readonly payload: string
  readonly key?: string | undefined
  readonly attempts: number
  readonly maxAttempts: number
  readonly runAt: number
}

export interface ClaimNextParams {
  readonly queues: readonly string[]
  readonly workerId: string
  readonly now: number
  readonly leaseMs: number
  readonly includeDelayed: boolean
  readonly resolveMaxAttempts: (queue: string, currentMax: number) => number
}

export interface EnqueueParams {
  readonly id: string
  readonly queue: string
  readonly payload: string
  readonly key: string | undefined
  readonly maxAttempts: number
  readonly runAt: number
  readonly now: number
  /** How long after finishing a job still holds `key`, in ms. */
  readonly dedupWindowMs: number
}

export interface PurgeParams {
  readonly now: number
  readonly completedMs: number
  readonly failedMs: number
  readonly scheduleRunsMs: number
}

/** What the job runner asks of a store; the SQLite one answers at once, the Postgres one with promises. */
export interface JobsStore {
  isClosed(): boolean
  ping(): boolean | Promise<boolean>
  enqueue(params: EnqueueParams): EnqueueResult | Promise<EnqueueResult>
  /** Takes the next due job for `workerId`, so that of all the processes sharing the store only one runs it. */
  claimNext(params: ClaimNextParams): ClaimedJob | undefined | Promise<ClaimedJob | undefined>
  completeJob(id: string, workerId: string, now: number): void | Promise<void>
  rescheduleJob(id: string, workerId: string, nextRunAt: number, errorMessage: string, now: number): void | Promise<void>
  failJob(id: string, workerId: string, errorMessage: string, now: number): void | Promise<void>
  renewOwnerLeases(workerId: string, leaseExpiresAt: number, now: number): number | Promise<number>
  releaseOwnerJobs(workerId: string, now: number): number | Promise<number>
  claimScheduleTick(scheduleName: string, tickMs: number, workerId: string, now: number): boolean | Promise<boolean>
  finishScheduleTick(scheduleName: string, tickMs: number, status: 'completed' | 'failed', errorMessage: string | undefined, now: number): void | Promise<void>
  getJob<T = unknown>(id: string): JobRecord<T> | undefined | Promise<JobRecord<T> | undefined>
  listJobs<T = unknown>(filter?: JobListFilter): JobRecord<T>[] | Promise<JobRecord<T>[]>
  stats(): JobStats | Promise<JobStats>
  purge(params: PurgeParams): number | Promise<number>
  close(): void | Promise<void>
}

/** `createSqliteJobsStore`'s store: every method answers at once. */
export interface SqliteJobsStore extends JobsStore {
  readonly db: Database
  ping(): boolean
  enqueue(params: EnqueueParams): EnqueueResult
  claimNext(params: ClaimNextParams): ClaimedJob | undefined
  completeJob(id: string, workerId: string, now: number): void
  rescheduleJob(id: string, workerId: string, nextRunAt: number, errorMessage: string, now: number): void
  failJob(id: string, workerId: string, errorMessage: string, now: number): void
  renewOwnerLeases(workerId: string, leaseExpiresAt: number, now: number): number
  releaseOwnerJobs(workerId: string, now: number): number
  claimScheduleTick(scheduleName: string, tickMs: number, workerId: string, now: number): boolean
  finishScheduleTick(scheduleName: string, tickMs: number, status: 'completed' | 'failed', errorMessage: string | undefined, now: number): void
  getJob<T = unknown>(id: string): JobRecord<T> | undefined
  listJobs<T = unknown>(filter?: JobListFilter): JobRecord<T>[]
  stats(): JobStats
  purge(params: PurgeParams): number
  close(): void
}

// An empty string encodes a top-level `undefined` payload; valid JSON is always non-empty, so `undefined` round-trips cleanly without colliding with `null`.
export function serializePayload(data: unknown): string {
  if (data === undefined)
    return ''
  const serialized = JSON.stringify(data)
  if (serialized === undefined)
    throw new TypeError('@prunellejs/jobs: job payload must be JSON-serializable.')
  return serialized
}

export function parsePayload<T = unknown>(payload: string): T {
  return (payload === '' ? undefined : JSON.parse(payload)) as T
}

export function isInMemoryDb(dbOrPath: string | Database | undefined): boolean {
  if (dbOrPath === undefined)
    return true
  if (typeof dbOrPath === 'string') {
    const trimmed = dbOrPath.trim()
    return trimmed === '' || trimmed === ':memory:' || /(?:^|[?&])mode=memory(?:&|$)/i.test(trimmed)
  }
  return dbOrPath.filename === '' || dbOrPath.filename === ':memory:'
}

function createSchema(db: Database): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS prunelle_jobs (
      id TEXT PRIMARY KEY,
      queue TEXT NOT NULL,
      payload TEXT NOT NULL,
      dedup_key TEXT,
      dedup_window_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      run_at INTEGER NOT NULL,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_prunelle_jobs_dedup
      ON prunelle_jobs(queue, dedup_key)
      WHERE dedup_key IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_prunelle_jobs_due
      ON prunelle_jobs(status, run_at, created_at);

    CREATE INDEX IF NOT EXISTS idx_prunelle_jobs_lease
      ON prunelle_jobs(status, lease_expires_at);

    CREATE INDEX IF NOT EXISTS idx_prunelle_jobs_purge_completed
      ON prunelle_jobs(completed_at) WHERE status = 'completed';

    CREATE INDEX IF NOT EXISTS idx_prunelle_jobs_purge_failed
      ON prunelle_jobs(updated_at) WHERE status = 'failed';

    CREATE TABLE IF NOT EXISTS prunelle_job_schedule_runs (
      schedule_name TEXT NOT NULL,
      tick_ms INTEGER NOT NULL,
      worker_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      last_error TEXT,
      PRIMARY KEY (schedule_name, tick_ms)
    );

    CREATE INDEX IF NOT EXISTS idx_prunelle_job_schedule_runs_started
      ON prunelle_job_schedule_runs(started_at);
  `)
  // Upgrade tables created before `dedup_window_ms` existed without taking a write lock on already-migrated databases.
  const hasDedupWindow = db.query<{ name: string }, []>('PRAGMA table_info(prunelle_jobs)').all().some(col => col.name === 'dedup_window_ms')
  if (!hasDedupWindow) {
    db.transaction(() => {
      if (!db.query<{ name: string }, []>('PRAGMA table_info(prunelle_jobs)').all().some(col => col.name === 'dedup_window_ms'))
        db.exec('ALTER TABLE prunelle_jobs ADD COLUMN dedup_window_ms INTEGER NOT NULL DEFAULT 0')
    }).immediate()
  }
}

function rowToRecord<T>(row: JobRow): JobRecord<T> {
  return {
    id: row.id,
    queue: row.queue,
    data: parsePayload<T>(row.payload),
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    runAt: row.run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    ...(row.dedup_key !== null ? { key: row.dedup_key } : {}),
  }
}

function prepareQueries(db: Database) {
  return {
    insert: db.query<null, [string, string, string, string | null, number, number, number, number, number]>(
      `INSERT OR IGNORE INTO prunelle_jobs
        (id, queue, payload, dedup_key, dedup_window_ms, status, attempts, max_attempts, run_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
    ),
    findDedup: db.query<ExistingDedupRow, [string, string]>(
      'SELECT id, run_at FROM prunelle_jobs WHERE queue = ? AND dedup_key = ?',
    ),
    expireExhausted: db.query<null, [number, number]>(
      `UPDATE prunelle_jobs
       SET status = 'failed',
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error = COALESCE(last_error, 'Job lease expired after max attempts'),
           updated_at = ?
       WHERE status = 'running'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at <= ?
         AND attempts >= max_attempts`,
    ),
    claimUpdate: db.query<null, [number, string, number, number, string]>(
      `UPDATE prunelle_jobs
       SET status = 'running',
           attempts = attempts + 1,
           max_attempts = ?,
           lease_owner = ?,
           lease_expires_at = ?,
           updated_at = ?
       WHERE id = ?`,
    ),
    releaseDedup: db.query<null, [string, string, number, number]>(
      `UPDATE prunelle_jobs SET dedup_key = NULL
       WHERE queue = ? AND dedup_key = ?
         AND status IN ('completed', 'failed')
         AND COALESCE(completed_at, updated_at) <= ? - MAX(dedup_window_ms, ?)`,
    ),
    purgeCompleted: db.query<null, [number]>(
      "DELETE FROM prunelle_jobs WHERE status = 'completed' AND completed_at <= ?",
    ),
    purgeFailed: db.query<null, [number]>(
      "DELETE FROM prunelle_jobs WHERE status = 'failed' AND updated_at <= ?",
    ),
    purgeScheduleRuns: db.query<null, [number]>(
      'DELETE FROM prunelle_job_schedule_runs WHERE started_at <= ?',
    ),
    complete: db.query<null, [number, number, string, string]>(
      `UPDATE prunelle_jobs
       SET status = 'completed',
           payload = 'null',
           lease_owner = NULL,
           lease_expires_at = NULL,
           completed_at = ?,
           updated_at = ?
       WHERE id = ? AND lease_owner = ?`,
    ),
    reschedule: db.query<null, [number, string, number, string, string]>(
      `UPDATE prunelle_jobs
       SET status = 'pending',
           run_at = ?,
           last_error = ?,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE id = ? AND lease_owner = ?`,
    ),
    fail: db.query<null, [string, number, string, string]>(
      `UPDATE prunelle_jobs
       SET status = 'failed',
           last_error = ?,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE id = ? AND lease_owner = ?`,
    ),
    renewOwnerLeases: db.query<null, [number, number, string]>(
      `UPDATE prunelle_jobs
       SET lease_expires_at = ?,
           updated_at = ?
       WHERE status = 'running' AND lease_owner = ?`,
    ),
    releaseOwner: db.query<null, [number, string]>(
      `UPDATE prunelle_jobs
       SET status = 'pending',
           attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE status = 'running' AND lease_owner = ?`,
    ),
    claimSchedule: db.query<null, [string, number, string, number]>(
      `INSERT OR IGNORE INTO prunelle_job_schedule_runs
        (schedule_name, tick_ms, worker_id, status, started_at)
       VALUES (?, ?, ?, 'running', ?)`,
    ),
    finishSchedule: db.query<null, [string, number, string | null, string, number]>(
      `UPDATE prunelle_job_schedule_runs
       SET status = ?, finished_at = ?, last_error = ?
       WHERE schedule_name = ? AND tick_ms = ?`,
    ),
    getById: db.query<JobRow, [string]>('SELECT * FROM prunelle_jobs WHERE id = ?'),
    stats: db.query<StatusCountRow, []>('SELECT status, COUNT(*) AS count FROM prunelle_jobs GROUP BY status'),
    ping: db.query<{ ok: number }, []>('SELECT 1 AS ok'),
  }
}

function buildClaimQuery(queues: readonly string[], now: number, includeDelayed: boolean): { sql: string, params: Array<string | number> } {
  const placeholders = queues.map(() => '?').join(', ')
  if (includeDelayed) {
    return {
      sql: `SELECT * FROM prunelle_jobs
            WHERE queue IN (${placeholders})
              AND (
                status = 'pending'
                OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND attempts < max_attempts)
              )
            ORDER BY run_at ASC, created_at ASC
            LIMIT 1`,
      params: [...queues, now],
    }
  }
  return {
    sql: `SELECT * FROM prunelle_jobs
          WHERE queue IN (${placeholders})
            AND (
              (status = 'pending' AND run_at <= ?)
              OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND attempts < max_attempts)
            )
          ORDER BY run_at ASC, created_at ASC
          LIMIT 1`,
    params: [...queues, now, now],
  }
}

// A plain read, so an idle worker polling every few hundred ms never queues for SQLite's write lock.
function hasClaimable(db: Database, params: ClaimNextParams): boolean {
  const placeholders = params.queues.map(() => '?').join(', ')
  const pending = params.includeDelayed ? "status = 'pending'" : "(status = 'pending' AND run_at <= ?)"
  const sql = `SELECT 1 AS ok FROM prunelle_jobs
               WHERE queue IN (${placeholders})
                 AND (${pending} OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?))
               LIMIT 1`
  const values = params.includeDelayed ? [...params.queues, params.now] : [...params.queues, params.now, params.now]
  return db.query<{ ok: number }, Array<string | number>>(sql).get(...values) !== null
}

function listJobsFromDb<T>(db: Database, filter?: JobListFilter): JobRecord<T>[] {
  const clauses: string[] = []
  const values: Array<string | number> = []
  if (filter?.queue !== undefined) {
    clauses.push('queue = ?')
    values.push(filter.queue)
  }
  if (filter?.status !== undefined) {
    clauses.push('status = ?')
    values.push(filter.status)
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  values.push(filter?.limit ?? 100)
  const rows = db.query<JobRow, Array<string | number>>(
    `SELECT * FROM prunelle_jobs ${where} ORDER BY created_at ASC LIMIT ?`,
  ).all(...values)
  return rows.map(row => rowToRecord<T>(row))
}

// SQLite gives the -wal and -shm files the mode of the main file: job payloads and keys stay readable by the server's user alone.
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

export function createSqliteJobsStore(dbOrPath: string | Database = ':memory:'): SqliteJobsStore {
  const ownsDb = typeof dbOrPath === 'string'
  if (ownsDb && !isInMemoryDb(dbOrPath) && !dbOrPath.startsWith('file:'))
    ensurePrivateDbFile(dbOrPath)
  const db = ownsDb ? new Database(dbOrPath, { create: true }) : dbOrPath
  let closed = false

  createSchema(db)
  const q = prepareQueries(db)

  const enqueueTx = db.transaction((params: EnqueueParams): EnqueueResult => {
    if (params.key !== undefined)
      q.releaseDedup.run(params.queue, params.key, params.now, params.dedupWindowMs)
    const res = q.insert.run(
      params.id,
      params.queue,
      params.payload,
      params.key ?? null,
      params.dedupWindowMs,
      params.maxAttempts,
      params.runAt,
      params.now,
      params.now,
    )
    if (res.changes === 1)
      return { id: params.id, queue: params.queue, runAt: params.runAt, deduplicated: false }
    if (params.key !== undefined) {
      const existing = q.findDedup.get(params.queue, params.key)
      if (existing)
        return { id: existing.id, queue: params.queue, runAt: existing.run_at, deduplicated: true }
    }
    // Only a clashing id gets here, and ids are fresh UUIDs: no result is made up.
    throw new Error(`prunelle: @prunellejs/jobs could not enqueue a job on queue "${params.queue}": its id ${params.id} is already taken.`)
  })

  const claimNextTx = db.transaction((params: ClaimNextParams): ClaimedJob | undefined => {
    q.expireExhausted.run(params.now, params.now)
    const { sql, params: bindParams } = buildClaimQuery(params.queues, params.now, params.includeDelayed)
    const row = db.query<JobRow, Array<string | number>>(sql).get(...bindParams)
    if (!row)
      return undefined

    const maxAttempts = params.resolveMaxAttempts(row.queue, row.max_attempts)
    q.claimUpdate.run(maxAttempts, params.workerId, params.now + params.leaseMs, params.now, row.id)
    return {
      id: row.id,
      queue: row.queue,
      payload: row.payload,
      ...(row.dedup_key !== null ? { key: row.dedup_key } : {}),
      attempts: row.attempts + 1,
      maxAttempts,
      runAt: row.run_at,
    }
  })

  const claimScheduleTx = db.transaction((name: string, tickMs: number, workerId: string, now: number): boolean => {
    return q.claimSchedule.run(name, tickMs, workerId, now).changes === 1
  })

  const purgeTx = db.transaction((params: PurgeParams): number => {
    let removed = 0
    if (Number.isFinite(params.completedMs))
      removed += q.purgeCompleted.run(params.now - params.completedMs).changes
    if (Number.isFinite(params.failedMs))
      removed += q.purgeFailed.run(params.now - params.failedMs).changes
    if (Number.isFinite(params.scheduleRunsMs))
      q.purgeScheduleRuns.run(params.now - params.scheduleRunsMs)
    return removed
  })

  return {
    db,
    isClosed: () => closed,
    ping() {
      if (closed)
        return false
      try {
        return q.ping.get()?.ok === 1
      }
      catch {
        return false
      }
    },
    enqueue: params => enqueueTx.immediate(params),
    claimNext: params => (params.queues.length === 0 || !hasClaimable(db, params) ? undefined : claimNextTx.immediate(params)),
    completeJob: (id, workerId, now) => {
      q.complete.run(now, now, id, workerId)
    },
    rescheduleJob: (id, workerId, nextRunAt, errorMessage, now) => {
      q.reschedule.run(nextRunAt, errorMessage, now, id, workerId)
    },
    failJob: (id, workerId, errorMessage, now) => {
      q.fail.run(errorMessage, now, id, workerId)
    },
    renewOwnerLeases: (workerId, leaseExpiresAt, now) => q.renewOwnerLeases.run(leaseExpiresAt, now, workerId).changes,
    releaseOwnerJobs: (workerId, now) => q.releaseOwner.run(now, workerId).changes,
    claimScheduleTick: (name, tickMs, workerId, now) => claimScheduleTx.immediate(name, tickMs, workerId, now),
    finishScheduleTick: (name, tickMs, status, errorMessage, now) => {
      q.finishSchedule.run(status, now, errorMessage ?? null, name, tickMs)
    },
    getJob<T = unknown>(id: string): JobRecord<T> | undefined {
      const row = q.getById.get(id)
      return row ? rowToRecord<T>(row) : undefined
    },
    listJobs: <T = unknown>(filter?: JobListFilter) => listJobsFromDb<T>(db, filter),
    stats(): JobStats {
      const counts = { pending: 0, running: 0, completed: 0, failed: 0 }
      for (const row of q.stats.all())
        counts[row.status] = row.count
      return counts
    },
    purge(params) {
      return purgeTx.immediate(params)
    },
    close() {
      if (closed)
        return
      closed = true
      if (ownsDb)
        db.close()
    },
  }
}
