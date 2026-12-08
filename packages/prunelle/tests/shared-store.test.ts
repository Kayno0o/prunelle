import type { SharedStore } from '../src/server/shared-store'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test'
import { openSharedStore, parseStoreSpec, SQLITE_POLL_MS } from '../src/server/shared-store'
import { dropIsolatedPostgres, ensureIsolatedPostgresUrl, postgresUrl } from './helpers/postgres-auth'
import { until } from './helpers/until'

const opened: SharedStore[] = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(async store => store.close()))
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

afterAll(dropIsolatedPostgres)

function sqliteSpec(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-store-'))
  dirs.push(dir)
  return join(dir, 'app.db')
}

const FAST_STORE = { pollMs: 20, retryBaseMs: 20 }

/** Two stores on the same database, as two processes of one app would open it. */
async function twoProcesses(spec: string, options?: { pollMs?: number | undefined, retryBaseMs?: number | undefined }): Promise<[SharedStore, SharedStore]> {
  const target = spec === postgresUrl && postgresUrl !== '' ? await ensureIsolatedPostgresUrl() : spec
  const a = openSharedStore(target, '/app', options)
  const b = openSharedStore(target, '/app', options)
  opened.push(a, b)
  if (target.startsWith('postgres'))
    await a.sql`drop table if exists prunelle_rate_hits, prunelle_messages`
  return [a, b]
}

/** Resolves once `reader` reads what `writer` publishes: a subscriber starts reading in the background, so a message published before that counts as old. */
async function readingFrom(reader: SharedStore, writer: SharedStore): Promise<void> {
  let seen = false
  const unsubscribe = reader.subscribe('ready', () => {
    seen = true
  })
  await until(async () => {
    await writer.publish('ready', '')
    return seen
  })
  unsubscribe()
}

describe('parseStoreSpec', () => {
  it('resolves a SQLite path, with or without its sqlite: prefix, against the app root', () => {
    expect(parseStoreSpec('data/app.db', '/srv/app')).toEqual({ kind: 'sqlite', file: '/srv/app/data/app.db' })
    expect(parseStoreSpec('sqlite:data/app.db', '/srv/app')).toEqual({ kind: 'sqlite', file: '/srv/app/data/app.db' })
    expect(parseStoreSpec('sqlite://data/app.db', '/srv/app')).toEqual({ kind: 'sqlite', file: '/srv/app/data/app.db' })
    expect(parseStoreSpec('sqlite:///var/app.db', '/srv/app')).toEqual({ kind: 'sqlite', file: '/var/app.db' })
  })

  it('keeps a postgres:// or postgresql:// URL as it is', () => {
    expect(parseStoreSpec('postgres://u:p@db/app', '/srv/app')).toEqual({ kind: 'postgres', url: 'postgres://u:p@db/app' })
    expect(parseStoreSpec('postgresql://db/app', '/srv/app')).toEqual({ kind: 'postgres', url: 'postgresql://db/app' })
  })

  it('refuses a database no other process can open', () => {
    expect(() => parseStoreSpec(':memory:', '/srv/app')).toThrow('prunelle: store is ":memory:", which no other process can open: name a SQLite file such as \'data/app.db\', or a postgres:// URL.')
    expect(() => parseStoreSpec('sqlite:', '/srv/app')).toThrow('which no other process can open')
  })
})

it('creates the folder of a SQLite store that does not exist yet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-store-'))
  dirs.push(dir)
  const store = openSharedStore('data/app.db', dir)
  opened.push(store)
  expect(await store.hit('signin', 'ip:1', 1, 60_000)).toBe(0)
})

const backends: [string, () => string][] = [['SQLite', sqliteSpec]]
if (postgresUrl !== '')
  backends.push(['Postgres', () => postgresUrl])

