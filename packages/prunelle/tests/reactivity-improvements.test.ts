import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { describe, expect, spyOn, test } from 'bun:test'
import { useAction } from '../src/dom/action'
import {
  batch,
  computed,
  effect,
  getOwner,
  onCleanup,
  persisted,
  reconcile,
  resource,
  root,
  runWithOwner,
  selector,
  signal,
  snapshot,
  store,
} from '../src/index'
import type { ReadonlySignal } from '../src/index'
import { hooks as hmrHooks } from '../src/reactivity/hmr'
import { createOwner, disposeOwner, onEffectError, recordWrites, renderOnServer } from '../src/reactivity/index'
import { reseed, seedSignal, seedStore } from '../src/reactivity/seed'
import { _storeVerCached } from '../src/reactivity/store'

describe('1. initial effect() synchronous self-re-entrancy', () => {
  test('defers writes during the first run instead of re-entering synchronously', () => {
    const s = signal(0)
    const log: string[] = []
    const stop = effect(() => {
      const v = s.value
      log.push(`start:${v}`)
      onCleanup(() => log.push(`onCleanup:${v}`))
      if (v === 0)
        s.value = 1
      log.push(`end:${v}`)
      return () => log.push(`retCleanup:${v}`)
    })

    expect(log).toEqual([
      'start:0',
      'end:0',
      'onCleanup:0',
      'retCleanup:0',
      'start:1',
      'end:1',
    ])

    stop()
    expect(log).toEqual([
      'start:0',
      'end:0',
      'onCleanup:0',
      'retCleanup:0',
      'start:1',
      'end:1',
      'onCleanup:1',
      'retCleanup:1',
    ])
  })

  test('detects infinite self-retriggering cycles during initial run', () => {
    const s = signal(0)
    let stop: (() => void) | undefined
    expect(() => {
      stop = effect(() => {
        s.value = s.value + 1
      })
    }).toThrow('prunelle: reactive cycle')
    stop?.()
  })

  test('propagates synchronous errors thrown on initial run', () => {
    expect(() => {
      effect(() => {
        throw new Error('init boom')
      })
    }).toThrow('init boom')
  })

  test('defers outer re-run when a nested effect writes to an outer signal during initial run', () => {
    const s = signal(0)
    const log: string[] = []
    const dispose = root((stop) => {
      effect(() => {
        const v = s.value
        log.push(`outer-start:${v}`)
        if (v === 0) {
          effect(() => {
            log.push('inner')
            s.value = 1
          })
        }
        log.push(`outer-end:${v}`)
      })
      return stop
    })

    expect(log).toEqual(['outer-start:0', 'inner', 'outer-end:0', 'outer-start:1', 'outer-end:1'])
    dispose()
  })
})

describe('2. iterative graph traversals on deep chains', () => {
  test('handles a 10,000-node computed chain through creation, propagation, read, unobserve, re-observe, and disposal', () => {
    const depth = 10_000
    const s = signal(1)
    let leaf!: ReadonlySignal<number>
    const seen: number[] = []

    const dispose = root((stop) => {
      let cur: ReadonlySignal<number> = s
      for (let i = 0; i < depth; i++) {
        const prev = cur
        cur = computed(() => prev.value + 1)
        // Evaluate incrementally so user closure recursion stays O(1); all kernel graph walks remain depth = 10,000.
        void cur.value
      }
      leaf = cur
      const stopEff = effect(() => {
        seen.push(leaf.value)
      })
      expect(seen).toEqual([depth + 1])

      s.value = 10
      expect(seen).toEqual([depth + 1, depth + 10])

      // Unobserve entire chain, mutate while unobserved, read unobserved, then re-observe
      stopEff()
      s.value = 20
      expect(leaf.value).toBe(depth + 20)

      effect(() => {
        seen.push(leaf.value)
      })
      s.value = 30
      expect(seen).toEqual([depth + 1, depth + 10, depth + 20, depth + 30])
      return stop
    })

    dispose()
    s.value = 40
    expect(seen).toEqual([depth + 1, depth + 10, depth + 20, depth + 30])
  })

  test('disposes a 5,000-deep nested owner hierarchy without stack overflow', () => {
    const depth = 5_000
    let cleaned = 0
    let firstCleaned = -1
    let lastCleaned = -1

    const top = createOwner(undefined)
    let cur = top
    for (let i = 0; i < depth; i++) {
      const idx = i
      const next = createOwner(cur)
      runWithOwner(next, () => {
        onCleanup(() => {
          if (firstCleaned === -1)
            firstCleaned = idx
          lastCleaned = idx
          cleaned++
        })
      })
      cur = next
    }

    disposeOwner(top)
    expect(cleaned).toBe(depth)
    expect(firstCleaned).toBe(depth - 1)
    expect(lastCleaned).toBe(0)
  })
})

