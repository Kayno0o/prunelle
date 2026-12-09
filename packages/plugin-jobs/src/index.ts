// @prunellejs/jobs — Zero-dependency durable SQLite job queue and cron scheduler plugin for Prunelle.
// Built strictly on the public PrunellePlugin API (`server(api).provide(JOBS_SERVICE)`, `api.healthCheck`, `api.onShutdown`).

import type { SQL } from 'bun'
import type { Database } from 'bun:sqlite'
import type { StandardSchemaV1 } from 'prunelle/server'
import type { JobsRuntime, JobsRuntimeConfig, RegisteredQueue, RegisteredSchedule } from './runner'
import type {
  DrainOptions,
  DrainTarget,
  EnqueueOptions,
  JobHandler,
  JobListFilter,
  Jobs,
  JobsOptions,
  QueueBaseOptions,
  QueueOptions,
  ScheduleHandler,
  ScheduleOptions,
} from './types'
import { isAbsolute, resolve } from 'node:path'
import { definePlugin, JOBS_SERVICE } from 'prunelle/config'
import { nodeEnv, parseStoreSpec, SHARED_STORE } from 'prunelle/server'
import { assertValidTimeZone, parseCron } from './cron'
import { createJobsRuntime } from './runner'
import { createSqliteJobsStore, isInMemoryDb } from './store'
import { createPostgresJobsStore } from './store-postgres'
import { isStandardSchema, normalizeAttempts, normalizeBackoff, normalizeRetention, normalizeTimeout } from './types'

export { assertValidTimeZone, floorToMinute, getZonedParts, matchesCron, nextCronTick, parseCron } from './cron'
export type { ParsedCron, ZonedDateParts } from './cron'
export { computeBackoffDelay, JobValidationError, parseDuration } from './types'
export type {
  BackoffStrategy,
  DrainOptions,
  DrainTarget,
  Duration,
  DurationString,
  DurationUnit,
  EnqueueOptions,
  EnqueueResult,
  JobContext,
  JobErrorInfo,
  JobHandler,
  JobListFilter,
  JobRecord,
  Jobs,
  JobsOptions,
  JobStats,
  JobStatus,
  QueueBaseOptions,
  QueueOptions,
  RetentionOptions,
  ScheduleContext,
  ScheduleHandler,
  ScheduleOptions,
} from './types'

const DEFAULT_POLL_INTERVAL_MS = 500
const DEFAULT_SCHEDULE_INTERVAL_MS = 1000
const DEFAULT_CONCURRENCY = 4
const DEFAULT_LEASE_MS = 60_000
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5000
const DEFAULT_ATTEMPTS = 3
const DEFAULT_BACKOFF = 'exponential' as const
const DEFAULT_BACKOFF_BASE_MS = 1000
const DEFAULT_MAX_BACKOFF_MS = 3_600_000

function validatePositiveNumber(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved <= 0)
    throw new RangeError(`@prunellejs/jobs: invalid ${name} ${String(resolved)}: pass a finite number > 0.`)
  return resolved
}

function validateNonNegativeNumber(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved < 0)
    throw new RangeError(`@prunellejs/jobs: invalid ${name} ${String(resolved)}: pass a finite number >= 0.`)
  return resolved
}

