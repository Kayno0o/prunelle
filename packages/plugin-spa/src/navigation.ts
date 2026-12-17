// Reactive navigation state for @prunellejs/spa (tree-shakable, zero top-level side effects).

import type { ReadonlySignal, Signal } from 'prunelle'
import { batch, getOwner, onCleanup, signal } from 'prunelle'

export interface NavigationState {
  readonly url: ReadonlySignal<string>
  readonly pathname: ReadonlySignal<string>
  readonly search: ReadonlySignal<string>
  readonly hash: ReadonlySignal<string>
  readonly params: ReadonlySignal<Readonly<Record<string, string>>>
  readonly navigating: ReadonlySignal<boolean>
  readonly to: ReadonlySignal<string | null>
}

interface SharedNav {
  url: Signal<string>
  pathname: Signal<string>
  search: Signal<string>
  hash: Signal<string>
  params: Signal<Readonly<Record<string, string>>>
  navigating: Signal<boolean>
  to: Signal<string | null>
  refs: number
  syncUrl: (ev?: Event) => void
  onNavigating: (ev: Event) => void
}

type NavWindow = Window & Record<symbol, SharedNav | boolean | string | null | undefined>

const EMPTY_PARAMS: Readonly<Record<string, string>> = Object.freeze({})

function navKey(): symbol {
  return Symbol.for('pru.spa.nav')
}

function navigatingKey(): symbol {
  return Symbol.for('pru.navigating')
}

function navigatingToKey(): symbol {
  return Symbol.for('pru.navigatingTo')
}

function readRouteParams(): Readonly<Record<string, string>> {
  if (typeof document === 'undefined')
    return EMPTY_PARAMS
  const raw = document.head?.querySelector('meta[name="pru-route-params"]')?.getAttribute('content')
  if (!raw)
    return EMPTY_PARAMS
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
      return Object.freeze(parsed as Record<string, string>)
  }
  catch {
    return EMPTY_PARAMS
  }
  return EMPTY_PARAMS
}

function createSharedNav(win: NavWindow): SharedNav {
  const url = signal(win.location.href)
  const pathname = signal(win.location.pathname)
  const search = signal(win.location.search)
  const hash = signal(win.location.hash)
  const params = signal<Readonly<Record<string, string>>>(readRouteParams())
  const rawBusy = win[navigatingKey()]
  const navigating = signal(
    typeof rawBusy === 'boolean'
      ? rawBusy
      : (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-pru-navigating')),
  )
  const rawTo = win[navigatingToKey()]
  const to = signal<string | null>(typeof rawTo === 'string' ? rawTo : null)

  const syncUrl = (ev?: Event) => {
    const detailUrl = (ev as CustomEvent<{ url?: string }> | undefined)?.detail?.url
    let nextHref: string
    let nextPathname: string
    let nextSearch: string
    let nextHash: string
    if (typeof detailUrl === 'string') {
      const parsed = new URL(detailUrl, win.location.href)
      nextHref = parsed.href
      nextPathname = parsed.pathname
      nextSearch = parsed.search
      nextHash = parsed.hash
    }
    else {
      nextHref = win.location.href
      nextPathname = win.location.pathname
      nextSearch = win.location.search
      nextHash = win.location.hash
    }
    const nextParams = readRouteParams()
    batch(() => {
      url.value = nextHref
      pathname.value = nextPathname
      search.value = nextSearch
      hash.value = nextHash
      params.value = nextParams
    })
  }

  const onNavigating = (ev: Event) => {
    const busy = Boolean((ev as CustomEvent<boolean>).detail)
    const nextTo = busy && typeof win[navigatingToKey()] === 'string' ? win[navigatingToKey()] as string : null
    batch(() => {
      navigating.value = busy
      to.value = nextTo
    })
  }

  win.addEventListener('pru:navigate', syncUrl)
  win.addEventListener('pru:navsync', syncUrl)
  win.addEventListener('pru:region', syncUrl)
  win.addEventListener('popstate', syncUrl)
  win.addEventListener('hashchange', syncUrl)
  win.addEventListener('pru:navigating', onNavigating)

  const shared: SharedNav = { url, pathname, search, hash, params, navigating, to, refs: 0, syncUrl, onNavigating }
  win[navKey()] = shared
  return shared
}

function teardownSharedNav(win: NavWindow, shared: SharedNav): void {
  win.removeEventListener('pru:navigate', shared.syncUrl)
  win.removeEventListener('pru:navsync', shared.syncUrl)
  win.removeEventListener('pru:region', shared.syncUrl)
  win.removeEventListener('popstate', shared.syncUrl)
  win.removeEventListener('hashchange', shared.syncUrl)
  win.removeEventListener('pru:navigating', shared.onNavigating)
  const key = navKey()
  if (win[key] === shared)
    delete win[key]
}

export function useNavigation(): NavigationState {
  if (typeof window === 'undefined' || typeof location === 'undefined') {
    return {
      url: signal(''),
      pathname: signal(''),
      search: signal(''),
      hash: signal(''),
      params: signal<Readonly<Record<string, string>>>(EMPTY_PARAMS),
      navigating: signal(false),
      to: signal<string | null>(null),
    }
  }
  const win = window as unknown as NavWindow
  const shared = (win[navKey()] as SharedNav | undefined) ?? createSharedNav(win)
  shared.refs++
  if (getOwner() !== undefined) {
    onCleanup(() => {
      if (--shared.refs === 0)
        teardownSharedNav(win, shared)
    })
  }
  return {
    url: shared.url,
    pathname: shared.pathname,
    search: shared.search,
    hash: shared.hash,
    params: shared.params,
    navigating: shared.navigating,
    to: shared.to,
  }
}
