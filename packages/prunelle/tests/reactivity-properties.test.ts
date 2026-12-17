// Property tests for the reactivity kernel: each property states an invariant a past fix restored, checked over random programs (#453).
import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import type { ReadonlySignal, Signal } from '../src/index'
import { batch, computed, effect, onCleanup, root, signal, snapshot, store, untrack } from '../src/index'
import type { Owner } from '../src/reactivity/index'
import { createOwner, disposeOwner, runWithOwner } from '../src/reactivity/index'
import { _storeDepsSize } from '../src/reactivity/store'

interface Link { ns?: Link }

// A source's subscriber list, read to see whether anything still holds on to it.
const subscribed = (source: object): boolean => (source as { s?: Link }).s !== undefined

function subscribers(source: object): number {
  let count = 0
  for (let l = (source as { s?: Link }).s; l; l = l.ns)
    count++
  return count
}

// The errors a throw carries, AggregateErrors opened all the way down.
function leaves(err: unknown): string[] {
  if (err instanceof AggregateError)
    return err.errors.flatMap(leaves)
  return [(err as Error).message]
}

function thrown(fn: () => void): unknown {
  try {
    fn()
  }
  catch (err) {
    return err
  }
  return undefined
}

describe('store arrays behave like plain arrays (b101799, 78224db, fd49a28, 434708d, b5271a1)', () => {
  interface Item { id: number }
  const pool: Item[] = [0, 1, 2, 3, 4].map(id => ({ id }))
  const item = fc.nat(pool.length - 1).map(i => pool[i]!)
  const items = fc.array(item, { maxLength: 3 })
  const index = fc.integer({ min: -7, max: 7 })

  type Op =
    | { t: 'push' | 'unshift', v: Item[] }
    | { t: 'pop' | 'shift' | 'sort' | 'reverse' }
    | { t: 'splice', i: number, d: number, v: Item[] }
    | { t: 'fill', v: Item, a: number, b: number }
    | { t: 'copyWithin', to: number, a: number, b: number }
    | { t: 'set', i: number, v: Item }
    | { t: 'truncate', n: number }

  const op: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ t: fc.constantFrom('push' as const, 'unshift' as const), v: items }),
    fc.record({ t: fc.constantFrom('pop' as const, 'shift' as const, 'sort' as const, 'reverse' as const) }),
    fc.record({ t: fc.constant('splice' as const), i: index, d: fc.nat(3), v: items }),
    fc.record({ t: fc.constant('fill' as const), v: item, a: index, b: index }),
    fc.record({ t: fc.constant('copyWithin' as const), to: index, a: index, b: index }),
    fc.record({ t: fc.constant('set' as const), i: fc.nat(8), v: item }),
    fc.record({ t: fc.constant('truncate' as const), n: fc.nat(8) }),
  )

  // The same op on the store and on a plain array; indexes past the end are clamped so neither grows holes.
  function apply(arr: Item[], o: Op): void {
    const byId = (a: Item, b: Item): number => a.id - b.id
    switch (o.t) {
      case 'push': arr.push(...o.v); break
      case 'unshift': arr.unshift(...o.v); break
      case 'pop': arr.pop(); break
      case 'shift': arr.shift(); break
      case 'sort': arr.sort(byId); break
      case 'reverse': arr.reverse(); break
      case 'splice': arr.splice(o.i, o.d, ...o.v); break
      case 'fill': arr.fill(o.v, o.a, o.b); break
      case 'copyWithin': arr.copyWithin(o.to, o.a, o.b); break
      case 'set': arr[Math.min(o.i, arr.length)] = o.v; break
      case 'truncate': arr.length = Math.min(o.n, arr.length); break
    }
  }

  test('after any sequence of writes, the store, its readers and its searches match a plain array', () => {
    fc.assert(fc.property(items, fc.array(op, { maxLength: 12 }), (initial, ops) => {
      const model = [...initial]
      const s = store([...initial])
      const lists: string[] = []
      const lengths: number[] = []
      const loops: string[] = []
      root((dispose) => {
        effect(() => { lists.push(s.map(o => o.id).join(',')) })
        effect(() => { lengths.push(s.length) })
        // A list loop reads the length tracked and the entries untracked, so any entry write must reach it through the length.
        effect(() => {
          const n = s.length
          loops.push(untrack(() => s.slice(0, n).map(o => o.id).join(',')))
        })
        for (const o of ops) {
          const before = lists.length
          apply(s, o)
          apply(model, o)
          expect(lists.length - before).toBeLessThanOrEqual(1)
          expect(lists.at(-1)).toBe(model.map(o => o.id).join(','))
          expect(lengths.at(-1)).toBe(model.length)
          expect(loops.at(-1)).toBe(model.map(o => o.id).join(','))
          expect(snapshot(s)).toEqual(model)
          // The readers hold one dependency per entry plus length, the key list, map and constructor: truncated entries are let go.
          expect(_storeDepsSize(s)).toBeLessThanOrEqual(model.length + 4)
          for (const p of pool) {
            for (const from of [undefined, -2, 1]) {
              expect(s.indexOf(p, from)).toBe(model.indexOf(p, from))
              expect(s.lastIndexOf(p, from ?? model.length)).toBe(model.lastIndexOf(p, from ?? model.length))
              expect(s.includes(p, from)).toBe(model.includes(p, from))
            }
          }
          for (let i = 0; i < s.length; i++)
            expect(s.indexOf(s[i]!)).toBe(model.indexOf(model[i]!))
        }
        dispose()
      })
    }), { numRuns: 300 })
  })

  test('an effect calling a mutator does not subscribe to what it writes', () => {
    const method = op.filter(o => o.t !== 'set' && o.t !== 'truncate')
    fc.assert(fc.property(items, method, fc.array(op, { minLength: 1, maxLength: 6 }), (initial, inside, outside) => {
      const s = store([...initial])
      let runs = 0
      root((dispose) => {
        effect(() => {
          runs++
          apply(s, inside)
        })
        for (const o of outside)
          apply(s, o)
        dispose()
      })
      expect(runs).toBe(1)
    }))
  })

  test('snapshot gives back any JSON value, an own __proto__ key included', () => {
    const key = fc.oneof(fc.string(), fc.constantFrom('__proto__', 'constructor', 'length'))
    const json = fc.letrec(tie => ({
      value: fc.oneof({ depthSize: 'small' }, fc.integer(), fc.string(), fc.boolean(), fc.constant(null), tie('array'), tie('object')),
      array: fc.array(tie('value'), { maxLength: 4 }),
      object: fc.dictionary(key, tie('value'), { maxKeys: 4 }),
    })).object
    fc.assert(fc.property(json, (value) => {
      const text = JSON.stringify(value)
      const copy = snapshot(store(JSON.parse(text) as object))
      expect(JSON.stringify(copy)).toBe(text)
      expect(Object.getPrototypeOf(copy)).toBe(Object.prototype)
    }))
  })
})

