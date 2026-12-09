---
title: "@prunellejs/live"
description: Zero-dependency typed real-time rooms over Server-Sent Events (SSE) and WebSockets, microtask-coalesced presence broadcasts, and reactive useLive() browser signal hooks.
section: plugins
order: 4
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/live` adds real-time push updates, online presence, and bidirectional messaging in about 1,450 lines of code (server and browser hook, comments and blank lines left out) with **zero external dependencies**. A room that only pushes stays on Server-Sent Events (`text/event-stream`); a room that declares browser message handlers with `.on()` runs over WebSockets automatically, with nothing else to declare.

## Create typed rooms on the server

```ts
// src/live.ts
import { createRooms } from '@prunellejs/live'

export type BoardMessage
  = | { type: 'presence', count: number }
    | { type: 'notice', title: string }

export const rooms = createRooms<BoardMessage, string>({
  path: '/_live',
  room: ctx => ctx.url.searchParams.get('room') ?? 'main',
  member: () => 'guest',
  // Who may join: `() => true` makes the channel public, and `prunelle check` warns while none is given.
  authorize: () => true,
  onJoin: room => presence(room),
  onLeave: room => presence(room),
})

// One broadcast per room and microtask, however many clients join at once.
const presence = rooms.coalesce((room): BoardMessage => ({ type: 'presence', count: rooms.size(room) }))
```

Register `rooms` in `prunelle.config.ts` (`plugins: [rooms]`) to mount the stream at `path`. Without `path`, nothing is mounted and routes open streams directly via `rooms.stream(ctx, { room, member })`. Broadcast from any server `action()` or API route:

```ts
rooms.publish('main', { type: 'notice', title: 'Deploy complete' })
```

## Handle messages from the browser (WebSocket)

Chain `.on(type, schema, handler)` on a mounted room to accept typed, Standard Schema-validated messages from the browser. Declaring at least one handler switches the room to WebSocket automatically on both the server and `useLive()`:

```ts
// src/game.ts
import { createRooms } from '@prunellejs/live'
import { z } from 'zod'

export type GameEvent = { type: 'tally', counts: Record<string, number> }

export const game = createRooms<GameEvent, { id: string, name: string }>({
  path: '/api/game',
  room: ctx => ctx.url.searchParams.get('room') ?? 'lobby',
  authorize: ctx => ctx.locals.user !== undefined,
  member: ctx => ({ id: ctx.locals.user!.id, name: ctx.locals.user!.name }),
  replay: 50,
}).on('vote', z.object({ choice: z.string().min(1) }), ({ choice }, sub) => {
  const counts = recordVote(sub.room, sub.member.id, choice)
  game.publish(sub.room, { type: 'tally', counts })
})
```

Each handler receives the schema-validated payload and the sending `subscriber` (`sub.id`, `sub.room`, `sub.member`, `sub.send(message)` for a direct reply to that one socket, and `sub.close(code?, reason?)`). Invalid JSON, unknown message types, and payloads that fail the schema are ignored without closing the socket; frames past `maxMessageBytes` (default 64 KiB) close the socket with `1009`; throwing handlers are caught and logged without interrupting the room.

`publish()` takes its event and id as arguments, or an object that also says who in the room gets the message: `except` leaves one subscriber out, such as the one whose move the message reports, and `to` reaches only the subscribers whose member equals the one given, compared as JSON, such as a game's host in each of their tabs.

```ts
game.publish(sub.room, { type: 'moved', by: sub.member.name }, { except: sub })
game.publish(room, { type: 'hand', cards }, { to: player })
```

A socket opens on one room, and a handler can put its subscriber in others with `game.join(room, sub)`, such as the game a `create` message just made, and take it out with `game.leave(room, sub)`. `game.roomsOf(sub)` lists the rooms it is in. The room's `onJoin` and `onLeave` run for each room a connection enters and leaves, and a connection that closes leaves every room it was in.

WebSocket upgrades pass the same origin check (`Origin` / `Sec-Fetch-Site` / `Referer` with cookies, honoring `trustProxy` and `trustedOrigins`), plugin middlewares (such as `@prunellejs/auth` sessions), connection caps (`429`/`503`), and `authorize` as HTTP requests and SSE streams.

## Subscribe and send in any island (`useLive`)

```tsx
import type { game } from '../game'
import { useLive } from '@prunellejs/live/client'
import { signal } from 'prunelle'

