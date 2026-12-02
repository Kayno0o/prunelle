// Tests for @prunellejs/jobs retention, dedup release, backoff jitter and idle polling (#314).

import { afterAll, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeBackoffDelay, createJobs } from '../../plugin-jobs/src/index'
import { createSqliteJobsStore } from '../../plugin-jobs/src/store'

const DAY = 86_400_000
const T0 = 1_700_000_000_000
const tempDirs: string[] = []

function dbFile(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return join(dir, 'jobs.db')
}

afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

describe('@prunellejs/jobs retention (#314)', () => {
  it('clears the payload of a completed job and purges finished jobs after their retention', async () => {
    const path = dbFile('prunelle-jobs-retention-')
    let clock = T0
    const jobs = createJobs({ db: path, now: () => clock })
    jobs.queue('ok', () => {})
    jobs.queue('broken', () => {
      throw new Error('nope')
    }, { attempts: 1 })
    try {
      const ok = await jobs.enqueue('ok', { email: 'ada@example.test' })
      const bad = await jobs.enqueue('broken', { email: 'grace@example.test' })
      await jobs.drain()

      const raw = new Database(path)
      expect(raw.query<{ payload: string }, [string]>('SELECT payload FROM prunelle_jobs WHERE id = ?').get(ok.id)?.payload).toBe('null')
      expect(raw.query<{ payload: string }, [string]>('SELECT payload FROM prunelle_jobs WHERE id = ?').get(bad.id)?.payload).toContain('grace')
      raw.close()

      clock = T0 + DAY - 1
      expect(await jobs.purge()).toBe(0)
      clock = T0 + DAY + 1
      expect(await jobs.purge()).toBe(1)
      expect(await jobs.get(ok.id)).toBeUndefined()
      expect((await jobs.get(bad.id))?.status).toBe('failed')

      clock = T0 + 7 * DAY + 1
      expect(await jobs.purge()).toBe(1)
      expect(await jobs.get(bad.id)).toBeUndefined()
    }
    finally {
      await jobs.dispose()
    }
  })

  it('honours a custom retention and keeps rows when it is false', async () => {
    let clock = T0
    const jobs = createJobs({ now: () => clock, retention: { completed: '1h', failed: false } })
    jobs.queue('ok', () => {})
    jobs.queue('broken', () => {
      throw new Error('nope')
    }, { attempts: 1 })
    try {
      const ok = await jobs.enqueue('ok', {})
      const bad = await jobs.enqueue('broken', {})
      await jobs.drain()
      clock = T0 + 3_600_001
      await jobs.purge()
      expect(await jobs.get(ok.id)).toBeUndefined()
      clock = T0 + 365 * DAY
      await jobs.purge()
      expect((await jobs.get(bad.id))?.status).toBe('failed')
    }
    finally {
      await jobs.dispose()
    }
  })

  it('purges old schedule ticks so the table does not grow forever', async () => {
    const path = dbFile('prunelle-jobs-ticks-')
    let clock = T0
    const jobs = createJobs({ db: path, now: () => clock })
    jobs.schedule('every-minute', '* * * * *', () => {})
    try {
      for (let i = 0; i < 5; i++)
        await jobs.runDueSchedules(T0 + i * 60_000)
      const count = () => {
        const raw = new Database(path)
        const n = raw.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM prunelle_job_schedule_runs').get()!.n
        raw.close()
        return n
      }
      expect(count()).toBe(5)
      clock = T0 + 8 * DAY
      await jobs.purge()
      expect(count()).toBe(0)
    }
    finally {
      await jobs.dispose()
    }
  })

  it('rejects an invalid retention', () => {
    expect(() => createJobs({ retention: { completed: -1 } })).toThrow(/retention/)
  })
})

describe('@prunellejs/jobs dedup keys (#314)', () => {
  it('frees a key once its job completes or fails', async () => {
    const jobs = createJobs()
    jobs.queue('daily-report', () => {})
    jobs.queue('flop', () => {
      throw new Error('x')
    }, { attempts: 1 })
    try {
      const first = await jobs.enqueue('daily-report', {}, { key: 'daily-report' })
      expect((await jobs.enqueue('daily-report', {}, { key: 'daily-report' })).deduplicated).toBe(true)
      await jobs.drain()
      const second = await jobs.enqueue('daily-report', {}, { key: 'daily-report' })
      expect(second.deduplicated).toBe(false)
      expect(second.id).not.toBe(first.id)

      await jobs.enqueue('flop', {}, { key: 'k' })
      await jobs.drain()
      expect((await jobs.enqueue('flop', {}, { key: 'k' })).deduplicated).toBe(false)
    }
    finally {
      await jobs.dispose()
    }
  })

  it('keeps a key held for dedupWindow after the job finished', async () => {
    let clock = T0
    const jobs = createJobs({ now: () => clock })
    jobs.queue('welcome', () => {})
    try {
      await jobs.enqueue('welcome', {}, { key: 'welcome:1', dedupWindow: '1h' })
      await jobs.drain()
      clock = T0 + 30 * 60_000
      expect((await jobs.enqueue('welcome', {}, { key: 'welcome:1', dedupWindow: '1h' })).deduplicated).toBe(true)
      clock = T0 + 3_600_001
      expect((await jobs.enqueue('welcome', {}, { key: 'welcome:1', dedupWindow: '1h' })).deduplicated).toBe(false)
    }
    finally {
      await jobs.dispose()
    }
  })
})

describe('@prunellejs/jobs backoff (#314)', () => {
  it('jitters every strategy and never passes maxBackoffMs', () => {
    for (const strategy of ['exponential', 'fixed', 5000] as const) {
      const low = computeBackoffDelay(strategy, 3, 1000, 10_000, () => 0)
      const high = computeBackoffDelay(strategy, 3, 1000, 10_000, () => 0.999999)
      expect(low).toBeLessThan(high)
      expect(high).toBeLessThanOrEqual(strategy === 'fixed' ? 1000 : strategy === 5000 ? 5000 : 4000)
    }
    expect(computeBackoffDelay(60_000, 1, 1000, 10_000, () => 0.999999)).toBeLessThanOrEqual(10_000)
    expect(computeBackoffDelay('exponential', 40, 1000, 10_000, () => 0.999999)).toBeLessThanOrEqual(10_000)
    expect(computeBackoffDelay('fixed', 1, 50_000, 10_000, () => 0.999999)).toBeLessThanOrEqual(10_000)
  })
})

describe('@prunellejs/jobs idle polling (#314)', () => {
  it('does not take the write lock when no job is due', () => {
    const path = dbFile('prunelle-jobs-idle-')
    const db = new Database(path)
    const store = createSqliteJobsStore(db)
    const blocker = new Database(path)
    blocker.exec('PRAGMA busy_timeout = 0')
    db.exec('PRAGMA busy_timeout = 0')
    blocker.exec('BEGIN IMMEDIATE')
    try {
      const claimed = store.claimNext({
        queues: ['q'],
        workerId: 'w',
        now: T0,
        leaseMs: 1000,
        includeDelayed: false,
        resolveMaxAttempts: (_q, max) => max,
      })
      expect(claimed).toBeUndefined()
    }
    finally {
      blocker.exec('ROLLBACK')
      blocker.close()
      store.close()
      db.close()
    }
  })
})
