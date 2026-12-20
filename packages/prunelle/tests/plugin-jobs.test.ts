// Tests for @prunellejs/jobs (#9): durable SQLite queue, dedup keys, retries/backoff,
// Standard Schema validation, cron + IANA timeZone + multi-process lock, graceful shutdown,
// @prunellejs/mail integration via JOBS_SERVICE, and drainJobs() in testApp().

import type { SentMail } from '../../plugin-mail/src/index'
import type { StandardSchemaV1 } from '../src/server/index'
import { describe, expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  assertValidTimeZone,
  createJobs,
  drainJobs,
  JobValidationError,
  matchesCron,
  nextCronTick,
  parseCron,
  parseDuration,
} from '../../plugin-jobs/src/index'
import { createJobsRuntime } from '../../plugin-jobs/src/runner'
import { createSqliteJobsStore } from '../../plugin-jobs/src/store'
import { createMailer } from '../../plugin-mail/src/index'
import { testApp } from '../src/test/index'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const { makeTemp, minimalApp } = useTempFixtures()

const emailPayloadSchema: StandardSchemaV1<{ email: string, count: number | string }, { email: string, count: number }> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate(value) {
      if (typeof value !== 'object' || value === null)
        return { issues: [{ message: 'expected object' }] }
      const rec = value as Record<string, unknown>
      if (typeof rec.email !== 'string' || !rec.email.includes('@'))
        return { issues: [{ message: 'valid email required', path: [{ key: 'email' }] }] }
      const count = typeof rec.count === 'number' ? rec.count : Number(rec.count)
      if (!Number.isInteger(count) || count < 1)
        return { issues: [{ message: 'positive integer count required', path: [{ key: 'count' }] }] }
      return { value: { email: rec.email.trim().toLowerCase(), count } }
    },
  },
}

