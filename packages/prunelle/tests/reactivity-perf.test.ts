// Edge-case tests for reactive kernel, domEffect, runInOwner, dep reordering, selector, and store optimizations.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'bun:test'
import {
  batch,
  computed,
  createOwner,
  disposeOwner,
  domEffect,
  effect,
  getOwner,
  onCleanup,
  recordWrites,
  root,
  runInOwner,
  runWithOwner,
  signal,
  untrack,
} from '../src/reactivity/index'
import { selector } from '../src/reactivity/selector'
import { _storeDepsSize, _storeVerCached, reconcile, snapshot, store } from '../src/reactivity/store'

describe('domEffect() void internal effect', () => {
  it('runs a static domEffect once without retaining subscriptions or leaking', () => {
    let runs = 0
    const dispose = root((stop) => {
      domEffect(() => {
        runs++
      })
      return stop
    })
    expect(runs).toBe(1)
    dispose()
    expect(runs).toBe(1)
  })

  it('leaves its owner\'s list when its first run reads no signal, registers no cleanup and owns nothing', () => {
    const count = signal(0)
    const owner = createOwner(undefined)
    runWithOwner(owner, () => domEffect(() => {}))
    expect(owner.fs).toBeUndefined()

    runWithOwner(owner, () => domEffect(() => void count.value))
    expect(owner.fs).not.toBeUndefined()

    const withCleanup = createOwner(undefined)
    let cleaned = 0
    runWithOwner(withCleanup, () => domEffect(() => onCleanup(() => cleaned++)))
    disposeOwner(withCleanup)
    expect(cleaned).toBe(1)

    const withChild = createOwner(undefined)
    let childRuns = 0
    runWithOwner(withChild, () => domEffect(() => domEffect(() => void (childRuns++, count.value))))
    count.value = 1
    expect(childRuns).toBe(2)
    disposeOwner(withChild)
    count.value = 2
    expect(childRuns).toBe(2)
    disposeOwner(owner)
  })

  it('tracks reactive reads in domEffect and disposes with its owner', () => {
    const count = signal(1)
    const seen: number[] = []
    const dispose = root((stop) => {
      domEffect(() => {
        seen.push(count.value)
      })
      return stop
    })
    expect(seen).toEqual([1])
    count.value = 2
    count.value = 3
    expect(seen).toEqual([1, 2, 3])
    dispose()
    count.value = 4
    expect(seen).toEqual([1, 2, 3])
  })

  it('handles nested domEffect calls and disposes children on re-run', () => {
    const outer = signal(0)
    const inner = signal(10)
    let innerCleanups = 0
    const log: string[] = []

    const dispose = root((stop) => {
      domEffect(() => {
        const o = outer.value
        domEffect(() => {
          log.push(`${o}:${inner.value}`)
          onCleanup(() => innerCleanups++)
        })
      })
      return stop
    })

    expect(log).toEqual(['0:10'])
    inner.value = 11
    expect(log).toEqual(['0:10', '0:11'])
    expect(innerCleanups).toBe(1)

    outer.value = 1
    expect(log).toEqual(['0:10', '0:11', '1:11'])
    expect(innerCleanups).toBe(2)

    dispose()
    expect(innerCleanups).toBe(3)
    inner.value = 12
    expect(log).toEqual(['0:10', '0:11', '1:11'])
  })

  it('runs onCleanup registered in a signal-less domEffect on owner disposal', () => {
    let cleaned = 0
    const dispose = root((stop) => {
      domEffect(() => {
        onCleanup(() => cleaned++)
      })
      return stop
    })
    expect(cleaned).toBe(0)
    dispose()
    expect(cleaned).toBe(1)
  })

  it('provides a distinct owner when getOwner() is called inside domEffect()', () => {
    let saved1: ReturnType<typeof getOwner>
    let saved2: ReturnType<typeof getOwner>
    let laterCleanup = 0

    const dispose = root((stop) => {
      domEffect(() => {
        saved1 = getOwner()
      })
      domEffect(() => {
        saved2 = getOwner()
      })
      return stop
    })

    expect(saved1).toBeDefined()
    expect(saved2).toBeDefined()
    expect(saved1).not.toBe(saved2)

    runWithOwner(saved1, () => {
      onCleanup(() => laterCleanup++)
    })
    expect(laterCleanup).toBe(0)
    dispose()
    expect(laterCleanup).toBe(1)
  })

  it('keeps tracking signals read after untrack(() => getOwner()) inside domEffect()', () => {
    const a = signal(1)
    const b = signal(10)
    const log: number[] = []
    let captured: ReturnType<typeof getOwner>

    const dispose = root((stop) => {
      domEffect(() => {
        const av = a.value
        captured = untrack(() => getOwner())
        log.push(av + b.value)
      })
      return stop
    })

    expect(captured).toBeDefined()
    expect(log).toEqual([11])
    b.value = 20
    expect(log).toEqual([11, 21])
    a.value = 2
    expect(log).toEqual([11, 21, 22])
    dispose()
    b.value = 30
    expect(log).toEqual([11, 21, 22])
  })

  it('handles direct (DIRTY) and computed (CHECK) self-re-entrancy during initial domEffect run', () => {
    const direct = signal(0)
    const directSeen: number[] = []
    const src = signal(0)
    const doubled = computed(() => src.value * 2)
    const compSeen: number[] = []

    const dispose = root((stop) => {
      domEffect(() => {
        const v = direct.value
        directSeen.push(v)
        if (v === 0)
          direct.value = 1
      })
      domEffect(() => {
        const v = doubled.value
        compSeen.push(v)
        if (v === 0)
          src.value = 2
      })
      return stop
    })

    expect(directSeen).toEqual([0, 1])
    expect(compSeen).toEqual([0, 4])
    direct.value = 5
    src.value = 3
    expect(directSeen).toEqual([0, 1, 5])
    expect(compSeen).toEqual([0, 4, 6])
    dispose()
  })

  it('disposes partial links and children cleanly when fn throws on initial run', () => {
    const s = signal(0)
    let partialCleanup = 0
    let childRuns = 0

    expect(() => {
      root(() => {
        domEffect(() => {
          void s.value
          onCleanup(() => partialCleanup++)
          domEffect(() => {
            childRuns++
            void s.value
          })
          throw new Error('init fail')
        })
      })
    }).toThrow('init fail')

    expect(partialCleanup).toBe(1)
    expect(childRuns).toBe(1)

    // Subsequent domEffects work cleanly and old links must be detached.
    let afterRuns = 0
    const dispose = root((stop) => {
      domEffect(() => {
        void s.value
        afterRuns++
      })
      return stop
    })
    expect(afterRuns).toBe(1)
    s.value = 1
    expect(childRuns).toBe(1)
    expect(afterRuns).toBe(2)
    dispose()
  })

  it('skips running when parent owner is already disposed, and cleans up if fn disposes parent mid-run', () => {
    const owner = createOwner(undefined)
    disposeOwner(owner)
    let ran = 0
    runWithOwner(owner, () => {
      domEffect(() => {
        ran++
      })
    })
    expect(ran).toBe(0)

    const s = signal(0)
    let midRuns = 0
    let midCleanup = 0
    const liveOwner = createOwner(undefined)
    runWithOwner(liveOwner, () => {
      domEffect(() => {
        midRuns++
        void s.value
        onCleanup(() => midCleanup++)
        disposeOwner(liveOwner)
      })
    })
    expect(midRuns).toBe(1)
    expect(midCleanup).toBe(1)
    s.value = 1
    expect(midRuns).toBe(1)
  })
})

