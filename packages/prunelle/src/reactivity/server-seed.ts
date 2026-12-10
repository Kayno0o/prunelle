// What an island's server render shares with the request around it: the module state it may write, kept per request and handed to the browser.

let serverRenders = 0
let replaying = false
let hasShared = false

/** Internal, server only: an island is rendering, where `effect` and `onMount` do nothing. */
export function inServerRender(): boolean {
  return serverRenders > 0
}

/** Internal, server only: sets the server render flag when entering/leaving the fast path. */
export function setServerRender(depth: number): void {
  serverRenders = depth
}

/** Internal, server only: what the islands of one request wrote to state every request shares, in order, so each island renders with its predecessors' writes. */
export interface RequestSeeds {
  ops: SharedWrite[]
  /** What the island that rendered last wrote, for the browser: `[id, path, value]`, `[id, path]` for undefined, `[id, path, 0, 1]` for a deleted key. */
  out: unknown[][] | undefined
}

interface SharedWrite {
  /** The signal or store and the path in it, which a later write of the same place replaces in `out`. */
  key: string
  entry: unknown[]
  redo: () => void
  undo: () => void
}

function replay(ops: readonly SharedWrite[], to: number, step: 'redo' | 'undo'): void {
  replaying = true
  try {
    if (step === 'redo') {
      for (let i = 0; i < to; i++)
        ops[i]!.redo()
    }
    else {
      for (let i = to - 1; i >= 0; i--)
        ops[i]!.undo()
    }
  }
  finally {
    replaying = false
  }
}

/** Internal, server only: forgets the write `recordSharedWrite` gave `index` to, when the object refused it; writes recorded after it stay. */
export function forgetSharedWrite(index: number): void {
  seedsInUse?.ops.splice(index, 1)
}

/** Internal, server only: starts a seeded server render and replays earlier islands' writes. */
export function beginServerRender(seeds: RequestSeeds): number {
  const start = seeds.ops.length
  seeds.out = undefined
  serverRenders = 1
  seedsInUse = seeds
  if (start > 0)
    replay(seeds.ops, start, 'redo')
  return start
}

/** Internal, server only: finishes a server render, collects outgoing seeds and undoes module-state writes. */
export function endServerRender(start: number, ok: boolean, hadSeeds: boolean, holder?: { seeds: RequestSeeds | undefined }): void {
  serverRenders = 0
  const mine = seedsInUse
  if (mine === undefined)
    return
  seedsInUse = undefined
  if (!hadSeeds && holder !== undefined)
    holder.seeds = mine
  const end = mine.ops.length
  if (ok && end > start) {
    const out = new Map<string, unknown[]>()
    for (let i = start; i < end; i++) {
      out.delete(mine.ops[i]!.key)
      out.set(mine.ops[i]!.key, mine.ops[i]!.entry)
    }
    mine.out = [...out.values()]
  }
  // Every write undone in reverse leaves each place on its first value, also when a redo above threw halfway.
  if (end > 0) {
    try {
      replay(mine.ops, end, 'undo')
    }
    finally {
      if (!ok)
        mine.ops.length = start
    }
  }
}

/**
 * Internal: runs an island's server render, during which `effect` and `onMount` do nothing.
 * The writes the request's earlier islands made to module state are applied first and the ones this render makes are undone after it, so the next request sees the module's own value.
 */
export function renderOnServer<T>(fn: () => T, seeds?: RequestSeeds, holder?: { seeds: RequestSeeds | undefined }): T {
  if (serverRenders > 0) {
    serverRenders++
    try {
      return fn()
    }
    finally {
      serverRenders--
    }
  }
  let start = 0
  let ok = false
  try {
    if (seeds !== undefined)
      start = beginServerRender(seeds)
    else
      serverRenders = 1
    const result = fn()
    ok = true
    return result
  }
  finally {
    endServerRender(start, ok, seeds !== undefined, holder)
  }
}

let seedsInUse: RequestSeeds | undefined
// The signals and store roots the compiler named: the id the browser seeds each by, and `file#name` for errors.
const seedIds = new WeakMap<object, { id: string, label: string }>()

/** Internal, server only: gives a module-level signal or store the id the browser seeds it by. */
export function nameSeed(node: object, id: string, label = id): void {
  seedIds.set(node, { id, label })
}

// On the server, the signals and store objects made outside an island's render: at a module's top level, where every request of the process reads the same one.
const shared = new WeakSet<object>()
// A store object inside a shared store, to the object and key it was last read from.
const parents = new WeakMap<object, { parent: object, key: PropertyKey }>()

