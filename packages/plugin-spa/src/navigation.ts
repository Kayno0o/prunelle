// Reactive navigation state for @prunellejs/spa (tree-shakable, zero top-level side effects).

import type { ReadonlySignal, Signal } from 'prunelle'
import { batch, getOwner, onCleanup, signal } from 'prunelle'

export interface NavigationState {
  readonly url: ReadonlySignal<string>
  readonly pathname: ReadonlySignal<string>
  readonly navigating: ReadonlySignal<boolean>
}

interface SharedNav {
  url: Signal<string>
  pathname: Signal<string>
  navigating: Signal<boolean>
  refs: number
  syncUrl: (ev?: Event) => void
  onNavigating: (ev: Event) => void
}

type NavWindow = Window & Record<symbol, SharedNav | boolean | undefined>

function navKey(): symbol {
  return Symbol.for('pru.spa.nav')
}

function navigatingKey(): symbol {
  return Symbol.for('pru.navigating')
}

function createSharedNav(win: NavWindow): SharedNav {
  const url = signal(win.location.href)
  const pathname = signal(win.location.pathname)
  const rawBusy = win[navigatingKey()]
  const navigating = signal(
    typeof rawBusy === 'boolean'
      ? rawBusy
      : (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-pru-navigating')),
  )

  const syncUrl = (ev?: Event) => {
    const detailUrl = (ev as CustomEvent<{ url?: string }> | undefined)?.detail?.url
    let nextHref: string
    let nextPathname: string
    if (typeof detailUrl === 'string') {
      const parsed = new URL(detailUrl, win.location.href)
      nextHref = parsed.href
      nextPathname = parsed.pathname
    }
    else {
      nextHref = win.location.href
      nextPathname = win.location.pathname
    }
    batch(() => {
      url.value = nextHref
      pathname.value = nextPathname
    })
  }

  const onNavigating = (ev: Event) => {
    navigating.value = Boolean((ev as CustomEvent<boolean>).detail)
  }

  win.addEventListener('pru:navigate', syncUrl)
  win.addEventListener('pru:region', syncUrl)
  win.addEventListener('popstate', syncUrl)
  win.addEventListener('hashchange', syncUrl)
  win.addEventListener('pru:navigating', onNavigating)

  const shared: SharedNav = { url, pathname, navigating, refs: 0, syncUrl, onNavigating }
  win[navKey()] = shared
  return shared
}

function teardownSharedNav(win: NavWindow, shared: SharedNav): void {
  win.removeEventListener('pru:navigate', shared.syncUrl)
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
      navigating: signal(false),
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
    navigating: shared.navigating,
  }
}
