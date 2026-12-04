// @prunellejs/live — Zero-dependency typed real-time rooms, coalesced presence, and SSE streaming for Prunelle.
// Built strictly on Web Streams (text/event-stream) + PrunellePlugin (`api.route`) — zero core WebSocket coupling.

import type { PrunellePlugin, ServerPluginAPI } from 'prunelle/config'
import type { RequestContext } from 'prunelle/server'
import { definePlugin } from 'prunelle/config'
import { SHARED_STORE } from 'prunelle/server'

declare module 'prunelle/config' {
  interface PrunellePluginRules {
    'live/authorize': true
  }
}

export interface Subscriber<TMember> {
  readonly id: string
  readonly member: TMember
  send(chunk: Uint8Array): void
  close(): void
}

export type SyncLiveAuthorizeHook = (
  ctx: RequestContext,
  room: string,
) => boolean | Response

export type LiveAuthorizeHook = (
  ctx: RequestContext,
  room: string,
) => boolean | Response | Promise<boolean | Response>

export interface ConnectionLimits {
  /** Maximum concurrent subscribers per room (default: 1000). */
  maxConnectionsPerRoom?: number | undefined
  /** Maximum concurrent subscribers per client key / IP (default: 10). */
  maxConnectionsPerClient?: number | undefined
  /** Maximum concurrent subscribers across all rooms (default: 10000). */
  maxTotalConnections?: number | undefined
  /** Derive a client key for per-client caps (defaults to ctx.ip; skipped when unavailable). */
  clientKey?: ((ctx: RequestContext) => string | undefined) | undefined
  /** ReadableStream queue high-water mark in bytes before dropping stalled subscribers (default: 65536). */
  highWaterMark?: number | undefined
}

interface RoomsBaseOptions extends ConnectionLimits {
  /**
   * Channel name used to relay messages across processes through the shared `store`.
   * Defaults to `path` when mounted; set this on manual `createRooms()` instances that share a `store` across processes.
   * When neither `name` nor `path` is set, each instance uses its own unique channel so unrelated rooms do not collide.
   */
  name?: string | undefined
  /**
   * How many recent events with an `id` each room keeps for a client that reconnects with `Last-Event-ID` (default: 0, none kept).
   * A reconnecting client gets the kept events published after its id, and nothing when its id is no longer kept.
   * The buffer lives in this process: another process or a restart starts empty.
   */
  replay?: number | undefined
  /** Optional authorization hook checked before opening an SSE stream (both mounted endpoints and manual `rooms.stream()`). */
  authorize?: LiveAuthorizeHook | undefined
}

/** The SSE endpoint the rooms plugin mounts at `path`, the member it streams as read from each request. */
export interface RoomsEndpointOptions<TMember> extends RoomsBaseOptions {
  path: string
  room?: string | ((ctx: RequestContext) => string) | undefined
  member: (ctx: RequestContext) => TMember | Promise<TMember>
  pingMs?: number | undefined
  onJoin?: ((room: string, member: TMember) => void) | undefined
  onLeave?: ((room: string, member: TMember) => void) | undefined
}

/** Without `path`, no endpoint is mounted and routes open streams with `rooms.stream()`. */
export type RoomsOptions<TMember = undefined> = RoomsEndpointOptions<TMember> | (RoomsBaseOptions & { path?: undefined })

export interface StreamOptions<TMember> extends ConnectionLimits {
  room: string
  member: TMember
  pingMs?: number | undefined
  onJoin?: ((room: string, member: TMember) => void) | undefined
  onLeave?: ((room: string, member: TMember) => void) | undefined
}

/** The plugin `prunelle.config.ts` registers (mounting the endpoint when `path` is set), and the handle routes publish with. */
export interface Rooms<
  TMessage,
  TMember = undefined,
  TStream extends Response | Promise<Response> = Response | Promise<Response>,
