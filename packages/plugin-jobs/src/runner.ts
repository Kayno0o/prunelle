// Server-scoped job worker runner, cron tick executor, deterministic drain(), and graceful shutdown for @prunellejs/jobs.

import type { JobsEnqueueOptions, JobsQueueOptions, JobsService } from 'prunelle/config'
import type { StandardSchemaV1 } from 'prunelle/server'
import type { ParsedCron } from './cron'
import type { ClaimedJob, JobsStore } from './store'
import type {
  BackoffStrategy,
  DrainOptions,
  EnqueueOptions,
  EnqueueResult,
  JobContext,
  JobErrorInfo,
  JobHandler,
  JobListFilter,
  JobRecord,
  JobStats,
  ScheduleContext,
  ScheduleHandler,
} from './types'
import { formatSchemaIssues, validateSchema } from 'prunelle/server'
import { floorToMinute, matchesCron } from './cron'
import { parsePayload, serializePayload } from './store'
import { computeBackoffDelay, JobValidationError, normalizeAttempts, normalizeBackoff, normalizeTimeout, parseDuration } from './types'

export interface RegisteredQueue {
  readonly name: string
  readonly handler: JobHandler<unknown>
  readonly attempts: number
  readonly backoff: BackoffStrategy
  readonly timeoutMs?: number | undefined
  readonly schema?: StandardSchemaV1 | undefined
}

export interface RegisteredSchedule {
  readonly name: string
  readonly cron: string
  readonly parsed: ParsedCron
  readonly handler: ScheduleHandler
  readonly timeZone: string
}

export interface JobsRuntimeConfig {
  readonly store: JobsStore
  readonly handleQueues: ReadonlyMap<string, RegisteredQueue>
  readonly handleSchedules: ReadonlyMap<string, RegisteredSchedule>
  readonly pollIntervalMs: number
  readonly scheduleIntervalMs: number
  readonly concurrency: number
  readonly leaseMs: number
  readonly shutdownTimeoutMs: number
  readonly defaultAttempts: number
  readonly defaultBackoff: BackoffStrategy
  readonly backoffBaseMs: number
  readonly maxBackoffMs: number
  /** Retention per kind of finished row in ms, `Infinity` to keep it. */
  readonly retention: { readonly completed: number, readonly failed: number, readonly scheduleRuns: number }
  readonly now: () => number
  readonly onError?: ((info: JobErrorInfo) => void) | undefined
}

export interface JobsRuntime {
  readonly workerId: string
  readonly store: JobsStore
  readonly service: JobsService
  start(): void
  /** Adds a schedule that lives and dies with this runtime, not with the `createJobs` handle. */
  addSchedule(schedule: RegisteredSchedule): void
  enqueue<T = unknown>(name: string, data: T, options?: EnqueueOptions): Promise<EnqueueResult>
  drain(options?: DrainOptions): Promise<number>
  runDueSchedules(overrideNow?: number): Promise<number>
  get<T = unknown>(id: string): JobRecord<T> | undefined | Promise<JobRecord<T> | undefined>
  list<T = unknown>(filter?: JobListFilter): JobRecord<T>[] | Promise<JobRecord<T>[]>
  stats(): JobStats | Promise<JobStats>
  purge(): number | Promise<number>
  healthCheck(): Promise<{ ok: boolean, message: string }>
  shutdown(): Promise<void>
}

interface RuntimeState {
  readonly cfg: JobsRuntimeConfig
  readonly workerId: string
  readonly localQueues: Map<string, RegisteredQueue>
  readonly localSchedules: Map<string, RegisteredSchedule>
  readonly inFlight: Set<Promise<void>>
  readonly lastClaimedTickMs: Map<string, number>
  readonly abortController: AbortController
  activeJobs: number
  activeLeaseCount: number
  lastPurgeAt: number
  /** The poll in progress: a poll asked for meanwhile runs once more after it, so two never claim at once. */
  polling: Promise<void> | undefined
  pollAgain: boolean
  schedulesRunning: boolean
  started: boolean
  stopping: boolean
  releasedOnShutdown: boolean
  shutdownPromise: Promise<void> | undefined
  pollTimer: ReturnType<typeof setInterval> | undefined
  scheduleTimer: ReturnType<typeof setInterval> | undefined
  leaseTimer: ReturnType<typeof setInterval> | undefined
}

const MAX_TIMER_MS = 2_147_483_647

function leaseRenewIntervalMs(leaseMs: number): number {
  return Math.max(1, Math.min(Math.floor(leaseMs / 3), MAX_TIMER_MS))
}