export function VoteBoard({ room }: { room: string }) {
  const counts = signal<Record<string, number>>({})
  const live = useLive<typeof game>(`/api/game?room=${room}`, (message) => {
    if (message.type === 'tally')
      counts.value = message.counts
  })

  return (
    <section>
      <p>{live.status.value === 'open' ? 'Live' : 'Connecting…'}</p>
      <button type="button" onClick={() => live.send('vote', { choice: 'a' })}>Vote A ({counts.value.a ?? 0})</button>
    </section>
  )
}
```

Passing `<typeof game>` (via `import type`, erased at compile time) infers both the incoming message type and every outgoing `live.send(type, payload)` signature from the room's schemas. Push-only SSE rooms keep working with `useLive<BoardMessage>('/_live?room=main', onMessage)`, and explicit outgoing types work with `useLive<ServerMsg, ClientMsgMap>(...)`. `live.send()` sends immediately while the socket is open, queues up to 64 frames while connecting, returns `false` once closed, and throws if called on an open push-only SSE room.

`url` may also be a reactive getter `() => \`/_live?room=${room.value}\``: when its signals change, `useLive` closes the previous connection, clears `error`, queued sends, and replay state, and connects to the new URL (staying `'closed'` when the getter returns `undefined`, `null`, or `''`). `status`, `last`, and `error` are `ReadonlySignal`s. `onMessage` receives the event type as its second argument, `'message'` or one of the names passed in `events: ['update']`. When a stream or socket drops, `useLive` reconnects after a random delay up to a backoff that doubles from `baseDelayMs` (1 s) to `maxDelayMs` (30 s), appending `lastEventId` with `URL` so existing query parameters and `#hash` fragments stay intact. Once connected it keeps trying until the app calls `close()` or sets `maxRetries`, so a deploy or a laptop sleep does not leave the page dead; a connection that never opened stops after 2 retries. If the server refuses with `401` or `403`, `useLive` stops reconnecting and exposes the error on `live.error`. It makes no attempt while the tab is hidden, and reconnects at once when the tab is shown again or the browser comes back online.

## Testing rooms with `prunelle/test`

`testApp().ws(path, options?)` opens an in-process WebSocket through the full upgrade pipeline (origin check, cookie jar / `@prunellejs/auth` session, middlewares, caps, and `authorize`) with no listening port:

```ts
await using app = await testApp({ root: '.' })
await app.post('/auth/signin', { email: 'alice@example.com', password: 'secret' })

using alice = await app.ws('/api/game?room=lobby') // signed-in account (uses app.cookies)
using visitor = await app.ws('/api/game?room=lobby', { cookies: false }) // visitor

alice.sendJson(['vote', { choice: 'a' }])
const [event] = await visitor.nextJson()
```

## What a reconnecting client receives

Rooms live in the memory of one process: a restart starts with empty rooms. With several processes, set [`store`](/docs/production/deploy-and-compile#several-processes-one-store) in `prunelle.config.ts` and `rooms.publish()` reaches the clients of every process (both SSE and WebSocket), `to` included, while `except` and `roomsOf()` concern the subscribers of the process they run in; `members()`, `size()` and `coalesce()` still count the connections of their own process. Each process subscribes to the shared store only while at least one local connection is open and unsubscribes as soon as its last connection closes, so idle workers do not poll SQLite; with `replay` set it stays subscribed, so an idle process still keeps the events a reconnecting client asks for. Mounted rooms route through a channel named after `path`; for manual `createRooms()` instances without `path` that need to relay across processes, pass `name` (otherwise each instance gets its own unique channel so unrelated rooms never collide, and a start with a `store` warns about it). By default a client that was away misses what was published meanwhile.

Pass `replay: 50` to `createRooms()` and each room keeps its last 50 events published with an `id` (`rooms.publish(room, message, 'update', String(id))`). A client that reconnects over SSE or WebSocket with `Last-Event-ID` or `?lastEventId=` (what `useLive` adds on reconnect) first gets every kept event published after that id, in order, then live events. If that id is no longer kept, because more than `replay` events came since or the process restarted, nothing is replayed and the client carries on from now. Events published without an `id`, or with `except` or `to`, are never kept, and the buffers hold at most 1000 rooms, the least recently published going first. Under a `store` each process keeps its own buffer, filled by what it publishes and by what the store hands it a moment later, so a client that reconnects to a process started after an event, or within that moment of it, does not get it replayed.

An endpoint with no `authorize` is public, so `prunelle check` warns about it, naming the path: pass `authorize(ctx, room)` to decide who joins, or `authorize: () => true` to say the channel is public on purpose. When `authorize` is configured, it is enforced on SSE endpoints, WebSocket upgrades, and manual `rooms.stream()` calls (returning `Promise<Response>` when `authorize` is async). The connection caps (per client, per room, total) run before `authorize`, so a flood a full cap would refuse never reaches it. One timer per ping interval serves every subscriber of a `createRooms()` (SSE `: ping` comments or WebSocket ping frames); a throwing `onJoin` cleans up, frees its slot and rethrows, and a throwing `onLeave` is caught and logged without keeping a connection open or its slot taken.

<Callout title="HTTP/2 & reverse-proxy safe" tone="info">
Prunelle lifts the idle timeout for SSE streams, uses native WebSocket ping frames on sockets, cleans up aborted connections, closes open streams and sockets cleanly on `SIGTERM`, and avoids the HTTP/2-forbidden `Connection: keep-alive` header on SSE responses.
</Callout>
