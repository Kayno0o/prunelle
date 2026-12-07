// Public types for @prunellejs/live server rooms (SSE and WebSocket).

import type { PrunellePlugin } from 'prunelle/config'
import type { InferInput, InferOutput, RequestContext, StandardSchemaV1 } from 'prunelle/server'

export interface Subscriber<TMember> {
  readonly id: string
  readonly member: TMember
  send(chunk: Uint8Array): void
  sendText?(frame: string): void
  ping?(): void
  close(): void
}

/** Handle passed to browser message handlers registered with `rooms.on(...)`. */
export interface RoomSubscriber<TMessage, TMember> {
  readonly id: string
  readonly room: string
  readonly member: TMember
  /** Sends a typed message to this subscriber alone. */
  send(message: TMessage, event?: string, id?: string): void
  /** Closes this subscriber's connection. */
  close(code?: number, reason?: string): void
}

export type LiveMessageHandler<TMessage, TMember, S extends StandardSchemaV1 = StandardSchemaV1> = (
  input: InferOutput<S>,
  subscriber: RoomSubscriber<TMessage, TMember>,
) => void | Promise<void>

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
  /** Queue/buffer high-water mark in bytes before dropping stalled subscribers (default: 65536). */
  highWaterMark?: number | undefined
  /** Maximum incoming WebSocket message size in bytes (default: 65536). */
  maxMessageBytes?: number | undefined
}

export interface RoomsBaseOptions extends ConnectionLimits {
  /**
   * Channel name used to relay messages across processes through the shared `store`.
   * Defaults to `path` when mounted; set this on manual `createRooms()` instances that share a `store` across processes.
   * When neither `name` nor `path` is set, each instance uses its own unique channel so unrelated rooms do not collide.
   */
  name?: string | undefined
  /**
   * How many recent events with an `id` each room keeps for a client that reconnects with `Last-Event-ID` or `?lastEventId=` (default: 0, none kept).
   * A reconnecting client gets the kept events published after its id, and nothing when its id is no longer kept.
   * The buffer lives in this process: another process or a restart starts empty.
   */
  replay?: number | undefined
  /** Optional authorization hook checked before opening a stream or upgrading a WebSocket (both mounted endpoints and manual `rooms.stream()`). */
  authorize?: LiveAuthorizeHook | undefined
}

/** The endpoint the rooms plugin mounts at `path` (SSE when push-only, WebSocket once `.on()` declares browser message handlers). */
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

type MergeClient<TClient, K extends string, V> = ([TClient] extends [never] ? Record<K, V> : TClient & Record<K, V>)

/** The plugin `prunelle.config.ts` registers (mounting the endpoint when `path` is set), and the handle routes publish with. */
export interface Rooms<
  TMessage,
  TMember = undefined,
  TStream extends Response | Promise<Response> = Response | Promise<Response>,
  TClient extends Record<string, unknown> = never,
> extends PrunellePlugin {
  /** @internal Carries server/client message types for `useLive<typeof rooms>()` without any runtime value. */
  readonly __liveTypes?: { readonly message: TMessage, readonly client: TClient } | undefined
  /** Registers a schema-validated browser message handler; declaring at least one switches this room to WebSocket. */
  on<K extends string, S extends StandardSchemaV1>(
    type: K,
    schema: S,
    handler: LiveMessageHandler<TMessage, TMember, S>,
  ): Rooms<TMessage, TMember, TStream, MergeClient<TClient, K, InferInput<S>>>
  join(room: string, sub: Subscriber<TMember>): void
  leave(room: string, sub: Subscriber<TMember>): void
  /** The members of this process's connections in `room`. */
  members(room: string): TMember[]
  /** How many of this process's connections are in `room`. */
  size(room: string): number
  /** Sends `message` to the room's subscribers, in every process when the app shares a `store`. */
  publish(room: string, message: TMessage, event?: string, id?: string): void
  /** Coalesce burst presence updates into a single microtask broadcast per room, to this process's subscribers only. */
  coalesce(build: (room: string) => TMessage, event?: string): (room: string) => void
  /** Create a streaming SSE Response for a room with automatic keepalive, caps, authorization, backpressure drop, and disconnect cleanup. */
  stream(ctx: RequestContext, options: StreamOptions<TMember>): TStream
}

/** Extracts the server-to-client message type from a `createRooms()` handle. */
export type RoomMessage<R> = R extends { readonly __liveTypes?: { readonly message: infer M } | undefined } ? M : never

/** Extracts the client-to-server message map from a `createRooms()` handle. */
export type RoomClientMessages<R> = R extends { readonly __liveTypes?: { readonly client: infer C } | undefined } ? C : never
