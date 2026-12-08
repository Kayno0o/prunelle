---
title: "@prunellejs/jobs"
description: Durable bun:sqlite job queues and single-process cron schedules with Standard Schema validation, dedup keys, retries, backoff, and drainJobs() testing.
section: plugins
order: 11
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/jobs` adds durable background job queues and timezone-aware cron schedules backed directly by `bun:sqlite` — **zero external dependencies**, no Redis or broker sidecar, and deterministic in-process execution inside `testApp()`.

## Setup

`createJobs()` returns a single object that is both the `PrunellePlugin` (`enforce: 'pre'`, registered in `prunelle.config.ts`) and the handle your routes and server actions import:

```ts
// src/jobs.ts
import { createJobs } from '@prunellejs/jobs'
import { z } from 'zod'

export const jobs = createJobs({
  db: 'data/jobs.db',
  concurrency: 4,
  defaultAttempts: 3,
  defaultBackoff: 'exponential',
})

const welcomeSchema = z.object({ userId: z.string(), email: z.string().email() })

jobs.queue('welcome', welcomeSchema, async (data, ctx) => {
  await sendWelcomeEmail(data.email, ctx.attempt)
}, { attempts: 5, backoff: 'exponential' })

jobs.schedule('nightly-cleanup', '0 3 * * *', async () => {
  await pruneExpiredTokens()
}, { timeZone: 'Europe/Paris' })
```

Register `jobs` in `prunelle.config.ts`:

```ts
// prunelle.config.ts
import { defineConfig } from 'prunelle/config'
import { jobs } from './src/jobs'

export default defineConfig({
  plugins: [jobs],
})
```

| Option | Default | Purpose |
| :--- | :--- | :--- |
| `db` | the app's `store`, else `':memory:'` | SQLite file path (resolved relative to the app root inside `server(api)`, created with `0600` permissions) or an existing `bun:sqlite` `Database` instance. Left out, jobs use the SQLite file or Postgres database `store` names in `prunelle.config.ts`: on Postgres several machines share one queue and a job runs on one of them. `jobs.get()`, `list()`, `stats()` and `purge()` return a value or a promise, so `await` them. |
| `allowMemoryInProd` | `false` | Opt-in escape hatch; otherwise `requires()` refuses an in-memory database in `NODE_ENV=production` with a fix naming `createJobs({ db: 'data/jobs.db' })`. |
| `pollIntervalMs` | `500` | Worker queue polling interval in milliseconds. |
| `scheduleIntervalMs` | `1000` | Background cron check interval in milliseconds. |
| `concurrency` | `4` | Maximum concurrent jobs running in a single worker process. |
| `leaseMs` | `60_000` | Running-job lease duration (renewed automatically while the worker is alive) before a crashed worker's claim is automatically reclaimed. |
| `shutdownTimeoutMs` | `5000` | Maximum wait during `onShutdown()` for in-flight jobs to finish before releasing remaining claims back to `pending`. |
| `defaultAttempts` | `3` | Default maximum attempts per job before marking it `failed`. |
| `defaultBackoff` | `'exponential'` | `'exponential'`, `'fixed'`, or a fixed delay in ms (`backoffBaseMs`: `1000`). Every strategy is capped at `maxBackoffMs` (`3_600_000`) and then jittered, see Retries & backoff below. |
| `retention` | `{ completed: '1d', failed: '7d', scheduleRuns: '7d' }` | How long finished jobs and cron tick records are kept before the worker deletes them. A duration, or `false` to keep that kind forever. See Retention & personal data below. |
| `autoStart` | `true` (off in `NODE_ENV=test`) | Starts poll and cron loops in `server(api)`. Disabled in tests so `drainJobs(app)` stays deterministic. |
| `now` | `Date.now` | Optional clock function for deterministic time control. |
| `onError` | `undefined` | Callback notified whenever a job or schedule handler throws, and (`kind: 'store'`, `name` of `poll`, `lease`, `schedule` or `job`) when the jobs store fails inside a background loop. The loops keep their interval and retry on the next tick. |

## Queues, Standard Schema validation & deduplication

Define queues with either an explicit TypeScript type or any Standard Schema validator (Zod, Valibot, ArkType, TypeBox). Standard Schema queues infer `data` statically and validate the JSON-roundtripped payload both at `enqueue()` time and before execution, throwing `JobValidationError` (with `.issues` and `.fieldErrors`) on invalid input — so transforming schemas (such as ISO string to `Date`) receive the raw payload at execution time, top-level `undefined` round-trips cleanly, and values that do not survive JSON fail fast at `enqueue()`:

```ts
// Positional schema form
jobs.queue('emails', emailSchema, async (data, ctx) => {
  // `data` is inferred from emailSchema
}, { attempts: 5, backoff: 'exponential' })

