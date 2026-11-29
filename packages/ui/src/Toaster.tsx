/** @jsxImportSource prunelle */
// Live-region Toast stack driven by the reactive `toast` store.

import { effect, onCleanup } from 'prunelle'
import { toast } from './toast'

export interface ToasterProps {
  dismissLabel?: string | undefined
}

const TOAST_STORE_KEY = Symbol.for('pru.ui.toasts')
const RESUME_DURATION_MS = 4500

interface SharedToastTimers {
  t: Map<string, ReturnType<typeof setTimeout>>
}

function getTimerMap(): Map<string, ReturnType<typeof setTimeout>> | undefined {
  if (typeof document === 'undefined')
    return undefined
  return (document as unknown as Record<symbol, SharedToastTimers | undefined>)[TOAST_STORE_KEY]?.t
}

export function Toaster({ dismissLabel = 'Dismiss' }: ToasterProps = {}) {
  let hoveredToaster = false
  let focusedToaster = false
  const hoveredToasts = new Set<string>()
  const pausedIds = new Set<string>()

  const isPaused = () => hoveredToaster || focusedToaster || hoveredToasts.size > 0

  const pauseTimers = () => {
    const timers = getTimerMap()
    if (timers === undefined)
      return
    for (const item of toast.items.peek()) {
      const handle = timers.get(item.id)
      if (handle !== undefined) {
        clearTimeout(handle)
        timers.delete(item.id)
        pausedIds.add(item.id)
      }
    }
  }

  const resumeTimers = () => {
    if (isPaused())
      return
    const timers = getTimerMap()
    if (timers === undefined) {
      pausedIds.clear()
      return
    }
    const active = new Set(toast.items.peek().map(x => x.id))
    for (const id of pausedIds) {
      if (active.has(id) && !timers.has(id))
        timers.set(id, setTimeout(() => toast.dismiss(id), RESUME_DURATION_MS))
    }
    pausedIds.clear()
  }

  effect(() => {
    const items = toast.items.value
    if (items.length === 0)
      return
    if (isPaused())
      pauseTimers()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented)
        return
      const current = toast.items.peek()
      if (current.length === 0)
        return
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null
      const focusedId = activeEl?.closest?.('[data-ui="toast"]')?.getAttribute('data-toast-id')
      const targetId = focusedId && current.some(x => x.id === focusedId)
        ? focusedId
        : current[current.length - 1]!.id
      toast.dismiss(targetId)
    }
    document.addEventListener('keydown', onKeyDown)
    onCleanup(() => document.removeEventListener('keydown', onKeyDown))
  })

  return (
    <div
      data-ui="toaster"
      onMouseEnter={() => {
        hoveredToaster = true
        pauseTimers()
      }}
      onMouseLeave={() => {
        hoveredToaster = false
        resumeTimers()
      }}
      onFocusIn={() => {
        focusedToaster = true
        pauseTimers()
      }}
      onFocusOut={(e) => {
        const next = e.relatedTarget as Node | null
        if (next === null || !e.currentTarget.contains(next)) {
          focusedToaster = false
          resumeTimers()
        }
      }}
    >
      {toast.items.value.map(item => (
        <div
          key={item.id}
          data-ui="toast"
          data-toast-id={item.id}
          data-tone={item.tone}
          role={item.tone === 'danger' ? 'alert' : 'status'}
          aria-atomic="true"
          onMouseEnter={() => {
            hoveredToasts.add(item.id)
            pauseTimers()
          }}
          onMouseLeave={() => {
            hoveredToasts.delete(item.id)
            resumeTimers()
          }}
        >
          <div>
            <strong data-part="title">{item.title}</strong>
            {item.description && <p data-part="description">{item.description}</p>}
          </div>
          <button
            data-part="close"
            type="button"
            aria-label={dismissLabel}
            onClick={() => toast.dismiss(item.id)}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  )
}
