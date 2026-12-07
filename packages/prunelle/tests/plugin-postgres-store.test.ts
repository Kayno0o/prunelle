// Auth and jobs on the app's Postgres `store` (#366): with no store of their own they keep their data there, shared by every process.

import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuth } from '../../plugin-auth/src/index'
import { postgresAuthStore } from '../../plugin-auth/src/postgres'
import { createJobs } from '../../plugin-jobs/src/index'
import { createPostgresJobsStore } from '../../plugin-jobs/src/store-postgres'
import { openSharedStore } from '../src/server/shared-store'
import { testApp } from '../src/test/index'
import { AUTH_TABLES, disposableDatabaseUrl, dropIsolatedPostgres, ensureIsolatedPostgresUrl, isolatedDatabaseUrl, postgresUrl } from './helpers/postgres-auth'
import { linkWorkspacePackages } from './link-workspace'

const dirs: string[] = []
const SECRET = 'postgres-store-test-secret-32-bytes!!'

afterAll(async () => {
  await dropIsolatedPostgres()
  for (const dir of dirs)
    rmSync(dir, { recursive: true, force: true })
})

function appDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-pg-plugins-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')
  writeFileSync(join(dir, 'src/routes/me.tsx'), "import type { PageProps } from 'prunelle'\nexport default function Me({ locals }: PageProps) { return <p>{locals.user?.email ?? 'anon'}</p> }\n")
  linkWorkspacePackages(dir)
  return dir
}

async function emptyDatabase(): Promise<string> {
  const url = await ensureIsolatedPostgresUrl()
  const sql = new Bun.SQL(url)
  try {
    await sql.unsafe(`drop table if exists ${[...AUTH_TABLES, 'prunelle_jobs', 'prunelle_job_schedule_runs'].join(', ')} cascade`)
  }
  finally {
    await sql.close()
  }
  return url
}

const cookieOf = (res: Response): string => res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')

describe.skipIf(postgresUrl === '')('auth and jobs on a Postgres store (#366)', () => {
  afterEach(emptyDatabase)

  it('auth keeps accounts and sessions in the app\'s Postgres store, so a second process signs the same user in', async () => {
    const dbUrl = await emptyDatabase()
    const options = { secret: SECRET, requireEmailVerification: false, rateLimit: false } as const
    const first = createAuth(options)
    const a = await testApp({ root: appDir(), plugins: [first], store: dbUrl })
    const signup = await a.post('/auth/signup', { email: 'ada@example.com', password: 'a-strong-password-1' })
    expect(signup.status).toBe(201)
    const cookie = cookieOf(signup)

    // Another process: its own auth object and its own connection, the same database.
    const second = createAuth(options)
    const b = await testApp({ root: appDir(), plugins: [second], store: dbUrl })
    const me = await b.fetch('/me', { headers: { cookie } })
    expect(await me.text()).toContain('ada@example.com')
    await b.dispose()
    await a.dispose()
  })

  it('two owners leaving an organization at once leave one of them, however the transactions interleave', async () => {
    const dbUrl = await emptyDatabase()
    const store = postgresAuthStore(dbUrl)
    const now = Date.now()
    for (const id of ['u1', 'u2'])
      await store.createUser({ id, email: `${id}@example.com`, roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now })
    for (let round = 0; round < 15; round++) {
      const org = await store.createOrg!({ id: `org${round}`, slug: `org${round}`, name: 'Org', createdAt: now, updatedAt: now })
      for (const userId of ['u1', 'u2'])
        await store.addOrgMember!({ orgId: org.id, userId, role: 'owner', createdAt: now })
      const results = await Promise.all([store.removeOrgMemberIfNotLastOwner!(org.id, 'u1'), store.updateOrgMemberRoleIfNotLastOwner!(org.id, 'u2', 'member')])
      expect(results.filter(r => r === 'last-owner' || (typeof r === 'object' && r.status === 'last-owner'))).toHaveLength(1)
      expect((await store.listOrgMembers!(org.id)).filter(m => m.role === 'owner')).toHaveLength(1)
    }
    await store.close!()
  })

  it('jobs enqueued on one process run once, on whichever of the processes sharing the store claims them', async () => {
    const dbUrl = await emptyDatabase()
    const ran: string[] = []
    const make = async (name: string) => {
      const jobs = createJobs({ autoStart: true, pollIntervalMs: 10 })
      jobs.queue<{ n: number }>('work', async (data) => {
        ran.push(`${name}:${data.n}`)
        await Bun.sleep(5)
      })
      return { jobs, app: await testApp({ root: appDir(), plugins: [jobs], store: dbUrl }) }
    }
    const a = await make('a')
    const b = await make('b')
    for (let n = 0; n < 30; n++)
      await a.jobs.enqueue('work', { n })
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && (await a.jobs.stats()).completed < 30)
      await Bun.sleep(20)
    expect(await a.jobs.stats()).toEqual({ pending: 0, running: 0, completed: 30, failed: 0 })
    expect(ran.map(r => r.split(':')[1]).sort()).toEqual(Array.from({ length: 30 }, (_, n) => String(n)).sort())
    expect(new Set(ran.map(r => r.split(':')[0]))).toEqual(new Set(['a', 'b']))
    await b.app.dispose()
    await a.app.dispose()
  })

  it('a cron tick runs on one of the processes sharing the store', async () => {
    const dbUrl = await emptyDatabase()
    let runs = 0
    const make = async () => {
      const jobs = createJobs({ autoStart: false })
      jobs.schedule('every-minute', '* * * * *', () => {
        runs++
      })
      return { jobs, app: await testApp({ root: appDir(), plugins: [jobs], store: dbUrl }) }
    }
    const a = await make()
    const b = await make()
    const now = Date.UTC(2030, 0, 1, 12, 0, 0)
    const executed = await Promise.all([a.jobs.runDueSchedules(now), b.jobs.runDueSchedules(now)])
    expect(executed.sort()).toEqual([0, 1])
    expect(runs).toBe(1)
    await b.app.dispose()
    await a.app.dispose()
  })

  it('a key keeps a second enqueue from queuing the job again, retries and failures are recorded, and finished jobs are purged', async () => {
    const dbUrl = await emptyDatabase()
    const jobs = createJobs({ autoStart: false, defaultBackoff: 0, retention: { completed: 0, failed: false } })
    let attempts = 0
    jobs.queue('flaky', () => {
      attempts++
      throw new Error('boom')
    }, { attempts: 2, backoff: 0 })
    jobs.queue('fine', () => {})
    const app = await testApp({ root: appDir(), plugins: [jobs], store: dbUrl })
    const first = await jobs.enqueue('fine', { a: 1 }, { key: 'k' })
    const again = await jobs.enqueue('fine', { a: 2 }, { key: 'k' })
    expect(again).toMatchObject({ id: first.id, deduplicated: true })
    const bad = await jobs.enqueue('flaky', {})
    await drainAll(jobs)
    expect(attempts).toBe(2)
    expect(await jobs.get(bad.id)).toMatchObject({ status: 'failed', attempts: 2, lastError: 'boom' })
    expect((await jobs.get(first.id))?.status).toBe('completed')
    expect(await jobs.list({ queue: 'flaky' })).toHaveLength(1)
    expect(await jobs.purge()).toBe(1)
    expect(await jobs.get(first.id)).toBeUndefined()
    await app.dispose()
  })
})

