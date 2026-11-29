import { describe, expect, test } from 'bun:test'
import { effect, onCleanup, root, signal } from '../src/index'

describe('#179 onCleanup throwing does not skip effect body', () => {
  test('effect body still runs and updates dependencies when onCleanup throws, then rethrows cleanup error', () => {
    const a = signal(0)
    const b = signal('init')
    const log: string[] = []
    let threw = false

    const dispose = root((d) => {
      effect(() => {
        const av = a.value
        log.push(av === 1 ? `run${av}:${b.value}` : `run${av}`)
        onCleanup(() => {
          if (!threw) {
            threw = true
            throw new Error('cleanup failed')
          }
        })
      })
      return d
    })

    expect(log).toEqual(['run0'])
    expect(() => { a.value = 1 }).toThrow('cleanup failed')
    expect(log).toEqual(['run0', 'run1:init'])

    // Effect subscribed to `b` during the run1 body even though cleanup threw.
    b.value = 'next'
    expect(log).toEqual(['run0', 'run1:init', 'run1:next'])

    a.value = 2
    expect(log).toEqual(['run0', 'run1:init', 'run1:next', 'run2'])
    dispose()
  })

  test('when both onCleanup and effect body throw, both errors reach the caller in an AggregateError', () => {
    const a = signal(0)
    const dispose = root((d) => {
      effect(() => {
        const av = a.value
        onCleanup(() => {
          if (av === 0)
            throw new Error('cleanup err')
        })
        if (av === 1)
          throw new Error('body err')
      })
      return d
    })

    let caught: unknown
    try {
      a.value = 1
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(AggregateError)
    expect((caught as AggregateError).errors.map(e => (e as Error).message)).toEqual(['cleanup err', 'body err'])
    dispose()
  })

  test('when onCleanup disposes the effect and throws, body does not run and error still throws', () => {
    const a = signal(0)
    const log: number[] = []
    let stop!: () => void

    const dispose = root((d) => {
      stop = effect(() => {
        const av = a.value
        log.push(av)
        onCleanup(() => {
          stop()
          throw new Error('disposed cleanup')
        })
      })
      return d
    })

    expect(log).toEqual([0])
    expect(() => { a.value = 1 }).toThrow('disposed cleanup')
    expect(log).toEqual([0])
    dispose()
  })
})