describe('the signal graph is glitch-free (b5271a1, b02571e, 6ef2a79, 434708d)', () => {
  // Node i reads only nodes before it: a sum, or a branch reading b or c depending on a, so its sources change as it runs.

  const graph = fc.record({
    values: fc.array(fc.nat(3), { minLength: 1, maxLength: 4 }),
    defs: fc.array(fc.record({ kind: fc.constantFrom('sum' as const, 'cond' as const), deps: fc.array(fc.nat(20), { minLength: 3, maxLength: 3 }) }), { maxLength: 6 }),
  })
  type Op =
    | { t: 'write', i: number, v: number }
    | { t: 'batch', ws: { i: number, v: number }[] }
    | { t: 'read' | 'peek' | 'watch' | 'stop', i: number }
  const write = fc.record({ i: fc.nat(20), v: fc.nat(3) })
  const op: fc.Arbitrary<Op> = fc.oneof(
    write.map(w => ({ t: 'write' as const, ...w })),
    fc.record({ t: fc.constant('batch' as const), ws: fc.array(write, { minLength: 1, maxLength: 3 }) }),
    fc.record({ t: fc.constantFrom('read' as const, 'peek' as const, 'watch' as const, 'stop' as const), i: fc.nat(20) }),
  )

  test('every effect, computed and subscription matches a plain evaluation of the current values', () => {
    fc.assert(fc.property(graph, fc.array(op, { maxLength: 15 }), ({ values, defs }, ops) => {
      const signals = values.map(v => signal(v))
      const current = [...values]
      const nodes: (Signal<number> | ReadonlySignal<number>)[] = [...signals]
      const resolved = defs.map((d, i) => ({ kind: d.kind, deps: d.deps.map(x => x % (signals.length + i)) }))

      // Each node's value and the nodes it read, as a plain evaluation would give them.
      const evaluate = (): { value: number[], reads: number[][] } => {
        const value = [...current]
        const reads: number[][] = current.map(() => [])
        resolved.forEach(({ kind, deps: [a, b, c] }) => {
          const read = kind === 'sum' ? [a!, b!, c!] : [a!, value[a!]! % 2 === 1 ? b! : c!]
          value.push(kind === 'sum' ? read.reduce((sum, d) => sum + value[d]!, 0) : value[read[1]!]!)
          reads.push(read)
        })
        return { value, reads }
      }

      for (const { kind, deps: [a, b, c] } of resolved) {
        const [na, nb, nc] = [nodes[a!]!, nodes[b!]!, nodes[c!]!]
        nodes.push(computed(kind === 'sum' ? () => na.value + nb.value + nc.value : () => (na.value % 2 === 1 ? nb.value : nc.value)))
      }

      const effects: { node: number, stop: () => void, runs: number, last: number }[] = []
      const live = () => effects.filter(e => e.runs >= 0)

      root((dispose) => {
        const watch = (node: number): void => {
          const e = { node, stop: () => {}, runs: 0, last: Number.NaN }
          effects.push(e)
          e.stop = effect(() => {
            e.runs++
            e.last = nodes[node]!.value
          })
        }

        for (const o of ops) {
          const before = evaluate().value
          const runsBefore = new Map(live().map(e => [e, e.runs]))
          // A signal a write changed, even if a later write of the same batch restored it: an effect reading it directly reruns.
          const touched = new Set<number>()
          const track = (i: number, v: number): void => {
            if (current[i] !== v)
              touched.add(i)
            current[i] = v
          }
          switch (o.t) {
            case 'write':
              track(o.i % signals.length, o.v)
              signals[o.i % signals.length]!.value = o.v
              break
            case 'batch':
              batch(() => {
                for (const w of o.ws) {
                  track(w.i % signals.length, w.v)
                  signals[w.i % signals.length]!.value = w.v
                }
              })
              break
            case 'read':
              expect(nodes[o.i % nodes.length]!.value).toBe(evaluate().value[o.i % nodes.length]!)
              break
            case 'peek':
              expect(nodes[o.i % nodes.length]!.peek()).toBe(evaluate().value[o.i % nodes.length]!)
              break
            case 'watch':
              watch(o.i % nodes.length)
              break
            case 'stop': {
              const e = live()[o.i % Math.max(live().length, 1)]
              if (e) {
                e.stop()
                e.runs = -1
              }
              break
            }
          }

          const { value, reads } = evaluate()
          for (const e of live()) {
            expect(e.last).toBe(value[e.node]!)
            const runs = runsBefore.get(e)
            if (runs !== undefined)
              expect(e.runs - runs).toBe(before[e.node] !== value[e.node] || (e.node < signals.length && touched.has(e.node)) ? 1 : 0)
          }

          // A node holds a subscriber exactly when a live effect reads it, directly or through computeds.
          const observed = new Set<number>()
          const visit = (n: number): void => {
            if (observed.has(n))
              return
            observed.add(n)
            reads[n]!.forEach(visit)
          }
          live().forEach(e => visit(e.node))
          // Each node holds one link per live effect on it and one per observed computed reading it, never a duplicate.
          nodes.forEach((n, i) => {
            const readers = live().filter(e => e.node === i).length + [...observed].filter(m => new Set(reads[m]).has(i)).length
            expect([i, subscribers(n)]).toEqual([i, readers])
          })
        }
        dispose()
      })
      nodes.forEach(n => expect(subscribed(n)).toBe(false))
    }), { numRuns: 2000 })
  })
})

