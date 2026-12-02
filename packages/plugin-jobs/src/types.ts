// Public types, error classes, duration parsing, and retry backoff helpers for @prunellejs/jobs.

import type { Database } from 'bun:sqlite'
import type { PrunellePlugin, ServiceKey } from 'prunelle/config'
import type { InferOutput, StandardSchemaIssue, StandardSchemaV1 } from 'prunelle/server'

export type DurationUnit = 'ms' | 's' | 'm' | 'h' | 'd'
export type DurationString = `${number}${DurationUnit}`
export type Duration = number | DurationString

export type BackoffStrategy = 'exponential' | 'fixed' | number
export type JobStatus = 'pending' | 'running' | 'completed' | 'failed'

export interface QueueBaseOptions {
  /** Max total execution attempts before marking the job as failed. Default: `3`. */
  attempts?: number | undefined
  /** Delay strategy between retries (`'exponential'`, `'fixed'`, or fixed ms number). Default: `'exponential'`. */
  backoff?: BackoffStrategy | undefined
  /** Time limit for one run, in milliseconds or a duration string (`'30s'`, `'5m'`): past it `ctx.signal` aborts and the run counts as a failed attempt. Default: none. */
  timeout?: Duration | undefined
}

export interface QueueOptions<S extends StandardSchemaV1 | undefined = undefined> extends QueueBaseOptions {
  /** Optional Standard Schema v1 validator for runtime-checked and statically-typed payloads. */
  schema?: S | undefined
}

export interface EnqueueOptions {
  /** Delay before first execution, in milliseconds or duration string (`'5s'`, `'10m'`, `'2h'`, `'1d'`). */
  delay?: Duration | undefined
  /** Optional deduplication key (scoped per queue); re-enqueuing the same key while its job is pending or running is a no-op across restarts. Keep personal data out of it: it stays on the row until the finished job is purged. */
  key?: string | undefined
  /** Keep `key` taken for this long after its job completed or failed, so a repeat inside the window is a no-op. Default: none, the key is free once the job finishes. The key is also freed when the finished job is purged (see `retention`). */
  dedupWindow?: Duration | undefined
}

export interface ScheduleOptions {
  /** IANA timezone used to evaluate the cron expression (e.g. `'Europe/Paris'`, `'America/New_York'`). Default: `'UTC'`. */
  timeZone?: string | undefined
}

export interface JobContext {
  readonly id: string
  readonly queue: string
  readonly attempt: number
  readonly maxAttempts: number
  readonly key?: string | undefined
  readonly signal: AbortSignal
}

export interface ScheduleContext {
  readonly name: string
  readonly scheduledAt: Date
  readonly tickMs: number
  readonly timeZone: string
  readonly signal: AbortSignal
}

export type JobHandler<T = unknown> = (data: T, ctx: JobContext) => void | Promise<void>
export type ScheduleHandler = (ctx: ScheduleContext) => void | Promise<void>

export interface JobRecord<T = unknown> {
  readonly id: string
  readonly queue: string
  readonly data: T
  readonly status: JobStatus
  readonly attempts: number
  readonly maxAttempts: number
  readonly runAt: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly completedAt?: number | undefined
  readonly lastError?: string | undefined
  readonly key?: string | undefined
}

export interface EnqueueResult {
  readonly id: string
  readonly queue: string
  readonly runAt: number
  readonly deduplicated: boolean
}

export interface JobStats {
  readonly pending: number
  readonly running: number
  readonly completed: number
  readonly failed: number
}

export interface JobListFilter {
  queue?: string | undefined
  status?: JobStatus | undefined
  limit?: number | undefined
}

export interface DrainOptions {
  /** Also execute jobs whose `runAt` is in the future (delayed or waiting for backoff). Default: `false`. */
  includeDelayed?: boolean | undefined
  /** Override the current epoch timestamp in ms for deterministic due-job selection. */
  now?: number | undefined
  /** Maximum number of job executions to run before returning. */
  maxJobs?: number | undefined
}

export interface JobErrorInfo {
  /** `store` is a failure of the jobs store in a background loop (`name` is `poll`, `lease`, `schedule` or `job`), not of a handler. */
  readonly kind: 'job' | 'schedule' | 'store'
  readonly name: string
  readonly id?: string | undefined
  readonly attempt?: number | undefined
  readonly maxAttempts?: number | undefined
  readonly error: unknown
}

