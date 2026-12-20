// Compile-time runtime shim for `prunelle` on the server: omits browser-only dynamic `import()` paths in `dom/action.ts` and `dom/regions.ts`.

import type { ActionForm, ClientAction, UseActionOptions } from './dom/action'
import type { ServiceKey } from './plugins/services'
import type { ActionResult, ServerAction } from './server/action'
import { getAppContext } from './plugins/context'
import { signal } from './reactivity/index'
import type { Signal } from './reactivity/index'
import { registerFormAction } from './ssr/context'

export { animate } from './animate'
export { Catch, ConsentBanner, ConsentGate, ConsentPreferences, CookieTable, createContext, Head, provideContext, Region, Suspense, useContext, useId } from './context'
export { href } from './href'
export { serviceKey } from './plugins/services'
export { batch, computed, effect, getOwner, onCleanup, onMount, root, runWithOwner, signal, untrack } from './reactivity/index'
export { every, linked, listen, persisted } from './reactivity/island-helpers'
export { resource } from './reactivity/resource'
export { patchSearchParams, searchParam } from './reactivity/search-param'
export { selector } from './reactivity/selector'
export { reconcile, snapshot, store } from './reactivity/store'
export function useService<T>(key: ServiceKey<T>): T | undefined {
  return getAppContext()?.inject(key)
}

/** Server-side `useAction()` shim for compiled binaries: exposes reactive initial state and the action URL without bundling client DOM submit helpers. */
export function useAction<Input, Output>(
  action: ClientAction<Input, Output> | ServerAction<Input, Output>,
  _options?: UseActionOptions<Output, Input>,
): ActionForm<Input, Output> {
  const pending = signal(false)
  const error = signal('')
  const fieldErrors = signal<Record<string, string>>({})
  const data = signal<Output | undefined>(undefined)
  let progress: Signal<number> | undefined
  return {
    pending,
    error,
    fieldErrors,
    data,
    get progress() {
      return progress ??= signal(0)
    },
    get action() {
      const u = action.url || String(action)
      if ('__pruAction' in action)
        registerFormAction(u, action)
      return u
    },
    onSubmit: async (): Promise<ActionResult<Output> | undefined> => undefined,
    submit: async (): Promise<ActionResult<Output> | undefined> => undefined,
    reset: (): void => {},
  }
}

export async function refreshRegion(): Promise<boolean> {
  return false
}