describe('disposing an owner releases everything it owns (e9f5d43, b5271a1, 6ef2a79, 434708d)', () => {
  interface Spec { cleanups: { throws: boolean, disposes: number | null }[], effect: boolean, children: readonly Spec[] }
  const cleanup = fc.oneof(
    fc.record({ throws: fc.boolean(), disposes: fc.constant(null) }),
    fc.record({ throws: fc.constant(false), disposes: fc.nat(30) }),
  )
  const tree = fc.letrec<{ node: Spec }>(tie => ({
    node: fc.record({
      cleanups: fc.array(cleanup, { maxLength: 2 }),
      effect: fc.boolean(),
      children: fc.oneof({ maxDepth: 3 }, fc.constant([]), fc.array(tie('node'), { maxLength: 3 })),
    }),
  })).node

  test('every cleanup of a disposed owner runs once, newest first, and every error reaches the caller', () => {
    fc.assert(fc.property(tree, fc.nat(30), (spec, pick) => {
      const source = signal(0)
      const owners: Owner[] = []
      const parents: number[] = []
      const specs: Spec[] = []
      const effectRuns: number[] = []
      const log: string[] = []

      root((disposeAll) => {
        const build = (s: Spec, parent: number): void => {
          const id = owners.length
          const owner = createOwner()
          owners.push(owner)
          parents.push(parent)
          specs.push(s)
          runWithOwner(owner, () => {
            s.cleanups.forEach((c, k) => {
              onCleanup(() => {
                log.push(`${id}.${k}`)
                if (c.disposes !== null)
                  disposeOwner(owners[c.disposes % owners.length]!)
                if (c.throws)
                  throw new Error(`${id}.${k}`)
              })
            })
            effectRuns.push(0)
            if (s.effect) {
              effect(() => {
                source.value
                effectRuns[id]!++
              })
            }
            for (const child of s.children)
              build(child, id)
          })
        }
        build(spec, -1)

        // Owners disposed: the picked one's subtree, then the subtree of every owner a cleanup that ran disposes.
        const inside = (id: number, top: number): boolean => id === top || (id !== -1 && inside(parents[id]!, top))
        const disposed = new Set<number>()
        const disposeModel = (top: number): void => {
          const fresh = owners.map((_, id) => id).filter(id => !disposed.has(id) && inside(id, top))
          fresh.forEach(id => disposed.add(id))
          for (const id of fresh) {
            for (const c of specs[id]!.cleanups) {
              if (c.disposes !== null)
                disposeModel(c.disposes % owners.length)
            }
          }
        }
        const target = pick % owners.length
        disposeModel(target)

        const err = thrown(() => disposeOwner(owners[target]!))

        const expected = [...disposed].flatMap(id => specs[id]!.cleanups.map((_, k) => `${id}.${k}`))
        expect([...log].sort()).toEqual(expected.sort())
        for (const id of disposed) {
          const mine = log.filter(l => l.startsWith(`${id}.`))
          expect(mine).toEqual([...mine].sort().reverse())
        }
        const failing = [...disposed].flatMap(id => specs[id]!.cleanups.flatMap((c, k) => (c.throws ? [`${id}.${k}`] : [])))
        if (failing.length === 0)
          expect(err).toBeUndefined()
        else
          expect(leaves(err).sort()).toEqual(failing.sort())
        if (failing.length === 1)
          expect(err).not.toBeInstanceOf(AggregateError)

        // Without a cleanup reaching across the tree, an owner's cleanups run after all of its descendants'.
        if (specs.every(s => s.cleanups.every(c => c.disposes === null))) {
          log.forEach((entry, at) => {
            const id = Number(entry.split('.')[0])
            for (const later of log.slice(at + 1))
              expect(inside(id, Number(later.split('.')[0])) || !inside(Number(later.split('.')[0]), id) || id === Number(later.split('.')[0])).toBe(true)
          })
        }

        const runsBefore = [...effectRuns]
        source.value++
        effectRuns.forEach((runs, id) => expect([id, runs]).toEqual([id, runsBefore[id]! + (specs[id]!.effect && !disposed.has(id) ? 1 : 0)]))
        expect(subscribed(source)).toBe(specs.some((s, id) => s.effect && !disposed.has(id)))
        thrown(disposeAll)
      })
      expect(subscribed(source)).toBe(false)
    }), { numRuns: 1000 })
  })
})

