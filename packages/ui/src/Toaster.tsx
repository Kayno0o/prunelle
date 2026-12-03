/** @jsxImportSource prunelle */
// Live-region Toast stack driven by the reactive `toast` store.

import { effect } from 'prunelle'
import { toasterLabels } from './labels/toaster'
import { pauseToasts, resumeToasts, toast } from './toast'

export interface ToasterProps {
  dismissLabel?: string | undefined
}

export function Toaster(props: ToasterProps = {}) {
  const labels = toasterLabels()
  let hovered = false
  let focused = false
  // Where focus was before it entered the toaster, given back when the last toast closes.
  let returnTo: HTMLElement | null = null

  const resume = () => {
    if (!hovered && !focused)
      resumeToasts()
  }

  // A toast pushed while the stack is hovered or focused waits too.
  effect(() => {
    if (toast.items.value.length > 0 && (hovered || focused))
      pauseToasts()
  })

  // Closing the focused toast moves focus to the next one, else the previous one, else back where it came from.
  const close = (item: HTMLElement) => {
    const root = item.closest<HTMLElement>('[data-ui="toaster"]')
    const hadFocus = item.contains(document.activeElement)
    const sibling = (item.nextElementSibling ?? item.previousElementSibling)?.querySelector<HTMLElement>('[data-part="close"]')
    toast.dismiss(item.getAttribute('data-toast-id') ?? '')
    if (!hadFocus)
      return
    const target = sibling ?? returnTo
    if (target?.isConnected)
      target.focus()
    if (root !== null && (!root.contains(document.activeElement) || item.contains(document.activeElement))) {
      focused = false
      returnTo = null
      resume()
    }
  }

  return (
    <div
      data-ui="toaster"
      onMouseEnter={() => {
        hovered = true
        pauseToasts()
      }}
      onMouseLeave={() => {
        hovered = false
        resume()
      }}
      onFocusIn={(e) => {
        const from = e.relatedTarget
        if (from instanceof HTMLElement && !e.currentTarget.contains(from))
          returnTo = from
        focused = true
        pauseToasts()
      }}
      onFocusOut={(e) => {
        const next = e.relatedTarget as Node | null
        if (next === null || !e.currentTarget.contains(next)) {
          focused = false
          returnTo = null
          resume()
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
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || e.defaultPrevented)
              return
            e.preventDefault()
            close(e.currentTarget)
          }}
        >
          <div>
            <strong data-part="title">{item.title}</strong>
            {item.description && <p data-part="description">{item.description}</p>}
          </div>
          <button
            data-part="close"
            type="button"
            aria-label={props.dismissLabel ?? labels.dismiss}
            onClick={e => close(e.currentTarget.closest<HTMLElement>('[data-ui="toast"]')!)}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  )
}
