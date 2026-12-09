import type { StandardSchemaV1 } from 'prunelle/server'
import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createAuth, memoryAuthStore } from '../../plugin-auth/src/index'
import { useLive } from '../../plugin-live/src/client'
import { createRooms, type RoomClientMessages, type RoomMessage, type RoomSubscriber } from '../../plugin-live/src/index'
import { devServer } from '../src/dev/index'
import { devSupervisor } from '../src/dev/supervisor'
import { definePlugin } from '../src/plugins/index'
import { root, signal } from '../src/reactivity/index'
import { testApp, WebSocketUpgradeError } from '../src/test/index'

function makeSchema<T>(check: (input: unknown) => T | { error: string }, asyncMode = false): StandardSchemaV1<T, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate(value: unknown) {
        const run = () => {
          const out = check(value)
          if (typeof out === 'object' && out !== null && 'error' in out)
            return { issues: [{ message: (out as { error: string }).error }] }
          return { value: out as T }
        }
        return asyncMode ? Promise.resolve().then(run) : run()
      },
    },
  }
}

const voteSchema = makeSchema<{ choice: string }>((val) => {
  if (typeof val !== 'object' || val === null || typeof (val as Record<string, unknown>).choice !== 'string')
    return { error: 'choice must be a string' }
  const choice = ((val as { choice: string }).choice).trim()
  if (choice.length === 0)
    return { error: 'choice required' }
  return { choice }
})

const chatSchema = makeSchema<{ text: string }>((val) => {
  if (typeof val !== 'object' || val === null || typeof (val as Record<string, unknown>).text !== 'string')
    return { error: 'text must be a string' }
  return { text: (val as { text: string }).text }
}, true)

function makeMinimalApp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-ws-test-'))
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <main>ok</main> }\n')
  return dir
}