for (const [name, spec] of backends) {
  describe(`a shared store on ${name}`, () => {
    it('counts the hits of every process against one limit, apart for each scope and key', async () => {
      const [a, b] = await twoProcesses(spec())
      expect(await a.hit('signin', 'ip:1', 2, 60_000)).toBe(0)
      expect(await b.hit('signin', 'ip:1', 2, 60_000)).toBe(0)
      expect(await a.peek('signin', 'ip:1', 2, 60_000)).toBe(60)
      expect(await b.hit('signin', 'ip:1', 2, 60_000)).toBe(60)
      expect(await a.hit('signin', 'ip:2', 2, 60_000)).toBe(0)
      expect(await a.hit('signup', 'ip:1', 2, 60_000)).toBe(0)
    })

    it('lets exactly max hits through when every process hits the same key at once', async () => {
      const [a, b] = await twoProcesses(spec())
      await a.hit('warm', 'up', 1, 1000)
      await b.hit('warm', 'up', 1, 1000)
      const answers = await Promise.all(Array.from({ length: 20 }, async (_, i) => (i % 2 === 0 ? a : b).hit('signin', 'ip:1', 5, 60_000)))
      expect(answers.filter(seconds => seconds === 0)).toHaveLength(5)
    })

    it('lets a key through again once its oldest hit leaves the window', async () => {
      const [a, b] = await twoProcesses(spec())
      // The clock moves only when the test says, so a slow first hit cannot leave the window before the second one lands.
      let now = 1_700_000_000_000
      const clock = spyOn(Date, 'now').mockImplementation(() => now)
      try {
        expect(await a.hit('signin', 'ip:1', 1, 50)).toBe(0)
        expect(await b.hit('signin', 'ip:1', 1, 50)).toBe(1)
        now += 60
        expect(await b.peek('signin', 'ip:1', 1, 50)).toBe(0)
        expect(await b.hit('signin', 'ip:1', 1, 50)).toBe(0)
        expect(await a.hit('signin', 'ip:1', 1, 50)).toBe(1)
      }
      finally {
        clock.mockRestore()
      }
    })

    it('hands a message to the subscribers of its channel in every other process, once each', async () => {
      const [a, b] = await twoProcesses(spec(), FAST_STORE)
      const inA: string[] = []
      const inB: string[] = []
      const otherChannel: string[] = []
      a.subscribe('live', payload => inA.push(payload))
      b.subscribe('live', payload => inB.push(payload))
      a.subscribe('cache', payload => otherChannel.push(payload))
      await readingFrom(a, b)
      await b.publish('live', 'one')
      await b.publish('live', 'two')
      await until(() => inA.length === 2)
      await Bun.sleep(60)
      expect(inA).toEqual(['one', 'two'])
      expect(inB).toEqual([])
      expect(otherChannel).toEqual([])
    })

    it('hands a new subscriber only the messages published after it subscribed', async () => {
      const [a, b] = await twoProcesses(spec(), FAST_STORE)
      await b.publish('live', 'before')
      const received: string[] = []
      a.subscribe('live', payload => received.push(payload))
      await readingFrom(a, b)
      await b.publish('live', 'after')
      await until(() => received.length >= 1)
      await Bun.sleep(60)
      expect(received).toEqual(['after'])
    })

    it('stops handing messages to a subscriber once it unsubscribes', async () => {
      const [a, b] = await twoProcesses(spec(), FAST_STORE)
      const kept: string[] = []
      const dropped: string[] = []
      a.subscribe('live', payload => kept.push(payload))
      const unsubscribe = a.subscribe('live', payload => dropped.push(payload))
      await readingFrom(a, b)
      unsubscribe()
      await b.publish('live', 'after')
      await until(() => kept.length === 1)
      expect(dropped).toEqual([])
    })

    it('#395 hands every listener every message of a burst, whatever another one throws', async () => {
      const logged = spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const [a, b] = await twoProcesses(spec(), FAST_STORE)
        const received: string[] = []
        a.subscribe('live', () => {
          throw new Error('broken listener')
        })
        a.subscribe('live', payload => received.push(payload))
        await readingFrom(a, b)
        await b.publish('live', 'one')
        await b.publish('live', 'two')
        await b.publish('live', 'three')
        await until(() => received.length === 3)
        expect(received).toEqual(['one', 'two', 'three'])
        expect(logged.mock.calls.some(call => String(call[0]).startsWith('prunelle: '))).toBe(true)
      }
      finally {
        logged.mockRestore()
      }
    })
  })
}