// A store failure (disk full, database locked) in a background loop is reported and the next tick retries.
function reportStoreError(state: RuntimeState, name: string, err: unknown): void {
  reportError(state, { kind: 'store', name, error: err })
}

function renewActiveLeasesSafely(state: RuntimeState): void {
  renewActiveLeases(state).catch(err => reportStoreError(state, 'lease', err))
}

async function renewActiveLeases(state: RuntimeState): Promise<void> {
  if (state.activeLeaseCount === 0 || state.releasedOnShutdown || state.cfg.store.isClosed())
    return
  const now = state.cfg.now()
  await state.cfg.store.renewOwnerLeases(state.workerId, now + state.cfg.leaseMs, now)
}

function stopLeaseHeartbeat(state: RuntimeState): void {
  if (state.leaseTimer !== undefined) {
    clearInterval(state.leaseTimer)
    state.leaseTimer = undefined
  }
}

function acquireLeaseHeartbeat(state: RuntimeState): void {
  state.activeLeaseCount++
  if (state.leaseTimer === undefined && !state.releasedOnShutdown && !state.cfg.store.isClosed()) {
    state.leaseTimer = setInterval(() => renewActiveLeasesSafely(state), leaseRenewIntervalMs(state.cfg.leaseMs))
    unrefTimer(state.leaseTimer)
  }
}

function releaseLeaseHeartbeat(state: RuntimeState): void {
  if (state.activeLeaseCount > 0)
    state.activeLeaseCount--
  if (state.activeLeaseCount === 0)
    stopLeaseHeartbeat(state)
}

function errorToMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// A handler that throws an error with `retryable: false` fails the job at once, as a send that may already have gone out must not run twice.
function isNotRetryable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'retryable' in err && err.retryable === false
}

function unrefTimer(timer: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function')
    timer.unref()
}

function getQueue(state: RuntimeState, name: string): RegisteredQueue | undefined {
  return state.localQueues.get(name) ?? state.cfg.handleQueues.get(name)
}

function registeredQueueNames(state: RuntimeState): string[] {
  if (state.localQueues.size === 0)
    return [...state.cfg.handleQueues.keys()]
  const names = new Set<string>(state.cfg.handleQueues.keys())
  for (const name of state.localQueues.keys())
    names.add(name)
  return [...names]
}

// A schedule a plugin added through this runtime wins over the handle's schedule of the same name, and dies with the runtime.
function registeredSchedules(state: RuntimeState): RegisteredSchedule[] {
  if (state.localSchedules.size === 0)
    return [...state.cfg.handleSchedules.values()]
  return [...new Map([...state.cfg.handleSchedules, ...state.localSchedules]).values()]
}

function reportError(state: RuntimeState, info: JobErrorInfo): void {
  try {
    state.cfg.onError?.(info)
  }
  catch (hookErr) {
    console.error('@prunellejs/jobs: onError hook threw:', hookErr)
  }
}

async function validatePayload(queueName: string, schema: StandardSchemaV1, data: unknown): Promise<unknown> {
  const result = await validateSchema(schema, data)
  if (!result.ok)
    throw new JobValidationError(queueName, formatSchemaIssues(result.issues), result.issues, result.fieldErrors)
  return result.value
}

// Runs the handler; past the queue's timeout it aborts ctx.signal and rejects, though a handler that ignores the signal keeps running unwatched.
async function runHandler(def: RegisteredQueue, input: unknown, ctx: Omit<JobContext, 'signal'>, shutdown: AbortSignal): Promise<void> {
  const timeoutMs = def.timeoutMs
  if (timeoutMs === undefined) {
    await def.handler(input, { ...ctx, signal: shutdown })
    return
  }
  const limit = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`@prunellejs/jobs: the run of queue "${def.name}" passed its timeout of ${timeoutMs}ms.`)
      limit.abort(err)
      reject(err)
    }, timeoutMs)
  })
  try {
    await Promise.race([(async () => def.handler(input, { ...ctx, signal: AbortSignal.any([shutdown, limit.signal]) }))(), timedOut])
  }
  finally {
    clearTimeout(timer)
  }
}

