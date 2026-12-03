// Standalone reactivity microbenchmark suite (mitata).
// Usage: bun bench-app/reactivity-bench.ts

import { bench, do_not_optimize, group, run } from 'mitata'
import type { ReadonlySignal } from '../packages/prunelle/src/index'
import { batch, computed, effect, reconcile, root, signal, store } from '../packages/prunelle/src/index'

// 1. Deep computed chain (1,000 nodes)
const chainSrc = signal(0)
let chainLeaf: ReadonlySignal<number> = chainSrc
let chainSink = 0
const disposeChain = root((stop) => {
  for (let i = 0; i < 1000; i++) {
    const prev = chainLeaf
    chainLeaf = computed(() => prev.value + 1)
  }
  effect(() => {
    chainSink = chainLeaf.value
  })
  return stop
})

// 2. Diamond graph (width 16 x depth 8)
const diamondSrc = signal(0)
let diamondSink = 0
const disposeDiamond = root((stop) => {
  let layer: ReadonlySignal<number>[] = [diamondSrc]
  for (let d = 0; d < 8; d++) {
    const prev = layer
    layer = Array.from({ length: 16 }, (_, i) => {
      const a = prev[i % prev.length]!
      const b = prev[(i + 1) % prev.length]!
      return computed(() => a.value + b.value)
    })
  }
  const top = computed(() => {
    let sum = 0
    for (const c of layer)
      sum += c.value
    return sum
  })
  effect(() => {
    diamondSink = top.value
  })
  return stop
})

// 3. Wide fanout (1 signal -> 1,000 effects)
const fanoutSrc = signal(0)
let fanoutSink = 0
const disposeFanout = root((stop) => {
  for (let i = 0; i < 1000; i++) {
    effect(() => {
      fanoutSink = fanoutSrc.value + i
    })
  }
  return stop
})

// 4. Dynamic dependency reordering (alternating read order of 16 signals)
const flip = signal(false)
const dynSignals = Array.from({ length: 16 }, (_, i) => signal(i))
let dynSink = 0
const disposeDyn = root((stop) => {
  const sum = computed(() => {
    let acc = 0
    if (flip.value) {
      for (let i = dynSignals.length - 1; i >= 0; i--)
        acc += dynSignals[i]!.value
    }
    else {
      for (let i = 0; i < dynSignals.length; i++)
        acc += dynSignals[i]!.value
    }
    return acc
  })
  effect(() => {
    dynSink = sum.value
  })
  return stop
})

// 5. Store + reconcile (100 rows, 10% mutated per tick)
interface Row { id: number, label: string, count: number }
const makeRows = (tick: number): { rows: Row[] } => ({
  rows: Array.from({ length: 100 }, (_, i) => ({
    id: i,
    label: i % 10 === 0 ? `row-${i}-${tick}` : `row-${i}`,
    count: i % 10 === 0 ? tick : i,
  })),
})
const table = store(makeRows(0))
let tableSink = 0
const disposeTable = root((stop) => {
  for (let i = 0; i < 100; i++) {
    effect(() => {
      tableSink = table.rows[i]!.count + table.rows[i]!.label.length
    })
  }
  return stop
})

let n = 0

group('reactivity kernel', () => {
  bench('deep chain (1k computeds)', () => {
    chainSrc.value = ++n
    do_not_optimize(chainSink)
  })

  bench('diamond (16x8)', () => {
    diamondSrc.value = ++n
    do_not_optimize(diamondSink)
  })

  bench('wide fanout (1k effects)', () => {
    fanoutSrc.value = ++n
    do_not_optimize(fanoutSink)
  })

  bench('dynamic dep reordering (16 signals)', () => {
    batch(() => {
      flip.value = !flip.value
      dynSignals[n & 15]!.value = ++n
    })
    do_not_optimize(dynSink)
  })

  bench('store + reconcile (100 rows, 10% dirty)', () => {
    reconcile(table, makeRows(++n))
    do_not_optimize(tableSink)
  })
})

await run()

disposeChain()
disposeDiamond()
disposeFanout()
disposeDyn()
disposeTable()
