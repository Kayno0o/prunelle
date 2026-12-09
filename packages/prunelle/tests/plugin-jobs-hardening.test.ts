// Hardening of @prunellejs/jobs (#435, #437): the Postgres enqueue race, retention indexes, overlapping schedule ticks, swallowed tick errors and per-server schedules.

import type { SQL } from 'bun'
import type { JobErrorInfo } from '../../plugin-jobs/src/index'
import { Database } from 'bun:sqlite'
import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { createJobs, parseCron } from '../../plugin-jobs/src/index'
import { createJobsRuntime } from '../../plugin-jobs/src/runner'
import { createSqliteJobsStore } from '../../plugin-jobs/src/store'
import { createPostgresJobsStore } from '../../plugin-jobs/src/store-postgres'
import { definePlugin, JOBS_SERVICE } from 'prunelle/config'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { makeTemp, minimalApp } = useTempFixtures()
const MINUTE = 60_000

const runtimeConfig = {
  handleQueues: new Map(),
  pollIntervalMs: 500,
  scheduleIntervalMs: 5,
  concurrency: 1,
  leaseMs: 60_000,
  shutdownTimeoutMs: 50,
  defaultAttempts: 1,
  defaultBackoff: 'fixed',
  backoffBaseMs: 1,
  maxBackoffMs: 1,
  retention: { completed: 86_400_000, failed: 86_400_000, scheduleRuns: 86_400_000 },
} as const

function everyMinute(handler: () => void | Promise<void>) {
  return new Map([['tick', { name: 'tick', cron: '* * * * *', parsed: parseCron('* * * * *'), handler, timeZone: 'UTC' }]])
}

// A `Bun.SQL` that answers the statements of `enqueue` from a script: each insert and each dedup select takes the next answer.
function fakeSql(inserts: number[], selects: Array<Array<{ id: string, run_at: number }>>): SQL {
  const tx = Object.assign(
    (strings: TemplateStringsArray): Promise<unknown> => {
      const text = strings.join('?')
      if (text.includes('insert into prunelle_jobs'))
        return Promise.resolve({ count: inserts.shift() ?? 0 })
      if (text.startsWith('select id, run_at'))
        return Promise.resolve(selects.shift() ?? [])
      return Promise.resolve({ count: 0 })
    },
    { unsafe: async () => [] },
  )
  return Object.assign(() => Promise.resolve([]), { begin: async (work: (tx: unknown) => Promise<unknown>) => work(tx) }) as unknown as SQL
}

const enqueueParams = { id: 'new-id', queue: 'mail', payload: '{}', key: 'k', maxAttempts: 3, runAt: 10, now: 10, dedupWindowMs: 0 }

describe('@prunellejs/jobs hardening (#435, #437)', () => {
  it('a Postgres enqueue whose blocking row cleared before the read inserts again instead of returning an id that was never stored', async () => {
    const store = createPostgresJobsStore(fakeSql([0, 1], [[]]))
    const result = await store.enqueue(enqueueParams)
    expect(result).toEqual({ id: 'new-id', queue: 'mail', runAt: 10, deduplicated: false })
  })

  it('a Postgres enqueue still conflicting after its attempts throws', async () => {
    const store = createPostgresJobsStore(fakeSql([], []))
    await expect(store.enqueue(enqueueParams)).rejects.toThrow('prunelle: @prunellejs/jobs could not enqueue')
  })

  it('a Postgres enqueue that meets a live row returns that row', async () => {
    const store = createPostgresJobsStore(fakeSql([0], [[{ id: 'old-id', run_at: 5 }]]))
    expect(await store.enqueue(enqueueParams)).toEqual({ id: 'old-id', queue: 'mail', runAt: 5, deduplicated: true })
  })

  it('the SQLite store indexes the columns purge filters on', () => {
    const db = new Database(':memory:')
    createSqliteJobsStore(db)
    const names = db.query<{ name: string }, []>("select name from sqlite_master where type = 'index'").all().map(row => row.name)
    expect(names).toContain('idx_prunelle_jobs_purge_completed')
    expect(names).toContain('idx_prunelle_jobs_purge_failed')
    expect(names).toContain('idx_prunelle_job_schedule_runs_started')
  })

  it('a schedule tick that arrives while the previous one still runs is skipped', async () => {
    let clock = Date.UTC(2026, 6, 15, 10, 0, 0)
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const runtime = createJobsRuntime({
      ...runtimeConfig,
      store: createSqliteJobsStore(':memory:'),
      handleSchedules: everyMinute(async () => {
        calls++
        await gate
      }),
      now: () => clock,
    })
    runtime.start()
    try {
      await Bun.sleep(40)
      expect(calls).toBe(1)
      clock += MINUTE
      await Bun.sleep(40)
      expect(calls).toBe(1)
      release()
      await Bun.sleep(40)
      expect(calls).toBe(2)
    }
    finally {
      release()
      await runtime.shutdown()
    }
  })

  it('a store that fails to record the end of a schedule tick is reported through onError', async () => {
    const real = createSqliteJobsStore(':memory:')
    const store = new Proxy(real, {
      get(target, prop) {
        if (prop === 'finishScheduleTick')
          return () => Promise.reject(new Error('disk full'))
        const value = Reflect.get(target, prop)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const errors: JobErrorInfo[] = []
    const runtime = createJobsRuntime({ ...runtimeConfig, store, handleSchedules: everyMinute(() => {}), now: Date.now, onError: info => errors.push(info) })
    try {
      await runtime.runDueSchedules(Date.UTC(2026, 6, 15, 10, 0, 0))
      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatchObject({ kind: 'store', name: 'schedule' })
    }
    finally {
      await runtime.shutdown()
    }
  })

  it('a schedule a plugin adds through JOBS_SERVICE leaves with its server, and a server starting over a running one replaces it', async () => {
    const jobs = createJobs({ db: join(makeTemp('prunelle-jobs-restart-'), 'jobs.db'), autoStart: false })
    let ran = 0
    const adder = definePlugin({
      name: 'adder',
      after: ['@prunellejs/jobs'],
      server(api) {
        api.inject(JOBS_SERVICE)?.schedule?.('adder', '* * * * *', () => {
          ran++
        })
      },
    })
    const first = await testApp({ root: minimalApp(), plugins: [jobs, adder] })
    // The first server is still up when the second starts.
    const second = await testApp({ root: minimalApp(), plugins: [jobs] })
    try {
      expect(await jobs.runDueSchedules(Date.UTC(2026, 6, 15, 10, 0, 0))).toBe(0)
      expect(ran).toBe(0)
    }
    finally {
      await second.dispose()
      await first.dispose()
    }
  })
})