/** Internal, server only: marks `node` as shared by every request when it is made outside an island's render, or sits in a store object that is. */
export function shareOutsideRender(node: object, parent?: object, key?: PropertyKey): void {
  if (parent !== undefined) {
    const at = parents.get(node)
    if (at !== undefined && at.parent === parent && at.key === key)
      return
    if (hasShared && shared.has(parent)) {
      shared.add(node)
      if (node !== parent)
        parents.set(node, { parent, key: key! })
      return
    }
  }
  if (serverRenders === 0) {
    hasShared = true
    shared.add(node)
  }
}

/** Internal, server only: the root store object `node` hangs from, and the keys down to it. */
export function sharedPath(node: object): { root: object, path: PropertyKey[] } {
  const path: PropertyKey[] = []
  let root = node
  for (let at = parents.get(root); at !== undefined && path.length < 256; at = parents.get(root)) {
    path.push(at.key)
    root = at.parent
  }
  return { root, path: path.reverse() }
}

/** Internal, server only: true when an island renders on the server and `node` is state every request shares. */
export function isSharedWrite(node: object): boolean {
  return serverRenders > 0 && hasShared && !replaying && shared.has(node)
}

function describe(value: unknown): string {
  switch (typeof value) {
    case 'bigint': return 'a BigInt'
    case 'function': return 'a function'
    case 'symbol': return 'a symbol'
    case 'number': return String(value)
    case 'object': return `a ${Object.getPrototypeOf(value)?.constructor?.name ?? 'object'}`
    default: return 'undefined'
  }
}

/** A copy of `value` the browser can be handed as JSON; throws naming the first thing in it that JSON cannot carry. */
function carry(value: unknown, at: string, owner: string, up: object[] = []): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
    return value
  let what = describe(value)
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (up.includes(value)) {
      what = 'a cycle'
    }
    else if (Array.isArray(value)) {
      up.push(value)
      const copy = value.map((item, i) => carry(item, `${at}.${i}`, owner, up))
      up.pop()
      return copy
    }
    else if (proto === Object.prototype || proto === null) {
      up.push(value)
      const copy: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value))
        copy[k] = carry(v, `${at}.${k}`, owner, up)
      up.pop()
      return copy
    }
  }
  throw new Error(`prunelle: an island wrote ${what} to ${owner}${at === '' ? '' : ` (at ${at.slice(1)})`} while it rendered on the server, and ${what} cannot reach the browser as JSON. Write a number, string, boolean, null, plain object or array (a BigInt as a string, a Date as its ISO string), or write it in onMount() or an event handler.`)
}

/**
 * Internal, server only: an island's write to state every request shares stays in this request, as the writes undone after the render, and reaches the browser by the id of `owner`.
 * `owner` is the signal or the store's root proxy, `path` the keys down to what was written, `value` what it became and `deleted` a key removed.
 */
export function recordSharedWrite(owner: object, path: readonly PropertyKey[], redo: () => void, undo: () => void, value: unknown, deleted = false): number {
  const named = seedIds.get(owner)
  if (named === undefined || serverRenders === 0)
    throw new Error('prunelle: an island wrote a signal or store made outside its own render, and prunelle cannot hand its value to the browser, while it rendered on the server, where the next visitor could see the value. Make it with `const cart = signal(0)` or `store({ … })` at a module\'s top level (not in load() or another function that runs per request), write it in onMount() or an event handler, or make the signal inside the component.')
  const [file, name = named.label] = named.label.split('#') as [string, string?]
  const owned = name === named.label ? name : `${name} in ${file}`
  const keys = path.map((k) => {
    if (typeof k === 'symbol')
      throw new Error(`prunelle: an island wrote a symbol key of ${owned} while it rendered on the server, and a symbol key cannot reach the browser as JSON. Use string keys, or write it in onMount() or an event handler.`)
    if (k === '__proto__')
      throw new Error(`prunelle: an island wrote the key __proto__ of ${owned} while it rendered on the server, which would change a prototype in the browser. Prefix keys that come from the request (\`user:\${name}\`), keep them in a Map, or write it in onMount() or an event handler.`)
    return k
  })
  const entry = deleted ? [named.id, keys, 0, 1] : value === undefined ? [named.id, keys] : [named.id, keys, carry(value, '', owned)]
  return (seedsInUse ??= { ops: [], out: undefined }).ops.push({ key: JSON.stringify([named.id, keys]), entry, redo, undo }) - 1
}