it('stops looking for messages on SQLite once its last subscriber leaves', async () => {
  const intervals = spyOn(globalThis, 'setInterval')
  const cleared = spyOn(globalThis, 'clearInterval')
  try {
    const [a] = await twoProcesses(sqliteSpec())
    const unsubscribe = a.subscribe('live', () => undefined)
    await until(() => intervals.mock.calls.some(call => call[1] === SQLITE_POLL_MS))
    const poll = intervals.mock.results[intervals.mock.calls.findIndex(call => call[1] === SQLITE_POLL_MS)]!.value as unknown
    unsubscribe()
    expect(cleared.mock.calls.map(call => call[0] as unknown)).toContain(poll)
  }
  finally {
    intervals.mockRestore()
    cleared.mockRestore()
  }
})

describe.skipIf(postgresUrl === '')('a shared store on Postgres starting to read', () => {
  it('hands a subscriber a message published between its first read and its LISTEN', async () => {
    const [a, b] = await twoProcesses(postgresUrl, FAST_STORE)
    const listen = a.sql.listen.bind(a.sql)
    const spy = spyOn(a.sql, 'listen').mockImplementation(async (...args) => {
      await b.publish('live', 'meanwhile')
      return listen(...args)
    })
    try {
      const received: string[] = []
      a.subscribe('live', payload => received.push(payload))
      await until(() => received.length > 0, 3000)
      expect(received).toEqual(['meanwhile'])
    }
    finally {
      spy.mockRestore()
    }
  })
})

describe('#384 shared-store hardening', () => {
  it('clamps secondsUntilFree to at least 1 even when a rate-limited hit lands at the window edge', async () => {
    const [store] = await twoProcesses(sqliteSpec())
    const fixedNow = 1_700_000_000_000
    const origNow = Date.now
    Date.now = () => fixedNow
    try {
      expect(await store.hit('edge', 'k', 1, 60_000)).toBe(0)
      // A hit 1ms inside the window still yields Retry-After >= 1 (never 0).
      await store.sql`update prunelle_rate_hits set at = ${fixedNow - 60_000 + 1} where scope = 'edge' and key = 'k'`
      expect(await store.peek('edge', 'k', 1, 60_000)).toBe(1)
      expect(await store.hit('edge', 'k', 1, 60_000)).toBe(1)
      // Even if a returned hit row has `at + windowMs - now <= 0` (e.g. clock skew), clamping guarantees >= 1.
      const fakeStore = openSharedStore(sqliteSpec(), '/app')
      opened.push(fakeStore)
      await fakeStore.hit('skew', 'k', 1, 60_000)
      await fakeStore.sql`update prunelle_rate_hits set at = ${fixedNow} where scope = 'skew' and key = 'k'`
      // Use a small window where `at > now - windowMs` holds in SQLite (integer vs float) while `(at + windowMs - now) / 1000` rounds down if unclamped.
      Date.now = () => 1_000_000
      await fakeStore.sql`update prunelle_rate_hits set at = ${1_000_000} where scope = 'skew' and key = 'k'`
      expect(await fakeStore.peek('skew', 'k', 1, 0.001)).toBe(1)
    }
    finally {
      Date.now = origNow
    }
  })

  it('clears cached schema promise on transient failure and retries ensureReading with backoff and logging', async () => {
    const spec = sqliteSpec()
    const [a, b] = await twoProcesses(spec, FAST_STORE)
    // Force the first schema statement to fail transiently, then succeed.
    const origUnsafe = a.sql.unsafe.bind(a.sql)
    let failCount = 2 // createSchema retries each statement once, so fail 2 calls to make prepare() reject once
    ;(a.sql as { unsafe: typeof a.sql.unsafe }).unsafe = ((query: string) => {
      if (failCount-- > 0)
        return Promise.reject(new Error('transient boot failure'))
      return origUnsafe(query)
    }) as typeof a.sql.unsafe

    const errors: unknown[][] = []
    const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args) })
    try {
      const received: string[] = []
      a.subscribe('recover', payload => received.push(payload))
      await until(() => errors.length > 0)
      expect(String(errors[0]![0])).toContain('could not start reading messages')
      // Wait for the backoff retry (~20ms) to recover and start reading.
      await Bun.sleep(60)
      await b.publish('recover', 'after-recovery')
      await until(() => received.length === 1)
      expect(received).toEqual(['after-recovery'])
      // And prepare() also works normally after clearing the rejected ready promise.
      expect(await a.hit('recover', 'k', 1, 60_000)).toBe(0)
    }
    finally {
      errSpy.mockRestore()
    }
  })
})