describe('3. exported runWithOwner', () => {
  test('restores owner scope across async boundaries so effects and cleanups dispose with the owner', async () => {
    const count = signal(0)
    const seen: number[] = []
    let cleaned = 0
    let capturedOwner: ReturnType<typeof getOwner>

    const dispose = root((stop) => {
      capturedOwner = getOwner()
      return stop
    })

    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 5))

    expect(getOwner()).toBeUndefined()
    expect(capturedOwner).toBeDefined()

    runWithOwner(capturedOwner, () => {
      effect(() => {
        seen.push(count.value)
        return () => cleaned++
      })
      onCleanup(() => {
        cleaned += 10
      })
    })

    expect(seen).toEqual([0])
    count.value = 1
    expect(seen).toEqual([0, 1])
    expect(cleaned).toBe(1)

    dispose()
    expect(cleaned).toBe(12)
    count.value = 2
    expect(seen).toEqual([0, 1])

    // Running under an already-disposed owner never runs new effects and invokes cleanups immediately
    let lateRuns = 0
    let lateCleanups = 0
    runWithOwner(capturedOwner, () => {
      effect(() => {
        lateRuns++
      })
      onCleanup(() => {
        lateCleanups++
      })
    })
    expect(lateRuns).toBe(0)
    expect(lateCleanups).toBe(1)
  })
})

describe('4. custom equality on signal/computed and predicate on selector', () => {
  test('signal supports custom equals option', () => {
    const user = signal({ id: 1, name: 'Ada' }, { equals: (a, b) => a.id === b.id })
    const seen: string[] = []
    const stop = effect(() => {
      seen.push(`${user.value.id}:${user.value.name}`)
    })

    expect(seen).toEqual(['1:Ada'])
    user.value = { id: 1, name: 'Ada Updated' } // same id -> suppressed
    expect(seen).toEqual(['1:Ada'])
    user.value = { id: 2, name: 'Grace' } // different id -> notifies
    expect(seen).toEqual(['1:Ada', '2:Grace'])
    stop()

    // equals: () => false always notifies even on identical primitive writes
    const tick = signal(0, { equals: () => false })
    let runs = 0
    const stopTick = effect(() => {
      void tick.value
      runs++
    })
    tick.value = 0
    tick.value = 0
    expect(runs).toBe(3)
    stopTick()
  })

  test('computed supports custom equals option', () => {
    const items = signal(['a', 'b'])
    let eqCalls = 0
    const bucket = computed(() => [...items.value], {
      equals: (prev, next) => {
        eqCalls++
        return prev.length === next.length
      },
    })

    let runs = 0
    const stop = effect(() => {
      void bucket.value
      runs++
    })

    expect(runs).toBe(1)
    expect(eqCalls).toBe(0) // not called on initial computation

    items.value = ['x', 'y'] // same length -> downstream skipped
    expect(eqCalls).toBe(1)
    expect(runs).toBe(1)

    items.value = ['x', 'y', 'z'] // different length -> downstream notified
    expect(eqCalls).toBe(2)
    expect(runs).toBe(2)
    stop()
  })

  test('selector supports custom predicate fn and notifies only flipped keys', () => {
    const active = signal(new Set([1, 2]))
    const sel = selector(() => active.value, (key: number, set: Set<number>) => set.has(key))
    const hits = new Map<number, number>()
    const values = new Map<number, boolean>()

    const dispose = root((stop) => {
      for (let i = 1; i <= 4; i++) {
        effect(() => {
          values.set(i, sel.is(i))
          hits.set(i, (hits.get(i) ?? 0) + 1)
        })
      }
      return stop
    })

    expect([values.get(1), values.get(2), values.get(3), values.get(4)]).toEqual([true, true, false, false])
    expect([hits.get(1), hits.get(2), hits.get(3), hits.get(4)]).toEqual([1, 1, 1, 1])

    // Flip 1 (true->false) and 3 (false->true); 2 stays true and 4 stays false
    active.value = new Set([2, 3])
    expect([values.get(1), values.get(2), values.get(3), values.get(4)]).toEqual([false, true, true, false])
    expect([hits.get(1), hits.get(2), hits.get(3), hits.get(4)]).toEqual([2, 1, 2, 1])

    // Glitch-free read inside batch()
    const batchSeen: boolean[] = []
    batch(() => {
      active.value = new Set([4])
      batchSeen.push(sel.is(2), sel.is(4))
    })
    expect(batchSeen).toEqual([false, true])
    expect([hits.get(1), hits.get(2), hits.get(3), hits.get(4)]).toEqual([2, 2, 3, 2])

    // Works during SSR
    renderOnServer(() => {
      const s = signal([10, 20] as const)
      const inRange = selector(() => s.value, (n: number, [lo, hi]) => n >= lo && n <= hi)
      expect([inRange.is(5), inRange.is(15), inRange.is(25)]).toEqual([false, true, false])
    })

    dispose()
  })

  test('selector notifies a new subscriber that observed a transient match inside batch() when source reverts', () => {
    // 1. Default selector: key 2 already tracked (false), flips true inside batch, then reverts to 1
    const active = signal(1)
    const sel = selector(() => active.value)
    const e1Seen: boolean[] = []
    const e2Seen: boolean[] = []

    const dispose = root((stop) => {
      effect(() => {
        e1Seen.push(sel.is(2))
      })
      expect(e1Seen).toEqual([false])

      batch(() => {
        active.value = 2
        effect(() => {
          e2Seen.push(sel.is(2))
        })
        expect(e2Seen).toEqual([true])
        active.value = 1
      })

      expect(e2Seen).toEqual([true, false])
      return stop
    })
    dispose()

    // 2. Custom-predicate selector: key 2 flips true inside batch, then settles on a different object where fn(2, next) is false
    const initialSet = new Set([1])
    const setSig = signal(initialSet)
    const customSel = selector(() => setSig.value, (key: number, set: Set<number>) => set.has(key))
    const c1Seen: boolean[] = []
    const c2Seen: boolean[] = []
    const c3Seen: boolean[] = []

    const disposeCustom = root((stop) => {
      effect(() => {
        c1Seen.push(customSel.is(2))
      })
      expect(c1Seen).toEqual([false])

      // Settles on a new Set reference where fn(2, next) is still false
      batch(() => {
        setSig.value = new Set([2])
        effect(() => {
          c2Seen.push(customSel.is(2))
        })
        expect(c2Seen).toEqual([true])
        setSig.value = new Set([3])
      })
      expect(c2Seen).toEqual([true, false])

      // Settles back on the exact same reference (Object.is(current, next) === true)
      const curRef = setSig.peek()
      batch(() => {
        setSig.value = new Set([2])
        effect(() => {
          c3Seen.push(customSel.is(2))
        })
        expect(c3Seen).toEqual([true])
        setSig.value = curRef
      })
      expect(c3Seen).toEqual([true, false])
      return stop
    })
    disposeCustom()
  })
})