// Options schema form
jobs.queue('emails', async (data, ctx) => {
  // ...
}, { schema: emailSchema, attempts: 5, backoff: 'fixed' })

// Explicit type without runtime schema
jobs.queue<{ orderId: string }>('invoice', async (data) => {
  await generateInvoice(data.orderId)
})
```

Enqueue work from any route, action, or middleware with optional delays and per-queue deduplication keys:

```ts
const result = await jobs.enqueue(
  'welcome',
  { userId: user.id, email: user.email },
  { delay: '5s', key: `welcome:${user.id}` },
)
// result: { id, queue, runAt, deduplicated }
```

- **`delay`**: Accepts milliseconds or a duration string (`'500ms'`, `'5s'`, `'10m'`, `'2h'`, `'1d'`).
- **`key`**: Enforced by a SQLite unique index per queue while the job is `pending` or `running`, so deduplication survives process restarts. Re-enqueuing the same key returns `{ id, queue, runAt, deduplicated: true }` without creating a duplicate job. The key is free again as soon as the job completes or fails, so `welcome:${id}` or `daily-report` can be enqueued again the next time. Keep personal data out of keys (use an id, not an email): the key stays on the finished row until it is purged.
- **`dedupWindow`**: Pass a duration (`{ key, dedupWindow: '1h' }`) to keep the key taken for that long after its job finished, so a repeat inside the window is still a no-op. The window is persisted on the job row, so a later `enqueue()` with the same `key` respects it even without repeating `dedupWindow`. A window longer than the `retention` of the finished job is cut short when that row is purged.
- **Retries & backoff**: Failed handlers are rescheduled up to `attempts` using `'exponential'` (starting at `backoffBaseMs`), `'fixed'`, or a literal millisecond number. Each delay is capped at `maxBackoffMs`, whatever the strategy, then jittered to between half of it and all of it, so the retries of one outage do not land at the same instant. A handler that throws an error with `retryable: false` is not rescheduled: the job is marked `failed` at once, for a step that may already have taken effect.
- **`timeout`**: Sets a time limit per run on a queue, in milliseconds or a duration string (`{ timeout: '5m' }`). A run past it sees `ctx.signal` abort and counts as a failed attempt, retried with the queue's backoff. There is no limit by default, and a live worker keeps renewing a running job's lease, so a handler that never settles holds its job until the process stops: set one on any queue whose handler waits on the network. A handler that ignores `ctx.signal` keeps running after the limit, so pass the signal on to `fetch()` and the like.

## Delivery guarantees

Jobs run **at least once**. A worker that crashes or loses its lease after a handler's side effect but before the job is marked completed gives the job to another run, so a handler must be safe to run twice: make the step idempotent, or fail it for good with `retryable: false` when it must never repeat (a mail the provider may have sent). A `key` stops two jobs being queued, not one job running twice.

## Retention & personal data

A payload often holds personal data, so the store does not keep it longer than it must:

- A **completed** job's payload is cleared the moment it completes (`jobs.get(id).data` is then `null`), and its row is deleted after `retention.completed` (default `'1d'`).
- A **failed** job keeps its payload so it can be inspected and replayed, and is deleted after `retention.failed` (default `'7d'`).
- Cron tick records (`prunelle_job_schedule_runs`) are deleted after `retention.scheduleRuns` (default `'7d'`).
- The worker purges every minute. `jobs.purge()` does it at once and returns the number of jobs deleted, for an erasure request or a test.

```ts
createJobs({ db: 'data/jobs.db', retention: { completed: '1h', failed: '30d' } })
```

Pass `false` for a kind to keep it forever. Retention only reaches finished jobs: a pending or running job is never deleted.

## Single-process cron schedules (`schedule()`)

Register recurring schedules with standard 5-field cron expressions (`minute hour dom month dow`) or macros (`@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`):

```ts
jobs.schedule('weekly-digest', '0 9 * * MON', async (ctx) => {
  await sendWeeklyDigest(ctx.scheduledAt)
}, { timeZone: 'Europe/Paris' })
```

- **IANA timezones**: Expressions are evaluated in `timeZone` (default `'UTC'`) via `Intl.DateTimeFormat`, handling daylight saving transitions cleanly — fixed-hour schedules skipped by a spring-forward gap run at the next valid instant and repeated autumn hours run once, while wildcard-hour schedules (`0 * * * *`) keep running once per real hour. Both `cronExpr` and `timeZone` are validated eagerly on registration.
- **Multi-process single-execution lock**: Each `(schedule_name, tick_ms)` tick is claimed atomically in SQLite (`WAL` + `BEGIN IMMEDIATE` + primary key), ensuring two worker processes sharing the same SQLite file never execute the same tick twice.
- **Missed ticks are not caught up**: a tick is only run by a worker that is alive during that minute. If every process is down at 03:00, the `0 3 * * *` run of that day is skipped, not replayed at the next start. A schedule that must not be missed should enqueue a job the next run can find work for (for example "everything not yet reported"), rather than rely on one tick.

## Lifecycle, health check & `@prunellejs/mail` integration

Inside `server(api)`, `@prunellejs/jobs`:

1. Opens the SQLite store (and provides `JOBS_SERVICE` from `prunelle/config`).
2. Registers `api.healthCheck('jobs', ...)` so `/_pru/health` reports `503` if the store becomes unhealthy.
3. Registers `api.onShutdown()` to stop claiming new work, wait up to `shutdownTimeoutMs` for in-flight jobs to finish, release any unfinished claims back to `pending`, and close the database it opened.

When [`@prunellejs/mail`](/docs/plugins/ecosystem#prunellejs-mail) is also registered in `prunelle.config.ts`, it automatically injects `JOBS_SERVICE`, registers a `mail.deliver` queue, and enqueues failed email deliveries for durable background retries keyed by `mail.id` — no extra wiring required.

Outside a Prunelle server (for example in a one-off script), the store opens lazily on the first call; call `await jobs.dispose()` when finished.

## Deterministic testing (`drainJobs()`)

Because `autoStart` defaults to `false` under `NODE_ENV=test`, background timers never race your assertions. Call `drainJobs()` with a `TestApp` (`testApp()`), a `PrunelleApp` (`createServer()`), or a `Jobs` handle — it resolves `JOBS_SERVICE` automatically across bundled server modules and returns the number of executed jobs:

```ts
import { drainJobs } from '@prunellejs/jobs'
import { expect, test } from 'bun:test'
import { testApp } from 'prunelle/test'

test('enqueues and sends welcome job on signup', async () => {
  await using app = await testApp({ root: process.cwd() })
  await app.post('/signup', { email: 'ada@example.com' })

  const ran = await drainJobs(app, { includeDelayed: true })
  expect(ran).toBe(1)
})
```

Pass `now` to test delayed jobs or cron ticks at a specific timestamp, and `maxJobs` to bound draining when a handler enqueues follow-up jobs.
