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

/** Who in a room a message goes to: everyone but `except`, a subscriber of this process, and only those whose member is `to` as JSON, when given. */
export interface Recipients<TMember> {
  except?: Subscriber<TMember> | undefined
  to?: string | undefined
}

const memberKeys = new WeakMap<object, string>()

function receives<TMember>(sub: Subscriber<TMember>, recipients: Recipients<TMember> | undefined): boolean {
  if (recipients === undefined)
    return true
  if (sub === recipients.except)
    return false
  if (recipients.to === undefined)
    return true
  let key = memberKeys.get(sub)
  if (key === undefined) {
    key = JSON.stringify(sub.member) ?? ''
    memberKeys.set(sub, key)
  }
  return key === recipients.to
}

function fanOutBytes<TMember>(set: Set<Subscriber<TMember>>, chunk: Uint8Array, recipients: Recipients<TMember> | undefined): void {
  for (const sub of [...set]) {
    if (!receives(sub, recipients))
      continue
    try {
      sub.send(chunk)
    }
    catch {
      sub.close()
    }
  }
}

function fanOutText<TMember>(set: Set<Subscriber<TMember>>, frame: string, recipients: Recipients<TMember> | undefined): void {
  let encoded: Uint8Array | undefined
  for (const sub of [...set]) {
    if (!receives(sub, recipients))
      continue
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
// Subscribes to the shared store only while at least one local connection is open so idle processes do not poll SQLite, or always with `replay`: an idle process must keep the events a reconnecting client asks for, and a subscription that starts on the first join would miss the ones in flight.
export function createRelay<TMember>(
  map: Map<string, Set<Subscriber<TMember>>>,
  rememberBytes: (room: string, id: string, chunk: Uint8Array) => void,
  rememberText: (room: string, id: string, frame: string) => void,
  replayLimit: number,
  hasSubscribers: () => boolean,
  isWebSocket: () => boolean,
) {
  let forward: ((room: string, frame: string, eventId: string | undefined, to: string | undefined) => void) | undefined
  let subscription: (() => void) | undefined
  let connectStore: (() => () => void) | undefined
  // `prunelle dev` starts a server before it stops the one it replaces: only the latest link may unlink on shutdown.
  let generation = 0

  // A message for some of the room only is never replayed: a reconnecting client is not the one it was meant for.
  const kept = (eventId: string | undefined, recipients: Recipients<TMember> | undefined): eventId is string =>
    eventId !== undefined && eventId !== '' && replayLimit > 0 && recipients === undefined

  function deliverBytes(room: string, chunk: Uint8Array, eventId: string | undefined, recipients?: Recipients<TMember>): void {
    if (kept(eventId, recipients))
      rememberBytes(room, eventId, chunk)
    const set = map.get(room)
    if (set !== undefined)
      fanOutBytes(set, chunk, recipients)
  }

  function deliverText(room: string, frame: string, eventId: string | undefined, recipients?: Recipients<TMember>): void {
    if (kept(eventId, recipients))
      rememberText(room, eventId, frame)
    const set = map.get(room)
    if (set !== undefined)
      fanOutText(set, frame, recipients)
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
    const mine = ++generation
    const channel = `live:${name}`
    const onStoreMessage = (payload: string) => {
      const { room, frame, eventId, to } = JSON.parse(payload) as { room: string, frame: string, eventId?: string, to?: string }
      const recipients = to === undefined ? undefined : { to }
      if (isWebSocket())
        deliverText(room, frame, eventId, recipients)
      else
        deliverBytes(room, encoder.encode(frame), eventId, recipients)
    }
    // `except` stays behind: the subscriber it names is in this process.
    forward = (room, frame, eventId, to) => {
      store.publish(channel, JSON.stringify({ room, frame, eventId, to })).catch((error: unknown) => {
        console.error(`@prunellejs/live: a message for room "${room}" did not reach the other processes:`, error)
      })
    }
    connectStore = () => store.subscribe(channel, onStoreMessage)
    syncSubscription()
    api.onShutdown(() => {
      if (generation !== mine)
        return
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
    sendBytes(room: string, chunk: Uint8Array, eventId: string | undefined, recipients?: Recipients<TMember>): void {
      deliverBytes(room, chunk, eventId, recipients)
      if (forward !== undefined)
        forward(room, decoder.decode(chunk), eventId, recipients?.to)
    },
    sendText(room: string, frame: string, eventId: string | undefined, recipients?: Recipients<TMember>): void {
      deliverText(room, frame, eventId, recipients)
      forward?.(room, frame, eventId, recipients?.to)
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
