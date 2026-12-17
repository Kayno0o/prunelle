// Browser-scoped reactive toast store with automatic, pausable & cancellable dismiss timers.

import type { Signal } from 'prunelle'
import type { Tone } from './static'
import { signal } from 'prunelle'

export interface ToastAction {
  label: string
  onClick: () => void | Promise<void>
}

export interface ToastOptions {
  description?: string | undefined
  durationMs?: number | undefined
  action?: ToastAction | undefined
}

export interface ToastItem {
  id: string
  title: string
  description?: string | undefined
  tone: Tone
  action?: ToastAction | undefined
}

interface ToastTimer {
  h: ReturnType<typeof setTimeout> | undefined
  left: number
  at: number
}

interface ToastStore {
  i: Signal<ToastItem[]>
  t: Map<string, ToastTimer>
  s: number
}

const TOAST_KEY = Symbol.for('pru.ui.toasts')
// Signed 32-bit int max: larger values (including Infinity) overflow setTimeout to ~1 ms.
const MAX_TIMEOUT_MS = 2_147_483_647
let emptyToasts: Signal<ToastItem[]> | undefined

function getToastStore(): ToastStore | undefined {
  if (typeof document === 'undefined')
    return undefined
  const host = document as unknown as Record<symbol, ToastStore | undefined>
  return (host[TOAST_KEY] ??= { i: signal<ToastItem[]>([]), t: new Map(), s: 0 })
}

// An error stays until dismissed; the others stay long enough to read, about 60 ms per character.
function readingTime(tone: Tone, title: string, description = ''): number {
  if (tone === 'danger')
    return 0
  return Math.min(15_000, Math.max(4500, 1000 + (title.length + description.length) * 60))
}

function startTimer(timer: ToastTimer, id: string) {
  timer.at = Date.now()
  timer.h = setTimeout(() => toast.dismiss(id), Math.min(timer.left, MAX_TIMEOUT_MS))
}

function resolveOptions(
  descriptionOrOptions?: string | ToastOptions,
  durationOrOptions?: number | Omit<ToastOptions, 'description'>,
): ToastOptions {
  if (typeof descriptionOrOptions === 'object' && descriptionOrOptions !== null)
    return descriptionOrOptions
  if (typeof durationOrOptions === 'object' && durationOrOptions !== null)
    return { description: descriptionOrOptions, ...durationOrOptions }
  return { description: descriptionOrOptions, durationMs: durationOrOptions }
}

function pushToast(
  tone: Tone,
  title: string,
  descriptionOrOptions?: string | ToastOptions,
  durationOrOptions?: number | Omit<ToastOptions, 'description'>,
): string {
  const s = getToastStore()
  if (!s)
    return ''
  const opts = resolveOptions(descriptionOrOptions, durationOrOptions)
  const rawDuration = opts.durationMs === undefined ? readingTime(tone, title, opts.description) : opts.durationMs
  const id = `t-${++s.s}`
  // The timer exists before the item shows, so a Toaster that is hovered or focused pauses it at once.
  if (rawDuration > 0 && Number.isFinite(rawDuration)) {
    const timer: ToastTimer = { h: undefined, left: Math.min(rawDuration, MAX_TIMEOUT_MS), at: 0 }
    s.t.set(id, timer)
    startTimer(timer, id)
  }
  s.i.value = [...s.i.value, { id, title, description: opts.description, tone, action: opts.action }]
  return id
}

/** Cancels a single toast's dismiss timer without removing the toast (used while an action button runs). */
export function cancelToastTimer(id: string) {
  const s = getToastStore()
  if (!s)
    return
  clearTimeout(s.t.get(id)?.h)
  s.t.delete(id)
}

/** Stops every running dismiss timer, keeping the time each toast had left (the Toaster calls it on hover and focus). */
export function pauseToasts() {
  const now = Date.now()
  for (const timer of getToastStore()?.t.values() ?? []) {
    if (timer.h === undefined)
      continue
    clearTimeout(timer.h)
    timer.h = undefined
    timer.left = Math.max(0, timer.left - (now - timer.at))
  }
}

/** Restarts each paused dismiss timer with the time it had left. */
export function resumeToasts() {
  for (const [id, timer] of getToastStore()?.t ?? []) {
    if (timer.h === undefined)
      startTimer(timer, id)
  }
}

type ToastMethod = (
  title: string,
  descriptionOrOptions?: string | ToastOptions,
  durationOrOptions?: number | Omit<ToastOptions, 'description'>,
) => string

export const toast = {
  get items(): Signal<ToastItem[]> {
    return getToastStore()?.i ?? (emptyToasts ??= signal<ToastItem[]>([]))
  },
  show: ((title, desc, dur) => pushToast('neutral', title, desc, dur)) as ToastMethod,
  info: ((title, desc, dur) => pushToast('accent', title, desc, dur)) as ToastMethod,
  success: ((title, desc, dur) => pushToast('success', title, desc, dur)) as ToastMethod,
  warning: ((title, desc, dur) => pushToast('warning', title, desc, dur)) as ToastMethod,
  danger: ((title, desc, dur) => pushToast('danger', title, desc, dur)) as ToastMethod,
  error: ((title, desc, dur) => pushToast('danger', title, desc, dur)) as ToastMethod,
  dismiss(id: string) {
    const s = getToastStore()
    if (!s)
      return
    clearTimeout(s.t.get(id)?.h)
    s.t.delete(id)
    s.i.value = s.i.value.filter(x => x.id !== id)
  },
  clear() {
    const s = getToastStore()
    if (!s)
      return
    for (const timer of s.t.values())
      clearTimeout(timer.h)
    s.t.clear()
    s.i.value = []
  },
}
