// The jobs store on Postgres, through the app's `Bun.SQL` client: several machines share one queue, and a job runs on one of them.

import type { SQL } from 'bun'
import type { ClaimedJob, ClaimNextParams, EnqueueParams, JobsStore, PurgeParams } from './store'
import type { EnqueueResult, JobListFilter, JobRecord, JobStatus } from './types'
import { parsePayload } from './store'

interface JobRow {
  id: string
  queue: string
  payload: string
  dedup_key: string | null
  dedup_window_ms: number | string
  status: JobStatus
  attempts: number
  max_attempts: number
  run_at: number | string
  lease_owner: string | null
  lease_expires_at: number | string | null
  last_error: string | null
  created_at: number | string
  updated_at: number | string
  completed_at: number | string | null
}

const SCHEMA = [
  `create table if not exists prunelle_jobs (
    id text primary key,
    queue text not null,
    payload text not null,
    dedup_key text,
    dedup_window_ms bigint not null default 0,
    status text not null default 'pending',
    attempts integer not null default 0,
    max_attempts integer not null default 3,
    run_at bigint not null,
    lease_owner text,
    lease_expires_at bigint,
    last_error text,
    created_at bigint not null,
    updated_at bigint not null,
    completed_at bigint
  )`,
  'alter table prunelle_jobs add column if not exists dedup_window_ms bigint not null default 0',
  'create unique index if not exists idx_prunelle_jobs_dedup on prunelle_jobs (queue, dedup_key) where dedup_key is not null',
  'create index if not exists idx_prunelle_jobs_due on prunelle_jobs (status, run_at, created_at)',
  'create index if not exists idx_prunelle_jobs_lease on prunelle_jobs (status, lease_expires_at)',
  "create index if not exists idx_prunelle_jobs_purge_completed on prunelle_jobs (completed_at) where status = 'completed'",
  "create index if not exists idx_prunelle_jobs_purge_failed on prunelle_jobs (updated_at) where status = 'failed'",
  `create table if not exists prunelle_job_schedule_runs (
    schedule_name text not null,
    tick_ms bigint not null,
    worker_id text not null,
    status text not null default 'running',
    started_at bigint not null,
    finished_at bigint,
    last_error text,
    primary key (schedule_name, tick_ms)
  )`,
  'create index if not exists idx_prunelle_job_schedule_runs_started on prunelle_job_schedule_runs (started_at)',
]

// Two machines starting together create the tables one after the other: the lock holds the second until the first has committed.
const SCHEMA_LOCK = 'prunelle_jobs_schema'

