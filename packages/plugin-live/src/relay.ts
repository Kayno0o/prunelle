// Shared-store relay, bounded replay buffer, and shared ping scheduler for @prunellejs/live rooms.

import type { ServerPluginAPI } from 'prunelle/config'
import type { Subscriber } from './types'
import { SHARED_STORE } from 'prunelle/server'

const MAX_REPLAY_ROOMS = 1_000
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const PING_CHUNK = encoder.encode(': ping\n\n')

// One timer per ping interval, however many subscribers share it; it stops with the last of them.
export function createPingScheduler<TMember>(): (ms: number, sub: Subscriber<TMember>) => () => void {
  const pingers = new Map<number, { subs: Set<Subscriber<TMember>>, timer: ReturnType<typeof setInterval> }>()
  return (ms, sub) => {
    let pinger = pingers.get(ms)
    if (pinger === undefined) {
      const subs = new Set<Subscriber<TMember>>()
      const timer = setInterval(() => {
        for (const each of [...subs]) {
          if (each.ping !== undefined)
            each.ping()
          else
            each.send(PING_CHUNK)
        }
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

function fanOutBytes<TMember>(set: Set<Subscriber<TMember>>, chunk: Uint8Array): void {
  for (const sub of [...set]) {
    try {
      sub.send(chunk)
    }
    catch {
      sub.close()
    }
  }
}

function fanOutText<TMember>(set: Set<Subscriber<TMember>>, frame: string): void {
  let encoded: Uint8Array | undefined
  for (const sub of [...set]) {
    try {
      if (sub.sendText !== undefined)
        sub.sendText(frame)
      else
        sub.send(encoded ??= encoder.encode(frame))
    }
    catch {
      sub.close()
    }
  }
}

// Hands each frame to this process's subscribers and, once linked to the app's `store`, to every other process's.
// Subscribes to the shared store only while at least one local connection is open so idle processes do not poll SQLite.
export function createRelay<TMember>(
  map: Map<string, Set<Subscriber<TMember>>>,
  rememberBytes: (room: string, id: string, chunk: Uint8Array) => void,
  rememberText: (room: string, id: string, frame: string) => void,
  replayLimit: number,
  hasSubscribers: () => boolean,
  isWebSocket: () => boolean,
) {
  let forward: ((room: string, frame: string, eventId: string | undefined) => void) | undefined
  let subscription: (() => void) | undefined
  let connectStore: (() => () => void) | undefined

  function deliverBytes(room: string, chunk: Uint8Array, eventId: string | undefined): void {
    if (eventId !== undefined && eventId !== '' && replayLimit > 0)
      rememberBytes(room, eventId, chunk)
    const set = map.get(room)
    if (set !== undefined)
      fanOutBytes(set, chunk)
  }

  function deliverText(room: string, frame: string, eventId: string | undefined): void {
    if (eventId !== undefined && eventId !== '' && replayLimit > 0)
      rememberText(room, eventId, frame)
    const set = map.get(room)
    if (set !== undefined)
      fanOutText(set, frame)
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
      if (isWebSocket())
        deliverText(room, frame, eventId)
      else
        deliverBytes(room, encoder.encode(frame), eventId)
    }
    forward = (room, frame, eventId) => {
      store.publish(channel, JSON.stringify({ room, frame, eventId })).catch((error: unknown) => {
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
    deliverBytes,
    deliverText,
    link,
    syncSubscription,
    linked: () => forward !== undefined,
    sendBytes(room: string, chunk: Uint8Array, eventId: string | undefined): void {
      deliverBytes(room, chunk, eventId)
      if (forward !== undefined)
        forward(room, decoder.decode(chunk), eventId)
    },
    sendText(room: string, frame: string, eventId: string | undefined): void {
      deliverText(room, frame, eventId)
      forward?.(room, frame, eventId)
    },
  }
}

// Recent events with an id, per room, for `Last-Event-ID`. Bounded twice: `limit` events a room, and MAX_REPLAY_ROOMS rooms (the least recently published goes first).
export function createReplayBuffer<T>(limit: number): {
  remember: (room: string, id: string, value: T) => void
  missedSince: (room: string, lastEventId: string) => T[]
} {
  const buffers = new Map<string, { id: string, value: T }[]>()
  return {
    remember(room, id, value) {
      const buffer = buffers.get(room) ?? []
      buffers.delete(room)
      buffers.set(room, buffer)
      buffer.push({ id, value })
      if (buffer.length > limit)
        buffer.shift()
      if (buffers.size > MAX_REPLAY_ROOMS)
        buffers.delete(buffers.keys().next().value!)
    },
    missedSince(room, lastEventId) {
      const buffer = buffers.get(room)
      const at = buffer?.findLastIndex(entry => entry.id === lastEventId) ?? -1
      return at < 0 ? [] : buffer!.slice(at + 1).map(entry => entry.value)
    },
  }
}
