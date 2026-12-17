// `resource()`: async data in an island, fetched again when its source changes, the run it replaces aborted.

import type { ActionResult } from '../server/action'
import type { ReadonlySignal } from './graph'
import { batch, effect, getOwner, onCleanup, signal, untrack } from './index'

export interface ResourceOptions<T> {
  /** The value to start from, such as one `load()` gave the page: the server renders it, and the browser fetches only once the source changes. */
  initial?: T | undefined
}

/** Reads as the last value fetched, `undefined` until one arrives. */
export interface Resource<T> extends ReadonlySignal<T | undefined> {
  readonly loading: ReadonlySignal<boolean>
  readonly error: ReadonlySignal<Error | undefined>
  /** Runs the fetcher again with the source as it is. */
  refetch(): void
  /** Updates the resource value directly without refetching. */
  mutate(next: T | undefined | ((prev: T | undefined) => T | undefined)): void
}

export interface ResourceRun {
  /** Aborted once the run is replaced or the island goes away: pass it to `fetch`. */
  readonly signal: AbortSignal
}

type ActionCall<Input, Output> = ((input: Input, run?: ResourceRun) => Promise<ActionResult<Output>>) & { readonly url: string }

export function resource<T>(fetcher: (run: ResourceRun) => Promise<T>, options?: ResourceOptions<T>): Resource<T>
export function resource<S, Output>(source: () => S | undefined, action: ActionCall<S, Output>, options?: ResourceOptions<Output>): Resource<Output>
export function resource<S, T>(source: () => S | undefined, fetcher: (source: S, run: ResourceRun) => Promise<T>, options?: ResourceOptions<T>): Resource<T>
export function resource(
  first: (() => unknown) | ((run: ResourceRun) => Promise<unknown>),
  second?: ((source: unknown, run: ResourceRun) => Promise<unknown>) | ResourceOptions<unknown>,
  third?: ResourceOptions<unknown>,
): Resource<unknown> {
  const alone = typeof second !== 'function'
  // A fetcher given alone has no source: it runs once, and what it reads is not tracked.
  const source = alone ? () => true : first as () => unknown
  const fetcher = alone ? (_: unknown, run: ResourceRun) => (first as (run: ResourceRun) => Promise<unknown>)(run) : second
  const options = alone ? second : third
  const isAction = typeof (fetcher as { url?: unknown }).url === 'string'
  const value = signal(options?.initial)
  const loading = signal(false)
  const error = signal<Error | undefined>(undefined)
  let controller: AbortController | undefined
  let input: unknown

  function settle(mine: AbortController, apply: () => void): void {
    if (controller !== mine)
      return
    controller = undefined
    batch(() => {
      apply()
      loading.value = false
    })
  }

  function run(): void {
    controller?.abort()
    controller = undefined
    if (input === undefined) {
      batch(() => {
        loading.value = false
        error.value = undefined
      })
      return
    }
    const mine = controller = new AbortController()
    batch(() => {
      loading.value = true
      error.value = undefined
    })
    let pending: Promise<unknown>
    try {
      pending = fetcher(input, { signal: mine.signal })
    }
    catch (err) {
      pending = Promise.reject(err)
    }
    pending.then((result) => {
      settle(mine, () => {
        const failed = isAction && !(result as ActionResult<unknown>).ok
        error.value = failed ? new Error((result as Extract<ActionResult<unknown>, { ok: false }>).error) : undefined
        if (!failed)
          value.value = isAction ? (result as Extract<ActionResult<unknown>, { ok: true }>).data : result
      })
    }, (err: unknown) => {
      settle(mine, () => {
        error.value = err instanceof Error ? err : new Error(String(err))
      })
    })
  }

  // The value given stands for the first run, so the browser does not fetch what the server already rendered.
  let given = options?.initial !== undefined
  let ran = false
  let disposed = false
  if (getOwner())
    onCleanup(() => { disposed = true })
  effect(() => {
    ran = true
    try { input = source() }
    catch (err) { loading.value = false; throw err }
    const skip = given
    given = false
    if (!skip)
      untrack(run)
    return () => {
      controller?.abort()
      controller = undefined
    }
  })
  // During SSR, `effect()` is skipped: reflect `loading` only when the resource has a defined source and no initial value.
  if (!ran && options?.initial === undefined && (alone || untrack(source) !== undefined))
    loading.value = true

  return {
    get value() {
      return value.value
    },
    peek: () => value.peek(),
    loading,
    error,
    refetch: () => {
      if (disposed)
        return
      untrack(() => {
        try { input = source() }
        catch (err) {
          controller?.abort()
          controller = undefined
          loading.value = false
          throw err
        }
        run()
      })
    },
    mutate(next: unknown) {
      value.value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(value.peek()) : next
    },
  }
}
