// WebSocket transport for @prunellejs/live rooms: frame encoding, schema-validated message dispatch, caps, replay, ping and backpressure.

import type { RequestContext, StandardSchemaV1, WebSocketConnection, WebSocketHandlers } from 'prunelle/server'
import type { ConnectionLimits, RoomSubscriber, RoomsOptions, Subscriber } from './types'
import { validateSchema } from 'prunelle/server'

export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024

const CR_LF_RE = /[\r\n]/
const decoder = new TextDecoder()

export interface RegisteredMessageHandler<TMessage, TMember> {
  readonly schema: StandardSchemaV1
  readonly handler: (input: never, subscriber: RoomSubscriber<TMessage, TMember>) => void | Promise<void>
}

export interface WsRoomState<TMember> {
  readonly defaultOpts: RoomsOptions<TMember>
  readonly clientCounts: Map<string, number>
  schedulePing(ms: number, sub: Subscriber<TMember>): () => void
  join(room: string, sub: Subscriber<TMember>): void
  leave(room: string, sub: Subscriber<TMember>): void
  size(room: string): number
  getActiveConnections(): number
  missedSinceText(room: string, lastEventId: string): string[]
}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  return typeof value === 'object'
    && value !== null
    && '~standard' in value
    && typeof (value as { '~standard'?: { validate?: unknown } })['~standard']?.validate === 'function'
}

export function assertSafeEventField(value: string | undefined, label: string): void {
  if (value !== undefined && CR_LF_RE.test(value))
    throw new RangeError(`@prunellejs/live: SSE ${label} must not contain CR or LF characters`)
}

/** Encodes a server-to-client message as a compact JSON array `[data]`, `[data, event]`, or `[data, event, id]`. */
export function encodeWsFrame(message: unknown, event?: string, id?: string): string {
  assertSafeEventField(event, 'event name')
  assertSafeEventField(id, 'event id')
  const serialized = JSON.stringify(message) ?? 'null'
  if (id !== undefined && id.length > 0)
    return `[${serialized},${JSON.stringify(event ?? '')},${JSON.stringify(id)}]`
  if (event !== undefined && event.length > 0)
    return `[${serialized},${JSON.stringify(event)}]`
  return `[${serialized}]`
}

export interface OpenSocketOptions<TMessage, TMember> extends ConnectionLimits {
  room: string
  member: TMember
  pingMs?: number | undefined
  onJoin?: ((room: string, member: TMember) => void) | undefined
  onLeave?: ((room: string, member: TMember) => void) | undefined
  handlers: ReadonlyMap<string, RegisteredMessageHandler<TMessage, TMember>>
  clientId: string | undefined
  highWaterMark: number
  maxMessageBytes: number
  isOverCap: () => boolean
}

function parseClientEnvelope(raw: string | Uint8Array): { type: string, payload: unknown } | undefined {
  let text: string
  if (typeof raw === 'string') {
    text = raw
  }
  else {
    try {
      text = decoder.decode(raw)
    }
    catch (error) {
      console.error('@prunellejs/live: failed to decode binary WebSocket frame as UTF-8:', error)
      return undefined
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  }
  catch {
    return undefined
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 2 || typeof parsed[0] !== 'string')
    return undefined
  return { type: parsed[0], payload: parsed[1] }
}

/** Builds the `WebSocketHandlers` for one accepted room upgrade: replays missed frames, joins, dispatches validated messages, and cleans up on close. */
export function openRoomSocket<TMessage, TMember>(
  state: WsRoomState<TMember>,
  ctx: RequestContext,
  opts: OpenSocketOptions<TMessage, TMember>,
): WebSocketHandlers {
  const { room, member, pingMs = 20_000, onJoin, onLeave, handlers, clientId, highWaterMark, maxMessageBytes, isOverCap } = opts
  const { clientCounts } = state
  const id = crypto.randomUUID()
  const lastEventId = ctx.request.headers.get('last-event-id') ?? ctx.url.searchParams.get('lastEventId')

  let cleaned = false
  let joined = false
  let countedClient = false
  let stopPing: (() => void) | undefined
  let activeWs: WebSocketConnection | undefined
  let sub: Subscriber<TMember> | undefined

  const cleanup = (): void => {
    if (cleaned)
      return
    cleaned = true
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

  const drop = (code = 1000, reason = ''): void => {
    cleanup()
    const ws = activeWs
    activeWs = undefined
    if (ws !== undefined && ws.readyState < 2)
      ws.close(code, reason)
  }

  const sendFrame = (frame: string): void => {
    const ws = activeWs
    if (cleaned || ws === undefined || ws.readyState !== 1)
      return
    if (ws.getBufferedAmount() >= highWaterMark) {
      drop(1008, 'Backpressure limit exceeded')
      return
    }
    const status = ws.send(frame)
    if (status === 0)
      drop(1008, 'Backpressure limit exceeded')
  }

  const roomSub: RoomSubscriber<TMessage, TMember> = {
    id,
    room,
    member,
    send(message, event, eventId) {
      sendFrame(encodeWsFrame(message, event, eventId))
    },
    close(code, reason) {
      drop(code, reason)
    },
  }

  return {
    open(ws) {
      activeWs = ws
      if (isOverCap()) {
        drop(1013, 'Server busy')
        return
      }
      sub = {
        id,
        member,
        send(chunk) {
          sendFrame(decoder.decode(chunk))
        },
        sendText: sendFrame,
        ping() {
          if (!cleaned && activeWs !== undefined && activeWs.readyState === 1)
            activeWs.ping?.()
        },
        close: () => drop(1001, 'Server shutting down'),
      }

      if (clientId !== undefined) {
        clientCounts.set(clientId, (clientCounts.get(clientId) ?? 0) + 1)
        countedClient = true
      }

      try {
        // Replayed before joining, so a live event cannot land between the replay and the first live frame.
        if (lastEventId) {
          for (const frame of state.missedSinceText(room, lastEventId))
            sendFrame(frame)
        }
        if (cleaned)
          return
        state.join(room, sub)
        joined = true
        onJoin?.(room, member)
      }
      catch (err) {
        joined = false
        drop(1011, 'Internal error')
        throw err
      }

      if (!cleaned && pingMs > 0)
        stopPing = state.schedulePing(pingMs, sub)
    },
    async message(_ws, raw) {
      if (cleaned)
        return
      const byteLength = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength
      if (byteLength > maxMessageBytes) {
        drop(1009, 'Message too large')
        return
      }
      const envelope = parseClientEnvelope(raw)
      if (envelope === undefined)
        return
      const entry = handlers.get(envelope.type)
      if (entry === undefined)
        return
      const validated = await validateSchema(entry.schema, envelope.payload)
      if (!validated.ok || cleaned)
        return
      try {
        await entry.handler(validated.value as never, roomSub)
      }
      catch (error) {
        console.error(`@prunellejs/live: message handler "${envelope.type}" for room "${room}" threw:`, error)
      }
    },
    close() {
      activeWs = undefined
      cleanup()
    },
  }
}