describe.skipIf(postgresUrl === '')('a store whose database is not up at first use (#366)', () => {
  // A database the first call cannot reach, created after it has failed: a boot race with Postgres.
  async function lateDatabase(): Promise<{ url: string, create: () => Promise<void>, drop: () => Promise<void> }> {
    const name = `prunelle_test_late_${crypto.randomUUID().replaceAll('-', '')}`
    const url = new URL(postgresUrl)
    url.pathname = `/${name}`
    const admin = new Bun.SQL(postgresUrl)
    return {
      url: url.toString(),
      create: async () => {
        await admin.unsafe(`create database ${name}`)
      },
      drop: async () => {
        await admin.unsafe(`drop database if exists ${name} with (force)`)
        await admin.close()
      },
    }
  }

  it('the auth store, the jobs store and the shared store create their tables on the call after the failed first one', async () => {
    const late = await lateDatabase()
    const auth = postgresAuthStore(late.url)
    const jobsSql = new Bun.SQL(late.url)
    const jobsStore = createPostgresJobsStore(jobsSql)
    const shared = openSharedStore(late.url, '/app')
    const now = Date.now()
    const user = { id: 'u1', email: 'ada@example.com', roles: ['user'], emailVerified: true, createdAt: now, updatedAt: now }
    const job = { id: 'j1', queue: 'q', payload: '{}', key: undefined, dedupWindowMs: 0, maxAttempts: 1, runAt: now, now }
    try {
      await expect(auth.createUser(user)).rejects.toThrow()
      await expect(jobsStore.enqueue(job)).rejects.toThrow()
      await expect(shared.hit('s', 'k', 1, 1000)).rejects.toThrow()
      await late.create()
      await auth.createUser(user)
      expect((await auth.getUserById('u1'))?.email).toBe('ada@example.com')
      expect((await jobsStore.enqueue(job)).deduplicated).toBe(false)
      expect(await shared.hit('s', 'k', 1, 1000)).toBe(0)
    }
    finally {
      await auth.close!()
      await jobsStore.close()
      await jobsSql.close()
      await shared.close()
      await late.drop()
    }
  })
})

describe('the database the Postgres store tests drop tables in', () => {
  it('has "test" in its name, or the tests refuse it', () => {
    expect(disposableDatabaseUrl('postgres://postgres@127.0.0.1:55432/prunelle_test')).toBe('postgres://postgres@127.0.0.1:55432/prunelle_test')
    expect(disposableDatabaseUrl('')).toBe('')
    expect(() => disposableDatabaseUrl('postgres://postgres@127.0.0.1:5432/app')).toThrow('without "test" in its name')
  })

  it('derives an isolated disposable database URL per worker while keeping "test" in the database name', () => {
    expect(isolatedDatabaseUrl('', 'p1_1')).toBe('')
    const isolated = isolatedDatabaseUrl('postgres://postgres@127.0.0.1:55432/prunelle_test?sslmode=disable', 'P42-1')
    expect(isolated).toBe('postgres://postgres@127.0.0.1:55432/prunelle_test_p42_1?sslmode=disable')
    expect(disposableDatabaseUrl(isolated)).toBe(isolated)
  })
})

async function drainAll(jobs: ReturnType<typeof createJobs>): Promise<void> {
  await jobs.drain({ includeDelayed: true })
}
