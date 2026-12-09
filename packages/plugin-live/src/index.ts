// @prunellejs/live — Zero-dependency typed real-time rooms, coalesced presence, SSE push and WebSocket messaging for Prunelle.
// Push-only rooms run over Web Streams (text/event-stream); rooms declaring `.on()` handlers run over WebSockets automatically.

import type { PrunellePlugin, ServerPluginAPI } from 'prunelle/config'
import type { RequestContext, StandardSchemaV1 } from 'prunelle/server'
import type {
  ConnectionLimits,
  LiveMessageHandler,
  PublishOptions,
  Rooms,
  RoomsBaseOptions,
  RoomsEndpointOptions,
  RoomsOptions,
  StreamOptions,
  Subscriber,
  SyncLiveAuthorizeHook,
} from './types'
import type { RegisteredMessageHandler, WsRoomState } from './ws'
import { definePlugin } from 'prunelle/config'
import { escAttr } from 'prunelle/server'
import { createMembership } from './membership'
import { createPingScheduler, createRelay, createReplayBuffer } from './relay'
import { assertSafeEventField, DEFAULT_MAX_MESSAGE_BYTES, encodeWsFrame, isStandardSchema, openRoomSocket } from './ws'

export type {
  ConnectionLimits,
  LiveAuthorizeHook,
  LiveMessageHandler,
  PublishOptions,
  RoomClientMessages,
  RoomMessage,
  Rooms,
  RoomsBaseOptions,
  RoomsEndpointOptions,
  RoomsOptions,
  RoomSubscriber,
  StreamOptions,
  Subscriber,
  SubscriberRef,
  SyncLiveAuthorizeHook,
} from './types'

declare module 'prunelle/config' {
  interface PrunellePluginRules {
    'live/authorize': true
  }
}

const DEFAULT_MAX_PER_ROOM = 1_000
const DEFAULT_MAX_PER_CLIENT = 10
const DEFAULT_MAX_TOTAL = 10_000
const DEFAULT_HIGH_WATER_MARK = 64 * 1024

const encoder = new TextEncoder()