> extends PrunellePlugin {
  join(room: string, sub: Subscriber<TMember>): void
  leave(room: string, sub: Subscriber<TMember>): void
  /** The members of this process's streams in `room`. */
  members(room: string): TMember[]
  /** How many of this process's streams are in `room`. */
  size(room: string): number
  /** Sends `message` to the room's streams, in every process when the app shares a `store`. */
  publish(room: string, message: TMessage, event?: string, id?: string): void
  /** Coalesce burst presence updates into a single microtask broadcast per room, to this process's streams only. */
  coalesce(build: (room: string) => TMessage, event?: string): (room: string) => void
  /** Create a streaming SSE Response for a room with automatic keepalive, caps, authorization, backpressure drop, and disconnect cleanup. */
  stream(ctx: RequestContext, options: StreamOptions<TMember>): TStream
}

const DEFAULT_MAX_PER_ROOM = 1_000
const DEFAULT_MAX_PER_CLIENT = 10
const DEFAULT_MAX_TOTAL = 10_000
const DEFAULT_HIGH_WATER_MARK = 64 * 1024
const MAX_REPLAY_ROOMS = 1_000

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const CR_LF_RE = /[\r\n]/

function assertSafeSseField(value: string | undefined, label: string): void {
  if (value !== undefined && CR_LF_RE.test(value))
    throw new RangeError(`@prunellejs/live: SSE ${label} must not contain CR or LF characters`)
}

function encodeEvent(message: unknown, event?: string, id?: string): Uint8Array {
  assertSafeSseField(event, 'event name')
  assertSafeSseField(id, 'event id')
  let frame = ''
  if (id)
    frame += `id: ${id}\n`
  if (event)
    frame += `event: ${event}\n`
  const serialized = JSON.stringify(message) ?? 'null'
  frame += `data: ${serialized}\n\n`
  return encoder.encode(frame)
}

// ctx.ip already honours `trustProxy`; a forwarded header read here would let any client pick its own key.
// Missing IPs return undefined rather than pooling unrelated users into one shared 'anonymous' bucket.
function defaultClientKey(ctx: RequestContext): string | undefined {
  return ctx.ip || undefined
}

const PING_CHUNK = encoder.encode(': ping\n\n')
const RETRY_CHUNK = encoder.encode('retry: 2000\n\n')
const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
} as const

function authorizeDecision(decision: boolean | Response): Response | undefined {
  if (decision instanceof Response)
    return decision
  if (decision === false)
    return new Response('Forbidden', { status: 403 })
  return undefined
}

function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && 'then' in value
    && typeof (value as { then: unknown }).then === 'function'
}

function resolveChannelName(options: { name?: string | undefined, path?: string | undefined }): string {
  if (options.name !== undefined && options.name.length > 0)
    return options.name
  if (options.path !== undefined && options.path.length > 0)
    return options.path
  return `anon:${crypto.randomUUID()}`
}

interface RoomState<TMember> {
  readonly defaultOpts: RoomsOptions<TMember>
  readonly clientCounts: Map<string, number>
  /** Pings `sub` every `ms` on the timer all subscribers of that interval share; returns the call that stops it. */
  schedulePing(ms: number, sub: Subscriber<TMember>): () => void
  join(room: string, sub: Subscriber<TMember>): void
  leave(room: string, sub: Subscriber<TMember>): void
  size(room: string): number
  getActiveConnections(): number
  /** The kept events of `room` published after the one with `lastEventId`, none when that id is not kept. */
  missedSince(room: string, lastEventId: string): Uint8Array[]
}

function clientIdOf<TMember>(state: RoomState<TMember>, ctx: RequestContext, opts: ConnectionLimits): string | undefined {
  const rawClientId = (opts.clientKey ?? state.defaultOpts.clientKey ?? defaultClientKey)(ctx)
  return rawClientId !== undefined && rawClientId.length > 0 ? rawClientId : undefined
}