export interface RetentionOptions {
  /** How long a completed job's row (its payload is cleared at once) is kept. `false` keeps it forever. Default: `'1d'`. */
  completed?: Duration | false | undefined
  /** How long a failed job's row, payload included, is kept for inspection. `false` keeps it forever. Default: `'7d'`. */
  failed?: Duration | false | undefined
  /** How long a cron tick's record is kept. `false` keeps it forever. Default: `'7d'`. */
  scheduleRuns?: Duration | false | undefined
}

export interface JobsOptions {
  /** SQLite file path or existing `bun:sqlite` `Database` instance. Defaults to `':memory:'`. */
  db?: string | Database | undefined
  /** Allow an in-memory SQLite store in production without failing `requires()`. Default: `false`. */
  allowMemoryInProd?: boolean | undefined
  /** Background worker poll interval in ms. Default: `500`. */
  pollIntervalMs?: number | undefined
  /** Background cron schedule check interval in ms. Default: `1000`. */
  scheduleIntervalMs?: number | undefined
  /** Maximum concurrent jobs per worker instance. Default: `4`. */
  concurrency?: number | undefined
  /** Lease duration in ms before a running job from a crashed worker becomes reclaimable. Default: `60_000`. */
  leaseMs?: number | undefined
  /** Maximum ms `onShutdown()` waits for in-flight jobs before releasing remaining claims back to `pending`. Default: `5000`. */
  shutdownTimeoutMs?: number | undefined
  /** Default max attempts for queues that do not set `attempts`. Default: `3`. */
  defaultAttempts?: number | undefined
  /** Default backoff strategy for queues that do not set `backoff`. Default: `'exponential'`. */
  defaultBackoff?: BackoffStrategy | undefined
  /** Base delay in ms for `'fixed'` and `'exponential'` backoff. Default: `1000`. */
  backoffBaseMs?: number | undefined
  /** Maximum delay in ms for any backoff strategy, before jitter. Default: `3_600_000`. */
  maxBackoffMs?: number | undefined
  /** How long finished jobs and cron tick records are kept before they are deleted. */
  retention?: RetentionOptions | undefined
  /** Automatically start background poll & schedule loops inside `server(api)`. Defaults to `true` outside `NODE_ENV=test`. */
  autoStart?: boolean | undefined
  /** Optional clock function returning epoch ms (defaults to `Date.now`). */
  now?: (() => number) | undefined
  /** Optional hook notified whenever a job or schedule handler fails. */
  onError?: ((info: JobErrorInfo) => void) | undefined
}

export interface Jobs extends PrunellePlugin {
  queue<S extends StandardSchemaV1>(
    name: string,
    schema: S,
    handler: JobHandler<InferOutput<S>>,
    options?: QueueBaseOptions,
  ): Jobs
  queue<S extends StandardSchemaV1>(
    name: string,
    handler: JobHandler<InferOutput<S>>,
    options: QueueBaseOptions & { schema: S },
  ): Jobs
  queue<T = unknown>(
    name: string,
    handler: JobHandler<T>,
    options?: QueueBaseOptions,
  ): Jobs
  enqueue<T = unknown>(name: string, data: T, options?: EnqueueOptions): Promise<EnqueueResult>
  schedule(name: string, cronExpr: string, handler: ScheduleHandler, options?: ScheduleOptions): Jobs
  drain(options?: DrainOptions): Promise<number>
  runDueSchedules(now?: number): Promise<number>
  start(): void
  /** What `get`, `list`, `stats` and `purge` return is there at once on a SQLite queue and comes from the database on a Postgres one: `await` it. */
  get<T = unknown>(id: string): JobRecord<T> | undefined | Promise<JobRecord<T> | undefined>
  list<T = unknown>(filter?: JobListFilter): JobRecord<T>[] | Promise<JobRecord<T>[]>
  stats(): JobStats | Promise<JobStats>
  /** Deletes finished jobs and cron tick records past their `retention` now, and returns how many jobs went. The worker does it by itself every minute. */
  purge(): number | Promise<number>
  dispose(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

export type DrainTarget =
  | Pick<Jobs, 'drain'>
  | { readonly app: { readonly inject?: (<T>(key: ServiceKey<T>) => T | undefined) | undefined } }
  | { readonly inject?: (<T>(key: ServiceKey<T>) => T | undefined) | undefined }

export class JobValidationError extends Error {
  readonly queue: string
  readonly issues: ReadonlyArray<StandardSchemaIssue>
  readonly fieldErrors: Record<string, string>

  constructor(queue: string, message: string, issues: ReadonlyArray<StandardSchemaIssue>, fieldErrors: Record<string, string>) {
    super(`@prunellejs/jobs: invalid payload for queue "${queue}": ${message}`)
    this.name = 'JobValidationError'
    this.queue = queue
    this.issues = issues
    this.fieldErrors = fieldErrors
  }
}

const DURATION_RE = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/i
const UNIT_MS: Record<DurationUnit, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

export function parseDuration(value: Duration | undefined, label = 'delay'): number {
  if (value === undefined)
    return 0
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0)
      throw new RangeError(`@prunellejs/jobs: invalid ${label} ${String(value)}: pass a non-negative finite number of milliseconds or a duration string like "5s", "10m", "2h", or "1d".`)
    return Math.round(value)
  }
  const match = DURATION_RE.exec(value)
  if (!match)
    throw new RangeError(`@prunellejs/jobs: invalid ${label} "${value}": use milliseconds or a duration string like "500ms", "5s", "10m", "2h", or "1d".`)
  const amount = Number(match[1])
  const unit = match[2]!.toLowerCase() as DurationUnit
  const ms = Math.round(amount * UNIT_MS[unit])
  if (!Number.isFinite(ms) || ms < 0)
    throw new RangeError(`@prunellejs/jobs: invalid ${label} "${value}": value overflows safe millisecond range.`)
  return ms
}

