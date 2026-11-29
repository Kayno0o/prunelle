// Browser-scoped reactive toast store with automatic, pausable & cancellable dismiss timers.

import type { Signal } from 'prunelle'
import type { Tone } from './static'
import { signal } from 'prunelle'

export interface ToastItem {
  id: string
  title: string
  description?: string | undefined
  tone: Tone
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
  timer.h = setTimeout(() => toast.dismiss(id), timer.left)
}

function pushToast(tone: Tone, title: string, description?: string, durationMs = readingTime(tone, title, description)): string {
  const s = getToastStore()
  if (!s)
    return ''
  const id = `t-${++s.s}`
  // The timer exists before the item shows, so a Toaster that is hovered or focused pauses it at once.
  if (durationMs > 0) {
    const timer: ToastTimer = { h: undefined, left: durationMs, at: 0 }
    s.t.set(id, timer)
    startTimer(timer, id)
  }
  s.i.value = [...s.i.value, { id, title, description, tone }]
  return id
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

export const toast = {
  get items(): Signal<ToastItem[]> {
    return getToastStore()?.i ?? (emptyToasts ??= signal<ToastItem[]>([]))
  },
  show: (title: string, description?: string, durationMs?: number) => pushToast('neutral', title, description, durationMs),
  info: (title: string, description?: string, durationMs?: number) => pushToast('accent', title, description, durationMs),
  success: (title: string, description?: string, durationMs?: number) => pushToast('success', title, description, durationMs),
  warning: (title: string, description?: string, durationMs?: number) => pushToast('warning', title, description, durationMs),
  danger: (title: string, description?: string, durationMs?: number) => pushToast('danger', title, description, durationMs),
  error: (title: string, description?: string, durationMs?: number) => pushToast('danger', title, description, durationMs),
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