async function executeClaimedJob(state: RuntimeState, job: ClaimedJob, nowFn: () => number): Promise<void> {
  const { cfg, workerId } = state
  const def = getQueue(state, job.queue)
  if (def === undefined) {
    if (!state.releasedOnShutdown && !cfg.store.isClosed())
      await cfg.store.failJob(job.id, workerId, `No handler registered for queue "${job.queue}"`, nowFn())
    return
  }

  let input: unknown
  try {
    const parsed: unknown = parsePayload(job.payload)
    input = def.schema !== undefined ? await validatePayload(job.queue, def.schema, parsed) : parsed
  }
  catch (err) {
    reportError(state, { kind: 'job', name: job.queue, id: job.id, attempt: job.attempts, maxAttempts: job.maxAttempts, error: err })
    if (!state.releasedOnShutdown && !cfg.store.isClosed())
      await cfg.store.failJob(job.id, workerId, errorToMessage(err), nowFn())
    return
  }

  const ctx: Omit<JobContext, 'signal'> = {
    id: job.id,
    queue: job.queue,
    attempt: job.attempts,
    maxAttempts: job.maxAttempts,
    ...(job.key !== undefined ? { key: job.key } : {}),
  }

  try {
    await runHandler(def, input, ctx, state.abortController.signal)
  }
  catch (err) {
    await recordHandlerFailure(state, def, job, err, nowFn)
    return
  }
  // Outside the try above: a store that fails here must not make a finished job count as a failed attempt; its lease runs out and it is claimed again.
  if (!state.releasedOnShutdown && !cfg.store.isClosed())
    await cfg.store.completeJob(job.id, workerId, nowFn())
}

async function recordHandlerFailure(state: RuntimeState, def: RegisteredQueue, job: ClaimedJob, err: unknown, nowFn: () => number): Promise<void> {
  const { cfg, workerId } = state
  const msg = errorToMessage(err)
  reportError(state, { kind: 'job', name: job.queue, id: job.id, attempt: job.attempts, maxAttempts: job.maxAttempts, error: err })
  if (state.releasedOnShutdown || cfg.store.isClosed())
    return
  if (job.attempts < job.maxAttempts && !isNotRetryable(err)) {
    const delayMs = computeBackoffDelay(def.backoff, job.attempts, cfg.backoffBaseMs, cfg.maxBackoffMs)
    const now = nowFn()
    await cfg.store.rescheduleJob(job.id, workerId, now + delayMs, msg, now)
  }
  else {
    await cfg.store.failJob(job.id, workerId, msg, nowFn())
  }
}

// One poll at a time: with a store that answers later, two polls at once would both see a free slot and run past `concurrency`.
function pollAvailableJobs(state: RuntimeState): void {
  if (state.polling !== undefined) {
    state.pollAgain = true
    return
  }
  state.polling = (async () => {
    do {
      state.pollAgain = false
      try {
        await pollStore(state)
      }
      catch (err) {
        reportStoreError(state, 'poll', err)
      }
    } while (state.pollAgain && !state.stopping)
  })().finally(() => {
    state.polling = undefined
  })
}

const PURGE_INTERVAL_MS = 60_000

function purgeFinished(state: RuntimeState): number | Promise<number> {
  const { cfg } = state
  const now = cfg.now()
  state.lastPurgeAt = now
  return cfg.store.purge({ now, completedMs: cfg.retention.completed, failedMs: cfg.retention.failed, scheduleRunsMs: cfg.retention.scheduleRuns })
}

async function pollStore(state: RuntimeState): Promise<void> {
  const { cfg, workerId } = state
  if (state.stopping || cfg.store.isClosed())
    return
  if (cfg.now() - state.lastPurgeAt >= PURGE_INTERVAL_MS)
    await purgeFinished(state)
  const queues = registeredQueueNames(state)
  if (queues.length === 0)
    return

  while (!state.stopping && !cfg.store.isClosed() && state.activeJobs < cfg.concurrency) {
    const now = cfg.now()
    const claimed = await cfg.store.claimNext({
      queues,
      workerId,
      now,
      leaseMs: cfg.leaseMs,
      includeDelayed: false,
      resolveMaxAttempts: (queue, currentMax) => getQueue(state, queue)?.attempts ?? currentMax,
    })
    if (claimed === undefined)
      break
    state.activeJobs++
    acquireLeaseHeartbeat(state)
    const task = executeClaimedJob(state, claimed, cfg.now).catch(err => reportStoreError(state, 'job', err)).finally(() => {
      state.activeJobs--
      releaseLeaseHeartbeat(state)
      state.inFlight.delete(task)
      if (state.started && !state.stopping && !cfg.store.isClosed())
        queueMicrotask(() => pollAvailableJobs(state))
    })
    state.inFlight.add(task)
  }
}