/** The 429 or 503 a request meets when a cap is full, undefined while it fits: counts only, so it can run before `authorize`. */
function refusalForCaps<TMember>(state: RoomState<TMember>, ctx: RequestContext, room: string, opts: ConnectionLimits): Response | undefined {
  const { defaultOpts, clientCounts } = state
  const maxPerRoom = opts.maxConnectionsPerRoom ?? defaultOpts.maxConnectionsPerRoom ?? DEFAULT_MAX_PER_ROOM
  const maxPerClient = opts.maxConnectionsPerClient ?? defaultOpts.maxConnectionsPerClient ?? DEFAULT_MAX_PER_CLIENT
  const maxTotal = opts.maxTotalConnections ?? defaultOpts.maxTotalConnections ?? DEFAULT_MAX_TOTAL
  const clientId = clientIdOf(state, ctx, opts)

  if (clientId !== undefined && maxPerClient > 0 && (clientCounts.get(clientId) ?? 0) >= maxPerClient) {
    return new Response('Too Many Requests', {
      status: 429,
      headers: { 'retry-after': '5' },
    })
  }

  if ((maxPerRoom > 0 && state.size(room) >= maxPerRoom) || (maxTotal > 0 && state.getActiveConnections() >= maxTotal)) {
    return new Response('Service Unavailable', {
      status: 503,
      headers: { 'retry-after': '5' },
    })
  }
  return undefined
}

function openRoomStream<TMember>(
  state: RoomState<TMember>,
  ctx: RequestContext,
  opts: StreamOptions<TMember>,
): Response {
  const { room, member, pingMs = 20_000, onJoin, onLeave } = opts
  const { defaultOpts, clientCounts } = state
  const highWaterMark = opts.highWaterMark ?? defaultOpts.highWaterMark ?? DEFAULT_HIGH_WATER_MARK
  const clientId = clientIdOf(state, ctx, opts)

  const refused = refusalForCaps(state, ctx, room, opts)
  if (refused !== undefined)
    return refused

  if (ctx.request.method === 'HEAD')
    return new Response(null, { status: 200, headers: SSE_HEADERS })

  let cleaned = false
  let joined = false
  let stopPing: (() => void) | undefined
  let sub: Subscriber<TMember> | undefined
  let countedClient = false
  let abortHandler: (() => void) | undefined

  const cleanup = () => {
    if (cleaned)
      return
    cleaned = true
    if (abortHandler !== undefined) {
      ctx.request.signal.removeEventListener('abort', abortHandler)
      abortHandler = undefined
    }
    stopPing?.()
    stopPing = undefined
    if (countedClient && clientId !== undefined) {
      countedClient = false
      const remaining = (clientCounts.get(clientId) ?? 1) - 1
      if (remaining <= 0)
        clientCounts.delete(clientId)
      else
        clientCounts.set(clientId, remaining)
    }
    if (sub !== undefined) {
      state.leave(room, sub)
      // A throwing hook of the app must not stop the stream from closing.
      if (joined) {
        try {
          onLeave?.(room, member)
        }
        catch (error) {
          console.error(`@prunellejs/live: onLeave of room "${room}" threw:`, error)
        }
      }
    }
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const drop = () => {
        cleanup()
        try {
          controller.close()
        }
        catch {
          // Stream may already be closed or errored by the consumer.
        }
      }

      sub = {
        id: crypto.randomUUID(),
        member,
        send(chunk) {
          if (cleaned)
            return
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            drop()
            return
          }
          try {
            controller.enqueue(chunk)
          }
          catch {
            drop()
          }
        },
        close: drop,
      }

      if (clientId !== undefined) {
        clientCounts.set(clientId, (clientCounts.get(clientId) ?? 0) + 1)
        countedClient = true
      }

      try {
        controller.enqueue(RETRY_CHUNK)
        // Replayed before joining, so a live event cannot land between the replay and the first live chunk.
        const lastEventId = ctx.request.headers.get('last-event-id') ?? ctx.url.searchParams.get('lastEventId')
        if (lastEventId)
          for (const chunk of state.missedSince(room, lastEventId))
            controller.enqueue(chunk)
        state.join(room, sub)
        joined = true
        onJoin?.(room, member)
      }
      catch (err) {
        joined = false
        cleanup()
        throw err
      }

      if (cleaned)
        return

      if (pingMs > 0)
        stopPing = state.schedulePing(pingMs, sub)

      if (ctx.request.signal.aborted) {
        drop()
      }
      else {
        abortHandler = drop
        ctx.request.signal.addEventListener('abort', drop, { once: true })
      }
    },
    cancel() {
      cleanup()
    },
  }, { highWaterMark, size: chunk => chunk?.byteLength ?? 0 })

  return new Response(body, {
    status: 200,
    headers: SSE_HEADERS,
  })
}