function toRecord<T>(row: JobRow): JobRecord<T> {
  return {
    id: row.id,
    queue: row.queue,
    data: parsePayload<T>(row.payload),
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    runAt: Number(row.run_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.completed_at !== null ? { completedAt: Number(row.completed_at) } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    ...(row.dedup_key !== null ? { key: row.dedup_key } : {}),
  }
}

// A due job is pending and not delayed past now, or running on a lease that ran out with attempts left; the one whose attempts ran out is failed first.
async function claim(tx: SQL, params: ClaimNextParams): Promise<ClaimedJob | undefined> {
  await tx`update prunelle_jobs set status = 'failed', lease_owner = null, lease_expires_at = null, last_error = coalesce(last_error, 'Job lease expired after max attempts'), updated_at = ${params.now}
    where status = 'running' and lease_expires_at is not null and lease_expires_at <= ${params.now} and attempts >= max_attempts`
  const pending = params.includeDelayed ? tx`status = 'pending'` : tx`(status = 'pending' and run_at <= ${params.now})`
  // Locked rows are skipped: a job another machine is claiming at this moment is not ours.
  const [row]: JobRow[] = await tx`select * from prunelle_jobs
    where queue in ${tx(params.queues)} and (${pending} or (status = 'running' and lease_expires_at is not null and lease_expires_at <= ${params.now} and attempts < max_attempts))
    order by run_at asc, created_at asc limit 1 for update skip locked`
  if (!row)
    return undefined
  const maxAttempts = params.resolveMaxAttempts(row.queue, row.max_attempts)
  await tx`update prunelle_jobs set status = 'running', attempts = attempts + 1, max_attempts = ${maxAttempts}, lease_owner = ${params.workerId}, lease_expires_at = ${params.now + params.leaseMs}, updated_at = ${params.now} where id = ${row.id}`
  return {
    id: row.id,
    queue: row.queue,
    payload: row.payload,
    ...(row.dedup_key !== null ? { key: row.dedup_key } : {}),
    attempts: row.attempts + 1,
    maxAttempts,
    runAt: Number(row.run_at),
  }
}

// Under READ COMMITTED the row that blocked the insert can be released or purged before the select reads it: the key is then free, so the insert is tried again.
const ENQUEUE_ATTEMPTS = 5

async function enqueue(tx: SQL, params: EnqueueParams): Promise<EnqueueResult> {
  for (let attempt = 0; attempt < ENQUEUE_ATTEMPTS; attempt++) {
    if (params.key !== undefined) {
      await tx`update prunelle_jobs set dedup_key = null where queue = ${params.queue} and dedup_key = ${params.key} and status in ('completed', 'failed') and coalesce(completed_at, updated_at) <= (${params.now}::bigint - greatest(dedup_window_ms, ${params.dedupWindowMs}::bigint))`
    }
    const inserted = await tx`insert into prunelle_jobs (id, queue, payload, dedup_key, dedup_window_ms, status, attempts, max_attempts, run_at, created_at, updated_at)
      values (${params.id}, ${params.queue}, ${params.payload}, ${params.key ?? null}, ${params.dedupWindowMs}, 'pending', 0, ${params.maxAttempts}, ${params.runAt}, ${params.now}, ${params.now}) on conflict do nothing`
    if (inserted.count === 1)
      return { id: params.id, queue: params.queue, runAt: params.runAt, deduplicated: false }
    if (params.key === undefined)
      break
    const [existing]: Array<{ id: string, run_at: number | string }> = await tx`select id, run_at from prunelle_jobs where queue = ${params.queue} and dedup_key = ${params.key}`
    if (existing)
      return { id: existing.id, queue: params.queue, runAt: Number(existing.run_at), deduplicated: true }
  }
  throw new Error(`prunelle: @prunellejs/jobs could not enqueue a job on queue "${params.queue}": the insert conflicted with a row it could not read back. Enqueue it again.`)
}

/** A jobs store on the Postgres database `sql` is connected to. It leaves `sql` open when it closes: the app's `store` owns it. */
export function createPostgresJobsStore(sql: SQL): JobsStore {
  let ready: Promise<void> | undefined
  let closed = false

  // A failed creation (Postgres not up yet at boot) is forgotten, so the next call tries again.
  const prepared = (): Promise<void> => ready ??= sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${SCHEMA_LOCK}))`
    for (const statement of SCHEMA)
      await tx.unsafe(statement)
  }).then(() => undefined, (err: unknown) => {
    ready = undefined
    throw err
  })

  async function using<T>(work: () => Promise<T>): Promise<T> {
    await prepared()
    return work()
  }

  return {
    isClosed: () => closed,
    async ping() {
      if (closed)
        return false
      try {
        await sql`select 1`
        return true
      }
      catch {
        return false
      }
    },
    enqueue: async params => using(async () => sql.begin(async tx => enqueue(tx, params))),
    claimNext: async (params) => {
      if (params.queues.length === 0)
        return undefined
      return using(async () => {
        // A plain read first, so an idle worker polling every few hundred ms opens no transaction.
        const pending = params.includeDelayed ? sql`status = 'pending'` : sql`(status = 'pending' and run_at <= ${params.now})`
        const due: unknown[] = await sql`select 1 from prunelle_jobs where queue in ${sql(params.queues)} and (${pending} or (status = 'running' and lease_expires_at is not null and lease_expires_at <= ${params.now})) limit 1`
        return due.length === 0 ? undefined : sql.begin(async tx => claim(tx, params))
      })
    },
    completeJob: async (id, workerId, now) => using(async () => {
      await sql`update prunelle_jobs set status = 'completed', payload = 'null', lease_owner = null, lease_expires_at = null, completed_at = ${now}, updated_at = ${now} where id = ${id} and lease_owner = ${workerId}`
    }),
    rescheduleJob: async (id, workerId, nextRunAt, errorMessage, now) => using(async () => {
      await sql`update prunelle_jobs set status = 'pending', run_at = ${nextRunAt}, last_error = ${errorMessage}, lease_owner = null, lease_expires_at = null, updated_at = ${now} where id = ${id} and lease_owner = ${workerId}`
    }),
    failJob: async (id, workerId, errorMessage, now) => using(async () => {
      await sql`update prunelle_jobs set status = 'failed', last_error = ${errorMessage}, lease_owner = null, lease_expires_at = null, updated_at = ${now} where id = ${id} and lease_owner = ${workerId}`
    }),
    renewOwnerLeases: async (workerId, leaseExpiresAt, now) => using(async () => {
      const res = await sql`update prunelle_jobs set lease_expires_at = ${leaseExpiresAt}, updated_at = ${now} where status = 'running' and lease_owner = ${workerId}`
      return res.count
    }),
    releaseOwnerJobs: async (workerId, now) => using(async () => {
      const res = await sql`update prunelle_jobs set status = 'pending', attempts = case when attempts > 0 then attempts - 1 else 0 end, lease_owner = null, lease_expires_at = null, updated_at = ${now} where status = 'running' and lease_owner = ${workerId}`
      return res.count
    }),
    claimScheduleTick: async (name, tickMs, workerId, now) => using(async () => {
      const res = await sql`insert into prunelle_job_schedule_runs (schedule_name, tick_ms, worker_id, status, started_at) values (${name}, ${tickMs}, ${workerId}, 'running', ${now}) on conflict do nothing`
      return res.count === 1
    }),
    finishScheduleTick: async (name, tickMs, status, errorMessage, now) => using(async () => {
      await sql`update prunelle_job_schedule_runs set status = ${status}, finished_at = ${now}, last_error = ${errorMessage ?? null} where schedule_name = ${name} and tick_ms = ${tickMs}`
    }),
    getJob: async <T = unknown>(id: string) => using(async () => {
      const [row]: JobRow[] = await sql`select * from prunelle_jobs where id = ${id}`
      return row && toRecord<T>(row)
    }),
    listJobs: async <T = unknown>(filter?: JobListFilter) => using(async () => {
      const rows: JobRow[] = await sql`select * from prunelle_jobs where true ${filter?.queue !== undefined ? sql`and queue = ${filter.queue}` : sql``} ${filter?.status !== undefined ? sql`and status = ${filter.status}` : sql``} order by created_at asc limit ${filter?.limit ?? 100}`
      return rows.map(row => toRecord<T>(row))
    }),
    stats: async () => using(async () => {
      const rows: Array<{ status: JobStatus, count: number | string }> = await sql`select status, count(*) as count from prunelle_jobs group by status`
      const counts = { pending: 0, running: 0, completed: 0, failed: 0 }
      for (const row of rows)
        counts[row.status] = Number(row.count)
      return counts
    }),
    purge: async params => using(async (): Promise<number> => sql.begin(async (tx) => {
      return purge(tx, params)
    })),
    close() {
      closed = true
    },
  }
}

async function purge(tx: SQL, params: PurgeParams): Promise<number> {
  let removed = 0
  if (Number.isFinite(params.completedMs))
    removed += (await tx`delete from prunelle_jobs where status = 'completed' and completed_at <= ${params.now - params.completedMs}`).count
  if (Number.isFinite(params.failedMs))
    removed += (await tx`delete from prunelle_jobs where status = 'failed' and updated_at <= ${params.now - params.failedMs}`).count
  if (Number.isFinite(params.scheduleRunsMs))
    await tx`delete from prunelle_job_schedule_runs where started_at <= ${params.now - params.scheduleRunsMs}`
  return removed
}