describe('@prunellejs/jobs (#9)', () => {
  describe('duration parsing & delays', () => {
    it('parses ms and duration strings and rejects invalid delays', () => {
      expect(parseDuration(undefined)).toBe(0)
      expect(parseDuration(250)).toBe(250)
      expect(parseDuration('500ms')).toBe(500)
      expect(parseDuration('5s')).toBe(5_000)
      expect(parseDuration('10m')).toBe(600_000)
      expect(parseDuration('2h')).toBe(7_200_000)
      expect(parseDuration('1d')).toBe(86_400_000)

      expect(() => parseDuration(-1)).toThrow(RangeError)
      expect(() => parseDuration(Number.NaN)).toThrow(RangeError)
      expect(() => parseDuration('5w' as unknown as '5s')).toThrow(RangeError)
    })

    it('respects delay until due unless includeDelayed: true or now advances', async () => {
      let clock = 1_700_000_000_000
      const ran: string[] = []
      const jobs = createJobs({ now: () => clock })
      jobs.queue<{ label: string }>('delayed', (data) => {
        ran.push(data.label)
      })

      try {
        await jobs.enqueue('delayed', { label: 'now' })
        await jobs.enqueue('delayed', { label: 'later-5s' }, { delay: '5s' })
        await jobs.enqueue('delayed', { label: 'later-10m' }, { delay: '10m' })

        expect(await jobs.drain()).toBe(1)
        expect(ran).toEqual(['now'])

        clock += 5_000
        expect(await jobs.drain()).toBe(1)
        expect(ran).toEqual(['now', 'later-5s'])

        expect(await jobs.drain({ includeDelayed: true })).toBe(1)
        expect(ran).toEqual(['now', 'later-5s', 'later-10m'])
      }
      finally {
        await jobs.dispose()
      }
    })
  })

  describe('durable SQLite persistence, restarts & stale leases', () => {
    it('persists queued jobs across restarts on a file SQLite database', async () => {
      const dir = makeTemp('prunelle-jobs-persist-')
      const dbPath = join(dir, 'nested/jobs.db')

      const first = createJobs({ db: dbPath })
      const enqueued = await first.enqueue('emails', { to: 'ada@example.test' })
      expect(enqueued.deduplicated).toBe(false)
      expect((await first.stats()).pending).toBe(1)
      await first.dispose()

      const processed: Array<{ to: string }> = []
      const second = createJobs({ db: dbPath })
      second.queue<{ to: string }>('emails', (data) => {
        processed.push(data)
      })
      try {
        expect(await second.drain()).toBe(1)
        expect(processed).toEqual([{ to: 'ada@example.test' }])
        const rec = (await second.get<{ to: string }>(enqueued.id))
        expect(rec?.status).toBe('completed')
        expect(rec?.attempts).toBe(1)
        expect(rec?.completedAt).toBeDefined()
      }
      finally {
        await second.dispose()
      }
    })

    it('reclaims stale-leased running jobs after a simulated worker crash and dead-letters exhausted leases', async () => {
      const dir = makeTemp('prunelle-jobs-lease-')
      const dbPath = join(dir, 'jobs.db')
      const baseTime = 1_700_000_000_000

      const writer = createJobs({ db: dbPath, now: () => baseTime })
      const job1 = await writer.enqueue('work', { n: 1 })
      const job2 = await writer.enqueue('work', { n: 2 })
      await writer.dispose()

      // Simulate crashed worker leaving job1 with attempts=1/3 (reclaimable) and job2 with attempts=3/3 (exhausted)
      const rawDb = new Database(dbPath)
      rawDb.run(
        `UPDATE prunelle_jobs SET status = 'running', attempts = 1, max_attempts = 3, lease_owner = 'dead-worker', lease_expires_at = ? WHERE id = ?`,
        [baseTime + 1000, job1.id],
      )
      rawDb.run(
        `UPDATE prunelle_jobs SET status = 'running', attempts = 3, max_attempts = 3, lease_owner = 'dead-worker', lease_expires_at = ? WHERE id = ?`,
        [baseTime + 1000, job2.id],
      )
      rawDb.close()

      const handled: number[] = []
      const recovered = createJobs({ db: dbPath, now: () => baseTime + 5000 })
      recovered.queue<{ n: number }>('work', (data) => {
        handled.push(data.n)
      })
      try {
        expect(await recovered.drain()).toBe(1)
        expect(handled).toEqual([1])
        expect((await recovered.get(job1.id))?.status).toBe('completed')
        expect((await recovered.get(job1.id))?.attempts).toBe(2)
        expect((await recovered.get(job2.id))?.status).toBe('failed')
        expect((await recovered.get(job2.id))?.lastError).toContain('lease expired')
      }
      finally {
        await recovered.dispose()
      }
    })

    it('renews leases for live handlers that outlive leaseMs so they run once and complete (#148)', async () => {
      const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
      const jobs = createJobs({ leaseMs: 60, pollIntervalMs: 15, concurrency: 4, shutdownTimeoutMs: 1500 })
      const log: string[] = []
      jobs.queue('slow-multi', async (_d, ctx) => {
        log.push(`multi:start:${ctx.attempt}`)
        await sleep(220)
        log.push(`multi:end:${ctx.attempt}`)
      }, { attempts: 3 })
      jobs.queue('slow-single', async (_d, ctx) => {
        log.push(`single:start:${ctx.attempt}`)
        await sleep(220)
        log.push(`single:end:${ctx.attempt}`)
      }, { attempts: 1 })

      try {
        const multi = await jobs.enqueue('slow-multi', {})
        const single = await jobs.enqueue('slow-single', {})
        jobs.start()
        const deadline = Date.now() + 2000
        while (Date.now() < deadline && ((await jobs.get(multi.id))?.status === 'pending' || (await jobs.get(multi.id))?.status === 'running' || (await jobs.get(single.id))?.status === 'pending' || (await jobs.get(single.id))?.status === 'running'))
          await sleep(20)

        expect((await jobs.get(multi.id))?.status).toBe('completed')
        expect((await jobs.get(multi.id))?.attempts).toBe(1)
        expect((await jobs.get(multi.id))?.lastError).toBeUndefined()
        expect((await jobs.get(single.id))?.status).toBe('completed')
        expect((await jobs.get(single.id))?.attempts).toBe(1)
        expect((await jobs.get(single.id))?.lastError).toBeUndefined()
        expect(log.filter(e => e.startsWith('multi:'))).toEqual(['multi:start:1', 'multi:end:1'])
        expect(log.filter(e => e.startsWith('single:'))).toEqual(['single:start:1', 'single:end:1'])
      }
      finally {
        await jobs.dispose()
      }
    })

    it('aborts a run past the queue timeout and counts it as a failed attempt, so a handler that never settles cannot hold its job (#309)', async () => {
      const jobs = createJobs({ leaseMs: 60, shutdownTimeoutMs: 200 })
      const aborted: number[] = []
      jobs.queue('stuck', (_d, ctx) => new Promise<void>(() => {
        ctx.signal.addEventListener('abort', () => aborted.push(ctx.attempt))
      }), { attempts: 2, backoff: 0, timeout: '40ms' })

      try {
        const job = await jobs.enqueue('stuck', {})
        await jobs.drain()
        expect(aborted).toEqual([1, 2])
        expect((await jobs.get(job.id))?.status).toBe('failed')
        expect((await jobs.get(job.id))?.attempts).toBe(2)
        expect((await jobs.get(job.id))?.lastError).toContain('40ms')
        expect(() => jobs.queue('bad', () => {}, { timeout: 0 })).toThrow(/timeout/)
      }
      finally {
        await jobs.dispose()
      }
    })

    it('keeps a live slow job from being stolen by a second worker sharing the same SQLite DB (#148)', async () => {
      const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
      const dir = makeTemp('prunelle-jobs-multi-worker-lease-')
      const dbPath = join(dir, 'jobs.db')
      const runs: string[] = []

      // Wide enough to survive event-loop stalls under parallel test load while still exercising multiple lease renewals (600ms > 250ms lease).
      const workerA = createJobs({ db: dbPath, leaseMs: 250, pollIntervalMs: 500, concurrency: 1, shutdownTimeoutMs: 2000 })
      const workerB = createJobs({ db: dbPath, leaseMs: 250, pollIntervalMs: 40, concurrency: 2, shutdownTimeoutMs: 2000 })

      workerA.queue('slow', async (_d, ctx) => {
        runs.push(`A:${ctx.attempt}`)
        await sleep(600)
      }, { attempts: 3 })
      workerB.queue('slow', async (_d, ctx) => {
        runs.push(`B:${ctx.attempt}`)
        await sleep(600)
      }, { attempts: 3 })

      try {
        const job = await workerA.enqueue('slow', {})
        workerA.start()
        // Wait until workerA has claimed the job before starting workerB.
        const claimDeadline = Date.now() + 3000
        while (Date.now() < claimDeadline && (await workerA.get(job.id))?.status !== 'running')
          await sleep(10)
        expect((await workerA.get(job.id))?.status).toBe('running')

        workerB.start()
        const doneDeadline = Date.now() + 5000
        while (Date.now() < doneDeadline && (await workerA.get(job.id))?.status !== 'completed')
          await sleep(25)

        expect((await workerA.get(job.id))?.status).toBe('completed')
        expect((await workerA.get(job.id))?.attempts).toBe(1)
        expect(runs).toEqual(['A:1'])
      }
      finally {
        await workerB.dispose()
        await workerA.dispose()
      }
    })
  })

  describe('deduplication by key', () => {
    it('deduplicates across pending, completed, and server restarts without colliding across queues', async () => {
      const dir = makeTemp('prunelle-jobs-dedup-')
      const dbPath = join(dir, 'jobs.db')

      const calls: string[] = []
      const first = createJobs({ db: dbPath })
      first.queue<{ id: string }>('receipt', (d) => {
        calls.push(`receipt:${d.id}`)
      })
      first.queue<{ id: string }>('invoice', (d) => {
        calls.push(`invoice:${d.id}`)
      })

      const a = await first.enqueue('receipt', { id: 'ord-1' }, { key: 'ord-1' })
      const dupPending = await first.enqueue('receipt', { id: 'ord-1' }, { key: 'ord-1' })
      const otherQueue = await first.enqueue('invoice', { id: 'ord-1' }, { key: 'ord-1' })

      expect(a.deduplicated).toBe(false)
      expect(dupPending.deduplicated).toBe(true)
      expect(dupPending.id).toBe(a.id)
      expect(otherQueue.deduplicated).toBe(false)

      expect(await first.drain()).toBe(2)
      expect(calls).toEqual(['receipt:ord-1', 'invoice:ord-1'])

      // A pending key held across a restart still deduplicates; the key is free once the job completes (#314)
      const pendingAcrossRestart = await first.enqueue('receipt', { id: 'ord-2' }, { key: 'ord-2' })
      await first.dispose()

      const restartedCalls: string[] = []
      const second = createJobs({ db: dbPath })
      second.queue<{ id: string }>('receipt', (d) => {
        restartedCalls.push(d.id)
      })
      try {
        const dupAfterRestart = await second.enqueue('receipt', { id: 'ord-2' }, { key: 'ord-2' })
        expect(dupAfterRestart.deduplicated).toBe(true)
        expect(dupAfterRestart.id).toBe(pendingAcrossRestart.id)
        expect(await second.drain()).toBe(1)
        expect(restartedCalls).toEqual(['ord-2'])
        expect((await second.enqueue('receipt', { id: 'ord-2' }, { key: 'ord-2' })).deduplicated).toBe(false)
      }
      finally {
        await second.dispose()
      }
    })
  })

  describe('retries, backoff strategies & dead-lettering', () => {
    it('retries with exponential backoff and succeeds before max attempts', async () => {
      using _noJitter = spyOn(Math, 'random').mockReturnValue(1)
      let clock = 1_700_000_000_000
      let seenAttempts = 0
      const jobs = createJobs({ now: () => clock, backoffBaseMs: 1000 })
      jobs.queue<{ id: string }>('flaky', (_data, ctx) => {
        seenAttempts = ctx.attempt
        if (ctx.attempt < 3)
          throw new Error(`boom-${ctx.attempt}`)
      }, { attempts: 4, backoff: 'exponential' })

      try {
        const enq = await jobs.enqueue('flaky', { id: '1' })

        // Attempt 1 fails -> scheduled at +1000ms
        expect(await jobs.drain()).toBe(1)
        const after1 = (await jobs.get(enq.id))!
        expect(after1.status).toBe('pending')
        expect(after1.attempts).toBe(1)
        expect(after1.runAt).toBe(clock + 1000)
        expect(after1.lastError).toBe('boom-1')

        // Not due yet at +500ms
        clock += 500
        expect(await jobs.drain()).toBe(0)

        // Attempt 2 fails at +1000ms -> scheduled at +2000ms
        clock += 500
        expect(await jobs.drain()).toBe(1)
        const after2 = (await jobs.get(enq.id))!
        expect(after2.status).toBe('pending')
        expect(after2.attempts).toBe(2)
        expect(after2.runAt).toBe(clock + 2000)
        expect(after2.lastError).toBe('boom-2')

        // Attempt 3 succeeds at +2000ms
        clock += 2000
        expect(await jobs.drain()).toBe(1)
        expect(seenAttempts).toBe(3)
        expect((await jobs.get(enq.id))?.status).toBe('completed')
      }
      finally {
        await jobs.dispose()
      }
    })

    it('supports fixed and numeric backoff and marks permanently failed jobs with lastError', async () => {
      using _noJitter = spyOn(Math, 'random').mockReturnValue(1)
      let clock = 1_700_000_000_000
      const errors: string[] = []
      const jobs = createJobs({
        now: () => clock,
        backoffBaseMs: 500,
        onError: info => errors.push(`${info.name}#${info.attempt}:${info.error instanceof Error ? info.error.message : String(info.error)}`),
      })

      jobs.queue('fixed-fail', () => {
        throw new Error('always broken')
      }, { attempts: 2, backoff: 'fixed' })

      jobs.queue('numeric-fail', () => {
        throw new Error('numeric boom')
      }, { attempts: 3, backoff: 250 })

      try {
        const jFixed = await jobs.enqueue('fixed-fail', {})
        const jNum = await jobs.enqueue('numeric-fail', {})

        expect(await jobs.drain()).toBe(2)
        expect((await jobs.get(jFixed.id))?.runAt).toBe(clock + 500)
        expect((await jobs.get(jNum.id))?.runAt).toBe(clock + 250)

        // Drain all remaining retries including delayed
        expect(await jobs.drain({ includeDelayed: true })).toBe(3)
        expect((await jobs.get(jFixed.id))?.status).toBe('failed')
        expect((await jobs.get(jFixed.id))?.attempts).toBe(2)
        expect((await jobs.get(jFixed.id))?.lastError).toBe('always broken')

        expect((await jobs.get(jNum.id))?.status).toBe('failed')
        expect((await jobs.get(jNum.id))?.attempts).toBe(3)
        expect((await jobs.get(jNum.id))?.lastError).toBe('numeric boom')

        expect(await jobs.stats()).toEqual({ pending: 0, running: 0, completed: 0, failed: 2 })
        expect(errors).toHaveLength(5)
      }
      finally {
        await jobs.dispose()
      }
    })
  })

  describe('Standard Schema validation & static typing', () => {
    it('supports both queue(name, schema, handler, opts) and queue(name, handler, { schema, ... })', async () => {
      const jobs = createJobs()
      const receivedA: Array<{ email: string, count: number }> = []
      const receivedB: Array<{ email: string, count: number }> = []

      // Form 1: queue(name, schema, handler, options)
      jobs.queue('form-a', emailPayloadSchema, (data) => {
        const email: string = data.email
        const count: number = data.count
        receivedA.push({ email, count })
      }, { attempts: 2, backoff: 'fixed' })

      // Form 2: queue(name, handler, { schema, attempts, backoff })
      jobs.queue('form-b', (data) => {
        const email: string = data.email
        const count: number = data.count
        receivedB.push({ email, count })
      }, { schema: emailPayloadSchema, attempts: 2, backoff: 0 })

      try {
        await jobs.enqueue('form-a', { email: '  ADA@Example.Test ', count: '3' })
        await jobs.enqueue('form-b', { email: 'GRACE@Example.Test', count: 5 })

        expect(await jobs.drain()).toBe(2)
        expect(receivedA).toEqual([{ email: 'ada@example.test', count: 3 }])
        expect(receivedB).toEqual([{ email: 'grace@example.test', count: 5 }])

        // Invalid payload fails fast on enqueue with JobValidationError
        let caught: unknown
        try {
          await jobs.enqueue('form-a', { email: 'not-an-email', count: 0 })
        }
        catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(JobValidationError)
        const valErr = caught as JobValidationError
        expect(valErr.queue).toBe('form-a')
        expect(valErr.fieldErrors.email).toBe('valid email required')
      }
      finally {
        await jobs.dispose()
      }
    })

    it('permanently fails invalid payloads already persisted before schema registration', async () => {
      const jobs = createJobs()
      try {
        // Enqueued before queue schema is registered
        const enq = await jobs.enqueue('late-schema', { email: 'bad', count: -1 })
        let ran = false
        jobs.queue('late-schema', emailPayloadSchema, () => {
          ran = true
        }, { attempts: 5, backoff: 0 })

        expect(await jobs.drain({ includeDelayed: true })).toBe(1)
        expect(ran).toBe(false)
        const rec = (await jobs.get(enq.id))!
        expect(rec.status).toBe('failed')
        expect(rec.attempts).toBe(1)
        expect(rec.lastError).toContain('valid email required')
      }
      finally {
        await jobs.dispose()
      }
    })
  })

  describe('cron parser, IANA timezones & multi-process single-execution lock', () => {
    it('parses 5-field expressions, ranges, steps, lists, names, macros, and rejects invalid inputs eagerly', () => {
      const every15 = parseCron('*/15 9-17 * * MON-FRI')
      expect([...every15.minutes]).toEqual([0, 15, 30, 45])
      expect([...every15.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17])
      expect([...every15.dow]).toEqual([1, 2, 3, 4, 5])

      const named = parseCron('0,30 1-5/2 15 JAN,DEC 7')
      expect([...named.minutes]).toEqual([0, 30])
      expect([...named.hours]).toEqual([1, 3, 5])
      expect([...named.months]).toEqual([1, 12])
      expect([...named.dow]).toEqual([0])

      const daily = parseCron('@daily')
      expect([...daily.minutes]).toEqual([0])
      expect([...daily.hours]).toEqual([0])

      // #186: day-of-week step starting at 7 (Sunday) must not produce an empty set
      const sundayStep = parseCron('0 0 * * 7/2')
      expect([...sundayStep.dow]).toEqual([0, 2, 4, 6])
      expect([...parseCron('0 0 * * 7/3').dow]).toEqual([0, 3, 6])
      expect([...parseCron('0 0 * * 5-7').dow]).toEqual([5, 6, 0])
      expect(nextCronTick(sundayStep, Date.UTC(2026, 2, 28, 0, 0), 'UTC')).toBe(Date.UTC(2026, 2, 29, 0, 0))

      expect(() => parseCron('')).toThrow(RangeError)
      expect(() => parseCron('* * *')).toThrow(RangeError)
      expect(() => parseCron('60 * * * *')).toThrow(RangeError)
      expect(() => parseCron('10-5 * * * *')).toThrow(RangeError)
      expect(() => parseCron('*/0 * * * *')).toThrow(RangeError)
      expect(() => parseCron('0 0 31 2 *')).toThrow(RangeError)
      expect(() => assertValidTimeZone('Mars/Olympus_Mons')).toThrow(RangeError)
      expect(() => assertValidTimeZone('+02:00')).toThrow(RangeError)

      // DOM+DOW POSIX OR semantics, */1 wildcard equivalence, and leap-day scheduling
      expect(nextCronTick(parseCron('0 0 15 * FRI'), Date.UTC(2026, 0, 1), 'UTC')).toBe(Date.UTC(2026, 0, 2))
      expect(nextCronTick(parseCron('0 0 */1 * MON'), Date.UTC(2026, 0, 1), 'UTC')).toBe(Date.UTC(2026, 0, 5))
      expect(nextCronTick(parseCron('0 0 31 2 MON'), Date.UTC(2026, 0, 1), 'UTC')).toBe(Date.UTC(2026, 1, 2))
      expect(nextCronTick(parseCron('0 0 29 2 *'), Date.UTC(2026, 0, 1), 'UTC')).toBe(Date.UTC(2028, 1, 29))

      const jobs = createJobs()
      expect(() => jobs.schedule('bad-cron', 'not a cron', () => {})).toThrow('@prunellejs/jobs:')
      expect(() => jobs.schedule('bad-tz', '0 9 * * *', () => {}, { timeZone: 'Invalid/Zone' })).toThrow('@prunellejs/jobs:')
    })

    it('evaluates cron schedules accurately across IANA timezones and DST shifts', () => {
      const paris9am = parseCron('0 9 * * *')
      // Summer in Europe/Paris (CEST = UTC+2): 09:00 Paris == 07:00 UTC
      const summerMatch = Date.UTC(2026, 6, 15, 7, 0)
      const summerMiss = Date.UTC(2026, 6, 15, 8, 0)
      expect(matchesCron(paris9am, summerMatch, 'Europe/Paris')).toBe(true)
      expect(matchesCron(paris9am, summerMiss, 'Europe/Paris')).toBe(false)

      // Winter in Europe/Paris (CET = UTC+1): 09:00 Paris == 08:00 UTC
      const winterMatch = Date.UTC(2026, 0, 15, 8, 0)
      const winterMiss = Date.UTC(2026, 0, 15, 7, 0)
      expect(matchesCron(paris9am, winterMatch, 'Europe/Paris')).toBe(true)
      expect(matchesCron(paris9am, winterMiss, 'Europe/Paris')).toBe(false)

      // nextCronTick across summer -> next day 07:00 UTC
      expect(nextCronTick(paris9am, Date.UTC(2026, 6, 15, 7, 0), 'Europe/Paris')).toBe(Date.UTC(2026, 6, 16, 7, 0))
      // nextCronTick across winter -> next day 08:00 UTC
      expect(nextCronTick(paris9am, Date.UTC(2026, 0, 15, 8, 0), 'Europe/Paris')).toBe(Date.UTC(2026, 0, 16, 8, 0))
    })

    it('handles spring DST gaps, autumn repeats, midnight gaps, hourly schedules, and half-hour zones (#151)', async () => {
      const collectTicks = (expr: string, tz: string, from: string, to: string): string[] => {
        const s = parseCron(expr)
        let t = Date.parse(from)
        const end = Date.parse(to)
        const out: string[] = []
        for (;;) {
          t = nextCronTick(s, t, tz)
          if (t > end)
            break
          out.push(new Date(t).toISOString())
        }
        return out
      }

      // 1. Europe/Paris spring forward gap (2026-03-29: 01:59 CET -> 03:00 CEST)
      expect(collectTicks('30 2 * * *', 'Europe/Paris', '2026-03-28T00:00:00Z', '2026-03-31T00:00:00Z')).toEqual([
        '2026-03-28T01:30:00.000Z',
        '2026-03-29T01:00:00.000Z',
        '2026-03-30T00:30:00.000Z',
      ])
      const paris230 = parseCron('30 2 * * *')
      expect(matchesCron(paris230, Date.parse('2026-03-29T00:59:00Z'), 'Europe/Paris')).toBe(false)
      expect(matchesCron(paris230, Date.parse('2026-03-29T01:00:00Z'), 'Europe/Paris')).toBe(true)
      expect(matchesCron(paris230, Date.parse('2026-03-29T01:01:00Z'), 'Europe/Paris')).toBe(false)

      // 2. Europe/Paris autumn fall-back repeat (2026-10-25: 02:00..02:59 occurs twice)
      expect(collectTicks('30 2 * * *', 'Europe/Paris', '2026-10-24T00:00:00Z', '2026-10-27T00:00:00Z')).toEqual([
        '2026-10-24T00:30:00.000Z',
        '2026-10-25T00:30:00.000Z',
        '2026-10-26T01:30:00.000Z',
      ])
      expect(matchesCron(paris230, Date.parse('2026-10-25T00:30:00Z'), 'Europe/Paris')).toBe(true)
      expect(matchesCron(paris230, Date.parse('2026-10-25T01:30:00Z'), 'Europe/Paris')).toBe(false)

      // 3. Midnight gap: America/Sao_Paulo 2018-11-04 (23:59 Sat -> 01:00 Sun)
      expect(collectTicks('30 0 * * *', 'America/Sao_Paulo', '2018-11-03T00:00:00Z', '2018-11-06T00:00:00Z')).toEqual([
        '2018-11-03T03:30:00.000Z',
        '2018-11-04T03:00:00.000Z',
        '2018-11-05T02:30:00.000Z',
      ])
      expect(nextCronTick(parseCron('30 0 * * SUN'), Date.parse('2018-11-03T00:00:00Z'), 'America/Sao_Paulo'))
        .toBe(Date.parse('2018-11-04T03:00:00.000Z'))

      // 4. Hourly `0 * * * *` keeps one run per real hour across both transitions
      expect(collectTicks('0 * * * *', 'Europe/Paris', '2026-03-28T22:30:00Z', '2026-03-29T02:30:00Z')).toEqual([
        '2026-03-28T23:00:00.000Z',
        '2026-03-29T00:00:00.000Z',
        '2026-03-29T01:00:00.000Z',
        '2026-03-29T02:00:00.000Z',
      ])
      expect(collectTicks('0 * * * *', 'Europe/Paris', '2026-10-24T22:30:00Z', '2026-10-25T02:30:00Z')).toEqual([
        '2026-10-24T23:00:00.000Z',
        '2026-10-25T00:00:00.000Z',
        '2026-10-25T01:00:00.000Z',
        '2026-10-25T02:00:00.000Z',
      ])

      // 5. Half-hour zones: Asia/Kolkata (UTC+05:30) and Australia/Lord_Howe (30-min DST)
      expect(collectTicks('30 2 * * *', 'Asia/Kolkata', '2026-03-28T18:00:00Z', '2026-03-30T18:00:00Z')).toEqual([
        '2026-03-28T21:00:00.000Z',
        '2026-03-29T21:00:00.000Z',
      ])
      // Lord Howe spring forward: 2026-10-04 01:59 (+10:30) -> 02:30 (+11:00) at 2026-10-03T15:30Z
      expect(collectTicks('15 2 * * *', 'Australia/Lord_Howe', '2026-10-02T12:00:00Z', '2026-10-05T12:00:00Z')).toEqual([
        '2026-10-02T15:45:00.000Z',
        '2026-10-03T15:30:00.000Z',
        '2026-10-04T15:15:00.000Z',
      ])
      // 02:45 still exists on Lord Howe spring day -> not shifted
      expect(nextCronTick(parseCron('45 2 * * *'), Date.parse('2026-10-03T12:00:00Z'), 'Australia/Lord_Howe'))
        .toBe(Date.parse('2026-10-03T15:45:00.000Z'))
      // Wildcard-hour schedules on Lord Howe spring day skip missing minutes rather than shifting them into real minutes
      expect(nextCronTick(parseCron('15,40 * * * *'), Date.parse('2026-10-03T15:10:00Z'), 'Australia/Lord_Howe'))
        .toBe(Date.parse('2026-10-03T15:40:00.000Z'))
      expect(nextCronTick(parseCron('0 * * * *'), Date.parse('2026-10-03T15:29:00Z'), 'Australia/Lord_Howe'))
        .toBe(Date.parse('2026-10-03T16:00:00.000Z'))
      expect(matchesCron(parseCron('0 * * * *'), Date.parse('2026-10-03T15:30:00Z'), 'Australia/Lord_Howe')).toBe(false)
      // Fixed-hour schedule matching both a skipped hour (02:30) and the post-gap hour (03:30) fires for both
      expect(collectTicks('30 2,3 * * *', 'Europe/Paris', '2026-03-28T23:00:00Z', '2026-03-29T05:00:00Z')).toEqual([
        '2026-03-29T01:00:00.000Z',
        '2026-03-29T01:30:00.000Z',
      ])
      // Lord Howe autumn fall-back: 2026-04-05 01:30..01:59 repeated (14:30Z..14:59Z and 15:00Z..15:29Z)
      expect(collectTicks('45 1 * * *', 'Australia/Lord_Howe', '2026-04-03T12:00:00Z', '2026-04-06T12:00:00Z')).toEqual([
        '2026-04-03T14:45:00.000Z',
        '2026-04-04T14:45:00.000Z',
        '2026-04-05T15:15:00.000Z',
      ])

      // 6. End-to-end runner: daily schedule fires once on spring gap and once on autumn repeat; hourly fires every real hour
      const jobs = createJobs()
      const dailyTicks: string[] = []
      const hourlyTicks: string[] = []
      jobs.schedule('daily-paris', '30 2 * * *', (ctx) => {
        dailyTicks.push(ctx.scheduledAt.toISOString())
      }, { timeZone: 'Europe/Paris' })
      jobs.schedule('hourly-paris', '0 * * * *', (ctx) => {
        hourlyTicks.push(ctx.scheduledAt.toISOString())
      }, { timeZone: 'Europe/Paris' })

      try {
        // Spring window: 2026-03-29 00:00Z .. 02:00Z
        for (let t = Date.parse('2026-03-29T00:00:00Z'); t <= Date.parse('2026-03-29T02:00:00Z'); t += 60_000)
          await jobs.runDueSchedules(t)
        expect(dailyTicks).toEqual(['2026-03-29T01:00:00.000Z'])
        expect(hourlyTicks).toEqual([
          '2026-03-29T00:00:00.000Z',
          '2026-03-29T01:00:00.000Z',
          '2026-03-29T02:00:00.000Z',
        ])

        dailyTicks.length = 0
        hourlyTicks.length = 0
        // Autumn window: 2026-10-25 00:00Z .. 02:00Z
        for (let t = Date.parse('2026-10-25T00:00:00Z'); t <= Date.parse('2026-10-25T02:00:00Z'); t += 60_000)
          await jobs.runDueSchedules(t)
        expect(dailyTicks).toEqual(['2026-10-25T00:30:00.000Z'])
        expect(hourlyTicks).toEqual([
          '2026-10-25T00:00:00.000Z',
          '2026-10-25T01:00:00.000Z',
          '2026-10-25T02:00:00.000Z',
        ])
      }
      finally {
        await jobs.dispose()
      }
    })

    it('guarantees a scheduled tick executes at most once across two concurrent workers and two OS processes', async () => {
      const dir = makeTemp('prunelle-jobs-sched-lock-')
      const dbPath = join(dir, 'sched.db')
      const tickTime = Date.UTC(2026, 6, 15, 7, 0, 12) // 09:00 Europe/Paris

      // Part 1: two separate Jobs handles in the same process sharing one SQLite file
      let inProcRuns = 0
      const workerA = createJobs({ db: dbPath })
      const workerB = createJobs({ db: dbPath })
      workerA.schedule('paris-report', '0 9 * * *', () => {
        inProcRuns++
      }, { timeZone: 'Europe/Paris' })
      workerB.schedule('paris-report', '0 9 * * *', () => {
        inProcRuns++
      }, { timeZone: 'Europe/Paris' })

      try {
        const [aCount, bCount] = await Promise.all([
          workerA.runDueSchedules(tickTime),
          workerB.runDueSchedules(tickTime),
        ])
        expect(aCount + bCount).toBe(1)
        expect(inProcRuns).toBe(1)
      }
      finally {
        await workerA.dispose()
        await workerB.dispose()
      }

      // Part 2: two real OS processes racing on the same SQLite file for the next day's tick
      const nextDayTick = Date.UTC(2026, 6, 16, 7, 0, 5)
      const logFile = join(dir, 'runs.log')
      const scriptFile = join(dir, 'worker.ts')
      const jobsEntry = join(REPO_ROOT, 'packages/plugin-jobs/src/index.ts')

      writeFileSync(scriptFile, `
        import { appendFileSync } from 'node:fs'
        import { createJobs } from ${JSON.stringify(jobsEntry)}
        const jobs = createJobs({ db: ${JSON.stringify(dbPath)} })
        jobs.schedule('paris-report', '0 9 * * *', () => {
          appendFileSync(${JSON.stringify(logFile)}, process.pid + '\\n')
        }, { timeZone: 'Europe/Paris' })
        const ran = await jobs.runDueSchedules(${nextDayTick})
        await jobs.dispose()
        console.log(String(ran))
      `)

      const proc1 = Bun.spawn(['bun', 'run', scriptFile], { stdout: 'pipe', stderr: 'pipe' })
      const proc2 = Bun.spawn(['bun', 'run', scriptFile], { stdout: 'pipe', stderr: 'pipe' })
      const [code1, code2, out1, out2] = await Promise.all([
        proc1.exited,
        proc2.exited,
        new Response(proc1.stdout).text(),
        new Response(proc2.stdout).text(),
      ])
      expect(code1).toBe(0)
      expect(code2).toBe(0)
      expect(Number(out1.trim()) + Number(out2.trim())).toBe(1)
      const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
      expect(lines).toHaveLength(1)
    })
  })

  describe('requires(), healthCheck(), and graceful onShutdown()', () => {
    it('refuses in-memory DB in production unless allowMemoryInProd: true or file path is given', async () => {
      const memJobs = createJobs()
      const unmet = await memJobs.requires!({ root: '/tmp', site: undefined, consentCategories: [] })
      expect(unmet).toHaveLength(1)
      expect(unmet[0]).toContain("createJobs({ db: 'data/jobs.db' })")

      const allowedMem = createJobs({ allowMemoryInProd: true })
      expect(await allowedMem.requires!({ root: '/tmp', site: undefined, consentCategories: [] })).toEqual([])

      const fileJobs = createJobs({ db: 'data/jobs.db' })
      expect(await fileJobs.requires!({ root: '/tmp', site: undefined, consentCategories: [] })).toEqual([])

      const dir = minimalApp()

      let prodError: unknown
      try {
        await testApp({ root: dir, nodeEnv: 'production', plugins: [createJobs()] })
      }
      catch (err) {
        prodError = err
      }
      expect(prodError).toBeInstanceOf(Error)
      expect((prodError as Error).message).toContain("createJobs({ db: 'data/jobs.db' })")
    })

    it('with no db of its own, queues jobs in the app\'s SQLite store (#338)', async () => {
      const dir = makeTemp('prunelle-jobs-shared-store-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Jobs</h1> }\n')
      const jobs = createJobs({ autoStart: false })
      jobs.queue('later', async () => {})
      const app = await testApp({ root: dir, plugins: [jobs], store: 'data.db' })
      const queued = await jobs.enqueue('later', {})
      await app.dispose()
      const verify = createJobs({ db: join(dir, 'data.db') })
      try {
        expect((await verify.get(queued.id))?.status).toBe('pending')
      }
      finally {
        await verify.dispose()
      }
    })

    it('registers /_pru/health check and waits for in-flight job on graceful shutdown', async () => {
      const dbPath = join(makeTemp('prunelle-jobs-shutdown-ok-'), 'jobs.db')

      let startedJob!: () => void
      const jobStarted = new Promise<void>((r) => {
        startedJob = r
      })
      let finished = false

      const jobs = createJobs({ db: dbPath, autoStart: true, pollIntervalMs: 10, shutdownTimeoutMs: 2000 })
      jobs.queue('slow-ok', async () => {
        startedJob()
        await Bun.sleep(60)
        finished = true
      })

      const app = await testApp({ root: minimalApp(), plugins: [jobs] })
      const healthRes = await app.get('/_pru/health')
      expect(healthRes.status).toBe(200)
      const healthJson = await healthRes.json() as { ok: boolean, checks: { jobs: { ok: boolean, message: string } } }
      expect(healthJson.ok).toBe(true)
      expect(healthJson.checks.jobs.ok).toBe(true)
      expect(healthJson.checks.jobs.message).toContain('pending=0')

      const enq = await jobs.enqueue('slow-ok', {})
      await jobStarted

      // Dispose triggers onShutdown() which waits for the 60ms job to finish cleanly
      await app.dispose()
      expect(finished).toBe(true)

      // Verify persisted completed state after DB was closed & reopened
      const verify = createJobs({ db: dbPath })
      try {
        expect((await verify.get(enq.id))?.status).toBe('completed')
      }
      finally {
        await verify.dispose()
      }
    })

    it('releases uncompleted in-flight jobs back to pending when shutdownTimeoutMs expires and does not close external Database', async () => {
      const dbPath = join(makeTemp('prunelle-jobs-shutdown-timeout-'), 'jobs.db')

      let startedJob!: () => void
      const jobStarted = new Promise<void>((r) => {
        startedJob = r
      })
      let signalAborted = false
      let releaseBlocker!: () => void
      const blocker = new Promise<void>((r) => {
        releaseBlocker = r
      })

      const jobs = createJobs({ db: dbPath, autoStart: true, pollIntervalMs: 10, shutdownTimeoutMs: 40 })
      jobs.queue('hung', async (_data, ctx) => {
        ctx.signal.addEventListener('abort', () => {
          signalAborted = true
        })
        startedJob()
        await blocker
      })

      const app = await testApp({ root: minimalApp(), plugins: [jobs] })
      const enq = await jobs.enqueue('hung', { task: 'recover-me' })
      await jobStarted

      // Shutdown times out after 40ms, aborts signal, releases job back to pending (attempts restored to 0), and closes DB
      await app.dispose()
      expect(signalAborted).toBe(true)

      // Unblock the old hung promise to ensure it does not throw on the closed DB
      releaseBlocker()
      await Bun.sleep(10)

      // New worker reopening the same SQLite file picks up and completes the released job
      const recovered: string[] = []
      const externalDb = new Database(dbPath)
      const second = createJobs({ db: externalDb })
      second.queue<{ task: string }>('hung', (data) => {
        recovered.push(data.task)
      })
      try {
        const before = (await second.get(enq.id))!
        expect(before.status).toBe('pending')
        expect(before.attempts).toBe(0)

        expect(await second.drain()).toBe(1)
        expect(recovered).toEqual(['recover-me'])
        expect((await second.get(enq.id))?.status).toBe('completed')
      }
      finally {
        await second.dispose()
      }

      // External Database instance must remain open for the caller to close
      const row = externalDb.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM prunelle_jobs').get()
      expect(row?.count).toBe(1)
      externalDb.close()
    })
  })

  describe('@prunellejs/mail integration & drainJobs(app) in testApp()', () => {
    it('automatically retries failed @prunellejs/mail deliveries via JOBS_SERVICE and drainJobs(app)', async () => {
      const dbPath = join(makeTemp('prunelle-jobs-mail-'), 'jobs.db')

      let attempts = 0
      const delivered: SentMail[] = []
      const mail = createMailer({
        from: 'App <noreply@example.test>',
        retries: { attempts: 3, backoff: 'exponential' },
        transport: {
          async send(record) {
            attempts++
            if (attempts === 1)
              throw new Error('temporary SMTP failure')
            delivered.push(record)
          },
        },
      })
      const jobs = createJobs({ db: dbPath })

      // Register mail BEFORE jobs to verify enforce: 'pre' + after: ['@prunellejs/jobs'] ordering
      const app = await testApp({ root: minimalApp(), plugins: [mail, jobs] })
      try {
        const sent = await mail.send({
          to: 'ada@example.test',
          subject: 'Welcome',
          text: 'Hello Ada',
        })
        expect(attempts).toBe(1)
        expect(delivered).toHaveLength(0)
        expect((await jobs.stats()).pending).toBe(1)

        // Drain via TestApp helper
        expect(await drainJobs(app, { includeDelayed: true })).toBe(1)
        expect(attempts).toBe(2)
        expect(delivered).toHaveLength(1)
        expect(delivered[0]!.id).toBe(sent.id)
        expect((await jobs.stats()).completed).toBe(1)
      }
      finally {
        await app.dispose()
      }
    })

    it('drains jobs inside a bundled prunelle.config.ts app via drainJobs(testApp), drainJobs(app.app), and drainJobs(jobs)', async () => {
      const dir = makeTemp('prunelle-jobs-bundled-')
      linkWorkspacePackages(dir)
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      const outputLog = join(dir, 'executed.log')

      writeFileSync(join(dir, 'src/jobs.ts'), `
        import { appendFileSync } from 'node:fs'
        import { createJobs } from '@prunellejs/jobs'

        export const jobs = createJobs({ db: 'data/jobs.db' })
        jobs.queue<{ msg: string }>('audit', (data) => {
          appendFileSync(${JSON.stringify(outputLog)}, data.msg + '\\n')
        })
      `)

      writeFileSync(join(dir, 'prunelle.config.ts'), `
        import { defineConfig } from 'prunelle/config'
        import { jobs } from './src/jobs'
        export default defineConfig({ plugins: [jobs] })
      `)

      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Home</h1> }\n')
      writeFileSync(join(dir, 'src/routes/enqueue.ts'), `
        import type { RequestContext } from 'prunelle/server'
        import { jobs } from '../jobs'

        export async function POST(ctx: RequestContext) {
          const body = await ctx.request.json() as { msg: string, delay?: '5s' }
          const res = await jobs.enqueue('audit', { msg: body.msg }, body.delay ? { delay: body.delay } : undefined)
          return ctx.json(res)
        }
      `)

      const app = await testApp({ root: dir })
      try {
        expect((await app.post('/enqueue', { msg: 'first' })).status).toBe(200)
        expect((await app.post('/enqueue', { msg: 'second' })).status).toBe(200)
        expect((await app.post('/enqueue', { msg: 'delayed', delay: '5s' })).status).toBe(200)

        // Drain 1 job via drainJobs(app, { maxJobs: 1 }) across bundled module boundary
        expect(await drainJobs(app, { maxJobs: 1 })).toBe(1)
        // Drain remaining due job via drainJobs(app.app)
        expect(await drainJobs(app.app)).toBe(1)
        // Drain delayed job via drainJobs(app, { includeDelayed: true })
        expect(await drainJobs(app, { includeDelayed: true })).toBe(1)

        const lines = readFileSync(outputLog, 'utf8').trim().split('\n')
        expect(lines).toEqual(['first', 'second', 'delayed'])
      }
      finally {
        await app.dispose()
      }
    })
  })

  describe('store failures in the background loops (#321)', () => {
    it('reports a throwing store through onError and keeps polling', async () => {
      const store = new Proxy({}, {
        get(_target, prop) {
          if (prop === 'isClosed')
            return () => false
          if (prop === 'releaseOwnerJobs' || prop === 'close')
            return () => {}
          return () => {
            throw new Error('database is locked')
          }
        },
      }) as never
      const errors: { kind: string, name: string }[] = []
      const queues = new Map([['q', { name: 'q', handler: () => {}, attempts: 1, backoff: 'fixed' as const }]])
      const schedules = new Map([['s', { name: 's', cron: '* * * * *', parsed: parseCron('* * * * *'), handler: () => {}, timeZone: 'UTC' }]])
      const runtime = createJobsRuntime({
        store,
        handleQueues: queues,
        handleSchedules: schedules,
        pollIntervalMs: 5,
        scheduleIntervalMs: 5,
        concurrency: 1,
        leaseMs: 1000,
        shutdownTimeoutMs: 50,
        defaultAttempts: 1,
        defaultBackoff: 'fixed',
        backoffBaseMs: 1,
        maxBackoffMs: 1,
        retention: { completed: 1, failed: 1, scheduleRuns: 1 },
        now: Date.now,
        onError: info => errors.push({ kind: info.kind, name: info.name }),
      })
      runtime.start()
      await Bun.sleep(60)
      await runtime.shutdown()
      expect(errors.filter(e => e.kind === 'store' && e.name === 'poll').length).toBeGreaterThan(1)
      expect(errors.some(e => e.kind === 'store' && e.name === 'schedule')).toBe(true)
    })

    it('a store failing to complete a job the handler finished is not a handler failure: no retry, no attempt spent', async () => {
      const real = createSqliteJobsStore(':memory:')
      const rescheduled: string[] = []
      const store = new Proxy(real, {
        get(target, prop) {
          if (prop === 'completeJob')
            return () => {
              throw new Error('connection lost')
            }
          if (prop === 'rescheduleJob' || prop === 'failJob')
            return () => {
              rescheduled.push(String(prop))
            }
          return Reflect.get(target, prop).bind(target)
        },
      })
      let ran = 0
      const queues = new Map([['q', { name: 'q', handler: () => {
        ran++
      }, attempts: 3, backoff: 'fixed' as const }]])
      const runtime = createJobsRuntime({
        store,
        handleQueues: queues,
        handleSchedules: new Map(),
        pollIntervalMs: 5,
        scheduleIntervalMs: 5,
        concurrency: 1,
        leaseMs: 1000,
        shutdownTimeoutMs: 50,
        defaultAttempts: 3,
        defaultBackoff: 'fixed',
        backoffBaseMs: 1,
        maxBackoffMs: 1,
        retention: { completed: 1, failed: 1, scheduleRuns: 1 },
        now: Date.now,
      })
      await runtime.enqueue('q', {})
      await expect(runtime.drain()).rejects.toThrow('connection lost')
      expect(ran).toBe(1)
      expect(rescheduled).toEqual([])
      await runtime.shutdown()
    })
  })

  it('refuses a Postgres URL as the db option, naming the store setting', async () => {
    const jobs = createJobs({ db: 'postgres://user@localhost/app' })
    expect(() => jobs.enqueue('q', {})).toThrow('set `store: \'postgres://...\'` in prunelle.config.ts')
    await jobs.dispose()
  })

  describe('cron write-storm, lease renew, dedupWindow persistence, schema round-trip & SQLite permissions (#387)', () => {
    it('claims each cron tick at most once per minute in memory and retries after a transient store error', async () => {
      const real = createSqliteJobsStore(':memory:')
      let claimCalls = 0
      let failNextClaim = false
      const store = new Proxy(real, {
        get(target, prop) {
          if (prop === 'claimScheduleTick') {
            return (name: string, tickMs: number, workerId: string, now: number) => {
              claimCalls++
              if (failNextClaim) {
                failNextClaim = false
                throw new Error('transient db busy')
              }
              return target.claimScheduleTick(name, tickMs, workerId, now)
            }
          }
          return Reflect.get(target, prop).bind(target)
        },
      })

      let runs = 0
      const schedules = new Map([['every-min', {
        name: 'every-min',
        cron: '* * * * *',
        parsed: parseCron('* * * * *'),
        handler: () => {
          runs++
        },
        timeZone: 'UTC',
      }]])
      const runtime = createJobsRuntime({
        store,
        handleQueues: new Map(),
        handleSchedules: schedules,
        pollIntervalMs: 500,
        scheduleIntervalMs: 1000,
        concurrency: 1,
        leaseMs: 60_000,
        shutdownTimeoutMs: 50,
        defaultAttempts: 1,
        defaultBackoff: 'fixed',
        backoffBaseMs: 1,
        maxBackoffMs: 1,
        retention: { completed: 86_400_000, failed: 86_400_000, scheduleRuns: 86_400_000 },
        now: Date.now,
      })

      try {
        const min1 = Date.UTC(2026, 6, 15, 10, 0, 0)
        // Multiple polls inside the same minute only hit claimScheduleTick once
        expect(await runtime.runDueSchedules(min1 + 1000)).toBe(1)
        expect(await runtime.runDueSchedules(min1 + 2000)).toBe(0)
        expect(await runtime.runDueSchedules(min1 + 30_000)).toBe(0)
        expect(await runtime.runDueSchedules(min1 + 59_000)).toBe(0)
        expect(claimCalls).toBe(1)
        expect(runs).toBe(1)

        // Next minute: transient error must NOT permanently suppress claiming that tick
        const min2 = min1 + 60_000
        failNextClaim = true
        await expect(runtime.runDueSchedules(min2 + 1000)).rejects.toThrow('transient db busy')
        expect(claimCalls).toBe(2)
        expect(runs).toBe(1)

        expect(await runtime.runDueSchedules(min2 + 2000)).toBe(1)
        expect(await runtime.runDueSchedules(min2 + 3000)).toBe(0)
        expect(claimCalls).toBe(3)
        expect(runs).toBe(2)

        // A second worker that loses a tick (claimScheduleTick returns false) also stops polling the store for that minute
        let loserClaims = 0
        const loserStore = new Proxy(real, {
          get(target, prop) {
            if (prop === 'claimScheduleTick') {
              return (name: string, tickMs: number, workerId: string, now: number) => {
                loserClaims++
                return target.claimScheduleTick(name, tickMs, workerId, now)
              }
            }
            if (prop === 'close')
              return () => {}
            return Reflect.get(target, prop).bind(target)
          },
        })
        const loserRuntime = createJobsRuntime({
          store: loserStore,
          handleQueues: new Map(),
          handleSchedules: schedules,
          pollIntervalMs: 500,
          scheduleIntervalMs: 1000,
          concurrency: 1,
          leaseMs: 60_000,
          shutdownTimeoutMs: 50,
          defaultAttempts: 1,
          defaultBackoff: 'fixed',
          backoffBaseMs: 1,
          maxBackoffMs: 1,
          retention: { completed: 86_400_000, failed: 86_400_000, scheduleRuns: 86_400_000 },
          now: Date.now,
        })
        try {
          expect(await loserRuntime.runDueSchedules(min2 + 4000)).toBe(0)
          expect(await loserRuntime.runDueSchedules(min2 + 5000)).toBe(0)
          expect(loserClaims).toBe(1)
        }
        finally {
          await loserRuntime.shutdown()
        }
      }
      finally {
        await runtime.shutdown()
      }
    })

    it('does not renew active leases on every poll tick when the lease heartbeat interval has not elapsed', async () => {
      const real = createSqliteJobsStore(':memory:')
      let renewCalls = 0
      const store = new Proxy(real, {
        get(target, prop) {
          if (prop === 'renewOwnerLeases') {
            return (workerId: string, leaseExpiresAt: number, now: number) => {
              renewCalls++
              return target.renewOwnerLeases(workerId, leaseExpiresAt, now)
            }
          }
          return Reflect.get(target, prop).bind(target)
        },
      })

      let releaseJob!: () => void
      const jobGate = new Promise<void>((resolve) => {
        releaseJob = resolve
      })
      let started!: () => void
      const jobStarted = new Promise<void>((resolve) => {
        started = resolve
      })

      const queues = new Map([['slow', {
        name: 'slow',
        handler: async () => {
          started()
          await jobGate
        },
        attempts: 1,
        backoff: 'fixed' as const,
      }]])
      const runtime = createJobsRuntime({
        store,
        handleQueues: queues,
        handleSchedules: new Map(),
        pollIntervalMs: 10,
        scheduleIntervalMs: 60_000,
        concurrency: 2,
        leaseMs: 30_000,
        shutdownTimeoutMs: 500,
        defaultAttempts: 1,
        defaultBackoff: 'fixed',
        backoffBaseMs: 1,
        maxBackoffMs: 1,
        retention: { completed: 86_400_000, failed: 86_400_000, scheduleRuns: 86_400_000 },
        now: Date.now,
      })

      try {
        await runtime.enqueue('slow', {})
        runtime.start()
        await jobStarted
        // Let pollIntervalMs (10ms) fire several times while the job is active and a concurrency slot is still free
        await Bun.sleep(70)
        expect(renewCalls).toBe(0)
        releaseJob()
      }
      finally {
        await runtime.shutdown()
      }
    })

    it('persists dedupWindow on the job row so a later enqueue without dedupWindow still deduplicates across restarts and migrations', async () => {
      const dir = makeTemp('prunelle-jobs-dedup-persist-')
      const dbPath = join(dir, 'jobs.db')
      let clock = 1_700_000_000_000

      // 1. Existing database created before dedup_window_ms column existed migrates cleanly
      const legacyDb = new Database(dbPath)
      legacyDb.exec(`
        CREATE TABLE prunelle_jobs (
          id TEXT PRIMARY KEY,
          queue TEXT NOT NULL,
          payload TEXT NOT NULL,
          dedup_key TEXT,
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
        CREATE UNIQUE INDEX idx_prunelle_jobs_dedup ON prunelle_jobs(queue, dedup_key) WHERE dedup_key IS NOT NULL;
      `)
      legacyDb.close()

      const first = createJobs({ db: dbPath, now: () => clock })
      first.queue('welcome', () => {})
      first.queue('broken', () => {
        throw new Error('fail')
      }, { attempts: 1 })
      const ok = await first.enqueue('welcome', {}, { key: 'welcome:1', dedupWindow: '1h' })
      const fail = await first.enqueue('broken', {}, { key: 'broken:1', dedupWindow: '30m' })
      await first.drain()
      await first.dispose()

      // 2. Reopen after restart and re-enqueue WITHOUT passing dedupWindow
      const second = createJobs({ db: dbPath, now: () => clock })
      second.queue('welcome', () => {})
      second.queue('broken', () => {}, { attempts: 1 })
      try {
        clock += 20 * 60_000
        const dupOk = await second.enqueue('welcome', {}, { key: 'welcome:1' })
        expect(dupOk.deduplicated).toBe(true)
        expect(dupOk.id).toBe(ok.id)

        const dupFail = await second.enqueue('broken', {}, { key: 'broken:1' })
        expect(dupFail.deduplicated).toBe(true)
        expect(dupFail.id).toBe(fail.id)

        // Past broken's 30m window, still inside welcome's 1h window
        clock += 15 * 60_000
        expect((await second.enqueue('broken', {}, { key: 'broken:1' })).deduplicated).toBe(false)
        expect((await second.enqueue('welcome', {}, { key: 'welcome:1' })).deduplicated).toBe(true)

        // Past welcome's 1h window
        clock += 30 * 60_000
        expect((await second.enqueue('welcome', {}, { key: 'welcome:1' })).deduplicated).toBe(false)
      }
      finally {
        await second.dispose()
      }
    })

    it('handles transforming, mutating, and optional-undefined Standard Schemas cleanly across JSON round-trip', async () => {
      const jobs = createJobs()

      // 1. Strict string -> Date transform (rejects Date / non-string)
      const isoToDateSchema: StandardSchemaV1<{ at: string }, { at: Date }> = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate(value) {
            if (typeof value !== 'object' || value === null)
              return { issues: [{ message: 'expected object' }] }
            const rec = value as Record<string, unknown>
            if (typeof rec.at !== 'string' || Number.isNaN(Date.parse(rec.at)))
              return { issues: [{ message: 'expected ISO date string', path: [{ key: 'at' }] }] }
            return { value: { at: new Date(rec.at) } }
          },
        },
      }

      // 2. Schema that mutates its input object in-place during validation
      const mutatingSchema: StandardSchemaV1<{ count: string }, { count: number }> = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate(value) {
            if (typeof value !== 'object' || value === null)
              return { issues: [{ message: 'expected object' }] }
            const rec = value as Record<string, unknown>
            if (typeof rec.count !== 'string')
              return { issues: [{ message: 'expected string count', path: [{ key: 'count' }] }] }
            rec.count = Number(rec.count)
            return { value: rec as { count: number } }
          },
        },
      }

      // 3. Schema accepting top-level undefined (optional payload with default)
      const optionalPayloadSchema: StandardSchemaV1<{ tag?: string } | undefined, { tag: string }> = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate(value) {
            if (value === undefined)
              return { value: { tag: 'default' } }
            if (typeof value !== 'object' || value === null)
              return { issues: [{ message: 'expected object or undefined' }] }
            const rec = value as Record<string, unknown>
            if (rec.tag !== undefined && typeof rec.tag !== 'string')
              return { issues: [{ message: 'expected string tag', path: [{ key: 'tag' }] }] }
            return { value: { tag: (rec.tag as string | undefined) ?? 'default' } }
          },
        },
      }

      // 4. Non-JSON-roundtrippable Date-instance schema should fail fast at enqueue()
      const rawDateSchema: StandardSchemaV1<{ at: Date }, { at: Date }> = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate(value) {
            if (typeof value !== 'object' || value === null || !((value as Record<string, unknown>).at instanceof Date))
              return { issues: [{ message: 'expected Date instance', path: [{ key: 'at' }] }] }
            return { value: value as { at: Date } }
          },
        },
      }

      const dates: Date[] = []
      const counts: number[] = []
      const tags: string[] = []
      jobs.queue('iso-date', isoToDateSchema, (d) => {
        dates.push(d.at)
      })
      jobs.queue('mutate', mutatingSchema, (d) => {
        counts.push(d.count)
      })
      jobs.queue('optional', optionalPayloadSchema, (d) => {
        tags.push(d.tag)
      })
      jobs.queue('raw-date', rawDateSchema, () => {})

      try {
        await jobs.enqueue('iso-date', { at: '2026-06-15T12:00:00.000Z' })
        const callerInput = { count: '42' }
        await jobs.enqueue('mutate', callerInput)
        expect(callerInput.count).toBe('42')

        await jobs.enqueue('optional', undefined)
        await jobs.enqueue('optional', { tag: undefined })
        await jobs.enqueue('optional', { tag: 'custom' })

        // Non-JSON-roundtrippable Date instance fails fast at enqueue rather than silently failing in background
        await expect(jobs.enqueue('raw-date', { at: new Date('2026-06-15T12:00:00.000Z') })).rejects.toThrow(JobValidationError)

        expect(await jobs.drain()).toBe(5)
        expect(dates).toHaveLength(1)
        expect(dates[0]).toBeInstanceOf(Date)
        expect(dates[0]!.toISOString()).toBe('2026-06-15T12:00:00.000Z')
        expect(counts).toEqual([42])
        expect(tags).toEqual(['default', 'default', 'custom'])
      }
      finally {
        await jobs.dispose()
      }
    })

    it('creates SQLite DB and WAL files with 0600 permissions without truncating existing databases', async () => {
      const dir = makeTemp('prunelle-jobs-perms-')
      const dbPath = join(dir, 'nested/jobs.db')

      const first = createJobs({ db: dbPath })
      const enq = await first.enqueue('q', { secret: 'token' })
      expect(statSync(dbPath).mode & 0o777).toBe(0o600)
      expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600)

      // Opening a second store on the same path must not truncate existing rows
      const second = createJobs({ db: dbPath })
      try {
        expect((await second.get<{ secret: string }>(enq.id))?.data).toEqual({ secret: 'token' })
        expect(statSync(dbPath).mode & 0o777).toBe(0o600)
      }
      finally {
        await second.dispose()
        await first.dispose()
      }
    })
  })
})
