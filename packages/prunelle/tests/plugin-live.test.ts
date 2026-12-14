import type { SQL } from 'bun'
import type { ServerPluginAPI } from 'prunelle/config'
import type { RequestContext, SharedStore } from 'prunelle/server'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRooms } from '../../plugin-live/src/index'
import { experimentalPlugins } from '../src/cli/check-tiers'
import { openSharedStore, SHARED_STORE } from '../src/server/shared-store'
import { testApp } from '../src/test/index'
import { dropIsolatedPostgres, ensureIsolatedPostgresUrl, postgresUrl } from './helpers/postgres-auth'

function makeCtx(url: string, init?: RequestInit, ip = '10.0.0.1'): RequestContext {
  const parsed = new URL(url)
  return {
    request: new Request(parsed, init),
    url: parsed,
    params: {},
    locals: {},
    ip,
    cookies: { get: () => undefined, set: () => {}, delete: () => {} },
    json: (data: unknown, status = 200) => Response.json(data, { status }),
    text: (body: string, status = 200) => new Response(body, { status }),
    redirect: (to: string, status = 302) => Response.redirect(to, status),
  } as unknown as RequestContext
}

function createFakeStore() {
  const channels = new Map<string, Set<(payload: string) => void>>()
  const subscribedChannels: string[] = []
  let subscribeCalls = 0
  let unsubscribeCalls = 0
  const published: Array<{ channel: string, payload: string }> = []

  const store = {
    kind: 'sqlite',
    file: undefined,
    publish: async (channel: string, payload: string) => {
      published.push({ channel, payload })
      for (const fn of [...(channels.get(channel) ?? [])])
        fn(payload)
    },
    subscribe(channel: string, onMessage: (payload: string) => void) {
      subscribeCalls++
      subscribedChannels.push(channel)
      let set = channels.get(channel)
      if (set === undefined) {
        set = new Set()
        channels.set(channel, set)
      }
      set.add(onMessage)
      let done = false
      return () => {
        if (done)
          return
        done = true
        unsubscribeCalls++
        set.delete(onMessage)
        if (set.size === 0)
          channels.delete(channel)
      }
    },
  } as unknown as SharedStore

  const shutdownHooks: Array<() => void> = []
  const api = {
    inject: (key: unknown) => (key === SHARED_STORE ? store : undefined),
    onShutdown: (fn: () => void) => {
      shutdownHooks.push(fn)
    },
    route: () => {},
  } as unknown as ServerPluginAPI

  const activeListeners = () => [...channels.values()].reduce((sum, s) => sum + s.size, 0)

  return {
    store,
    api,
    published,
    subscribedChannels,
    getSubscribeCalls: () => subscribeCalls,
    getUnsubscribeCalls: () => unsubscribeCalls,
    activeListeners,
    shutdown: () => {
      for (const fn of shutdownHooks)
        fn()
    },
  }
}