describe('WebSocket core, @prunellejs/live WebSocket rooms, and prunelle/test (#487)', () => {
  it('validates `.on()` arguments eagerly and switches a room with handlers to WebSocket automatically', async () => {
    const manual = createRooms<{ n: number }>()
    expect(() => manual.on('ping', voteSchema, () => {})).toThrow(TypeError)

    const room = createRooms<{ n: number }, string>({ path: '/ws/test', authorize: () => true, member: () => 'u' })
    expect(() => room.on('', voteSchema, () => {})).toThrow(RangeError)
    expect(() => room.on('bad', {} as StandardSchemaV1, () => {})).toThrow(TypeError)
    expect(() => room.on('bad2', voteSchema, null as unknown as () => void)).toThrow(TypeError)
    room.on('vote', voteSchema, () => {})
    expect(() => room.on('vote', voteSchema, () => {})).toThrow('duplicate message handler')

    const dir = makeMinimalApp()
    try {
      await using app = await testApp({ root: dir, plugins: [room] })
      expect(() => room.on('late', voteSchema, () => {})).toThrow('before the server starts')

      // Built page carries the <meta name="pru-ws"> hint so useLive opens WebSocket directly with zero extra requests.
      const pageRes = await app.get('/')
      const html = await pageRes.text()
      expect(html).toContain('<meta name="pru-ws" content="/ws/test">')

      // Non-upgrade GET returns 426 Upgrade Required; HEAD returns 200 with Upgrade: websocket.
      const getRes = await app.get('/ws/test')
      expect(getRes.status).toBe(426)
      expect(getRes.headers.get('upgrade')).toBe('websocket')

      const headRes = await app.fetch('/ws/test', { method: 'HEAD' })
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('upgrade')).toBe('websocket')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps push-only rooms on SSE with no pru-ws meta tag', async () => {
    const dir = makeMinimalApp()
    const pushOnly = createRooms<{ n: number }, string>({
      path: '/sse/only',
      authorize: () => true,
      member: () => 'reader',
    })
    try {
      await using app = await testApp({ root: dir, plugins: [pushOnly] })
      const html = await (await app.get('/')).text()
      expect(html).not.toContain('pru-ws')

      const res = await app.get('/sse/only')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/event-stream')
      await res.body?.cancel()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs typed, schema-validated browser handlers with subscriber, ignores bad payloads, and supports sub.send & sub.close', async () => {
    const dir = makeMinimalApp()
    type GameEvent = { type: 'voted', by: string, choice: string } | { type: 'direct', note: string } | { type: 'chat', by: string, text: string }
    const receivedCalls: { type: string, room: string, subId: string, member: string, payload: unknown }[] = []

    const game = createRooms<GameEvent, string>({
      path: '/api/game',
      room: ctx => ctx.url.searchParams.get('room') ?? 'lobby',
      authorize: () => true,
      member: ctx => ctx.url.searchParams.get('name') ?? 'anon',
      maxMessageBytes: 256,
    })
      .on('vote', voteSchema, (input, sub) => {
        receivedCalls.push({ type: 'vote', room: sub.room, subId: sub.id, member: sub.member, payload: input })
        if (input.choice === 'kick') {
          sub.send({ type: 'direct', note: 'bye' })
          sub.close(4000, 'kicked')
          return
        }
        if (input.choice === 'boom')
          throw new Error('handler blew up')
        game.publish(sub.room, { type: 'voted', by: sub.member, choice: input.choice })
      })
      .on('chat', chatSchema, (input, sub) => {
        receivedCalls.push({ type: 'chat', room: sub.room, subId: sub.id, member: sub.member, payload: input })
        sub.send({ type: 'direct', note: `ack:${input.text}` })
      })

    // Type-level assertions for RoomMessage / RoomClientMessages.
    const _msgCheck: RoomMessage<typeof game> = { type: 'voted', by: 'a', choice: 'x' }
    const _clientCheck: RoomClientMessages<typeof game> = { vote: { choice: 'x' }, chat: { text: 'hi' } }
    expect(_msgCheck.type).toBe('voted')
    expect(_clientCheck.vote.choice).toBe('x')

    const originalError = console.error
    const logged: unknown[][] = []
    console.error = (...args: unknown[]) => { logged.push(args) }
    try {
      await using app = await testApp({ root: dir, plugins: [game] })
      using alice = await app.ws('/api/game?room=r1&name=alice')
      using bob = await app.ws('/api/game?room=r1&name=bob')
      using other = await app.ws('/api/game?room=r2&name=eve')

      expect(game.size('r1')).toBe(2)
      expect(game.members('r1').sort()).toEqual(['alice', 'bob'])

      // Malformed JSON, non-array, unknown type, prototype keys, and schema failure never reach any handler.
      alice.send('not json')
      alice.sendJson({ not: 'array' })
      alice.sendJson(['unknown', { choice: 'a' }])
      alice.sendJson(['toString', {}])
      alice.sendJson(['vote', { choice: '' }])
      alice.sendJson(['vote', { choice: 42 }])

      // Valid message broadcasts to room r1 only (both alice and bob, not eve in r2).
      alice.sendJson(['vote', { choice: 'blue' }])
      expect(await alice.nextJson()).toEqual([{ type: 'voted', by: 'alice', choice: 'blue' }])
      expect(await bob.nextJson()).toEqual([{ type: 'voted', by: 'alice', choice: 'blue' }])
      expect(receivedCalls.length).toBe(1)
      expect(receivedCalls[0]!.room).toBe('r1')
      expect(receivedCalls[0]!.member).toBe('alice')

      // Async Standard Schema + sub.send() replies only to the sender.
      bob.sendJson(['chat', { text: 'hello' }])
      expect(await bob.nextJson()).toEqual([{ type: 'direct', note: 'ack:hello' }])

      // Throwing handler is caught and logged; the socket stays usable.
      alice.sendJson(['vote', { choice: 'boom' }])
      await Bun.sleep(10)
      expect(logged.length).toBeGreaterThanOrEqual(1)
      alice.sendJson(['vote', { choice: 'red' }])
      expect(await alice.nextJson()).toEqual([{ type: 'voted', by: 'alice', choice: 'red' }])
      expect(await bob.nextJson()).toEqual([{ type: 'voted', by: 'alice', choice: 'red' }])

      // sub.send() + sub.close() delivers the direct message then closes that subscriber.
      alice.sendJson(['vote', { choice: 'kick' }])
      expect(await alice.nextJson()).toEqual([{ type: 'direct', note: 'bye' }])
      expect(await alice.closed).toEqual({ code: 4000, reason: 'kicked' })
      expect(game.size('r1')).toBe(1)

      // Oversized message closes the offending socket with 1009.
      other.sendJson(['chat', { text: 'x'.repeat(300) }])
      expect(await other.closed).toEqual({ code: 1009, reason: 'Message too large' })
      expect(game.size('r2')).toBe(0)
    }
    finally {
      console.error = originalError
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces origin check, session via @prunellejs/auth, caps before authorize, and authorize on WebSocket upgrades', async () => {
    const dir = makeMinimalApp()
    const auth = createAuth({
      store: memoryAuthStore(),
      secret: 'ws-test-secret-0123456789abcdef',
      requireEmailVerification: false,
    })

    let authorizeCalls = 0
    const room = createRooms<{ from: string, choice: string }, { id: string | null, name: string }>({
      path: '/api/votes',
      maxConnectionsPerClient: 1,
      maxConnectionsPerRoom: 2,
      authorize: (ctx) => {
        authorizeCalls++
        if (ctx.url.searchParams.get('private') === '1' && auth.getUser(ctx) === undefined)
          return new Response('Unauthorized', { status: 401 })
        if (ctx.url.searchParams.get('ban') === '1')
          return false
        return true
      },
      member: (ctx) => {
        const user = auth.getUser(ctx)
        return user ? { id: user.id, name: user.name || user.email } : { id: null, name: 'visitor' }
      },
    }).on('vote', voteSchema, ({ choice }, sub) => {
      room.publish(sub.room, { from: sub.member.name, choice })
    })

    try {
      await using app = await testApp({
        root: dir,
        plugins: [auth, room],
        trustedOrigins: ['https://trusted.example'],
        trustProxy: true,
      })

      // 1. Cross-origin upgrade is refused with 403 BEFORE authorize runs.
      const beforeOrigin = authorizeCalls
      await expect(app.ws('/api/votes', { origin: 'https://evil.example' })).rejects.toMatchObject({ status: 403 })
      expect(authorizeCalls).toBe(beforeOrigin)

      // 2. Trusted origin and forwarded HTTPS origin both pass.
      const trustedSock = await app.ws('/api/votes', { origin: 'https://trusted.example', ip: '10.0.0.1' })
      trustedSock.close()

      const proxiedSock = await app.ws('/api/votes', {
        origin: 'https://app.example',
        headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'app.example' },
        ip: '10.0.0.2',
      })
      proxiedSock.close()

      // 3. Visitor is rejected with 401 on private room and 403 when authorize returns false.
      try {
        await app.ws('/api/votes?private=1', { cookies: false, ip: '10.0.0.3' })
        expect.unreachable('expected 401')
      }
      catch (err) {
        expect(err).toBeInstanceOf(WebSocketUpgradeError)
        expect((err as WebSocketUpgradeError).status).toBe(401)
      }
      await expect(app.ws('/api/votes?ban=1', { cookies: false, ip: '10.0.0.3' })).rejects.toMatchObject({ status: 403 })

      // 4. Sign up and open as signed-in account alongside a visitor socket in the same room.
      const signup = await app.post('/auth/signup', { email: 'alice@test.local', password: 'password-1234', name: 'Alice' })
      expect(signup.status).toBe(201)

      using signedIn = await app.ws('/api/votes?private=1', { ip: '10.0.0.10' })
      using visitor = await app.ws('/api/votes', { cookies: false, ip: '10.0.0.11' })

      // 5. Caps run BEFORE authorize: second socket from same IP gets 429 without calling authorize.
      const beforeCap = authorizeCalls
      await expect(app.ws('/api/votes', { ip: '10.0.0.10' })).rejects.toMatchObject({ status: 429 })
      expect(authorizeCalls).toBe(beforeCap)

      // Third socket in room exceeds maxConnectionsPerRoom (2) -> 503 before authorize.
      await expect(app.ws('/api/votes', { cookies: false, ip: '10.0.0.12' })).rejects.toMatchObject({ status: 503 })
      expect(authorizeCalls).toBe(beforeCap)

      // 6. Both visitor and signed-in account send and receive messages with their resolved member identity.
      signedIn.sendJson(['vote', { choice: 'yes' }])
      expect(await signedIn.nextJson()).toEqual([{ from: 'Alice', choice: 'yes' }])
      expect(await visitor.nextJson()).toEqual([{ from: 'Alice', choice: 'yes' }])

      visitor.sendJson(['vote', { choice: 'no' }])
      expect(await signedIn.nextJson()).toEqual([{ from: 'visitor', choice: 'no' }])
      expect(await visitor.nextJson()).toEqual([{ from: 'visitor', choice: 'no' }])

      // Cookie without Origin, Sec-Fetch-Site or Referer is rejected as cross-site (403).
      await expect(app.ws('/api/votes', { origin: null, ip: '10.0.0.20' })).rejects.toMatchObject({ status: 403 })
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('replays missed events on WebSocket reconnect via ?lastEventId= and relays across processes via shared store', async () => {
    const dir = makeMinimalApp()
    const store = join(dir, 'shared.db')
    const makeRoom = () => createRooms<{ n: number }, string>({
      path: '/api/feed',
      authorize: () => true,
      member: () => 'client',
      replay: 3,
    }).on('ping', voteSchema, () => {})

    const roomA = makeRoom()
    const roomB = makeRoom()
    try {
      await using appA = await testApp({ root: dir, plugins: [roomA], store })
      await using appB = await testApp({ root: dir, prebuilt: true, plugins: [roomB], store })

      // Publish 5 id'd events (buffer keeps 3, 4, 5) + 1 un-id'd event.
      for (let n = 1; n <= 5; n++)
        roomA.publish('default', { n }, 'tick', String(n))
      roomA.publish('default', { n: 6 }, 'tick')

      // Reconnecting with ?lastEventId=3 replays 4 and 5 in order, then live events.
      using reconnected = await appA.ws('/api/feed?lastEventId=3')
      expect(await reconnected.nextJson()).toEqual([{ n: 4 }, 'tick', '4'])
      expect(await reconnected.nextJson()).toEqual([{ n: 5 }, 'tick', '5'])

      // Cross-process publish from roomA reaches roomB's WebSocket subscriber.
      using remote = await appB.ws('/api/feed')
      await Bun.sleep(50)
      roomA.publish('default', { n: 99 }, 'tick', '99')
      expect(await reconnected.nextJson()).toEqual([{ n: 99 }, 'tick', '99'])
      // roomB subscribed to the store when appB started, before 1 to 6 were published, so it relays them too: depending on its poll they reach `remote` before or after it connects, but always in order and once.
      const seen: number[] = []
      while (seen.at(-1) !== 99)
        seen.push(((await remote.nextJson()) as [{ n: number }])[0].n)
      expect([1, 2, 3, 4, 5, 6, 99].slice(-seen.length)).toEqual(seen)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('works over real Bun.serve TCP sockets, closes cleanly on app.closeStreams(), and runs in devServer and devSupervisor', async () => {
    const dir = makeMinimalApp()
    const room = createRooms<{ echo: string }, string>({
      path: '/api/echo',
      authorize: () => true,
      member: () => 'tcp',
      replay: 5,
    }).on('say', voteSchema, ({ choice }, sub) => {
      room.publish(sub.room, { echo: choice }, undefined, `id-${choice}`)
    })

    try {
      await using app = await testApp({ root: dir, plugins: [room] })
      const server = app.app.serve(0, '127.0.0.1')
      const base = `127.0.0.1:${server.port}`
      try {
        const ws = new WebSocket(`ws://${base}/api/echo`)
        await new Promise<void>((res, rej) => {
          ws.onopen = () => res()
          ws.onerror = () => rej(new Error('ws failed to open'))
        })
        ws.send(JSON.stringify(['say', { choice: 'hello' }]))
        const first = await new Promise<string>((res) => {
          ws.onmessage = ev => res(String(ev.data))
        })
        expect(JSON.parse(first)).toEqual([{ echo: 'hello' }, '', 'id-hello'])

        // Graceful shutdown via closeStreams() closes open WebSockets immediately.
        const closed = new Promise<number>((res) => {
          ws.onclose = ev => res(ev.code)
        })
        await app.app.closeStreams?.()
        expect(await closed).toBe(1001)
      }
      finally {
        server.stop(true)
      }

      // Write a real prunelle.config.ts for devServer and devSupervisor tests.
      const configPub = resolve(import.meta.dir, '../src/plugins/public.ts')
      const liveEntry = resolve(import.meta.dir, '../../plugin-live/src/index.ts')
      writeFileSync(join(dir, 'prunelle.config.ts'), `
import { defineConfig } from ${JSON.stringify(configPub)}
import { createRooms } from ${JSON.stringify(liveEntry)}

const schema = {
  '~standard': {
    version: 1 as const,
    vendor: 'test',
    validate: (v: unknown) => typeof v === 'string' ? { value: v } : { issues: [{ message: 'str' }] },
  },
}
const echo = createRooms<string, string>({ path: '/api/dev-ws', authorize: () => true, member: () => 'dev' })
  .on('hi', schema, (text, sub) => sub.send('echo:' + text))

export default defineConfig({ plugins: [echo] })
`)

      const dev = await devServer({ root: dir, port: 0 })
      try {
        const wsUrl = dev.url.replace(/^http/, 'ws') + '/api/dev-ws'
        const ws = new WebSocket(wsUrl)
        await new Promise<void>((res, rej) => {
          ws.onopen = () => res()
          ws.onerror = () => rej(new Error('devServer ws failed'))
        })
        ws.send(JSON.stringify(['hi', 'direct']))
        const reply = await new Promise<string>((res) => {
          ws.onmessage = ev => res(String(ev.data))
        })
        expect(JSON.parse(reply)).toEqual(['echo:direct'])
        ws.close()
      }
      finally {
        await dev.stop()
      }

      const sup = await devSupervisor({ root: dir, port: 0 })
      try {
        const wsUrl = sup.url.replace(/^http/, 'ws') + '/api/dev-ws'
        const ws = new WebSocket(wsUrl)
        await new Promise<void>((res, rej) => {
          ws.onopen = () => res()
          ws.onerror = () => rej(new Error('devSupervisor ws failed'))
        })
        ws.send(JSON.stringify(['hi', 'proxied']))
        const reply = await new Promise<string>((res) => {
          ws.onmessage = ev => res(String(ev.data))
        })
        expect(JSON.parse(reply)).toEqual(['echo:proxied'])
        ws.close()
      }
      finally {
        await sup.stop()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects duplicate api.ws() registrations and page shadows on startup', async () => {
    const dir = makeMinimalApp()
    const p1 = definePlugin({ name: 'ws-a', server(api) { api.ws('/dup', () => ({})) } })
    const p2 = definePlugin({ name: 'ws-b', server(api) { api.ws('/dup', () => ({})) } })
    const shadow = definePlugin({ name: 'ws-shadow', server(api) { api.ws('/', () => ({})) } })
    try {
      await expect(testApp({ root: dir, plugins: [p1, p2] })).rejects.toThrow('collides')
      await expect(testApp({ root: dir, prebuilt: true, plugins: [shadow] })).rejects.toThrow()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('useLive() WebSocket client: auto-detect, typed send, reconnect, replay, and auth stop (#487)', () => {
  class FakeWebSocket {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    static instances: FakeWebSocket[] = []

    readonly url: string
    readyState = FakeWebSocket.CONNECTING
    sent: string[] = []
    onopen: (() => void) | null = null
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onclose: (() => void) | null = null

    constructor(url: string) {
      this.url = url
      FakeWebSocket.instances.push(this)
    }

    send(data: string) {
      this.sent.push(data)
    }

    close() {
      if (this.readyState === FakeWebSocket.CLOSED)
        return
      this.readyState = FakeWebSocket.CLOSED
    }

    emitOpen() {
      this.readyState = FakeWebSocket.OPEN
      this.onopen?.()
    }

    emitMessage(data: unknown) {
      this.onmessage?.({ data })
    }

    emitDrop() {
      this.readyState = FakeWebSocket.CLOSED
      this.onclose?.()
    }
  }

  class FakeEventSource {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    static instances: FakeEventSource[] = []

    readonly url: string
    readyState = FakeEventSource.CONNECTING
    onopen: (() => void) | null = null
    onerror: ((ev: Event) => void) | null = null
    onmessage: ((ev: Event) => void) | null = null

    constructor(url: string) {
      this.url = url
      FakeEventSource.instances.push(this)
    }

    addEventListener() {}

    close() {
      this.readyState = FakeEventSource.CLOSED
    }

    emitClosedError() {
      this.readyState = FakeEventSource.CLOSED
      this.onerror?.(new Event('error'))
    }
  }

  function withDomMocks(metaPaths: string[], run: () => Promise<void> | void) {
    const origWs = globalThis.WebSocket
    const origEs = globalThis.EventSource
    const origDoc = globalThis.document
    const origWin = (globalThis as { window?: unknown }).window
    const origAdd = globalThis.addEventListener
    const origRemove = globalThis.removeEventListener
    const origFetch = globalThis.fetch
    FakeWebSocket.instances = []
    FakeEventSource.instances = []

    const metas = metaPaths.map(p => ({ getAttribute: (k: string) => k === 'content' ? p : null }))
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    globalThis.EventSource = FakeEventSource as unknown as typeof EventSource
    globalThis.document = {
      hidden: false,
      querySelectorAll: (sel: string) => sel === 'meta[name="pru-ws"]' ? metas : [],
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as Document
    ;(globalThis as { window?: unknown }).window = globalThis
    globalThis.addEventListener = (() => {}) as typeof addEventListener
    globalThis.removeEventListener = (() => {}) as typeof removeEventListener

    return Promise.resolve().then(run).finally(() => {
      globalThis.WebSocket = origWs
      globalThis.EventSource = origEs
      globalThis.document = origDoc
      if (origWin === undefined)
        delete (globalThis as { window?: unknown }).window
      else
        (globalThis as { window?: unknown }).window = origWin
      globalThis.addEventListener = origAdd
      globalThis.removeEventListener = origRemove
      globalThis.fetch = origFetch
    })
  }

  it('auto-selects WebSocket from <meta name="pru-ws">, queues send() until open, reconnects with ?lastEventId=, and handles reactive URL switches', async () => {
    await withDomMocks(['/api/game', '/api/rooms/:id'], async () => {
      globalThis.fetch = (async () => new Response(null, { status: 200, headers: { upgrade: 'websocket' } })) as unknown as typeof fetch

      const received: [unknown, string][] = []
      const urlSig = signal<string | undefined>('/api/game?room=alpha')
      let live!: ReturnType<typeof useLive<{ n: number }, { vote: { choice: string } }>>

      const dispose = root((stop) => {
        live = useLive<{ n: number }, { vote: { choice: string } }>(
          () => urlSig.value,
          (msg, type) => received.push([msg, type]),
          { baseDelayMs: 5, maxDelayMs: 5 },
        )
        return stop
      })

      try {
        await Promise.resolve()
        // Opened directly over WebSocket (zero EventSource attempts!).
        expect(FakeEventSource.instances.length).toBe(0)
        expect(FakeWebSocket.instances.length).toBe(1)
        expect(FakeWebSocket.instances[0]!.url).toBe('ws://localhost/api/game?room=alpha')
        expect(live.status.value).toBe('connecting')

        // Sending while connecting queues the message and flushes on open.
        expect(live.send('vote', { choice: 'a' })).toBe(true)
        expect(FakeWebSocket.instances[0]!.sent).toEqual([])
        FakeWebSocket.instances[0]!.emitOpen()
        expect(live.status.value).toBe('open')
        expect(FakeWebSocket.instances[0]!.sent).toEqual(['["vote",{"choice":"a"}]'])

        // Receiving frames updates `last`, `onMessage(value, type)`, and tracks `lastEventId`.
        FakeWebSocket.instances[0]!.emitMessage('[{"n":1}]')
        FakeWebSocket.instances[0]!.emitMessage('[{"n":2},"tick","evt-2"]')
        expect(live.last.value).toEqual({ n: 2 })
        expect(received).toEqual([[{ n: 1 }, 'message'], [{ n: 2 }, 'tick']])

        // Drop the socket -> reconnects with ?lastEventId=evt-2 preserving existing query param.
        FakeWebSocket.instances[0]!.emitDrop()
        expect(live.status.value).toBe('closed')
        await Bun.sleep(25)
        expect(FakeWebSocket.instances.length).toBe(2)
        expect(FakeWebSocket.instances[1]!.url).toBe('ws://localhost/api/game?room=alpha&lastEventId=evt-2')

        // Parameterized path `/api/rooms/:id` also matches <meta name="pru-ws">.
        urlSig.value = '/api/rooms/42'
        expect(FakeWebSocket.instances.length).toBe(3)
        expect(FakeWebSocket.instances[2]!.url).toBe('ws://localhost/api/rooms/42')

        live.close()
        expect(live.send('vote', { choice: 'late' })).toBe(false)
      }
      finally {
        dispose()
      }
    })
  })

  it('falls back from EventSource to WebSocket when HEAD probe reports 426 / Upgrade: websocket, and stops on 401/403', async () => {
    await withDomMocks([], async () => {
      let headStatus = 426
      globalThis.fetch = (async () => new Response(null, {
        status: headStatus,
        headers: headStatus === 426 ? { upgrade: 'websocket' } : {},
      })) as unknown as typeof fetch

      let live!: ReturnType<typeof useLive<{ ok: boolean }, { ping: { ts: number } }>>
      const dispose = root((stop) => {
        live = useLive<{ ok: boolean }, { ping: { ts: number } }>('/manual/ws-room', undefined, { baseDelayMs: 500, maxDelayMs: 500 })
        return stop
      })

      try {
        await Promise.resolve()
        // Without <meta>, starts on EventSource; 426 on HEAD switches immediately to WebSocket.
        expect(FakeEventSource.instances.length).toBe(1)
        FakeEventSource.instances[0]!.emitClosedError()
        await Bun.sleep(15)
        expect(FakeWebSocket.instances.length).toBe(1)
        expect(FakeWebSocket.instances[0]!.url).toBe('ws://localhost/manual/ws-room')

        // Auth failure (401) on HEAD probe stops reconnecting permanently and sets `live.error`.
        headStatus = 401
        FakeWebSocket.instances[0]!.emitDrop()
        await Bun.sleep(15)
        expect(live.error.value?.message).toBe('@prunellejs/live: HTTP 401')
        expect(live.status.value).toBe('closed')
        expect(live.send('ping', { ts: 1 })).toBe(false)
      }
      finally {
        dispose()
      }
    })
  })

  it('throws if send() is called on an open push-only SSE connection', async () => {
    await withDomMocks([], async () => {
      let live!: ReturnType<typeof useLive<{ n: number }, { vote: { choice: string } }>>
      const dispose = root((stop) => {
        live = useLive<{ n: number }, { vote: { choice: string } }>('/sse/push-only')
        return stop
      })
      try {
        await Promise.resolve()
        FakeEventSource.instances[0]!.readyState = FakeEventSource.OPEN
        FakeEventSource.instances[0]!.onopen?.()
        expect(() => live.send('vote', { choice: 'a' })).toThrow('requires a WebSocket room')
      }
      finally {
        dispose()
      }
    })
  })
})

describe('@prunellejs/live messages to some subscribers, and a subscriber in several rooms (#486)', () => {
  it('leaves out the subscriber `except` names, and reaches only the member `to` names, in each of its tabs', async () => {
    const dir = makeMinimalApp()
    const game = createRooms<string, { name: string }>({
      path: '/api/play',
      authorize: () => true,
      member: ctx => ({ name: ctx.url.searchParams.get('name') ?? 'anon' }),
    }).on('chat', chatSchema, (input, sub) => {
      if (input.text === 'move')
        game.publish(sub.room, `${sub.member.name} moved`, { except: sub })
      else if (input.text === 'hint')
        game.publish(sub.room, 'a hint', { event: 'hint', to: { name: 'bob' } })
      else
        game.publish(sub.room, input.text)
    })
    try {
      await using app = await testApp({ root: dir, plugins: [game] })
      using alice = await app.ws('/api/play?name=alice')
      using bob = await app.ws('/api/play?name=bob')
      using bobTab = await app.ws('/api/play?name=bob')
      alice.sendJson(['chat', { text: 'move' }])
      alice.sendJson(['chat', { text: 'hint' }])
      alice.sendJson(['chat', { text: 'end' }])
      expect(await alice.nextJson()).toEqual(['end'])
      for (const tab of [bob, bobTab]) {
        expect(await tab.nextJson()).toEqual(['alice moved'])
        expect(await tab.nextJson()).toEqual(['a hint', 'hint'])
        expect(await tab.nextJson()).toEqual(['end'])
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reaches the member `to` names in another process, and keeps a message for some of the room out of the replay', async () => {
    const dir = makeMinimalApp()
    const store = join(dir, 'shared.db')
    const makeRoom = () => createRooms<string, string>({
      path: '/api/hall',
      authorize: () => true,
      member: ctx => ctx.url.searchParams.get('name') ?? 'anon',
      replay: 5,
    }).on('chat', chatSchema, () => {})
    const roomA = makeRoom()
    const roomB = makeRoom()
    try {
      await using appA = await testApp({ root: dir, plugins: [roomA], store })
      await using appB = await testApp({ root: dir, prebuilt: true, plugins: [roomB], store })
      using alice = await appB.ws('/api/hall?name=alice')
      using bob = await appB.ws('/api/hall?name=bob')
      await Bun.sleep(50)
      roomA.publish('default', 'for bob', { to: 'bob' })
      roomA.publish('default', 'for all')
      expect(await bob.nextJson()).toEqual(['for bob'])
      expect(await bob.nextJson()).toEqual(['for all'])
      expect(await alice.nextJson()).toEqual(['for all'])

      roomA.publish('default', 'first', { id: '1' })
      roomA.publish('default', 'secret', { id: '2', to: 'bob' })
      roomA.publish('default', 'last', 'tick', '3')
      using back = await appA.ws('/api/hall?name=bob&lastEventId=1')
      expect(await back.nextJson()).toEqual(['last', 'tick', '3'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lets a handler move its subscriber into other rooms, lists them, and leaves each with onLeave when the socket closes', async () => {
    const dir = makeMinimalApp()
    const joined: string[] = []
    const left: string[] = []
    let handle: RoomSubscriber<string, string> | undefined
    const lobby = createRooms<string, string>({
      path: '/api/lobby',
      authorize: () => true,
      member: ctx => ctx.url.searchParams.get('name') ?? 'anon',
      onJoin: (room, member) => { joined.push(`${member}:${room}`) },
      onLeave: (room, member) => { left.push(`${member}:${room}`) },
    }).on('chat', chatSchema, (input, sub) => {
      handle = sub
      const [verb, room] = input.text.split(' ')
      if (verb === 'join')
        lobby.join(room!, sub)
      else if (verb === 'leave')
        lobby.leave(room!, sub)
      sub.send(lobby.roomsOf(sub).join(','))
    })
    try {
      await using app = await testApp({ root: dir, plugins: [lobby] })
      using alice = await app.ws('/api/lobby?name=alice')
      alice.sendJson(['chat', { text: 'join game-1' }])
      expect(await alice.nextJson()).toEqual(['default,game-1'])
      alice.sendJson(['chat', { text: 'join game-2' }])
      expect(await alice.nextJson()).toEqual(['default,game-1,game-2'])
      expect(joined).toEqual(['alice:default', 'alice:game-1', 'alice:game-2'])
      lobby.publish('game-2', 'your move')
      expect(await alice.nextJson()).toEqual(['your move'])

      alice.sendJson(['chat', { text: 'leave game-1' }])
      expect(await alice.nextJson()).toEqual(['default,game-2'])
      expect(left).toEqual(['alice:game-1'])
      expect(lobby.size('game-1')).toBe(0)

      alice.close()
      await alice.closed
      await Bun.sleep(10)
      expect(left).toEqual(['alice:game-1', 'alice:default', 'alice:game-2'])
      expect(lobby.size('game-2')).toBe(0)

      // The handle of a closed socket joins nothing, so no room keeps a dead subscriber.
      lobby.join('game-3', handle!)
      expect(lobby.size('game-3')).toBe(0)
      expect(lobby.roomsOf(handle!)).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
