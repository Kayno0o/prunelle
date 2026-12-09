// Browser-safe: a component reads an app service while it renders on the server, without importing the server-only `prunelle/server`.

import type { ServiceKey } from './plugins/services'

/** On `globalThis` because a page and a plugin can be bundled apart, each with its own copy of this module; the server's app context installs the reader. */
export const SERVICE_READER_KEY = Symbol.for('pru.app.serviceReader')

type ServiceReader = <T>(key: ServiceKey<T>) => T | undefined

/** The service `key` names in the app rendering this page, or `undefined` in the browser and wherever no app context exists. */
export function useService<T>(key: ServiceKey<T>): T | undefined {
  return (globalThis as { [SERVICE_READER_KEY]?: ServiceReader })[SERVICE_READER_KEY]?.(key)
}