describe('runInOwner()', () => {
  it('passes both arguments, attaches to owner without tracking, and restores scope on throw', () => {
    const owner = createOwner(undefined)
    const s = signal(1)
    let effectRuns = 0
    let cleaned = 0

    const disposeOuter = root((stop) => {
      effect(() => {
        effectRuns++
        const result = runInOwner(owner, (a: number, b: string) => {
          onCleanup(() => cleaned++)
          return `${b}:${a + s.value}`
        }, 5, 'sum')
        expect(result).toBe('sum:6')
      })
      return stop
    })

    // Reading s inside runInOwner must NOT have subscribed the outer effect.
    expect(effectRuns).toBe(1)
    s.value = 2
    expect(effectRuns).toBe(1)

    expect(() => runInOwner(owner, () => {
      throw new Error('owner boom')
    }, 0, 0)).toThrow('owner boom')

    expect(cleaned).toBe(0)
    disposeOwner(owner)
    expect(cleaned).toBe(1)
    disposeOuter()
  })
})

describe('graph dependency reordering and flush parent-first fallback', () => {
  it('reorders >32 signals, unobserved computeds, and multi-subscriber deps without duplicate or stale links', () => {
    const flip = signal(false)
    const sigs = Array.from({ length: 40 }, (_, i) => signal(i))
    const seen: number[] = []
    let sideRuns = 0

    const dispose = root((stop) => {
      // Extra subscribers so sigs[i] has 3+ subscribers across reorderings.
      effect(() => { sideRuns++; void sigs[0]!.value; void sigs[39]!.value })
      effect(() => { void sigs[0]!.value; void sigs[39]!.value })

      const sum = computed(() => {
        let acc = 0
        if (flip.value) {
          for (let i = sigs.length - 1; i >= 0; i--)
            acc += sigs[i]!.value
        }
        else {
          for (let i = 0; i < sigs.length; i++)
            acc += sigs[i]!.value
        }
        return acc
      })
      effect(() => {
        seen.push(sum.value)
      })
      return stop
    })

    const baseSum = (39 * 40) / 2
    expect(seen).toEqual([baseSum])
    expect(sideRuns).toBe(1)

    batch(() => {
      flip.value = true
      sigs[20]!.value = 120
    })
    expect(seen).toEqual([baseSum, baseSum + 100])

    batch(() => {
      flip.value = false
      sigs[39]!.value = 139
    })
    expect(seen).toEqual([baseSum, baseSum + 100, baseSum + 200])
    expect(sideRuns).toBe(2)

    // Unobserved computed reordering across reverse dep order.
    const uFlip = signal(false)
    const uA = signal(1)
    const uB = signal(2)
    const uC = signal(3)
    const uComp = computed(() => uFlip.value ? uC.value + uB.value + uA.value : uA.value + uB.value + uC.value)
    expect(uComp.value).toBe(6)
    uFlip.value = true
    uC.value = 10
    expect(uComp.value).toBe(13)
    uFlip.value = false
    uA.value = 5
    expect(uComp.value).toBe(17)

    dispose()
  })

  it('falls back to runParentFirst mid-round when a leaf effect queues an ancestor for the next round', () => {
    const a = signal(0)
    const b = signal(0)
    const c = signal(0)
    const order: string[] = []

    const dispose = root((stop) => {
      effect(() => {
        if (a.value > 0) {
          order.push('writer')
          b.value = a.value
        }
      })
      effect(() => {
        const bv = b.value
        order.push(`parent:${bv}`)
        effect(() => {
          order.push(`child:${bv}:${c.value}`)
        })
      })
      return stop
    })

    order.length = 0
    // Queue writer (leaf) and child (leaf) in the same round without parent; writer queues parent mid-round.
    batch(() => {
      a.value = 1
      c.value = 1
    })

    // Parent must run before stale child, disposing the old child and creating the new one once.
    expect(order).toEqual(['writer', 'parent:1', 'child:1:1'])
    dispose()
  })
})