// One timer per ping interval, however many subscribers share it; it stops with the last of them.
function createPingScheduler<TMember>(): (ms: number, sub: Subscriber<TMember>) => () => void {
  const pingers = new Map<number, { subs: Set<Subscriber<TMember>>, timer: ReturnType<typeof setInterval> }>()
  return (ms, sub) => {
    let pinger = pingers.get(ms)
    if (pinger === undefined) {
      const subs = new Set<Subscriber<TMember>>()
      const timer = setInterval(() => {
        for (const each of [...subs])
          each.send(PING_CHUNK)
      }, ms)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      pinger = { subs, timer }
      pingers.set(ms, pinger)
    }
    const held = pinger
    held.subs.add(sub)
    return () => {
      held.subs.delete(sub)
      if (held.subs.size === 0 && pingers.get(ms) === held) {
        clearInterval(held.timer)
        pingers.delete(ms)
      }
    }
  }
}

// Recent events with an id, per room, for `Last-Event-ID`. Bounded twice: `limit` events a room, and MAX_REPLAY_ROOMS rooms (the least recently published goes first).
// Hands each frame to this process's streams and, once linked to the app's `store`, to every other process's. A frame crosses as its SSE text, so the other processes send it as it is.
// Subscribes to the shared store only while at least one local connection is open so idle processes do not poll SQLite.
function createRelay<TMember>(
  map: Map<string, Set<Subscriber<TMember>>>,
  remember: (room: string, id: string, chunk: Uint8Array) => void,
  replayLimit: number,
  hasSubscribers: () => boolean,
) {
  let forward: ((room: string, frame: Uint8Array, eventId: string | undefined) => void) | undefined
  let subscription: (() => void) | undefined
  let connectStore: (() => () => void) | undefined

  function deliver(room: string, chunk: Uint8Array, eventId: string | undefined): void {
    if (eventId !== undefined && eventId !== '' && replayLimit > 0)
      remember(room, eventId, chunk)
    const set = map.get(room)
    if (set === undefined)
      return
    for (const sub of [...set]) {
      try {
        sub.send(chunk)
      }
      catch {
        sub.close()
      }
    }
  }

  function unsubscribe(): void {
    if (subscription === undefined)
      return
    const stop = subscription
    subscription = undefined
    stop()
  }

  function syncSubscription(): void {
    if (hasSubscribers()) {
      if (subscription === undefined && connectStore !== undefined)
        subscription = connectStore()
    }
    else {
      unsubscribe()
    }
  }

  function link(api: ServerPluginAPI, name: string): void {
    const store = api.inject(SHARED_STORE)
    if (store === undefined)
      return
    unsubscribe()
    const channel = `live:${name}`
    const onStoreMessage = (payload: string) => {
      const { room, frame, eventId } = JSON.parse(payload) as { room: string, frame: string, eventId?: string }
      deliver(room, encoder.encode(frame), eventId)
    }
    forward = (room, frame, eventId) => {
      store.publish(channel, JSON.stringify({ room, frame: decoder.decode(frame), eventId })).catch((error: unknown) => {
        console.error(`@prunellejs/live: a message for room "${room}" did not reach the other processes:`, error)
      })
    }
    connectStore = () => store.subscribe(channel, onStoreMessage)
    syncSubscription()
    api.onShutdown(() => {
      forward = undefined
      connectStore = undefined
      unsubscribe()
    })
  }

  return {
    deliver,
    link,
    syncSubscription,
    linked: () => forward !== undefined,
    send(room: string, chunk: Uint8Array, eventId: string | undefined): void {
      deliver(room, chunk, eventId)
      forward?.(room, chunk, eventId)
    },
  }
}