describe('@prunellejs/live (#387)', () => {
  it('counts a named or routed instance as @prunellejs/live in prunelle check\'s experimental note (#501)', () => {
    const named = createRooms<string>({ name: 'alerts' })
    const routed = createRooms<string, string>({ path: '/live/chat', member: () => 'bob' })
    expect(experimentalPlugins([named])).toEqual(['@prunellejs/live'])
    expect(experimentalPlugins([routed])).toEqual(['@prunellejs/live'])
  })

  describe('lazy SHARED_STORE subscription', () => {
    it('subscribes only while activeConnections > 0 and unsubscribes cleanly across open/close cycles and shutdown', () => {
      const fake = createFakeStore()
      const rooms = createRooms<{ n: number }, string>({ name: 'lazy-test' })
      rooms.server!(fake.api)

      // 0 connections -> never subscribes during setup
      expect(fake.getSubscribeCalls()).toBe(0)
      expect(fake.activeListeners()).toBe(0)

      // Publishing with 0 local streams still forwards to the shared store for other workers
      rooms.publish('r1', { n: 0 })
      expect(fake.published.length).toBe(1)
      expect(fake.published[0]!.channel).toBe('live:lazy-test')
      expect(fake.getSubscribeCalls()).toBe(0)

      // First stream subscribes; second stream reuses the same subscription
      const ac1 = new AbortController()
      const ac2 = new AbortController()
      rooms.stream(makeCtx('http://localhost/live', { signal: ac1.signal }, '1.1.1.1'), { room: 'r1', member: 'u1', pingMs: 0 })
      expect(fake.getSubscribeCalls()).toBe(1)
      expect(fake.activeListeners()).toBe(1)

      rooms.stream(makeCtx('http://localhost/live', { signal: ac2.signal }, '2.2.2.2'), { room: 'r1', member: 'u2', pingMs: 0 })
      expect(fake.getSubscribeCalls()).toBe(1)
      expect(fake.activeListeners()).toBe(1)

      // Closing one stream keeps subscription alive; closing the last unsubscribes
      ac1.abort()
      expect(fake.getUnsubscribeCalls()).toBe(0)
      expect(fake.activeListeners()).toBe(1)

      ac2.abort()
      expect(fake.getUnsubscribeCalls()).toBe(1)
      expect(fake.activeListeners()).toBe(0)

      // Rapid open/close cycles subscribe and unsubscribe cleanly each time
      for (let i = 0; i < 3; i++) {
        const ac = new AbortController()
        rooms.stream(makeCtx('http://localhost/live', { signal: ac.signal }, '3.3.3.3'), { room: 'r1', member: `u${i}`, pingMs: 0 })
        expect(fake.activeListeners()).toBe(1)
        ac.abort()
        expect(fake.activeListeners()).toBe(0)
      }
      expect(fake.getSubscribeCalls()).toBe(4)
      expect(fake.getUnsubscribeCalls()).toBe(4)

      // Shutdown closes open streams, unsubscribes, and stops later joins from re-subscribing
      const ac3 = new AbortController()
      rooms.stream(makeCtx('http://localhost/live', { signal: ac3.signal }, '4.4.4.4'), { room: 'r1', member: 'u-last', pingMs: 0 })
      expect(fake.activeListeners()).toBe(1)
      fake.shutdown()
      expect(fake.activeListeners()).toBe(0)
      expect(rooms.size('r1')).toBe(0)

      rooms.join('r1', { id: 'after', member: 'late', send: () => {}, close: () => {} })
      expect(fake.activeListeners()).toBe(0)
    })

    it('subscribes immediately during server(api) if connections already joined before setup', () => {
      const fake = createFakeStore()
      const rooms = createRooms<{ n: number }, string>({ name: 'pre-joined' })
      const sub = { id: 's1', member: 'early', send: () => {}, close: () => {} }
      rooms.join('r1', sub)
      expect(fake.getSubscribeCalls()).toBe(0)

      rooms.server!(fake.api)
      expect(fake.getSubscribeCalls()).toBe(1)
      expect(fake.activeListeners()).toBe(1)

      rooms.leave('r1', sub)
      expect(fake.getUnsubscribeCalls()).toBe(1)
      expect(fake.activeListeners()).toBe(0)
    })

    it('resumes receiving cross-process SQLite messages after closing all streams and opening a new one', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prunelle-live-lazy-sqlite-'))
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>home</main> }\n')
      const store = join(dir, 'shared.db')
      const roomsOne = createRooms<{ n: number }, string>({ name: 'resub' })
      const roomsTwo = createRooms<{ n: number }, string>({ name: 'resub' })
      const one = await testApp({ root: dir, plugins: [roomsOne], store })
      const two = await testApp({ root: dir, prebuilt: true, plugins: [roomsTwo], store })
      const decoder = new TextDecoder()
      const got: string[] = []
      try {
        const sub1 = { id: '1', member: 'a', send: (c: Uint8Array) => got.push(decoder.decode(c)), close: () => {} }
        roomsTwo.join('r', sub1)
        roomsTwo.leave('r', sub1)

        // Re-open after dropping to 0 connections -> should re-subscribe and receive from process 1
        const sub2 = { id: '2', member: 'b', send: (c: Uint8Array) => got.push(decoder.decode(c)), close: () => {} }
        roomsTwo.join('r', sub2)
        await Bun.sleep(60)
        roomsOne.publish('r', { n: 99 })
        const deadline = Date.now() + 2_000
        while (got.length === 0 && Date.now() < deadline)
          await Bun.sleep(15)
        expect(got).toEqual(['data: {"n":99}\n\n'])
        roomsTwo.leave('r', sub2)
      }
      finally {
        await one.app.dispose?.()
        await two.app.dispose?.()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('cross-instance live: channel isolation and deterministic naming', () => {
    it('gives anonymous manual createRooms() instances distinct channels so they never collide on live:', async () => {
      const fake = createFakeStore()
      const roomsA = createRooms<{ from: string }, string>()
      const roomsB = createRooms<{ from: string }, string>()
      roomsA.server!(fake.api)
      roomsB.server!(fake.api)

      const decoder = new TextDecoder()
      const gotA: string[] = []
      const gotB: string[] = []
      roomsA.join('main', { id: 'a1', member: 'alice', send: c => gotA.push(decoder.decode(c)), close: () => {} })
      roomsB.join('main', { id: 'b1', member: 'bob', send: c => gotB.push(decoder.decode(c)), close: () => {} })

      expect(fake.subscribedChannels).toHaveLength(2)
      expect(fake.subscribedChannels[0]).not.toBe('live:')
      expect(fake.subscribedChannels[1]).not.toBe('live:')
      expect(fake.subscribedChannels[0]).not.toBe(fake.subscribedChannels[1])

      roomsA.publish('main', { from: 'A' })
      await Promise.resolve()

      expect(gotA).toEqual(['data: {"from":"A"}\n\n', 'data: {"from":"A"}\n\n'])
      expect(gotB).toEqual([])
      fake.shutdown()
    })

    it('shares a deterministic channel across processes when name is explicitly set on manual createRooms()', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prunelle-live-named-'))
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>home</main> }\n')
      const store = join(dir, 'shared.db')
      const pubA = createRooms<{ text: string }, string>({ name: 'alerts' })
      const subA = createRooms<{ text: string }, string>({ name: 'alerts' })
      const other = createRooms<{ text: string }, string>()
      const one = await testApp({ root: dir, plugins: [pubA], store })
      const two = await testApp({ root: dir, prebuilt: true, plugins: [subA, other], store })
      const decoder = new TextDecoder()
      const alertMsgs: string[] = []
      const otherMsgs: string[] = []
      try {
        expect(pubA.name).toBe('@prunellejs/live:alerts')
        expect(other.name).toBe('@prunellejs/live')
        subA.join('main', { id: '1', member: 'bob', send: c => alertMsgs.push(decoder.decode(c)), close: () => {} })
        other.join('main', { id: '2', member: 'eve', send: c => otherMsgs.push(decoder.decode(c)), close: () => {} })
        await Bun.sleep(60)
        pubA.publish('main', { text: 'hello' })
        const deadline = Date.now() + 2_000
        while (alertMsgs.length === 0 && Date.now() < deadline)
          await Bun.sleep(15)
        expect(alertMsgs).toEqual(['data: {"text":"hello"}\n\n'])
        expect(otherMsgs).toEqual([])
      }
      finally {
        await one.app.dispose?.()
        await two.app.dispose?.()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('authorize enforcement in manual rooms.stream()', () => {
    it('enforces synchronous authorize returning false (403), custom Response (401), or true (200) and checks caps first', async () => {
      let authCalls = 0
      let joined = 0
      const rooms = createRooms<{ msg: string }, string>({
        maxConnectionsPerRoom: 1,
        authorize: (ctx, room) => {
          authCalls++
          const token = ctx.request.headers.get('authorization')
          if (room === 'private' && token === null)
            return false
          if (token === 'expired')
            return new Response('Token expired', { status: 401 })
          return true
        },
      })

      const forbidden = rooms.stream(makeCtx('http://localhost/feed'), {
        room: 'private',
        member: 'anon',
        pingMs: 0,
        onJoin: () => { joined++ },
      })
      expect(forbidden.status).toBe(403)
      expect(rooms.size('private')).toBe(0)
      expect(joined).toBe(0)

      const unauth = rooms.stream(makeCtx('http://localhost/feed', { headers: { authorization: 'expired' } }), {
        room: 'private',
        member: 'anon',
        pingMs: 0,
      })
      expect(unauth.status).toBe(401)
      expect(await unauth.text()).toBe('Token expired')
      expect(rooms.size('private')).toBe(0)

      const ac = new AbortController()
      const ok = rooms.stream(makeCtx('http://localhost/feed', { headers: { authorization: 'ok' }, signal: ac.signal }), {
        room: 'private',
        member: 'alice',
        pingMs: 0,
        onJoin: () => { joined++ },
      })
      expect(ok.status).toBe(200)
      expect(ok.headers.get('content-type')).toContain('text/event-stream')
      expect(rooms.size('private')).toBe(1)
      expect(joined).toBe(1)

      // Room cap is full -> 503 before running authorize again
      const callsBefore = authCalls
      const capped = rooms.stream(makeCtx('http://localhost/feed', { headers: { authorization: 'ok' } }, '2.2.2.2'), {
        room: 'private',
        member: 'bob',
        pingMs: 0,
      })
      expect(capped.status).toBe(503)
      expect(authCalls).toBe(callsBefore)
      ac.abort()
    })

    it('enforces async authorize in manual rooms.stream() and answers HEAD probes without joining the room', async () => {
      let joins = 0
      const rooms = createRooms<{ msg: string }, string>({
        authorize: async (ctx, room) => {
          await Promise.resolve()
          const role = ctx.request.headers.get('x-role')
          if (role === 'expired')
            return new Response('Expired', { status: 401 })
          return room === 'public' || role === 'admin'
        },
      })

      const res403 = await rooms.stream(makeCtx('http://localhost/feed'), {
        room: 'admin',
        member: 'guest',
        pingMs: 0,
        onJoin: () => { joins++ },
      })
      expect(res403.status).toBe(403)
      expect(joins).toBe(0)

      const res401 = await rooms.stream(makeCtx('http://localhost/feed', { headers: { 'x-role': 'expired' } }), {
        room: 'admin',
        member: 'guest',
        pingMs: 0,
      })
      expect(res401.status).toBe(401)

      // HEAD probe runs authorize but does not join the room or fire onJoin
      const headDenied = await rooms.stream(makeCtx('http://localhost/feed', { method: 'HEAD' }), {
        room: 'admin',
        member: 'guest',
        pingMs: 0,
        onJoin: () => { joins++ },
      })
      expect(headDenied.status).toBe(403)

      const headAllowed = await rooms.stream(makeCtx('http://localhost/feed', { method: 'HEAD', headers: { 'x-role': 'admin' } }), {
        room: 'admin',
        member: 'alice',
        pingMs: 0,
        onJoin: () => { joins++ },
      })
      expect(headAllowed.status).toBe(200)
      expect(headAllowed.body).toBeNull()
      expect(rooms.size('admin')).toBe(0)
      expect(joins).toBe(0)

      const ac = new AbortController()
      const ok = await rooms.stream(makeCtx('http://localhost/feed', { headers: { 'x-role': 'admin' }, signal: ac.signal }), {
        room: 'admin',
        member: 'alice',
        pingMs: 0,
        onJoin: () => { joins++ },
      })
      expect(ok.status).toBe(200)
      expect(rooms.size('admin')).toBe(1)
      expect(joins).toBe(1)
      ac.abort()
    })
    it('runs mounted endpoint authorize once per request and handles HEAD probes without calling member()', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prunelle-live-mounted-head-'))
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>home</main> }\n')
      let authCalls = 0
      let memberCalls = 0
      let joins = 0
      const rooms = createRooms<{ n: number }, string>({
        path: '/api/live',
        name: 'custom-channel',
        pingMs: 0,
        authorize: (ctx) => {
          authCalls++
          return ctx.request.headers.get('x-ok') === '1'
        },
        member: () => {
          memberCalls++
          return 'alice'
        },
        onJoin: () => { joins++ },
      })
      const app = await testApp({ root: dir, plugins: [rooms] })
      try {
        const headDenied = await app.app.handle(new Request('http://localhost/api/live', { method: 'HEAD' }))
        expect(headDenied.status).toBe(403)
        expect(authCalls).toBe(1)
        expect(memberCalls).toBe(0)

        const headOk = await app.app.handle(new Request('http://localhost/api/live', { method: 'HEAD', headers: { 'x-ok': '1' } }))
        expect(headOk.status).toBe(200)
        expect(headOk.body).toBeNull()
        expect(authCalls).toBe(2)
        expect(memberCalls).toBe(0)
        expect(joins).toBe(0)

        const ac = new AbortController()
        const getOk = await app.app.handle(new Request('http://localhost/api/live', { headers: { 'x-ok': '1' }, signal: ac.signal }))
        expect(getOk.status).toBe(200)
        expect(authCalls).toBe(3)
        expect(memberCalls).toBe(1)
        expect(joins).toBe(1)
        ac.abort()
      }
      finally {
        await app.app.dispose?.()
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('useLive client URL handling and 401/403 reconnect stop', () => {
    class MockEventSource {
      static readonly CONNECTING = 0
      static readonly OPEN = 1
      static readonly CLOSED = 2
      static all: MockEventSource[] = []
      readyState = 0
      onopen: (() => void) | null = null
      onerror: ((ev?: Event) => void) | null = null
      onmessage: ((ev: Event) => void) | null = null
      closed = false
      constructor(public url: string, public init?: { withCredentials?: boolean }) {
        MockEventSource.all.push(this)
      }

      addEventListener() {}

      close() {
        this.closed = true
        this.readyState = MockEventSource.CLOSED
      }

      fail(ev?: Event) {
        this.readyState = MockEventSource.CLOSED
        this.onerror?.(ev)
      }
    }

    async function withBrowserEnv(
      fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
      run: (useLive: typeof import('../../plugin-live/src/client').useLive, root: typeof import('../src/reactivity/index').root) => Promise<void>,
    ) {
      const origES = globalThis.EventSource
      const origFetch = globalThis.fetch
      const origRandom = Math.random
      MockEventSource.all = []
      GlobalRegistrator.register({ url: 'http://localhost/dashboard' })
      globalThis.EventSource = MockEventSource as unknown as typeof EventSource
      globalThis.fetch = fetchImpl as unknown as typeof fetch
      Math.random = () => 0.5
      try {
        const [{ useLive }, { root }] = await Promise.all([
          import('../../plugin-live/src/client'),
          import('../src/reactivity/index'),
        ])
        await run(useLive, root)
      }
      finally {
        Math.random = origRandom
        globalThis.fetch = origFetch
        globalThis.EventSource = origES
        await GlobalRegistrator.unregister()
      }
    }

    it('uses URL to append lastEventId while preserving #hash fragments, existing params, and replacing stale lastEventId', async () => {
      await withBrowserEnv(async () => new Response(null, { status: 503 }), async (useLive, root) => {
        const cases: Array<{ input: string, id: string, expected: string }> = [
          { input: '/_live?room=main#board', id: '7', expected: '/_live?room=main&lastEventId=7#board' },
          { input: '/_live#board', id: '7', expected: '/_live?lastEventId=7#board' },
          { input: '/_live?lastEventId=1&room=main#board', id: '9', expected: '/_live?lastEventId=9&room=main#board' },
          { input: 'https://api.example.com/live?room=a#frag', id: 'a&b=c#d', expected: 'https://api.example.com/live?room=a&lastEventId=a%26b%3Dc%23d#frag' },
        ]

        for (const { input, id, expected } of cases) {
          MockEventSource.all = []
          let dispose!: () => void
          root((d) => {
            dispose = d
            useLive(input, undefined, { baseDelayMs: 5, maxDelayMs: 5 })
          })
          await Promise.resolve()
          const es1 = MockEventSource.all[0]!
          expect(es1.url).toBe(input)
          es1.onopen?.()
          es1.onmessage?.(new MessageEvent('message', { data: '{"ok":true}', lastEventId: id }))
          es1.fail()
          await Bun.sleep(20)
          expect(MockEventSource.all.length).toBe(2)
          expect(MockEventSource.all[1]!.url).toBe(expected)
          dispose()
        }
      })
    })

    it('stops infinite reconnect loops when the server answers 401 or 403 and surfaces the error on live.error', async () => {
      for (const code of [401, 403] as const) {
        const probes: Array<{ url: string, method: string | undefined, credentials: RequestCredentials | undefined }> = []
        await withBrowserEnv(async (input, init) => {
          probes.push({
            url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
            method: init?.method,
            credentials: init?.credentials,
          })
          return new Response(null, { status: code })
        }, async (useLive, root) => {
          let dispose!: () => void
          let conn!: ReturnType<typeof useLive<unknown>>
          root((d) => {
            dispose = d
            conn = useLive('/_live?room=secret', undefined, {
              baseDelayMs: 30,
              maxDelayMs: 30,
              withCredentials: true,
            })
          })
          await Promise.resolve()

          // Stream opens first (so default maxRetries is Infinity — would loop forever without 401/403 stop!)
          const es1 = MockEventSource.all[0]!
          es1.onopen?.()
          expect(conn.status.value).toBe('open')
          expect(conn.error.value).toBeUndefined()

          // Session expires -> EventSource closes and HEAD probe returns 401/403
          es1.fail()
          await Bun.sleep(60)

          expect(probes).toEqual([{ url: '/_live?room=secret', method: 'HEAD', credentials: 'include' }])
          expect(MockEventSource.all.length).toBe(1)
          expect(conn.status.value).toBe('closed')
          expect(conn.error.value).toBeInstanceOf(Error)
          expect(conn.error.value?.message).toContain(String(code))

          // Wake events must not revive an auth-rejected stream
          dispatchEvent(new Event('online'))
          document.dispatchEvent(new Event('visibilitychange'))
          expect(MockEventSource.all.length).toBe(1)
          dispose()
        })
      }
    })

    it('keeps reconnecting on transient 503 responses and clears error on open', async () => {
      let probeStatus = 503
      await withBrowserEnv(async () => new Response(null, { status: probeStatus }), async (useLive, root) => {
        let dispose!: () => void
        let conn!: ReturnType<typeof useLive<unknown>>
        root((d) => {
          dispose = d
          conn = useLive('/_live', undefined, { baseDelayMs: 10, maxDelayMs: 10 })
        })
        await Promise.resolve()

        MockEventSource.all[0]!.onopen?.()
        MockEventSource.all[0]!.fail()
        await Bun.sleep(25)

        expect(MockEventSource.all.length).toBe(2)
        expect(conn.error.value).toBeUndefined()
        MockEventSource.all[1]!.onopen?.()
        expect(conn.status.value).toBe('open')

        // Direct status property on error event stops synchronously without waiting for a probe
        probeStatus = 200
        const authEv = Object.assign(new Event('error'), { status: 401 })
        MockEventSource.all[1]!.fail(authEv)
        expect(conn.status.value).toBe('closed')
        expect(conn.error.value?.message).toContain('401')
        await Bun.sleep(25)
        expect(MockEventSource.all.length).toBe(2)
        dispose()
      })
    })

    it('reactively switches streams when url getter changes, resets replay/error state, pauses on undefined/null, and stops permanently on close()', async () => {
      let probeStatus = 401
      await withBrowserEnv(async () => new Response(null, { status: probeStatus }), async (useLive, root) => {
        const { signal } = await import('../src/reactivity/index')
        const room = signal<string | undefined | null>('secret')
        const noise = signal(0)
        const received: Array<{ msg: { text: string }, type: string }> = []
        let dispose!: () => void
        let conn!: ReturnType<typeof useLive<{ text: string }>>

        // Compile-time check: LiveConnection exposes ReadonlySignal, not writable Signal
        type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
        type RS<T> = import('../src/reactivity/index').ReadonlySignal<T>
        type Status = import('../../plugin-live/src/client').LiveStatus
        const readonlyCheck: [
          Equal<typeof conn.status, RS<Status>>,
          Equal<typeof conn.last, RS<{ text: string } | undefined>>,
          Equal<typeof conn.error, RS<Error | undefined>>,
        ] = [true, true, true]
        expect(readonlyCheck).toEqual([true, true, true])

        root((d) => {
          dispose = d
          conn = useLive<{ text: string }>(
            () => {
              void noise.value
              const r = room.value
              return r ? `/_live?room=${r}` : r
            },
            (msg, type) => { received.push({ msg, type }) },
            { baseDelayMs: 25, maxDelayMs: 25 },
          )
        })
        await Promise.resolve()

        // 1. Connects to initial room and tracks lastEventId
        expect(MockEventSource.all.length).toBe(1)
        const es1 = MockEventSource.all[0]!
        expect(es1.url).toBe('/_live?room=secret')
        expect(conn.status.value).toBe('connecting')
        es1.onopen?.()
        expect(conn.status.value).toBe('open')
        es1.onmessage?.(new MessageEvent('message', { data: '{"text":"hi"}', lastEventId: '42' }))
        expect(conn.last.value).toEqual({ text: 'hi' })

        // Unrelated dependency re-run producing the same URL does NOT reconnect
        noise.value = 1
        expect(MockEventSource.all.length).toBe(1)
        expect(es1.closed).toBe(false)

        // 2. Room 1 fails with 401 -> exhausted and error is set
        es1.fail()
        await Bun.sleep(10)
        expect(conn.status.value).toBe('closed')
        expect(conn.error.value?.message).toContain('401')

        // 3. Switching to a new room clears error/exhausted/lastEventId and opens a clean EventSource
        probeStatus = 503
        room.value = 'general'
        expect(MockEventSource.all.length).toBe(2)
        const es2 = MockEventSource.all[1]!
        expect(es2.url).toBe('/_live?room=general') // no stale lastEventId=42 from previous room
        expect(conn.error.value).toBeUndefined()
        expect(conn.status.value).toBe('connecting')
        es2.onopen?.()
        expect(conn.status.value).toBe('open')

        // 4. Setting room to undefined disconnects and stays closed without waking on online/visibilitychange
        room.value = undefined
        expect(es2.closed).toBe(true)
        expect(conn.status.value).toBe('closed')
        dispatchEvent(new Event('online'))
        document.dispatchEvent(new Event('visibilitychange'))
        expect(MockEventSource.all.length).toBe(2)

        // Null and empty string also stay closed
        room.value = null
        expect(MockEventSource.all.length).toBe(2)
        room.value = ''
        expect(MockEventSource.all.length).toBe(2)

        // 5. Selecting a room again reconnects; switching while a reconnect timer is pending cancels the old timer
        room.value = 'flaky'
        expect(MockEventSource.all.length).toBe(3)
        const es3 = MockEventSource.all[2]!
        expect(es3.url).toBe('/_live?room=flaky')
        es3.fail() // schedules reconnect timer in ~12.5ms
        room.value = 'stable'
        expect(MockEventSource.all.length).toBe(4)
        const es4 = MockEventSource.all[3]!
        expect(es4.url).toBe('/_live?room=stable')
        es4.onopen?.()
        await Bun.sleep(30)
        expect(MockEventSource.all.length).toBe(4) // old timer was cancelled

        // 6. Manual conn.close() permanently stops the connection even if the signal changes later
        conn.close()
        expect(es4.closed).toBe(true)
        expect(conn.status.value).toBe('closed')
        room.value = 'after-close'
        expect(MockEventSource.all.length).toBe(4)
        expect(conn.status.value).toBe('closed')
        expect(received).toEqual([{ msg: { text: 'hi' }, type: 'message' }])
        dispose()
      })
    })

    it('stays safe and closed during SSR when document is undefined', async () => {
      const { useLive } = await import('../../plugin-live/src/client')
      const conn = useLive(() => '/_live?room=ssr')
      expect(conn.status.value).toBe('closed')
      expect(conn.last.value).toBeUndefined()
      expect(conn.error.value).toBeUndefined()
    })

    it('batches status and error updates and avoids spurious closed flashes on mount and room switches', async () => {
      await withBrowserEnv(async () => new Response(null, { status: 503 }), async (useLive, root) => {
        const { effect, signal } = await import('../src/reactivity/index')

        // 1. Static string URL: starts 'connecting' and goes straight to 'open' with zero 'closed' flash
        const staticStatuses: string[] = []
        let disposeStatic!: () => void
        root((d) => {
          disposeStatic = d
          const conn = useLive('/_live?room=static')
          effect(() => { staticStatuses.push(conn.status.value) })
        })
        await Promise.resolve()
        MockEventSource.all[0]!.onopen?.()
        expect(staticStatuses).toEqual(['connecting', 'open'])
        disposeStatic()

        // 2. Reactive URL getter: room-to-room switches never flash 'closed', and status+error flush atomically
        MockEventSource.all = []
        const room = signal<string | undefined>('room-a')
        const transitions: string[] = []
        let disposeReactive!: () => void
        root((d) => {
          disposeReactive = d
          const conn = useLive(() => room.value ? `/_live?room=${room.value}` : undefined)
          effect(() => {
            transitions.push(`${conn.status.value}:${conn.error.value?.message ?? ''}`)
          })
        })
        await Promise.resolve()
        MockEventSource.all[0]!.onopen?.()

        // Switch room-a -> room-b: direct 'open' -> 'connecting' -> 'open' (no 'closed' flash)
        room.value = 'room-b'
        MockEventSource.all[1]!.onopen?.()

        // Auth error (401) batches error + status='closed' into one transition
        MockEventSource.all[1]!.fail(Object.assign(new Event('error'), { status: 401 }))

        // Switching from errored room-b -> room-c batches error=undefined + status='connecting' into one transition
        room.value = 'room-c'
        MockEventSource.all[2]!.onopen?.()

        // Clearing room -> undefined transitions cleanly to 'closed'
        room.value = undefined

        expect(transitions).toEqual([
          'closed:',
          'connecting:',
          'open:',
          'connecting:',
          'open:',
          'closed:@prunellejs/live: HTTP 401',
          'connecting:',
          'open:',
          'closed:',
        ])
        disposeReactive()
      })
    })
  })
})

describe('@prunellejs/live publish to some subscribers over SSE (#486)', () => {
  it('leaves out `except`, reaches only `to`, and still takes the event and id as arguments', () => {
    const rooms = createRooms<string, { name: string }>()
    const decoder = new TextDecoder()
    const got: Record<string, string[]> = { ann: [], annTab: [], bob: [] }
    const subscriber = (key: string, name: string) => ({ id: key, member: { name }, send: (c: Uint8Array) => got[key]!.push(decoder.decode(c)), close: () => {} })
    const ann = subscriber('ann', 'ann')
    rooms.join('r', ann)
    rooms.join('r', subscriber('annTab', 'ann'))
    rooms.join('r', subscriber('bob', 'bob'))

    rooms.publish('r', 'not to ann\'s first tab', { except: ann })
    rooms.publish('r', 'to ann', { to: { name: 'ann' }, except: ann })
    rooms.publish('r', 'to all', 'news', '7')
    expect(got).toEqual({
      ann: ['id: 7\nevent: news\ndata: "to all"\n\n'],
      annTab: ['data: "not to ann\'s first tab"\n\n', 'data: "to ann"\n\n', 'id: 7\nevent: news\ndata: "to all"\n\n'],
      bob: ['data: "not to ann\'s first tab"\n\n', 'id: 7\nevent: news\ndata: "to all"\n\n'],
    })
  })

  it('reaches only the member `to` names in another process', () => {
    const fake = createFakeStore()
    const here = createRooms<string, string>({ name: 'hall' })
    const there = createRooms<string, string>({ name: 'hall' })
    here.server!(fake.api)
    there.server!(fake.api)
    const decoder = new TextDecoder()
    const got: string[] = []
    for (const name of ['ann', 'bob'])
      there.join('r', { id: name, member: name, send: c => got.push(`${name} ${decoder.decode(c)}`), close: () => {} })

    here.publish('r', 'for bob', { to: 'bob' })
    expect(got).toEqual(['bob data: "for bob"\n\n'])
  })
})

describe('@prunellejs/live across overlapping servers and idle workers (#437, #441)', () => {
  it('keeps the newer server\'s relay when an older server stops (#437)', () => {
    const older = createFakeStore()
    const newer = createFakeStore()
    const rooms = createRooms<string, string>({ name: 'overlap' })
    rooms.server!(older.api)
    rooms.server!(newer.api)
    older.shutdown()
    rooms.publish('r', 'hello')
    expect(newer.published.length).toBe(1)
  })

  it('keeps what an idle worker saw for a client that reconnects with Last-Event-ID (#441)', async () => {
    const fake = createFakeStore()
    const here = createRooms<string, string>({ name: 'idle', replay: 5 })
    const there = createRooms<string, string>({ name: 'idle', replay: 5 })
    here.server!(fake.api)
    there.server!(fake.api)
    for (const id of ['1', '2', '3'])
      here.publish('r', `m${id}`, { id })
    const ctx = makeCtx('http://localhost/live', { headers: { 'last-event-id': '1' }, signal: AbortSignal.timeout(100) })
    const res = await there.stream(ctx, { room: 'r', member: 'u', pingMs: 0 })
    const text = await new Response(res.body!.pipeThrough(new TextDecoderStream())).text().catch(() => '')
    expect(text).toContain('id: 2\ndata: "m2"\n\n')
    expect(text).toContain('id: 3\ndata: "m3"\n\n')
  })

  it('warns that an unnamed manual instance shares nothing with the other processes of a store (#441)', () => {
    const warnings: string[] = []
    const original = console.warn
    console.warn = (message: string) => { warnings.push(message) }
    try {
      createRooms<string, string>().server!(createFakeStore().api)
      createRooms<string, string>({ name: 'named' }).server!(createFakeStore().api)
    }
    finally {
      console.warn = original
    }
    expect(warnings.length).toBe(1)
    expect(warnings[0]).toContain('name')
  })

  it('names what stays per process once a store relays publish() (#441)', () => {
    const rooms = createRooms<string, string>({ name: 'note' })
    expect(rooms.perProcess).toContain('publish()')
    rooms.server!(createFakeStore().api)
    expect(rooms.perProcess).not.toContain('publish()')
    expect(rooms.perProcess).toContain('members()')
  })

  it('reaches the --workers warning of an app with a store (#441)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-live-note-'))
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>home</main> }\n')
    const app = await testApp({ root: dir, plugins: [createRooms<string, string>({ name: 'warned' })], store: join(dir, 'shared.db') })
    try {
      expect(app.app.perProcessState?.()).toEqual([expect.stringContaining('members()')])
    }
    finally {
      await app.app.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // Postgres stamps messages with its own clock, so it gets the same case through the clock offset `subscribe` reads.
  for (const kind of ['sqlite', 'postgres'] as const) {
    it.skipIf(kind === 'postgres' && postgresUrl === '')(`${kind}: hands a message published right after the first subscriber joined to it, once and in order`, async () => {
      await firstSubscriberRace(kind === 'postgres' ? await ensureIsolatedPostgresUrl() : undefined)
      // Creating and dropping its own Postgres database runs past 5 s while the whole suite runs.
    }, 20_000)
  }

  // The subscribe reads Postgres's clock and its own in two moments; a cursor query that waits before it runs must not push the cursor past a message stamped after the subscribe.
  it.skipIf(postgresUrl === '')('postgres: hands a message published right after the first subscriber joined to it when the cursor query runs late', async () => {
    await firstSubscriberRace(await ensureIsolatedPostgresUrl(), 400)
  }, 20_000)
})

// Runs the query that reads Postgres's clock `ms` late, as a busy connection pool or a slow link would.
function delayCursorQueries(sql: SQL, ms: number): SQL {
  return new Proxy(sql, {
    apply: async (target, thisArg, args: [TemplateStringsArray]) => {
      if (args[0].join('?').includes('clock_timestamp'))
        await Bun.sleep(ms)
      return Reflect.apply(target, thisArg, args)
    },
  })
}

async function firstSubscriberRace(postgres: string | undefined, cursorDelayMs = 0): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-live-race-'))
  const spec = postgres ?? join(dir, 'shared.db')
  const lateSql = postgres !== undefined && cursorDelayMs > 0 ? delayCursorQueries(new Bun.SQL(postgres), cursorDelayMs) : undefined
  const stores = [openSharedStore(spec, dir, { pollMs: 10 }), openSharedStore(spec, dir, { pollMs: 10, sql: lateSql })]
  const apiOf = (store: SharedStore) => ({ inject: (key: unknown) => (key === SHARED_STORE ? store : undefined), onShutdown: () => {}, route: () => {} }) as unknown as ServerPluginAPI
  try {
    const here = createRooms<string, string>({ name: 'race' })
    const there = createRooms<string, string>({ name: 'race' })
    here.server!(apiOf(stores[0]!))
    there.server!(apiOf(stores[1]!))
    // Both stores are prepared and know the table, as a running worker does.
    await stores[0]!.publish('warm', '')
    await stores[1]!.publish('warm', '')
    const got: string[] = []
    const decoder = new TextDecoder()
    there.join('r', { id: 'late', member: 'late', send: chunk => got.push(decoder.decode(chunk)), close: () => {} })
    here.publish('r', 'first')
    await stores[0]!.publish('warm', '')
    here.publish('r', 'second')
    await Bun.sleep(300 + cursorDelayMs)
    expect(got).toEqual(['data: "first"\n\n', 'data: "second"\n\n'])
  }
  finally {
    await Promise.all(stores.map(async store => store.close()))
    rmSync(dir, { recursive: true, force: true })
    if (postgres !== undefined)
      await dropIsolatedPostgres()
  }
}
