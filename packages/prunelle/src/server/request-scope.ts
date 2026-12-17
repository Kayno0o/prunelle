// The request a server action called from server code runs in, entered by the action registry on the dynamic path only.

import type { ActionRegistry } from './action-registry'
import type { RequestContext } from './http'
import { AsyncLocalStorage } from 'node:async_hooks'

export interface RequestScope {
  ctx: RequestContext
  actions: ActionRegistry
  memo?: Map<object, unknown> | undefined
}

export interface PerRequestFn<T> {
  (): T
  /** Clears the memoized result for the current request so the next call re-runs `fn`. */
  invalidate(): void
}

const STORAGE_KEY = Symbol.for('pru.requestScope')
// One storage per process: a test's own copy of prunelle and the app's bundled one must see the same request.
const storage: AsyncLocalStorage<RequestScope> = ((globalThis as Record<symbol, AsyncLocalStorage<RequestScope> | undefined>)[STORAGE_KEY] ??= new AsyncLocalStorage<RequestScope>())

export function runInRequest<T>(scope: RequestScope, fn: () => T): T {
  return storage.run(scope, fn)
}

export function currentRequest(): RequestScope | undefined {
  return storage.getStore()
}

/** Memoizes `fn()` once per active HTTP request (shared across `_layout.tsx`, `load()`, page, and helpers); passes through outside a request and evicts rejected promises. */
export function perRequest<T>(fn: () => T): PerRequestFn<T> {
  const run = (): T => {
    const scope = storage.getStore()
    if (scope === undefined)
      return fn()
    const memo = (scope.memo ??= new Map())
    if (memo.has(run))
      return memo.get(run) as T
    const value = fn()
    memo.set(run, value)
    if (value instanceof Promise) {
      void value.then(undefined, () => {
        if (memo.get(run) === value)
          memo.delete(run)
      })
    }
    return value
  }
  run.invalidate = (): void => {
    storage.getStore()?.memo?.delete(run)
  }
  return run
}