function encodeEvent(message: unknown, event?: string, id?: string): Uint8Array {
  assertSafeEventField(event, 'event name')
  assertSafeEventField(id, 'event id')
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

const RETRY_CHUNK = encoder.encode('retry: 2000\n\n')
const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
} as const
const WS_PROBE_HEADERS = {
  upgrade: 'websocket',
  'cache-control': 'no-store',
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

interface RoomState<TMember> extends WsRoomState<TMember> {
  /** The kept SSE events of `room` published after `lastEventId`, none when that id is not kept. */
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
    if (sub !== undefined)
      state.disconnect(sub)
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
      state.connect(sub, { onJoin, onLeave })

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
      }
      catch (err) {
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

const PER_PROCESS_NOTE = 'publish() reaches the streams of its own process only'
const STORE_NOTE = 'live members(), size() and coalesce() cover the streams of their own process only'

function createEndpointPlugin<TMessage, TMember>(
  opts: RoomsEndpointOptions<TMember>,
  channelName: string,
  roomState: RoomState<TMember>,
  handlers: Map<string, RegisteredMessageHandler<TMessage, TMember>>,
  markStarted: () => void,
  linkRelay: (api: ServerPluginAPI, name: string) => void,
  closeAll: () => void,
): PrunellePlugin {
  if (typeof opts.member !== 'function')
    throw new TypeError(`@prunellejs/live: createRooms({ path: '${opts.path}' }) needs member(ctx), the member each stream joins as`)

  const resolveRoom = (ctx: RequestContext): string =>
    typeof opts.room === 'function' ? opts.room(ctx) : (opts.room ?? 'default')

  const gateRequest = async (ctx: RequestContext, room: string): Promise<Response | undefined> => {
    // Counts first: a flood of requests a full cap would refuse anyway never reaches the app's authorize.
    const refused = refusalForCaps(roomState, ctx, room, opts)
    if (refused !== undefined)
      return refused
    if (opts.authorize !== undefined)
      return authorizeDecision(await opts.authorize(ctx, room))
    return undefined
  }

  return definePlugin({
    name: `@prunellejs/live:${opts.path}`,
    check(ctx) {
      if (opts.authorize === undefined)
        ctx.warn(`prunelle.config.ts:1:1: warning: [live/authorize] the channel at ${opts.path} has no authorize, so anyone who can reach it joins the room and reads what it publishes: pass authorize(ctx, room) to say who may join, or authorize: () => true to say the channel is public.`)
    },
    build(ctx) {
      if (handlers.size > 0)
        ctx.addHead(`<meta name="pru-ws" content="${escAttr(opts.path)}">`)
    },
    server(api) {
      markStarted()
      api.onShutdown(closeAll)
      linkRelay(api, channelName)
      if (handlers.size === 0) {
        api.route('GET', opts.path, async (ctx) => {
          const room = resolveRoom(ctx)
          const denied = await gateRequest(ctx, room)
          if (denied !== undefined)
            return denied
          if (ctx.request.method === 'HEAD')
            return new Response(null, { status: 200, headers: SSE_HEADERS })
          const member = await opts.member(ctx)
          return openRoomStream(roomState, ctx, { ...opts, room, member })
        })
        return
      }
      const highWaterMark = opts.highWaterMark ?? DEFAULT_HIGH_WATER_MARK
      const maxMessageBytes = opts.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
      api.ws(opts.path, async (ctx) => {
        const room = resolveRoom(ctx)
        const denied = await gateRequest(ctx, room)
        if (denied !== undefined)
          return denied
        const member = await opts.member(ctx)
        const rechecked = refusalForCaps(roomState, ctx, room, opts)
        if (rechecked !== undefined)
          return rechecked
        return openRoomSocket(roomState, ctx, {
          ...opts,
          room,
          member,
          handlers,
          clientId: clientIdOf(roomState, ctx, opts),
          highWaterMark,
          maxMessageBytes,
          isOverCap: () => refusalForCaps(roomState, ctx, room, opts) !== undefined,
        })
      }, { maxPayloadLength: maxMessageBytes })
      api.route('GET', opts.path, async (ctx) => {
        if (ctx.request.method === 'HEAD') {
          const room = resolveRoom(ctx)
          const denied = await gateRequest(ctx, room)
          if (denied !== undefined)
            return denied
          return new Response(null, { status: 200, headers: WS_PROBE_HEADERS })
        }
        return new Response('Upgrade Required', {
          status: 426,
          headers: { ...WS_PROBE_HEADERS, 'content-type': 'text/plain; charset=utf-8' },
        })
      })
    },
  })
}

function registerMessageHandler<TMessage, TMember, S extends StandardSchemaV1>(
  hasPath: boolean,
  started: boolean,
  handlers: Map<string, RegisteredMessageHandler<TMessage, TMember>>,
  type: string,
  schema: S,
  handler: LiveMessageHandler<TMessage, TMember, S>,
): void {
  if (!hasPath)
    throw new TypeError('@prunellejs/live: on() needs createRooms({ path }) so prunelle can mount its WebSocket endpoint')
  if (started)
    throw new Error('@prunellejs/live: on() must be called when the room is defined, before the server starts')
  if (type.length === 0)
    throw new RangeError('@prunellejs/live: on() requires a non-empty message type')
  if (handlers.has(type))
    throw new Error(`@prunellejs/live: duplicate message handler "${type}"`)
  if (!isStandardSchema(schema))
    throw new TypeError(`@prunellejs/live: on("${type}", schema, handler) requires a Standard Schema`)
  if (typeof handler !== 'function')
    throw new TypeError(`@prunellejs/live: on("${type}", schema, handler) requires a handler function`)
  handlers.set(type, { schema, handler: handler as RegisteredMessageHandler<TMessage, TMember>['handler'] })
}

type SyncRoomsOptions<TMember> =
  | (Omit<RoomsEndpointOptions<TMember>, 'authorize'> & { authorize?: SyncLiveAuthorizeHook | undefined })
  | (Omit<RoomsBaseOptions, 'authorize'> & { path?: undefined, authorize?: SyncLiveAuthorizeHook | undefined })

export function createRooms<TMessage, TMember = undefined>(
  options?: SyncRoomsOptions<TMember>,
): Rooms<TMessage, TMember, Response, never>
export function createRooms<TMessage, TMember = undefined>(
  options: RoomsOptions<TMember>,
): Rooms<TMessage, TMember, Response | Promise<Response>, never>
export function createRooms<TMessage, TMember = undefined>(
  options: RoomsOptions<TMember> = {},
): Rooms<TMessage, TMember, Response | Promise<Response>, never> {
  const defaultOpts: RoomsOptions<TMember> = options
  const channelName = resolveChannelName(options)

  const clientCounts = new Map<string, number>()
  const handlers = new Map<string, RegisteredMessageHandler<TMessage, TMember>>()
  let started = false

  const replayLimit = Math.max(0, Math.floor(options.replay ?? 0))
  const byteReplay = createReplayBuffer<Uint8Array>(replayLimit)
  const textReplay = createReplayBuffer<string>(replayLimit)
  const membership = createMembership<TMember>(() => relay.syncSubscription())
  const { map, size } = membership
  const relay = createRelay(map, byteReplay.remember, textReplay.remember, replayLimit, () => replayLimit > 0 || membership.active() > 0, () => handlers.size > 0)

  function publish(room: string, message: TMessage, options?: string | PublishOptions<TMember>, eventId?: string): void {
    const { event, id, except, to } = typeof options === 'object' ? options : { event: options, id: eventId }
    assertSafeEventField(event, 'event name')
    assertSafeEventField(id, 'event id')
    const recipients = except === undefined && to === undefined
      ? undefined
      : { except: except === undefined ? undefined : membership.resolve(except), to: to === undefined ? undefined : JSON.stringify(to) }
    const keep = id !== undefined && id !== '' && replayLimit > 0 && recipients === undefined
    if (!keep && !relay.linked() && size(room) === 0)
      return
    if (handlers.size > 0)
      relay.sendText(room, encodeWsFrame(message, event, id), id, recipients)
    else
      relay.sendBytes(room, encodeEvent(message, event, id), id, recipients)
  }

  function coalesce(build: (room: string) => TMessage, event?: string): (room: string) => void {
    assertSafeEventField(event, 'event name')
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
          if (handlers.size > 0)
            relay.deliverText(room, encodeWsFrame(build(room), event), undefined)
          else
            relay.deliverBytes(room, encodeEvent(build(room), event), undefined)
        }
        catch (error) {
          console.error(`@prunellejs/live: coalesced message for room "${room}" was dropped:`, error)
        }
      })
    }
  }

  const roomState: RoomState<TMember> = {
    defaultOpts,
    clientCounts,
    schedulePing: createPingScheduler<TMember>(),
    connect: membership.connect,
    disconnect: membership.disconnect,
    join: membership.join,
    size,
    getActiveConnections: membership.active,
    missedSince: byteReplay.missedSince,
    missedSinceText: textReplay.missedSince,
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

  function closeAll(): void {
    for (const set of [...map.values()]) {
      for (const sub of [...set])
        sub.close()
    }
  }

  const plugin = options.path === undefined
    ? definePlugin({
        name: options.name !== undefined && options.name.length > 0 ? `@prunellejs/live:${options.name}` : '@prunellejs/live',
        server(api) {
          started = true
          api.onShutdown(closeAll)
          relay.link(api, channelName)
          if (relay.linked() && channelName.startsWith('anon:'))
            console.warn('@prunellejs/live: a createRooms() with no `name` gets a channel of its own in each process, so what it publishes never crosses processes under a `store`: pass name: \'<channel>\' to share it.')
        },
      })
    : createEndpointPlugin(options, channelName, roomState, handlers, () => { started = true }, relay.link, closeAll)

  const handle: Rooms<TMessage, TMember, Response | Promise<Response>, never> = {
    ...plugin,
    on<K extends string, S extends StandardSchemaV1>(type: K, schema: S, handler: LiveMessageHandler<TMessage, TMember, S>) {
      registerMessageHandler(options.path !== undefined, started, handlers, type, schema, handler)
      return handle as unknown as Rooms<TMessage, TMember, Response | Promise<Response>, Record<K, never>>
    },
    join: membership.join,
    leave: membership.leave,
    roomsOf: membership.roomsOf,
    members: membership.members,
    size,
    publish,
    coalesce,
    stream,
  }
  // A getter, so `prunelle start --workers` reads it after the server started and knows whether a `store` relays publish().
  Object.defineProperty(handle, 'perProcess', { enumerable: true, get: () => relay.linked() ? STORE_NOTE : PER_PROCESS_NOTE })
  return handle
}
