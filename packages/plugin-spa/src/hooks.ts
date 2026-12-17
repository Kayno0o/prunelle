// Navigation lifecycle hooks for @prunellejs/spa (tree-shakable, zero top-level side effects).

import { getOwner, onCleanup } from 'prunelle'

export type NavigationType = 'link' | 'form' | 'popstate' | 'programmatic' | 'invalidate'

export interface BeforeNavigate {
  readonly from: string
  readonly to: string
  readonly type: NavigationType
  cancel(): void
}

export interface AfterNavigate {
  readonly from: string
  readonly to: string
  readonly type: NavigationType
}

export type BeforeNavigateHook = (nav: BeforeNavigate) => boolean | void | Promise<boolean | void>
export type AfterNavigateHook = (nav: AfterNavigate) => void

export interface SpaHooksRegistry {
  before: Set<BeforeNavigateHook>
  after: Set<AfterNavigateHook>
}

function hooksKey(): symbol {
  return Symbol.for('pru.spa.hooks')
}

function getHooksRegistry(): SpaHooksRegistry | undefined {
  if (typeof window === 'undefined')
    return undefined
  const win = window as unknown as Record<symbol, SpaHooksRegistry | undefined>
  const key = hooksKey()
  return (win[key] ??= { before: new Set(), after: new Set() })
}

function registerHook<T>(list: Set<T> | undefined, fn: T): () => void {
  if (list === undefined)
    return () => {}
  list.add(fn)
  const off = () => { list.delete(fn) }
  if (getOwner() !== undefined)
    onCleanup(off)
  return off
}

/** Runs before an SPA navigation starts; return `false` or call `nav.cancel()` to block it. Auto-disposes when called inside an island. */
export function beforeNavigate(fn: BeforeNavigateHook): () => void {
  return registerHook(getHooksRegistry()?.before, fn)
}

/** Runs after an SPA navigation commits to the DOM. Auto-disposes when called inside an island. */
export function afterNavigate(fn: AfterNavigateHook): () => void {
  return registerHook(getHooksRegistry()?.after, fn)
}
