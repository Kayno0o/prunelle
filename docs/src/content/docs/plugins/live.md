---
title: "@prunellejs/live"
description: Zero-dependency typed Server-Sent Events (SSE) rooms, microtask-coalesced presence broadcasts, and reactive useLive() browser signal hooks.
section: plugins
order: 4
---

`@prunellejs/live` adds real-time push updates and online presence over standard HTTP Server-Sent Events (`text/event-stream`) in about 780 lines of code (server and browser hook, comments and blank lines left out) with **zero external dependencies** and no WebSocket proxy configuration.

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

## Subscribe reactively in any island (`useLive`)

```tsx
import type { BoardMessage } from '../live'
import { useLive } from '@prunellejs/live/client'
import { signal } from 'prunelle'

export function LiveBoard() {
  const online = signal(0)
  const live = useLive<BoardMessage>('/_live?room=main', (message) => {
    if (message.type === 'presence')
      online.value = message.count
  })

  return (
    <p>
      {live.status.value === 'open' ? 'Live' : 'Connecting…'} · {online.value} online
    </p>
  )
}
```

`url` may also be a reactive getter `() => \`/_live?room=${room.value}\``: when its signals change, `useLive` closes the previous stream, clears `error` and replay state, and connects to the new URL (staying `'closed'` when the getter returns `undefined`, `null`, or `''`). `status`, `last`, and `error` are `ReadonlySignal`s. `onMessage` receives the event type as its second argument, `'message'` or one of the names passed in `events: ['update']`. When the stream drops, `useLive` reconnects after a random delay up to a backoff that doubles from `baseDelayMs` (1 s) to `maxDelayMs` (30 s), appending `lastEventId` with `URL` so existing query parameters and `#hash` fragments stay intact. Once the stream has opened it keeps trying until the app calls `close()` or sets `maxRetries`, so a deploy or a laptop sleep does not leave the page dead; a stream that never opened stops after 2 retries. If the server refuses the stream with `401` or `403`, `useLive` stops reconnecting and exposes the error on `live.error`. It makes no attempt while the tab is hidden, and reconnects at once when the tab is shown again or the browser comes back online.

## What a reconnecting client receives

Rooms live in the memory of one process: a restart starts with empty rooms. With several processes, set [`store`](/docs/production/deploy-and-compile#several-processes-one-store) in `prunelle.config.ts` and `rooms.publish()` reaches the clients of every process; `members()`, `size()` and `coalesce()` still count the streams of their own process. Each process subscribes to the shared store only while at least one local stream is open and unsubscribes as soon as its last stream closes, so idle workers do not poll SQLite. Mounted rooms route through a channel named after `path`; for manual `createRooms()` instances without `path` that need to relay across processes, pass `name` (otherwise each instance gets its own unique channel so unrelated rooms never collide). By default a client that was away misses what was published meanwhile.

Pass `replay: 50` to `createRooms()` and each room keeps its last 50 events published with an `id` (`rooms.publish(room, message, 'update', String(id))`). A client that reconnects with `Last-Event-ID` (a native `EventSource` reconnect sends it) or with a `?lastEventId=` query parameter (what `useLive` adds when it opens a new connection) first gets every kept event published after that id, in order, then the live stream. If that id is no longer kept, because more than `replay` events came since or the process restarted, nothing is replayed and the client carries on from now. Events published without an `id` are never kept, and the buffers hold at most 1000 rooms, the least recently published going first.

An endpoint with no `authorize` is public, so `prunelle check` warns about it, naming the path: pass `authorize(ctx, room)` to decide who joins, or `authorize: () => true` to say the channel is public on purpose. When `authorize` is configured, it is enforced on both mounted endpoints and manual `rooms.stream()` calls (returning `Promise<Response>` when `authorize` is async). The connection caps (per client, per room, total) run before `authorize`, so a flood a full cap would refuse never reaches it. One timer per ping interval serves every subscriber of a `createRooms()`; a throwing `onJoin` cleans up, frees its slot and rethrows, and a throwing `onLeave` is caught and logged without keeping a stream open or its slot taken.

<Callout title="HTTP/2 & reverse-proxy safe" tone="info">
Prunelle sets `idleTimeout: 0` on `Bun.serve()`, emits periodic SSE `: ping` keepalives, cleans up aborted connections via `request.signal`, closes open streams cleanly on `SIGTERM`, and avoids the HTTP/2-forbidden `Connection: keep-alive` header.
</Callout>
