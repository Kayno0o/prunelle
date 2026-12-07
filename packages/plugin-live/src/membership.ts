// Which rooms each subscriber of this process is in, and the `onJoin` and `onLeave` a connection the plugin opened runs on entering and leaving one.

import type { RoomSubscriber, Subscriber, SubscriberRef } from './types'

export interface RoomHooks<TMember> {
  onJoin?: ((room: string, member: TMember) => void) | undefined
  onLeave?: ((room: string, member: TMember) => void) | undefined
}


export interface Membership<TMember> {
  readonly map: Map<string, Set<Subscriber<TMember>>>
  /** Registers a connection the plugin opened, with its hooks and the handle its message handlers get, before it joins its first room. */
  connect: (sub: Subscriber<TMember>, hooks: RoomHooks<TMember>, handle?: RoomSubscriber<never, TMember>) => void
  /** Takes a closing connection out of every room it is in, running `onLeave` for each. */
  disconnect: (sub: Subscriber<TMember>) => void
  join: (room: string, ref: SubscriberRef<TMember>) => void
  leave: (room: string, ref: SubscriberRef<TMember>) => void
  roomsOf: (ref: SubscriberRef<TMember>) => string[]
  /** The subscriber a reference stands for, undefined for the handle of a connection already closed. */
  resolve: (ref: SubscriberRef<TMember>) => Subscriber<TMember> | undefined
  size: (room: string) => number
  members: (room: string) => TMember[]
  /** How many room memberships this process holds, a connection in two rooms counting twice. */
  active: () => number
}

export function createMembership<TMember>(onActiveChange: () => void): Membership<TMember> {
  const map = new Map<string, Set<Subscriber<TMember>>>()
  const roomsBySub = new Map<Subscriber<TMember>, Set<string>>()
  const connections = new Map<Subscriber<TMember>, RoomHooks<TMember>>()
  const byHandle = new WeakMap<object, Subscriber<TMember>>()
  let active = 0

  const resolve = (ref: SubscriberRef<TMember>): Subscriber<TMember> | undefined => {
    const linked = byHandle.get(ref)
    if (linked === undefined)
      return ref as Subscriber<TMember>
    return connections.has(linked) ? linked : undefined
  }

  // False when `sub` was not in `room`.
  function remove(room: string, sub: Subscriber<TMember>): boolean {
    const set = map.get(room)
    if (set === undefined || !set.delete(sub))
      return false
    if (set.size === 0)
      map.delete(room)
    const rooms = roomsBySub.get(sub)
    rooms?.delete(room)
    if (rooms?.size === 0)
      roomsBySub.delete(sub)
    if (--active === 0)
      onActiveChange()
    return true
  }

  function runOnLeave(room: string, sub: Subscriber<TMember>): void {
    // A throwing hook of the app must not keep the connection in the room or stop it from closing.
    try {
      connections.get(sub)?.onLeave?.(room, sub.member)
    }
    catch (error) {
      console.error(`@prunellejs/live: onLeave of room "${room}" threw:`, error)
    }
  }

  function join(room: string, ref: SubscriberRef<TMember>): void {
    const sub = resolve(ref)
    if (sub === undefined)
      return
    let set = map.get(room)
    if (set === undefined) {
      set = new Set()
      map.set(room, set)
    }
    if (set.has(sub))
      return
    set.add(sub)
    let rooms = roomsBySub.get(sub)
    if (rooms === undefined) {
      rooms = new Set()
      roomsBySub.set(sub, rooms)
    }
    rooms.add(room)
    if (++active === 1)
      onActiveChange()
    try {
      connections.get(sub)?.onJoin?.(room, sub.member)
    }
    catch (error) {
      // A connection whose `onJoin` threw never joined, so it leaves without `onLeave`.
      remove(room, sub)
      throw error
    }
  }

  return {
    map,
    connect(sub, hooks, handle) {
      connections.set(sub, hooks)
      if (handle !== undefined)
        byHandle.set(handle, sub)
    },
    disconnect(sub) {
      for (const room of [...roomsBySub.get(sub) ?? []]) {
        if (remove(room, sub))
          runOnLeave(room, sub)
      }
      connections.delete(sub)
    },
    join,
    leave(room, ref) {
      const sub = resolve(ref)
      if (sub !== undefined && remove(room, sub))
        runOnLeave(room, sub)
    },
    roomsOf(ref) {
      const sub = resolve(ref)
      return sub === undefined ? [] : [...roomsBySub.get(sub) ?? []]
    },
    resolve,
    size: room => map.get(room)?.size ?? 0,
    members: (room) => {
      const set = map.get(room)
      return set === undefined ? [] : [...set].map(sub => sub.member)
    },
    active: () => active,
  }
}