function createReplayBuffer(limit: number): {
  remember: (room: string, id: string, chunk: Uint8Array) => void
  missedSince: (room: string, lastEventId: string) => Uint8Array[]
} {
  const buffers = new Map<string, { id: string, chunk: Uint8Array }[]>()
  return {
    remember(room, id, chunk) {
      const buffer = buffers.get(room) ?? []
      buffers.delete(room)
      buffers.set(room, buffer)
      buffer.push({ id, chunk })
      if (buffer.length > limit)
        buffer.shift()
      if (buffers.size > MAX_REPLAY_ROOMS)
        buffers.delete(buffers.keys().next().value!)
    },
    missedSince(room, lastEventId) {
      const buffer = buffers.get(room)
      const at = buffer?.findLastIndex(entry => entry.id === lastEventId) ?? -1
      return at < 0 ? [] : buffer!.slice(at + 1).map(entry => entry.chunk)
    },
  }
}

const PER_PROCESS_NOTE = 'publish() reaches the streams of its own process only'

function createEndpointPlugin<TMember>(
  opts: RoomsEndpointOptions<TMember>,
  channelName: string,
  roomState: RoomState<TMember>,
  linkRelay: (api: ServerPluginAPI, name: string) => void,
  closeAll: () => void,
): PrunellePlugin {
  if (typeof opts.member !== 'function')
    throw new TypeError(`@prunellejs/live: createRooms({ path: '${opts.path}' }) needs member(ctx), the member each stream joins as`)
  return definePlugin({
    name: `@prunellejs/live(${opts.path})`,
    perProcess: PER_PROCESS_NOTE,
    check(ctx) {
      if (opts.authorize === undefined)
        ctx.warn(`prunelle.config.ts:1:1: warning: [live/authorize] the channel at ${opts.path} has no authorize, so anyone who can reach it joins the room and reads what it publishes: pass authorize(ctx, room) to say who may join, or authorize: () => true to say the channel is public.`)
    },
    server(api) {
      api.onShutdown(closeAll)
      linkRelay(api, channelName)
      api.route('GET', opts.path, async (ctx) => {
        const room = typeof opts.room === 'function' ? opts.room(ctx) : (opts.room ?? 'default')
        // Counts first: a flood of requests a full cap would refuse anyway never reaches the app's authorize.
        const refused = refusalForCaps(roomState, ctx, room, opts)
        if (refused !== undefined)
          return refused
        if (opts.authorize !== undefined) {
          const denied = authorizeDecision(await opts.authorize(ctx, room))
          if (denied !== undefined)
            return denied
        }
        if (ctx.request.method === 'HEAD')
          return new Response(null, { status: 200, headers: SSE_HEADERS })
        const member = await opts.member(ctx)
        return openRoomStream(roomState, ctx, { ...opts, room, member })
      })
    },
  })
}

type SyncRoomsOptions<TMember> =
  | (Omit<RoomsEndpointOptions<TMember>, 'authorize'> & { authorize?: SyncLiveAuthorizeHook | undefined })
  | (Omit<RoomsBaseOptions, 'authorize'> & { path?: undefined, authorize?: SyncLiveAuthorizeHook | undefined })