describe('a throwing effect never strands the others (a817fdf, 434708d, b02571e)', () => {
  // Each effect reads some signals and throws from its body or from its cleanup when the sum it read hits a value.
  const effectSpec = fc.record({
    deps: fc.array(fc.nat(2), { minLength: 1, maxLength: 3 }),
    bodyThrowsAt: fc.option(fc.nat(5), { nil: null }),
    cleanupThrowsAt: fc.option(fc.nat(5), { nil: null }),
  })
  const write = fc.record({ i: fc.nat(2), v: fc.nat(2) })
  const op = fc.oneof(
    write.map(w => ({ t: 'write' as const, ws: [w] })),
    fc.record({ t: fc.constantFrom('batch' as const, 'failing batch' as const), ws: fc.array(write, { minLength: 1, maxLength: 3 }) }),
  )

  test('every effect whose sources changed reruns, and the caller gets exactly the errors thrown', () => {
    fc.assert(fc.property(fc.array(effectSpec, { minLength: 1, maxLength: 4 }), fc.array(op, { maxLength: 10 }), (specs, ops) => {
      const current = [0, 0, 0]
      const signals = current.map(v => signal(v))
      const seen: string[] = specs.map(() => '')
      const runs: number[] = specs.map(() => 0)
      const sumOf = (deps: number[]): number => deps.reduce((sum, i) => sum + current[i]!, 0)
      const original = console.error
      const logged: unknown[] = []
      console.error = (err: unknown) => { logged.push(err) }
      try {
        root((dispose) => {
          const alive = specs.map((spec, e) => thrown(() => effect(() => {
            const sum = spec.deps.reduce((acc, i) => acc + signals[i]!.value, 0)
            seen[e] = spec.deps.map(i => signals[i]!.value).join(',')
            runs[e]!++
            onCleanup(() => {
              if (spec.cleanupThrowsAt === sum)
                throw new Error(`cleanup ${e}`)
            })
            if (spec.bodyThrowsAt === sum)
              throw new Error(`body ${e}`)
          })) === undefined)

          for (const o of ops) {
            const sumsBefore = specs.map(s => sumOf(s.deps))

            const runsBefore = [...runs]
            const touched = new Set<number>()
            for (const w of o.ws) {
              if (current[w.i] !== w.v)
                touched.add(w.i)
              current[w.i] = w.v
            }
            const changed = specs.map((s, e) => alive[e]! && s.deps.some(i => touched.has(i)))
            const expected = specs.flatMap((s, e) => {
              if (!changed[e])
                return []
              return [
                ...(s.cleanupThrowsAt === sumsBefore[e] ? [`cleanup ${e}`] : []),
                ...(s.bodyThrowsAt === sumOf(s.deps) ? [`body ${e}`] : []),
              ]
            })

            logged.length = 0
            const err = thrown(() => {
              if (o.t === 'write') {
                signals[o.ws[0]!.i]!.value = o.ws[0]!.v
                return
              }
              batch(() => {
                for (const w of o.ws)
                  signals[w.i]!.value = w.v
                if (o.t === 'failing batch')
                  throw new Error('batch')
              })
            })

            if (o.t === 'failing batch') {
              expect(leaves(err)).toEqual(['batch'])
              expect(logged.flatMap(leaves).sort()).toEqual(expected.sort())
            }
            else {
              expect(err === undefined ? [] : leaves(err).sort()).toEqual(expected.sort())
              if (expected.length === 1)
                expect(err).not.toBeInstanceOf(AggregateError)
            }
            specs.forEach((s, e) => {
              if (alive[e])
                expect(seen[e]).toBe(s.deps.map(i => current[i]).join(','))
              expect(runs[e]! - runsBefore[e]!).toBe(changed[e] ? 1 : 0)
            })
          }
          thrown(dispose)
        })
      }
      finally {
        console.error = original
      }
    }), { numRuns: 1000 })
  })
})
