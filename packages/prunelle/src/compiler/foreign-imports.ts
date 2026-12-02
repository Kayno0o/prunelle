// Refuses a reactive primitive imported from another framework, with the prunelle name to write instead.

import { mistake, NEXT_GUIDE, withGuide } from './mistakes'

const REACT: Record<string, string> = {
  useState: 'signal() from \'prunelle\' (count.value reads and writes it)',
  useReducer: 'signal() from \'prunelle\' and a plain function that sets .value',
  useEffect: 'effect() or onMount() from \'prunelle\'',
  useLayoutEffect: 'effect() or onMount() from \'prunelle\'',
  useMemo: 'computed() from \'prunelle\'',
  useCallback: 'a plain function: a component runs once, so nothing is recreated',
  useRef: 'a ref={el => ...} callback on the element, or a plain variable',
  memo: 'nothing: a component runs once, so there is no re-render to skip',
  useId: 'useId from \'prunelle\'',
  useContext: 'useContext from \'prunelle\'',
  createContext: 'createContext from \'prunelle\'',
  Suspense: 'Suspense from \'prunelle\'',
  Fragment: '<>...</>, which needs no import',
  createRoot: 'nothing: prunelle hydrates islands itself',
  hydrateRoot: 'nothing: prunelle hydrates islands itself',
  render: 'nothing: prunelle renders pages and hydrates islands itself',
}

const SOLID: Record<string, string> = {
  createSignal: 'signal() from \'prunelle\'',
  createMemo: 'computed() from \'prunelle\'',
  createEffect: 'effect() from \'prunelle\'',
  createRenderEffect: 'effect() from \'prunelle\'',
  createComputed: 'computed() from \'prunelle\'',
  createRoot: 'root() from \'prunelle\'',
  createSelector: 'selector() from \'prunelle\'',
  createStore: 'store() from \'prunelle\'',
  createContext: 'createContext from \'prunelle\'',
  useContext: 'useContext from \'prunelle\'',
  createUniqueId: 'useId from \'prunelle\'',
  batch: 'batch from \'prunelle\'',
  untrack: 'untrack from \'prunelle\'',
  onMount: 'onMount from \'prunelle\'',
  onCleanup: 'onCleanup from \'prunelle\'',
  Show: 'a ternary or && in the JSX',
  For: 'items.map(item => ...) in the JSX',
  Index: 'items.map(item => ...) in the JSX',
  Suspense: 'Suspense from \'prunelle\'',
}

const VUE: Record<string, string> = {
  ref: 'signal() from \'prunelle\'',
  shallowRef: 'signal() from \'prunelle\'',
  reactive: 'store() from \'prunelle\'',
  computed: 'computed from \'prunelle\'',
  watch: 'effect() from \'prunelle\'',
  watchEffect: 'effect() from \'prunelle\'',
  onMounted: 'onMount() from \'prunelle\'',
  onUnmounted: 'onCleanup() from \'prunelle\'',
  provide: 'provideContext from \'prunelle\'',
  inject: 'useContext from \'prunelle\'',
}

const SVELTE: Record<string, string> = {
  onMount: 'onMount from \'prunelle\'',
  onDestroy: 'onCleanup from \'prunelle\'',
  writable: 'signal() from \'prunelle\'',
  readable: 'signal() from \'prunelle\'',
  derived: 'computed() from \'prunelle\'',
  setContext: 'provideContext from \'prunelle\'',
  getContext: 'useContext from \'prunelle\'',
}

const FOREIGN = new Map<string, Record<string, string>>([
  ['react', REACT],
  ['preact', REACT],
  ['preact/hooks', REACT],
  ['preact/compat', REACT],
  ['react-dom', REACT],
  ['react-dom/client', REACT],
  ['solid-js', SOLID],
  ['solid-js/store', SOLID],
  ['vue', VUE],
  ['svelte', SVELTE],
  ['svelte/store', SVELTE],
])

/** Throws on a name a React, Solid, Vue or Svelte app imports for what prunelle spells differently, naming the prunelle form. */
export function assertNoForeignImport(source: string, imported: string, filename: string): void {
  const table = FOREIGN.get(source)
  if (table !== undefined && Object.hasOwn(table, imported)) {
    const fix = `prunelle has no ${source}; write ${table[imported]}`
    throw mistake(`import { ${imported} } from '${source}'`, filename, source.startsWith('react') ? withGuide(fix, NEXT_GUIDE) : fix)
  }
}