describe('selector() and store() optimizations', () => {
  it('selector evicts row subscriptions on dispose and works with static sources', () => {
    const selected = signal(1)
    const runs = [0, 0, 0]
    let disposeRow1: (() => void) | undefined

    const dispose = root((stop) => {
      const sel = selector(() => selected.value)
      const staticSel = selector(() => 'fixed')
      expect(staticSel.is('fixed')).toBe(true)
      expect(staticSel.is('other')).toBe(false)

      effect(() => { runs[0]!++; void sel.is(0) })
      disposeRow1 = effect(() => { runs[1]!++; void sel.is(1) })
      effect(() => { runs[2]!++; void sel.is(2) })
      return stop
    })

    expect(runs).toEqual([1, 1, 1])
    disposeRow1!()
    selected.value = 2
    expect(runs).toEqual([1, 1, 2])
    selected.value = 1
    expect(runs).toEqual([1, 1, 3])
    dispose()
  })

  it('store tracks verCount eviction, raw-target reconcile with recordWrites rollback, and array methods', () => {
    const state = store({
      rows: [{ id: 1, label: 'a' }, { id: 2, label: 'b' }],
      nested: { x: 1, y: 2 },
      extra: 'drop',
    })

    // Create an unobserved computed so verCache + verCount increment, then observe & dispose to evict.
    const unobs = computed(() => state.nested.x)
    expect(unobs.value).toBe(1)
    expect(_storeVerCached(state.nested)).toBe(true)
    const stopObs = root((stop) => {
      effect(() => { void unobs.value })
      return stop
    })
    stopObs()
    expect(_storeVerCached(state.nested)).toBe(false)

    // Single-key plain object update still notifies after verCount returns to 0.
    let xSeen = 0
    let row0Seen = ''
    let row1Seen = ''
    let lenSeen = 0
    const dispose = root((stop) => {
      effect(() => { xSeen = state.nested.x })
      effect(() => { row0Seen = state.rows[0]?.label ?? '' })
      effect(() => { row1Seen = state.rows[1]?.label ?? '' })
      effect(() => { lenSeen = state.rows.length })
      return stop
    })

    state.nested.x = 5
    expect(xSeen).toBe(5)
    expect(_storeDepsSize(state.nested)).toBe(1)

    // Reconcile mutates, deletes, truncates, and supports circular refs cleanly across calls.
    const nextCirc: Record<string, unknown> = {
      rows: [{ id: 1, label: 'a2' }],
      nested: { x: 7, y: 2 },
    }
    nextCirc.self = nextCirc
    reconcile(state as Record<string, unknown>, nextCirc)
    expect(xSeen).toBe(7)
    expect(row0Seen).toBe('a2')
    expect(row1Seen).toBe('')
    expect(lenSeen).toBe(1)
    expect('extra' in state).toBe(false)

    // Array search methods work for both proxied and raw items.
    const rawRow0 = snapshot(state.rows[0]!)
    expect(state.rows.includes(state.rows[0]!)).toBe(true)
    expect(state.rows.indexOf(state.rows[0]!)).toBe(0)
    expect(state.rows.includes(rawRow0)).toBe(false)

    // recordWrites rollback works when reconcile mutates a nested object that was never proxied before.
    const fresh = store({ inner: { count: 1 } })
    const undos: (() => void)[] = []
    recordWrites(() => {
      reconcile(fresh, { inner: { count: 99 } })
    }, undos)
    expect(fresh.inner.count).toBe(99)
    batch(() => {
      for (const undo of undos.reverse())
        undo()
    })
    expect(fresh.inner.count).toBe(1)

    dispose()
  })
})

describe('kernel tree-shaking', () => {
  // The client bundle of an entry importing `names` from the kernel, identifiers kept.
  async function bundle(names: string): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'pru-shake-'))
    try {
      const entry = join(dir, 'entry.ts')
      writeFileSync(entry, `import { ${names} } from '${resolve(import.meta.dir, '../src/reactivity/index.ts')}'\nconsole.log(${names})\n`)
      const built = await Bun.build({
        entrypoints: [entry],
        target: 'browser',
        minify: { whitespace: true, syntax: true },
        define: { 'process.env.NODE_ENV': '"production"', 'PRUNELLE_BROWSER': 'true' },
      })
      expect(built.success).toBe(true)
      return await built.outputs[0]!.text()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('leaves the computed dependency walk out of a page that never creates a computed', async () => {
    expect(await bundle('signal, effect')).not.toContain('function shouldRun(')
    expect(await bundle('signal, effect, computed')).toContain('function shouldRun(')
  })
})
