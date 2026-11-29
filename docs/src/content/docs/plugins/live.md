---
title: "@prunellejs/live"
description: Zero-dependency typed Server-Sent Events (SSE) rooms, microtask-coalesced presence broadcasts, and reactive useLive() browser signal hooks.
section: plugins
order: 4
---

`@prunellejs/live` adds real-time push updates and online presence over standard HTTP Server-Sent Events (`text/event-stream`) in ~280 lines of code with **zero external dependencies** and no WebSocket proxy configuration.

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

`onMessage` receives the event type as its second argument, `'message'` or one of the names passed in `events: ['update']`. When the stream drops, `useLive` reconnects after a random delay up to a backoff that doubles from `baseDelayMs` (1 s) to `maxDelayMs` (30 s). Once the stream has opened it keeps trying until the app calls `close()` or sets `maxRetries`, so a deploy or a laptop sleep does not leave the page dead; a stream that never opened stops after 2 retries. It makes no attempt while the tab is hidden, and reconnects at once when the tab is shown again or the browser comes back online.

<Callout title="HTTP/2 & reverse-proxy safe" tone="info">
Prunelle sets `idleTimeout: 0` on `Bun.serve()`, emits periodic SSE `: ping` keepalives, cleans up aborted connections via `request.signal`, closes open streams cleanly on `SIGTERM`, and avoids the HTTP/2-forbidden `Connection: keep-alive` header.
</Callout>