const MAX_TIMEOUT_MS = 2_147_483_647

/** A queue's `timeout` in milliseconds, or `undefined` when it sets none. */
export function normalizeTimeout(timeout: Duration | undefined): number | undefined {
  if (timeout === undefined)
    return undefined
  const ms = parseDuration(timeout, 'timeout')
  if (ms < 1 || ms > MAX_TIMEOUT_MS)
    throw new RangeError(`@prunellejs/jobs: invalid timeout ${JSON.stringify(timeout)}: pass a duration from 1 ms to 24 days, or leave timeout out for no limit.`)
  return ms
}

export function normalizeAttempts(attempts: number | undefined, fallback: number): number {
  const resolved = attempts ?? fallback
  if (!Number.isInteger(resolved) || resolved < 1)
    throw new RangeError(`@prunellejs/jobs: invalid attempts ${String(resolved)}: pass an integer >= 1.`)
  return resolved
}

export function normalizeBackoff(backoff: BackoffStrategy | undefined, fallback: BackoffStrategy): BackoffStrategy {
  const resolved = backoff ?? fallback
  if (typeof resolved === 'number') {
    if (!Number.isFinite(resolved) || resolved < 0)
      throw new RangeError(`@prunellejs/jobs: invalid backoff ${String(resolved)}: pass 'exponential', 'fixed', or a non-negative number of milliseconds.`)
    return resolved
  }
  if (resolved !== 'exponential' && resolved !== 'fixed')
    throw new RangeError(`@prunellejs/jobs: invalid backoff "${String(resolved)}": pass 'exponential', 'fixed', or a non-negative number of milliseconds.`)
  return resolved
}

const DEFAULT_RETENTION: Required<RetentionOptions> = { completed: '1d', failed: '7d', scheduleRuns: '7d' }

/** The retention of each kind of finished row in milliseconds, `Infinity` for one kept forever. */
export function normalizeRetention(retention: RetentionOptions | undefined): { completed: number, failed: number, scheduleRuns: number } {
  const resolve = (key: keyof RetentionOptions): number => {
    const value = retention?.[key] ?? DEFAULT_RETENTION[key]
    return value === false ? Number.POSITIVE_INFINITY : parseDuration(value, `retention.${key}`)
  }
  return { completed: resolve('completed'), failed: resolve('failed'), scheduleRuns: resolve('scheduleRuns') }
}

// Every strategy is capped at maxMs, then spread over its upper half so retries of one outage do not land together.
export function computeBackoffDelay(
  strategy: BackoffStrategy,
  failedAttempt: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  let raw: number
  if (typeof strategy === 'number')
    raw = strategy
  else if (strategy === 'fixed')
    raw = baseMs
  else
    raw = baseMs * (2 ** Math.max(0, failedAttempt - 1))
  const capped = Number.isFinite(raw) ? Math.min(maxMs, Math.max(0, raw)) : maxMs
  return Math.round(capped * (0.5 + random() * 0.5))
}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  if (typeof value !== 'object' || value === null || !('~standard' in value))
    return false
  const std = (value as { '~standard'?: unknown })['~standard']
  return typeof std === 'object' && std !== null && (std as { version?: unknown }).version === 1
    && typeof (std as { validate?: unknown }).validate === 'function'
}