async function runSingleSchedule(state: RuntimeState, schedule: RegisteredSchedule, tickMs: number): Promise<void> {
  const ctx: ScheduleContext = {
    name: schedule.name,
    scheduledAt: new Date(tickMs),
    tickMs,
    timeZone: schedule.timeZone,
    signal: state.abortController.signal,
  }
  let failure: unknown
  try {
    await schedule.handler(ctx)
  }
  catch (err) {
    failure = err ?? new Error('schedule handler rejected')
    reportError(state, { kind: 'schedule', name: schedule.name, error: err })
  }
  if (state.releasedOnShutdown || state.cfg.store.isClosed())
    return
  try {
    await state.cfg.store.finishScheduleTick(schedule.name, tickMs, failure === undefined ? 'completed' : 'failed', failure === undefined ? undefined : errorToMessage(failure), state.cfg.now())
  }
  catch (err) {
    reportStoreError(state, 'schedule', err)
  }
}

async function executeDueSchedules(state: RuntimeState, overrideNow?: number): Promise<number> {
  const { cfg, workerId } = state
  const schedules = registeredSchedules(state)
  if (state.stopping || cfg.store.isClosed() || schedules.length === 0)
    return 0
  const now = overrideNow ?? cfg.now()
  const tickMs = floorToMinute(now)
  const triggered: Promise<void>[] = []

  for (const schedule of schedules) {
    if (state.stopping || cfg.store.isClosed())
      break
    if (state.lastClaimedTickMs.get(schedule.name) === tickMs)
      continue
    if (!matchesCron(schedule.parsed, tickMs, schedule.timeZone))
      continue
    const claimed = await cfg.store.claimScheduleTick(schedule.name, tickMs, workerId, now)
    state.lastClaimedTickMs.set(schedule.name, tickMs)
    if (!claimed)
      continue
    const task = runSingleSchedule(state, schedule, tickMs).finally(() => {
      state.inFlight.delete(task)
    })
    state.inFlight.add(task)
    triggered.push(task)
  }

  if (triggered.length > 0)
    await Promise.allSettled(triggered)
  return triggered.length
}

// The timer skips a tick while the previous one still runs, so a slow handler is not entered twice.
function runDueSchedulesSafely(state: RuntimeState): void {
  if (state.schedulesRunning)
    return
  state.schedulesRunning = true
  executeDueSchedules(state).catch(err => reportStoreError(state, 'schedule', err)).finally(() => {
    state.schedulesRunning = false
  })
}

async function waitForInFlight(state: RuntimeState): Promise<boolean> {
  if (state.inFlight.size === 0)
    return true
  if (state.cfg.shutdownTimeoutMs <= 0)
    return false
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve()
    }, state.cfg.shutdownTimeoutMs)
    unrefTimer(timer)
  })
  await Promise.race([Promise.allSettled([...state.inFlight]), timeoutPromise])
  if (timer !== undefined)
    clearTimeout(timer)
  return !timedOut && state.inFlight.size === 0
}

function newRuntimeState(cfg: JobsRuntimeConfig): RuntimeState {
  return {
    cfg,
    workerId: crypto.randomUUID(),
    localQueues: new Map(),
    localSchedules: new Map(),
    inFlight: new Set(),
    lastClaimedTickMs: new Map(),
    abortController: new AbortController(),
    activeJobs: 0,
    activeLeaseCount: 0,
    lastPurgeAt: Number.NEGATIVE_INFINITY,
    polling: undefined,
    pollAgain: false,
    schedulesRunning: false,
    started: false,
    stopping: false,
    releasedOnShutdown: false,
    shutdownPromise: undefined,
    pollTimer: undefined,
    scheduleTimer: undefined,
    leaseTimer: undefined,
  }
}

