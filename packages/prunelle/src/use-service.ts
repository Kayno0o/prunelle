// Browser-safe: a component reads an app service while it renders on the server, without importing the server-only `prunelle/server`.

import type { ServiceKey } from './plugins/services'

type ServiceReader = <T>(key: ServiceKey<T>) => T | undefined

/** The service `key` names in the app rendering this page, or `undefined` in the browser and wherever no app context exists. */
export function useService<T>(key: ServiceKey<T>): T | undefined {
  return (globalThis as { __pruServiceReader?: ServiceReader }).__pruServiceReader?.(key)
}