export function createRooms<TMessage, TMember = undefined>(
  options?: SyncRoomsOptions<TMember>,
): Rooms<TMessage, TMember, Response>
export function createRooms<TMessage, TMember = undefined>(
  options: RoomsOptions<TMember>,
): Rooms<TMessage, TMember, Response | Promise<Response>>
export function createRooms<TMessage, TMember = undefined>(
  options: RoomsOptions<TMember> = {},
): Rooms<TMessage, TMember, Response | Promise<Response>> {
  const defaultOpts: RoomsOptions<TMember> = options
  const channelName = resolveChannelName(options)

  const map = new Map<string, Set<Subscriber<TMember>>>()
  const clientCounts = new Map<string, number>()
  let activeConnections = 0

  const replayLimit = Math.max(0, Math.floor(options.replay ?? 0))
  const { remember, missedSince } = createReplayBuffer(replayLimit)
  const relay = createRelay(map, remember, replayLimit, () => activeConnections > 0)

  function join(room: string, sub: Subscriber<TMember>): void {
    let set = map.get(room)
    if (set === undefined) {
      set = new Set()
      map.set(room, set)
    }
    if (!set.has(sub)) {
      set.add(sub)
      activeConnections++
      if (activeConnections === 1)
        relay.syncSubscription()
    }
  }

  function leave(room: string, sub: Subscriber<TMember>): void {
    const set = map.get(room)
    if (set === undefined)
      return
    if (set.delete(sub)) {
      activeConnections--
      if (activeConnections === 0)
        relay.syncSubscription()
    }
    if (set.size === 0)
      map.delete(room)
  }

  function members(room: string): TMember[] {
    const set = map.get(room)
    if (set === undefined)
      return []
    const out: TMember[] = []
    for (const sub of set)
      out.push(sub.member)
    return out
  }

  function size(room: string): number {
    return map.get(room)?.size ?? 0
  }

  function publish(room: string, message: TMessage, event?: string, eventId?: string): void {
    // Validate event & id eagerly even if room is empty so injection attempts always fail fast
    assertSafeSseField(event, 'event name')
    assertSafeSseField(eventId, 'event id')
    const keep = eventId !== undefined && eventId !== '' && replayLimit > 0
    if (!keep && !relay.linked() && size(room) === 0)
      return
    relay.send(room, encodeEvent(message, event, eventId), eventId)
  }

  // A coalesced message describes this process's streams (`size`, `members`), so it stays with them.
  function publishHere(room: string, message: TMessage, event?: string): void {
    if (size(room) > 0)
      relay.deliver(room, encodeEvent(message, event), undefined)
  }

  function coalesce(build: (room: string) => TMessage, event?: string): (room: string) => void {
    assertSafeSseField(event, 'event name')
    const pending = new Set<string>()
    return (room: string) => {
      if (pending.has(room))
        return
      pending.add(room)
      // Nothing awaits this microtask, so a throwing builder or an unencodable message (a BigInt) would exit the process.
      queueMicrotask(() => {
        pending.delete(room)
        if (size(room) === 0)
          return
        try {
          publishHere(room, build(room), event)
        }
        catch (error) {
          console.error(`@prunellejs/live: coalesced message for room "${room}" was dropped:`, error)
        }
      })
    }
  }

  const schedulePing = createPingScheduler<TMember>()

  const roomState: RoomState<TMember> = {
    defaultOpts,
    clientCounts,
    schedulePing,
    join,
    leave,
    size,
    getActiveConnections: () => activeConnections,
    missedSince,
  }

  function stream(ctx: RequestContext, opts: StreamOptions<TMember>): Response | Promise<Response> {
    const refused = refusalForCaps(roomState, ctx, opts.room, opts)
    if (refused !== undefined)
      return refused
    if (defaultOpts.authorize !== undefined) {
      const decision = defaultOpts.authorize(ctx, opts.room)
      if (isThenable<boolean | Response>(decision)) {
        return Promise.resolve(decision).then(resolved =>
          authorizeDecision(resolved) ?? openRoomStream(roomState, ctx, opts),
        )
      }
      const denied = authorizeDecision(decision)
      if (denied !== undefined)
        return denied
    }
    return openRoomStream(roomState, ctx, opts)
  }

  // An open stream would hold a graceful stop until its timeout.
  function closeAll(): void {
    for (const set of [...map.values()]) {
      for (const sub of [...set])
        sub.close()
    }
  }

  const plugin = options.path === undefined
    ? definePlugin({
        name: options.name !== undefined && options.name.length > 0 ? `@prunellejs/live(${options.name})` : '@prunellejs/live',
        perProcess: PER_PROCESS_NOTE,
        server(api) {
          api.onShutdown(closeAll)
          relay.link(api, channelName)
        },
      })
    : createEndpointPlugin(options, channelName, roomState, relay.link, closeAll)
  return { ...plugin, join, leave, members, size, publish, coalesce, stream }
}