describe('5. store() verCache eviction, dev HMR, and reconcile()', () => {
  test('evicts verCache signal when its last subscriber detaches and still sees later writes', () => {
    const state = store<Record<string, number>>({})
    const c = computed(() => state.count ?? -1)

    expect(c.value).toBe(-1)
    expect(_storeVerCached(state)).toBe(true)

    const seen: number[] = []
    const stop = effect(() => {
      seen.push(c.value)
    })
    state.count = 5
    expect(seen).toEqual([-1, 5])

    // Disposing the last subscriber detaches c from ver and evicts ver from verCache
    stop()
    expect(_storeVerCached(state)).toBe(false)

    // Subsequent writes while evicted are still observed when c is read again
    state.count = 42
    expect(c.value).toBe(42)
  })

  test('preserves store state across simulated dev HMR island swaps when declaration matches', () => {
    const g = globalThis as { __pruHmr?: typeof hmrHooks }
    const prevHmr = g.__pruHmr
    g.__pruHmr = hmrHooks
    try {
      const mountIsland = (initialCount: number) => {
        let state!: { count: number, nested: { label: string }, list: number[] }
        let n!: ReturnType<typeof signal<number>>
        const dispose = () => {}
        hmrHooks.wrap(() => {
          n = signal(10)
          state = store({ count: initialCount, nested: { label: 'init' }, list: [1] })
        })()
        hmrHooks.keep(dispose)
        return { dispose, state, n }
      }

      const first = mountIsland(0)
      first.n.value = 99
      first.state.count = 7
      first.state.nested.label = 'edited'
      first.state.list.push(2, 3)

      // Swap with matching declaration -> preserves signal and store mutations
      const second = hmrHooks.restore(first.dispose, () => mountIsland(0))
      expect(second.n.value).toBe(99)
      expect(snapshot(second.state)).toEqual({ count: 7, nested: { label: 'edited' }, list: [1, 2, 3] })

      // Further mutations still work and carry into a third swap
      second.state.count = 8
      const third = hmrHooks.restore(second.dispose, () => mountIsland(0))
      expect(third.state.count).toBe(8)

      // Swap with a changed initial declaration -> starts fresh
      const reset = hmrHooks.restore(third.dispose, () => mountIsland(100))
      expect(snapshot(reset.state)).toEqual({ count: 100, nested: { label: 'init' }, list: [1] })
    }
    finally {
      if (prevHmr === undefined)
        delete g.__pruHmr
      else
        g.__pruHmr = prevHmr
    }
  })

  test('reconcile() structurally diffs objects and arrays without notifying unchanged fields', () => {
    const state = store<{
      user: { name: string, role: string }
      rows: { id: number, label: string }[]
      extra?: string
    }>({
      user: { name: 'Ada', role: 'admin' },
      rows: [
        { id: 1, label: 'alpha' },
        { id: 2, label: 'beta' },
      ],
      extra: 'keep',
    })

    let nameRuns = 0
    let roleRuns = 0
    let row0LabelRuns = 0
    let row1LabelRuns = 0
    let lenRuns = 0
    let extraRuns = 0
    let combinedRuns = 0

    const dispose = root((stop) => {
      effect(() => { void state.user.name; nameRuns++ })
      effect(() => { void state.user.role; roleRuns++ })
      effect(() => { void state.rows[0]?.label; row0LabelRuns++ })
      effect(() => { void state.rows[1]?.label; row1LabelRuns++ })
      effect(() => { void state.rows.length; lenRuns++ })
      effect(() => { void state.extra; extraRuns++ })
      effect(() => { void state.user.name; void state.rows[1]?.label; combinedRuns++ })
      return stop
    })

    // Only user.name and rows[1].label changed; everything else is structurally identical
    reconcile(state, {
      user: { name: 'Grace', role: 'admin' },
      rows: [
        { id: 1, label: 'alpha' },
        { id: 2, label: 'BETA' },
      ],
      extra: 'keep',
    })

    expect(nameRuns).toBe(2)
    expect(roleRuns).toBe(1) // unchanged!
    expect(row0LabelRuns).toBe(1) // unchanged!
    expect(row1LabelRuns).toBe(2)
    expect(lenRuns).toBe(1) // unchanged!
    expect(extraRuns).toBe(1) // unchanged!
    expect(combinedRuns).toBe(2) // batched into a single flush!

    // Delete removed key and truncate array
    reconcile(state, {
      user: { name: 'Grace', role: 'admin' },
      rows: [{ id: 1, label: 'alpha' }],
    })

    expect('extra' in state).toBe(false)
    expect(extraRuns).toBe(2)
    expect(state.rows.length).toBe(1)
    expect(lenRuns).toBe(2)
    expect(row0LabelRuns).toBe(1) // still untouched!
    expect(row1LabelRuns).toBe(3) // notified on truncation

    // Works with recordWrites() rollback
    const undos: (() => void)[] = []
    recordWrites(() => {
      reconcile(state, {
        user: { name: 'Temp', role: 'guest' },
        rows: [{ id: 1, label: 'alpha' }, { id: 3, label: 'gamma' }],
      })
    }, undos)
    expect(snapshot(state)).toEqual({
      user: { name: 'Temp', role: 'guest' },
      rows: [{ id: 1, label: 'alpha' }, { id: 3, label: 'gamma' }],
    })
    batch(() => {
      for (const undo of undos.reverse())
        undo()
    })
    expect(snapshot(state)).toEqual({
      user: { name: 'Grace', role: 'admin' },
      rows: [{ id: 1, label: 'alpha' }],
    })

    dispose()
  })
})