function resolveDbOption(db: string | Database | undefined, root: string | undefined): string | Database {
  if (db === undefined)
    return ':memory:'
  if (typeof db !== 'string')
    return db
  if (/^postgres(?:ql)?:\/\//.test(db))
    throw new Error('prunelle: createJobs({ db }) takes a SQLite file, not a Postgres URL: set `store: \'postgres://...\'` in prunelle.config.ts and jobs keep their queue there.')
  if (isInMemoryDb(db) || db.startsWith('file:') || isAbsolute(db) || root === undefined)
    return db
  return resolve(root, db)
}

function parseQueueArgs(
  name: string,
  schemaOrHandler: StandardSchemaV1 | JobHandler<unknown>,
  handlerOrOptions?: JobHandler<unknown> | QueueOptions<StandardSchemaV1 | undefined>,
  maybeOptions?: QueueBaseOptions,
): { schema: StandardSchemaV1 | undefined, handler: JobHandler<unknown>, options: QueueBaseOptions | undefined } {
  if (name.trim() === '')
    throw new RangeError('@prunellejs/jobs: queue() requires a non-empty queue name.')

  if (isStandardSchema(schemaOrHandler)) {
    if (typeof handlerOrOptions !== 'function')
      throw new TypeError(`@prunellejs/jobs: queue("${name}", schema, handler) requires a handler function.`)
    return { schema: schemaOrHandler, handler: handlerOrOptions, options: maybeOptions }
  }

  if (typeof schemaOrHandler !== 'function')
    throw new TypeError(`@prunellejs/jobs: queue("${name}", handler) requires a handler function or Standard Schema.`)

  const opts = handlerOrOptions as QueueOptions<StandardSchemaV1 | undefined> | undefined
  return { schema: opts?.schema, handler: schemaOrHandler, options: opts }
}

/**
 * Drains queued jobs deterministically in-process.
 * Accepts a `Jobs` handle, a `TestApp` (`{ app }`), or a `PrunelleApp` (`{ inject }`).
 */
export async function drainJobs(target: DrainTarget, options?: DrainOptions): Promise<number> {
  if ('drain' in target && typeof target.drain === 'function')
    return target.drain(options)
  const inject = 'app' in target
    ? target.app.inject
    : ('inject' in target ? target.inject : undefined)
  const service = inject?.(JOBS_SERVICE)
  if (service === undefined)
    throw new Error('@prunellejs/jobs: drainJobs() found no @prunellejs/jobs service on the app: register `createJobs()` in `plugins`.')
  if (typeof service.drain !== 'function')
    throw new Error('@prunellejs/jobs: registered JOBS_SERVICE does not expose drain().')
  return service.drain(options)
}

type RuntimeTuning = Omit<JobsRuntimeConfig, 'store' | 'handleQueues' | 'handleSchedules' | 'now' | 'onError'>

function resolveTuning(options: JobsOptions): RuntimeTuning {
  return {
    pollIntervalMs: validatePositiveNumber(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 'pollIntervalMs'),
    scheduleIntervalMs: validatePositiveNumber(options.scheduleIntervalMs, DEFAULT_SCHEDULE_INTERVAL_MS, 'scheduleIntervalMs'),
    concurrency: Math.max(1, Math.floor(validatePositiveNumber(options.concurrency, DEFAULT_CONCURRENCY, 'concurrency'))),
    leaseMs: validatePositiveNumber(options.leaseMs, DEFAULT_LEASE_MS, 'leaseMs'),
    shutdownTimeoutMs: validateNonNegativeNumber(options.shutdownTimeoutMs, DEFAULT_SHUTDOWN_TIMEOUT_MS, 'shutdownTimeoutMs'),
    defaultAttempts: normalizeAttempts(options.defaultAttempts, DEFAULT_ATTEMPTS),
    defaultBackoff: normalizeBackoff(options.defaultBackoff, DEFAULT_BACKOFF),
    backoffBaseMs: validateNonNegativeNumber(options.backoffBaseMs, DEFAULT_BACKOFF_BASE_MS, 'backoffBaseMs'),
    maxBackoffMs: validateNonNegativeNumber(options.maxBackoffMs, DEFAULT_MAX_BACKOFF_MS, 'maxBackoffMs'),
    retention: normalizeRetention(options.retention),
  }
}

function buildSchedule(name: string, cronExpr: string, handler: ScheduleHandler, scheduleOptions?: ScheduleOptions): RegisteredSchedule {
  if (name.trim() === '')
    throw new RangeError('@prunellejs/jobs: schedule() requires a non-empty schedule name.')
  const parsed = parseCron(cronExpr)
  const timeZone = scheduleOptions?.timeZone ?? 'UTC'
  assertValidTimeZone(timeZone)
  return { name, cron: cronExpr, parsed, handler, timeZone }
}

export function createJobs(options: JobsOptions = {}): Jobs {
  const tuning = resolveTuning(options)
  const { defaultAttempts, defaultBackoff } = tuning
  const clock = options.now ?? Date.now

  const handleQueues = new Map<string, RegisteredQueue>()
  const handleSchedules = new Map<string, RegisteredSchedule>()

  let activeRuntime: JobsRuntime | undefined
  let activeIsStandalone = false

  function buildRuntime(root: string | undefined, db = options.db, postgres?: SQL): JobsRuntime {
    const store = postgres === undefined ? createSqliteJobsStore(resolveDbOption(db, root)) : createPostgresJobsStore(postgres)
    return createJobsRuntime({
      store,
      handleQueues,
      handleSchedules,
      ...tuning,
      now: clock,
      onError: options.onError,
    })
  }

  function ensureRuntime(): JobsRuntime {
    if (activeRuntime === undefined || activeRuntime.store.isClosed()) {
      activeRuntime = buildRuntime(undefined)
      activeIsStandalone = true
    }
    return activeRuntime
  }

  const plugin = definePlugin({
    name: '@prunellejs/jobs',
    enforce: 'pre',
    requires(ctx) {
      if (!isInMemoryDb(options.db) || options.allowMemoryInProd === true)
        return []
      const shared = ctx.store === undefined ? undefined : parseStoreSpec(ctx.store, ctx.root).kind
      if (shared !== undefined)
        return []
      return ['in-memory SQLite store loses queued jobs and schedule locks on restart: set `store: \'data/app.db\'` in prunelle.config.ts, or pass a file path like `createJobs({ db: \'data/jobs.db\' })` (or set `allowMemoryInProd: true`).']
    },
    async server(api) {
      const shared = api.inject(SHARED_STORE)
      // Without a `db` of its own, the queue lives in the app's `store`: its SQLite file, or its Postgres database.
      const postgres = options.db === undefined && shared?.kind === 'postgres' ? shared.sql : undefined
      const db = options.db ?? shared?.file
      let runtime: JobsRuntime
      const previous = activeRuntime
      if (previous !== undefined && !previous.store.isClosed()) {
        if (activeIsStandalone && postgres === undefined && isInMemoryDb(db)) {
          // Adopt jobs already enqueued into the in-memory store before server(api) ran.
          runtime = previous
        }
        else {
          // A standalone runtime, or the runtime of a server still running when another starts, stops before its successor takes over.
          activeRuntime = undefined
          activeIsStandalone = false
          await previous.shutdown()
          runtime = buildRuntime(api.root, db, postgres)
        }
      }
      else {
        runtime = buildRuntime(api.root, db, postgres)
      }

      activeRuntime = runtime
      activeIsStandalone = false

      // A schedule another plugin adds runs with the app's own, but belongs to this server's runtime, so a restart does not keep its closure.
      api.provide(JOBS_SERVICE, { ...runtime.service, schedule: (name, cron, handler, scheduleOptions) => runtime.addSchedule(buildSchedule(name, cron, handler, scheduleOptions)) })
      api.healthCheck('jobs', () => runtime.healthCheck())

      const shouldAutoStart = options.autoStart ?? (nodeEnv() !== 'test')
      if (shouldAutoStart)
        runtime.start()

      api.onShutdown(async () => {
        await runtime.shutdown()
        if (activeRuntime === runtime)
          activeRuntime = undefined
      })
    },
  })

  async function dispose(): Promise<void> {
    const runtime = activeRuntime
    if (runtime === undefined)
      return
    activeRuntime = undefined
    activeIsStandalone = false
    await runtime.shutdown()
  }

  const instance: Jobs = {
    ...plugin,
    queue(
      name: string,
      schemaOrHandler: StandardSchemaV1 | JobHandler<unknown>,
      handlerOrOptions?: JobHandler<unknown> | QueueOptions<StandardSchemaV1 | undefined>,
      maybeOptions?: QueueBaseOptions,
    ) {
      const { schema, handler, options: qOpts } = parseQueueArgs(name, schemaOrHandler, handlerOrOptions, maybeOptions)
      handleQueues.set(name, {
        name,
        handler,
        attempts: normalizeAttempts(qOpts?.attempts, defaultAttempts),
        backoff: normalizeBackoff(qOpts?.backoff, defaultBackoff),
        timeoutMs: normalizeTimeout(qOpts?.timeout),
        ...(schema !== undefined ? { schema } : {}),
      })
      return instance
    },
    enqueue<T = unknown>(name: string, data: T, enqueueOptions?: EnqueueOptions) {
      return ensureRuntime().enqueue(name, data, enqueueOptions)
    },
    schedule(name: string, cronExpr: string, handler: ScheduleHandler, scheduleOptions?: ScheduleOptions) {
      handleSchedules.set(name, buildSchedule(name, cronExpr, handler, scheduleOptions))
      return instance
    },
    drain(drainOptions?: DrainOptions) {
      return ensureRuntime().drain(drainOptions)
    },
    runDueSchedules(overrideNow?: number) {
      return ensureRuntime().runDueSchedules(overrideNow)
    },
    start() {
      ensureRuntime().start()
    },
    get<T = unknown>(id: string) {
      return ensureRuntime().get<T>(id)
    },
    list<T = unknown>(filter?: JobListFilter) {
      return ensureRuntime().list<T>(filter)
    },
    stats() {
      return ensureRuntime().stats()
    },
    purge() {
      return ensureRuntime().purge()
    },
    dispose,
    [Symbol.asyncDispose]: dispose,
  }

  return instance
}