export function createJobsRuntime(cfg: JobsRuntimeConfig): JobsRuntime {
  const state = newRuntimeState(cfg)

  async function enqueue<T = unknown>(name: string, data: T, options?: EnqueueOptions): Promise<EnqueueResult> {
    if (cfg.store.isClosed())
      throw new Error(`@prunellejs/jobs: cannot enqueue("${name}") after the jobs store has been closed.`)
    const delayMs = parseDuration(options?.delay)
    const payload = serializePayload(data)
    const def = getQueue(state, name)
    // Validate the JSON-roundtripped copy so raw input stays unmutated for execution and non-JSON values fail fast here.
    if (def?.schema !== undefined)
      await validatePayload(name, def.schema, parsePayload(payload))

    const now = cfg.now()
    const runAt = now + delayMs
    const result = await cfg.store.enqueue({
      id: crypto.randomUUID(),
      queue: name,
      payload,
      key: options?.key,
      dedupWindowMs: parseDuration(options?.dedupWindow, 'dedupWindow'),
      maxAttempts: def?.attempts ?? cfg.defaultAttempts,
      runAt,
      now,
    })

    if (state.started && !state.stopping && !result.deduplicated && runAt <= now)
      queueMicrotask(() => pollAvailableJobs(state))
    return result
  }

  async function drain(options?: DrainOptions): Promise<number> {
    if (cfg.store.isClosed())
      return 0
    const includeDelayed = options?.includeDelayed === true
    const maxJobs = options?.maxJobs ?? Number.POSITIVE_INFINITY
    const nowFn = options?.now !== undefined ? () => options.now! : cfg.now
    let executed = 0

    while (executed < maxJobs && !state.stopping && !cfg.store.isClosed()) {
      const queues = registeredQueueNames(state)
      if (queues.length === 0)
        break
      const claimed = await cfg.store.claimNext({
        queues,
        workerId: state.workerId,
        now: nowFn(),
        leaseMs: cfg.leaseMs,
        includeDelayed,
        resolveMaxAttempts: (queue, currentMax) => getQueue(state, queue)?.attempts ?? currentMax,
      })
      if (claimed === undefined)
        break
      const renewDuringDrain = options?.now === undefined
      if (renewDuringDrain)
        acquireLeaseHeartbeat(state)
      const task = executeClaimedJob(state, claimed, nowFn).finally(() => {
        if (renewDuringDrain)
          releaseLeaseHeartbeat(state)
        state.inFlight.delete(task)
      })
      state.inFlight.add(task)
      await task
      executed++
    }
    return executed
  }

  function start(): void {
    if (state.started || state.stopping || cfg.store.isClosed())
      return
    state.started = true
    state.pollTimer = setInterval(() => pollAvailableJobs(state), cfg.pollIntervalMs)
    unrefTimer(state.pollTimer)
    state.scheduleTimer = setInterval(() => runDueSchedulesSafely(state), cfg.scheduleIntervalMs)
    unrefTimer(state.scheduleTimer)
    queueMicrotask(() => {
      pollAvailableJobs(state)
      runDueSchedulesSafely(state)
    })
  }

  function shutdown(): Promise<void> {
    if (state.shutdownPromise !== undefined)
      return state.shutdownPromise
    state.stopping = true
    state.started = false
    if (state.pollTimer !== undefined) {
      clearInterval(state.pollTimer)
      state.pollTimer = undefined
    }
    if (state.scheduleTimer !== undefined) {
      clearInterval(state.scheduleTimer)
      state.scheduleTimer = undefined
    }

    state.shutdownPromise = (async () => {
      // A poll in the middle of a claim finishes first, so the job it takes is in flight and waited for.
      await state.polling
      if (!(await waitForInFlight(state))) {
        state.releasedOnShutdown = true
        state.abortController.abort(new Error('@prunellejs/jobs: shutdown timeout exceeded'))
      }
      stopLeaseHeartbeat(state)
      if (!cfg.store.isClosed()) {
        await cfg.store.releaseOwnerJobs(state.workerId, cfg.now())
        await cfg.store.close()
      }
    })()
    return state.shutdownPromise
  }

  const service: JobsService = {
    queue<T = unknown>(name: string, handler: (data: T) => void | Promise<void>, options?: JobsQueueOptions) {
      state.localQueues.set(name, {
        name,
        handler: handler as JobHandler<unknown>,
        attempts: normalizeAttempts(options?.attempts, cfg.defaultAttempts),
        backoff: normalizeBackoff(options?.backoff, cfg.defaultBackoff),
        timeoutMs: normalizeTimeout(options?.timeout),
      })
    },
    async enqueue<T = unknown>(name: string, data: T, options?: JobsEnqueueOptions) {
      await enqueue(name, data, options)
    },
    drain: options => drain(options),
  }

  return {
    workerId: state.workerId,
    store: cfg.store,
    service,
    start,
    addSchedule: schedule => void state.localSchedules.set(schedule.name, schedule),
    enqueue,
    drain,
    runDueSchedules: overrideNow => executeDueSchedules(state, overrideNow),
    get: <T = unknown>(id: string) => cfg.store.getJob<T>(id),
    list: <T = unknown>(filter?: JobListFilter) => cfg.store.listJobs<T>(filter),
    stats: () => cfg.store.stats(),
    purge: () => purgeFinished(state),
    async healthCheck() {
      if (!await cfg.store.ping())
        return { ok: false, message: 'jobs store is closed or unreachable' }
      const s = await cfg.store.stats()
      return { ok: true, message: `pending=${s.pending} running=${s.running} failed=${s.failed}` }
    },
    shutdown,
  }
}