describe('6. resource() mutate, error clearing, and refetch source re-evaluation', () => {
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i++)
      await Promise.resolve()
  }

  test('mutate() updates value directly and rolls back with recordWrites() and useAction({ optimistic })', async () => {
    const items = root(() => resource(async () => ['a', 'b'], { initial: ['a', 'b'] }))
    const seen: (string[] | undefined)[] = []
    const stop = effect(() => {
      seen.push(items.value)
    })

    items.mutate(['a', 'b', 'c'])
    expect(items.value).toEqual(['a', 'b', 'c'])
    items.mutate(prev => [...(prev ?? []), 'd'])
    expect(items.value).toEqual(['a', 'b', 'c', 'd'])
    expect(seen).toEqual([['a', 'b'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd']])

    // Direct recordWrites rollback
    const undos: (() => void)[] = []
    recordWrites(() => {
      items.mutate(prev => [...(prev ?? []), 'temp'])
    }, undos)
    expect(items.value).toEqual(['a', 'b', 'c', 'd', 'temp'])
    undos.reverse().forEach(fn => fn())
    expect(items.value).toEqual(['a', 'b', 'c', 'd'])

    // useAction optimistic rollback on failure
    const failingAction = Object.assign(
      async (_input: string | FormData) => ({ ok: false as const, status: 500, error: 'Failed' }),
      { url: '/_pru/action/add-item', toString: () => '/_pru/action/add-item' },
    )
    const form = useAction(failingAction, {
      optimistic: (label: string | FormData) => {
        items.mutate(prev => [...(prev ?? []), String(label)])
      },
    })

    const promise = form.submit('optimistic')
    expect(items.value).toEqual(['a', 'b', 'c', 'd', 'optimistic'])
    await promise
    expect(items.value).toEqual(['a', 'b', 'c', 'd'])
    stop()
  })

  test('clears stale error immediately on new fetch and when source becomes undefined', async () => {
    const id = signal<number | undefined>(1)
    let pending: PromiseWithResolvers<string> | undefined
    let shouldFail = true

    const data = root(() => resource(() => id.value, () => {
      if (shouldFail)
        return Promise.reject(new Error('network down'))
      pending = Promise.withResolvers<string>()
      return pending.promise
    }))

    await settle()
    expect(data.error.value?.message).toBe('network down')

    // Starting a new fetch clears stale error synchronously before settlement
    shouldFail = false
    id.value = 2
    expect(data.loading.value).toBe(true)
    expect(data.error.value).toBeUndefined()

    pending!.resolve('ok')
    await settle()
    expect(data.value).toBe('ok')

    // Fail again, then set source to undefined -> clears stale error
    shouldFail = true
    id.value = 3
    await settle()
    expect(data.error.value?.message).toBe('network down')

    id.value = undefined
    expect(data.loading.value).toBe(false)
    expect(data.error.value).toBeUndefined()
  })

  test('refetch() re-evaluates source untracked so plain dependency changes are picked up', async () => {
    let externalPage: number | undefined = 1
    const fetched: number[] = []
    const res = root(() => resource(() => externalPage, async (page) => {
      fetched.push(page)
      return `page:${page}`
    }))

    await settle()
    expect(fetched).toEqual([1])
    expect(res.value).toBe('page:1')

    externalPage = 2
    res.refetch()
    await settle()
    expect(fetched).toEqual([1, 2])
    expect(res.value).toBe('page:2')

    externalPage = undefined
    res.refetch()
    expect(res.loading.value).toBe(false)
    expect(fetched).toEqual([1, 2])
  })
})

describe('7. seed.ts registry, single initial parse, and reseed(root?)', () => {
  test('parses document once per initial batch, registers Symbol.for("pru.reseed"), and updates targets on reseed(container)', async () => {
    GlobalRegistrator.register()
    const g = globalThis as Record<PropertyKey, unknown>
    const prevBrowser = g.PRUNELLE_BROWSER
    const reseedKey = Symbol.for('pru.reseed')
    g.PRUNELLE_BROWSER = true

    try {
      const island = document.createElement('pru-island')
      island.setAttribute('s', JSON.stringify([
        ['sig-a', [], 10],
        ['sig-b', [], 'hello'],
        ['st-a', ['nested', 'count'], 3],
      ]))
      document.body.appendChild(island)

      let queryCalls = 0
      const origQsa = document.querySelectorAll.bind(document)
      document.querySelectorAll = ((selector: string) => {
        if (selector === 'pru-island[s]')
          queryCalls++
        return origQsa(selector)
      }) as typeof document.querySelectorAll

      const a = seedSignal(signal(0), 'sig-a')
      const b = seedSignal(signal(''), 'sig-b')
      const st = seedStore(store<{ nested: { count: number }, flag?: boolean }>({ nested: { count: 0 }, flag: true }), 'st-a')

      expect(queryCalls).toBe(1)
      expect([a.value, b.value, snapshot(st)]).toEqual([10, 'hello', { nested: { count: 3 }, flag: true }])
      expect(g[reseedKey]).toBe(reseed)

      // Track updates via effect to prove reseed() runs inside batch()
      const seen: string[] = []
      const stop = effect(() => {
        seen.push(`${a.value}:${b.value}:${st.nested.count}:${'flag' in st}`)
      })
      expect(seen).toEqual(['10:hello:3:true'])

      const container = document.createElement('div')
      const nextIsland = document.createElement('pru-island')
      nextIsland.setAttribute('s', JSON.stringify([
        ['sig-a', [], 42],
        ['sig-b', [], 'world'],
        ['st-a', ['nested', 'count'], 99],
        ['st-a', ['flag'], 0, 1],
      ]))
      container.appendChild(nextIsland)

      const fn = g[reseedKey] as (root?: ParentNode) => void
      fn(container)

      expect([a.value, b.value, snapshot(st)]).toEqual([42, 'world', { nested: { count: 99 } }])
      expect(seen).toEqual(['10:hello:3:true', '42:world:99:false']) // single batched flush!
      stop()
    }
    finally {
      if (prevBrowser === undefined)
        delete g.PRUNELLE_BROWSER
      else
        g.PRUNELLE_BROWSER = prevBrowser
      delete g[reseedKey]
      await GlobalRegistrator.unregister()
    }
  })

  test('tracks applied (element, id) seeds so preserved islands keep client mutations while new islands and lazy modules still seed', async () => {
    GlobalRegistrator.register()
    const g = globalThis as Record<PropertyKey, unknown>
    const prevBrowser = g.PRUNELLE_BROWSER
    const reseedKey = Symbol.for('pru.reseed')
    g.PRUNELLE_BROWSER = true

    try {
      const persisted = document.createElement('pru-island')
      persisted.setAttribute('s', JSON.stringify([
        ['persist-sig', [], 10],
        ['persist-store', ['a'], 1],
        ['persist-store', ['b'], 2],
        ['lazy-sig', [], 77],
      ]))
      document.body.appendChild(persisted)

      const persistSig = seedSignal(signal(0), 'persist-sig')
      const persistStore = seedStore(store({ a: 0, b: 0 }), 'persist-store')
      const dynamicSig = seedSignal(signal('init'), 'dynamic-sig')

      expect(persistSig.value).toBe(10)
      expect(snapshot(persistStore)).toEqual({ a: 1, b: 2 })
      expect(dynamicSig.value).toBe('init')

      // Client mutates state on the preserved island
      persistSig.value = 999
      persistStore.a = 42

      // A new island arrives (e.g. SPA swap keeping [data-persist] or <Region data-pru-append>)
      const appended = document.createElement('pru-island')
      appended.setAttribute('s', JSON.stringify([
        ['dynamic-sig', [], 'from-server'],
      ]))
      document.body.appendChild(appended)

      reseed(document)

      // Preserved island's already-applied seeds did NOT clobber client mutations
      expect(persistSig.value).toBe(999)
      expect(snapshot(persistStore)).toEqual({ a: 42, b: 2 })
      // Newly added island updated its signal
      expect(dynamicSig.value).toBe('from-server')

      // A second reseed(document) also skips the now-applied appended island
      dynamicSig.value = 'client-edit'
      reseed(document)
      expect(dynamicSig.value).toBe('client-edit')

      // An island entry whose module had not registered yet during initial load & reseed still applies when it registers later
      const lazySig = seedSignal(signal(0), 'lazy-sig')
      expect(lazySig.value).toBe(77)
    }
    finally {
      if (prevBrowser === undefined)
        delete g.PRUNELLE_BROWSER
      else
        g.PRUNELLE_BROWSER = prevBrowser
      delete g[reseedKey]
      await GlobalRegistrator.unregister()
    }
  })
})

describe('8. reactivity kernel hardening (#600)', () => {
  const subscribed = (source: object): boolean => (source as { s?: unknown }).s !== undefined

  test('catches a computed error inside an effect try/catch on first run, stays subscribed, and recovers when upstream changes', () => {
    const s = signal(0)
    const c = computed(() => {
      if (s.value === 0)
        throw new Error('zero')
      return s.value * 10
    })
    const seen: string[] = []
    const stop = effect(() => {
      try {
        seen.push(`ok:${c.value}`)
      }
      catch (err) {
        seen.push(`err:${(err as Error).message}`)
      }
    })

    expect(seen).toEqual(['err:zero'])
    expect(subscribed(s)).toBe(true)

    s.value = 2
    expect(seen).toEqual(['err:zero', 'ok:20'])

    stop()
    expect(subscribed(s)).toBe(false)
  })

  test('catches a computed error inside an effect try/catch on re-run and recovers back to the same previous value', () => {
    const s = signal(1)
    const c = computed(() => {
      if (s.value === 0)
        throw new Error('bad')
      return s.value * 10
    })
    const seen: string[] = []
    const stop = effect(() => {
      try {
        seen.push(`ok:${c.value}`)
      }
      catch (err) {
        seen.push(`err:${(err as Error).message}`)
      }
    })

    expect(seen).toEqual(['ok:10'])
    s.value = 0
    expect(seen).toEqual(['ok:10', 'err:bad'])
    // Recovering to the exact same pre-error value (10) must still notify the effect
    s.value = 1
    expect(seen).toEqual(['ok:10', 'err:bad', 'ok:10'])
    stop()
  })

  test('outer computed catches an inner computed error on first run and re-run and recovers cleanly', () => {
    const s = signal(0)
    const inner = computed(() => {
      if (s.value <= 0)
        throw new Error(`neg:${s.value}`)
      return s.value * 2
    })
    const safe = computed(() => {
      try {
        return inner.value
      }
      catch (err) {
        return (err as Error).message
      }
    })
    const seen: (number | string)[] = []
    const stop = effect(() => {
      seen.push(safe.value)
    })

    expect(seen).toEqual(['neg:0'])
    s.value = 3
    expect(seen).toEqual(['neg:0', 6])
    s.value = -1
    expect(seen).toEqual(['neg:0', 6, 'neg:-1'])
    s.value = 3
    expect(seen).toEqual(['neg:0', 6, 'neg:-1', 6])
    stop()
  })

  test('cyclic computed throws immediately without getting stuck in error state and recovers when cycle breaks', () => {
    const cycle = signal(true)
    const self: ReadonlySignal<number> = computed(() => (cycle.value ? self.value + 1 : 42))

    expect(() => self.value).toThrow('prunelle: cyclic computed')
    // A second read still throws cyclic computed rather than caching a broken state
    expect(() => self.value).toThrow('prunelle: cyclic computed')
    // Breaking the cycle recovers cleanly
    cycle.value = false
    expect(self.value).toBe(42)

    // Observed computed turning cyclic on re-run throws immediately and recovers when cycle breaks
    const seen: number[] = []
    const stop = effect(() => {
      seen.push(self.value)
    })
    expect(seen).toEqual([42])
    expect(() => { cycle.value = true }).toThrow('prunelle: cyclic computed')
    cycle.value = false
    expect(self.value).toBe(42)
    stop()
  })

  test('unhandled computed error outside try/catch still propagates on signal write', () => {
    const s = signal(1)
    const c = computed(() => {
      if (s.value === 0)
        throw new Error('uncaught')
      return s.value
    })
    const stop = effect(() => {
      void c.value
    })
    expect(() => { s.value = 0 }).toThrow('uncaught')
    stop()
  })

  test('disposes subscriptions, cleanups, child effects, and parent adoption when effect() throws on initial run', () => {
    const s = signal(0)
    const childSig = signal(0)
    let runs = 0
    let cleaned = 0
    let childRuns = 0

    const disposeRoot = root((dispose) => {
      expect(() => {
        effect(() => {
          runs++
          void s.value
          onCleanup(() => { cleaned++ })
          effect(() => {
            void childSig.value
            childRuns++
          })
          throw new Error('first run boom')
        })
      }).toThrow('first run boom')
      return dispose
    })

    expect(runs).toBe(1)
    expect(cleaned).toBe(1)
    expect(childRuns).toBe(1)
    expect(subscribed(s)).toBe(false)
    expect(subscribed(childSig)).toBe(false)

    // Subsequent signal writes must NOT trigger the failed effect or its child
    s.value = 1
    childSig.value = 1
    expect(runs).toBe(1)
    expect(childRuns).toBe(1)

    // Disposing the parent root must not re-run the already-cleaned-up effect
    disposeRoot()
    expect(cleaned).toBe(1)
  })

  test('does not re-run a throwing initial effect during flush when it wrote to a tracked signal before throwing', () => {
    const s = signal(0)
    let runs = 0
    const errSpy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => {
        effect(() => {
          runs++
          const v = s.value
          if (v === 0)
            s.value = 1
          throw new Error('init throw after write')
        })
      }).toThrow('init throw after write')
      expect(runs).toBe(1)
      expect(subscribed(s)).toBe(false)
      expect(errSpy).not.toHaveBeenCalled()
    }
    finally {
      errSpy.mockRestore()
    }
  })

  test('cleanup functions run with currentSub and currentOwner cleared so reads and onCleanup do not leak into outer effects', () => {
    const trigger = signal(0)
    const secret = signal(0)
    let outerRuns = 0
    let leakedCleanupRuns = 0
    let leakedEffectRuns = 0
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})

    try {
      const innerDispose = root((dispose) => {
        onCleanup(() => {
          // Reading a signal inside cleanup must NOT subscribe the currently running outer effect
          void secret.value
          // Registering onCleanup inside cleanup must NOT attach to the currently running outer effect
          onCleanup(() => { leakedCleanupRuns++ })
          // Creating an effect inside cleanup must NOT be adopted by the outer effect
          const stopLeaked = effect(() => { leakedEffectRuns++ })
          stopLeaked()
        })
        return dispose
      })

      const stopOuter = effect(() => {
        outerRuns++
        if (trigger.value === 1)
          innerDispose()
      })

      expect(outerRuns).toBe(1)
      trigger.value = 1
      expect(outerRuns).toBe(2)
      expect(leakedEffectRuns).toBe(1)
      expect(subscribed(secret)).toBe(false)

      // Mutating secret must NOT re-run outer effect
      secret.value = 99
      expect(outerRuns).toBe(2)

      // Disposing outer effect must NOT run leakedCleanup
      stopOuter()
      expect(leakedCleanupRuns).toBe(0)
    }
    finally {
      warnSpy.mockRestore()
    }
  })

  test('onEffectError handler runs with currentSub and currentOwner cleared', () => {
    const innerTrigger = signal(0)
    const secret = signal(0)
    let compRuns = 0
    let caughtCount = 0
    let leakedCleanupRuns = 0
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})

    const stopInner = effect(() => {
      if (innerTrigger.value > 0)
        throw new Error('inner fail')
    })

    onEffectError(() => {
      caughtCount++
      void secret.value
      onCleanup(() => { leakedCleanupRuns++ })
      return true
    })

    try {
      // Trigger flush synchronously while an owner is active (like a component render / onMount)
      const owner = createOwner(undefined)
      runWithOwner(owner, () => {
        innerTrigger.value = 1
      })
      expect(caughtCount).toBe(1)
      disposeOwner(owner)
      expect(leakedCleanupRuns).toBe(0)

      // Trigger flush synchronously while a computed is tracking (currentSub is active)
      const c = computed(() => {
        compRuns++
        if (compRuns === 1)
          innerTrigger.value = 2
        return compRuns
      })
      const stopComp = effect(() => { void c.value })
      expect(caughtCount).toBe(2)
      expect(subscribed(secret)).toBe(false)
      secret.value = 42
      expect(compRuns).toBe(1)
      stopComp()
    }
    finally {
      onEffectError(() => false)
      stopInner()
      warnSpy.mockRestore()
    }
  })

  test('reconcile deletes own keys colliding with Object.prototype and skips non-writable or getter-only properties', () => {
    const protoTarget = store<Record<string, unknown>>({ toString: 'custom', constructor: 123, keep: 1 })
    reconcile(protoTarget, { keep: 1 })
    expect(Object.hasOwn(snapshot(protoTarget), 'toString')).toBe(false)
    expect(Object.hasOwn(snapshot(protoTarget), 'constructor')).toBe(false)
    expect(snapshot(protoTarget)).toEqual({ keep: 1 })

    const raw: Record<string, unknown> = { mutable: 1 }
    Object.defineProperty(raw, 'fixed', { value: 'stay', writable: false, enumerable: true, configurable: true })
    Object.defineProperty(raw, 'computedProp', { get: () => 'ro', enumerable: true, configurable: true })
    const s = store(raw)
    expect(() => reconcile(s, { mutable: 2, fixed: 'change', computedProp: 'change' })).not.toThrow()
    expect(s.mutable).toBe(2)
    expect(s.fixed).toBe('stay')
    expect(s.computedProp).toBe('ro')
  })

  test('recordWrites undo on a store array handles symbol and empty-string keys without TypeError or splicing element 0', () => {
    const sym = Symbol('tag')
    const arr = store<unknown[]>([]) as unknown[] & Record<PropertyKey, unknown>
    const undos: (() => void)[] = []

    recordWrites(() => {
      arr[sym] = 'meta'
      arr[''] = 'blank'
    }, undos)

    expect(arr[sym]).toBe('meta')
    expect(arr['']).toBe('blank')

    // Push a real item after the recorded writes to confirm empty-string undo does NOT splice index 0
    arr.push('real')

    expect(() => {
      for (let i = undos.length - 1; i >= 0; i--)
        undos[i]!()
    }).not.toThrow()

    expect(Object.hasOwn(snapshot(arr), sym)).toBe(false)
    expect(Object.hasOwn(snapshot(arr), '')).toBe(false)
    expect([...arr]).toEqual(['real'])
  })

  test('recordWrites undo of a store delete does not clobber a newer confirmed write to the same key', () => {
    const s = store<{ a?: string }>({ a: 'initial' })
    const undos: (() => void)[] = []

    recordWrites(() => {
      delete s.a
    }, undos)
    expect('a' in s).toBe(false)

    // Confirmed write re-creates the key before optimistic rollback runs
    s.a = 'confirmed'
    for (let i = undos.length - 1; i >= 0; i--)
      undos[i]!()
    expect(s.a).toBe('confirmed')

    // When no newer write occurred, delete rollback still restores the deleted value
    const undos2: (() => void)[] = []
    recordWrites(() => {
      delete s.a
    }, undos2)
    expect('a' in s).toBe(false)
    for (let i = undos2.length - 1; i >= 0; i--)
      undos2[i]!()
    expect(s.a).toBe('confirmed')
  })

  test('store() warns once per type in dev when passed a Map, Set, or Date, naming signal()', () => {
    const warnings: string[] = []
    const warnSpy = spyOn(console, 'warn').mockImplementation((msg: string) => { warnings.push(msg) })
    try {
      const m = new Map([['a', 1]])
      const set = new Set([1])
      const d = new Date(0)

      expect(store(m)).toBe(m)
      expect(store(new Map())).toBeInstanceOf(Map)
      expect(store(set)).toBe(set)
      expect(store(new Set())).toBeInstanceOf(Set)
      expect(store(d)).toBe(d)
      expect(store(new Date(1))).toBeInstanceOf(Date)

      expect(warnings).toHaveLength(3)
      expect(warnings[0]).toContain('Map')
      expect(warnings[0]).toContain('signal()')
      expect(warnings[1]).toContain('Set')
      expect(warnings[1]).toContain('signal()')
      expect(warnings[2]).toContain('Date')
      expect(warnings[2]).toContain('signal()')
    }
    finally {
      warnSpy.mockRestore()
    }
  })

  test('resource resets loading to false when source() throws on a re-run after an aborted fetch, and refetch() is a no-op after disposal', () => {
    const id = signal(1)
    let fetchCalls = 0
    let aborted = false
    const pending: PromiseWithResolvers<string>[] = []

    let res!: ReturnType<typeof resource<string>>
    const dispose = root((stop) => {
      res = resource(() => {
        if (id.value < 0)
          throw new Error('bad id')
        return id.value
      }, (_val, { signal: abort }) => {
        fetchCalls++
        abort.addEventListener('abort', () => { aborted = true })
        const d = Promise.withResolvers<string>()
        pending.push(d)
        return d.promise
      })
      return stop
    })

    expect(res.loading.value).toBe(true)
    expect(fetchCalls).toBe(1)

    // Source throws on re-run while fetch #1 is still pending -> fetch #1 aborts and loading resets to false
    expect(() => { id.value = -1 }).toThrow('bad id')
    expect(aborted).toBe(true)
    expect(res.loading.value).toBe(false)

    // Recovering source starts fetch #2, then disposing the owning root makes refetch() a no-op
    id.value = 2
    expect(res.loading.value).toBe(true)
    expect(fetchCalls).toBe(2)

    dispose()
    res.refetch()
    expect(fetchCalls).toBe(2)
  })

  test('selector does not leak SelectorKeys after owner disposal and normalizes -0 and +0 consistently', () => {
    const selected = signal<unknown>(0)
    let sel!: ReturnType<typeof selector<unknown>>
    const dispose = root((stop) => {
      sel = selector(() => selected.value)
      return stop
    })

    // -0 and +0 must agree with Map (SameValueZero) without mismatch or double notification
    const zeroSeen: boolean[] = []
    const negZeroSeen: boolean[] = []
    const stopZero = effect(() => { zeroSeen.push(sel.is(0)) })
    const stopNegZero = effect(() => { negZeroSeen.push(sel.is(-0)) })

    expect(zeroSeen).toEqual([true])
    expect(negZeroSeen).toEqual([true])

    selected.value = -0
    expect(zeroSeen).toEqual([true])
    expect(negZeroSeen).toEqual([true])

    selected.value = 1
    expect(zeroSeen).toEqual([true, false])
    expect(negZeroSeen).toEqual([true, false])

    selected.value = -0
    expect(zeroSeen).toEqual([true, false, true])
    expect(negZeroSeen).toEqual([true, false, true])

    stopZero()
    stopNegZero()

    // After owning root is disposed, calling is(key) inside an active effect must NOT retain keys in subs
    dispose()
    const refs: WeakRef<object>[] = []
    const outerStop = effect(() => {
      for (let i = 0; i < 50; i++) {
        const key = { id: i }
        refs.push(new WeakRef(key))
        void sel.is(key)
      }
    })
    Bun.gc(true)
    expect(refs.some(r => r.deref() === undefined)).toBe(true)
    outerStop()
  })

  test('persisted removes the storage key when set to undefined instead of storing literal "undefined"', async () => {
    GlobalRegistrator.register()
    try {
      let draft!: ReturnType<typeof persisted.local<string | undefined>>
      const dispose = root((stop) => {
        draft = persisted.local<string | undefined>('draft-key', 'init')
        return stop
      })
      // Flush onMount microtask
      await Promise.resolve()

      draft.value = 'saved'
      expect(localStorage.getItem('draft-key')).toBe('"saved"')

      draft.value = undefined
      expect(localStorage.getItem('draft-key')).toBeNull()

      dispose()
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})
