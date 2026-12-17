/** Static map of every runtime export in `packages/prunelle/src/index.ts` to its declaring module; verified by tests so builds never re-parse framework sources. */
export const PRUNELLE_BARREL_MODULES: Readonly<Record<string, readonly string[]>> = {
  'context.ts': ['Catch', 'ConsentBanner', 'ConsentGate', 'ConsentPreferences', 'CookieTable', 'createContext', 'Head', 'provideContext', 'Region', 'Suspense', 'useContext', 'useId'],
  'reactivity/index.ts': ['batch', 'computed', 'effect', 'getOwner', 'onCleanup', 'onMount', 'root', 'runWithOwner', 'signal', 'untrack'],
  'reactivity/island-helpers.ts': ['every', 'linked', 'listen', 'persisted'],
  'reactivity/search-param.ts': ['patchSearchParams', 'searchParam'],
  'reactivity/resource.ts': ['resource'],
  'reactivity/selector.ts': ['selector'],
  'reactivity/store.ts': ['reconcile', 'snapshot', 'store'],
  'animate.ts': ['animate'],
  'dom/action.ts': ['useAction'],
  'dom/regions.ts': ['refreshRegion'],
  'href.ts': ['href'],
  'plugins/services.ts': ['serviceKey'],
  'use-service.ts': ['useService'],
}
