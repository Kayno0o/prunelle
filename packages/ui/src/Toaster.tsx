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

  let rootEl: HTMLElement | undefined
  let lastId = 0

  const announce = (items: typeof toast.items.value) => {
    if (!rootEl)
      return
    for (const item of items) {
      const seq = +item.id.slice(2)
      if (seq <= lastId)
        continue
      lastId = seq
      const el = rootEl.children[item.tone === 'danger' ? 1 : 0]
      if (!el)
        continue
      const text = item.description ? `${item.title} — ${item.description}` : item.title
      el.textContent = el.textContent === text ? `${text}\u00A0` : text
    }
  }

  // A toast pushed while the stack is hovered or focused waits too; each new toast updates its pre-mounted live region.
  effect(() => {
    const items = toast.items.value
    if (items.length > 0 && (hovered || focused))
      pauseToasts()
    announce(items)
  })

  // Closing the focused toast moves focus to the next one, else the previous one, else back where it came from.
  const closeOf = (el: Element | null) => el?.querySelector<HTMLElement>('[data-part="close"]')
  const close = (item: HTMLElement) => {
    const hadFocus = item.contains(document.activeElement)
    const sibling = closeOf(item.nextElementSibling) ?? closeOf(item.previousElementSibling)
    toast.dismiss(item.getAttribute('data-toast-id') ?? '')
    if (!hadFocus)
      return
    const target = sibling ?? returnTo
    if (target?.isConnected)
      target.focus()
    if (rootEl !== undefined && (!rootEl.contains(document.activeElement) || item.contains(document.activeElement))) {
      focused = false
      returnTo = null
      resume()
    }
  }

  return (
    <div
      data-ui="toaster"
      ref={(el) => {
        rootEl = el
        announce(toast.items.peek())
      }}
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
      <div class="pru-sr-only" role="status" aria-live="polite" aria-atomic="true" />
      <div class="pru-sr-only" role="alert" aria-live="assertive" aria-atomic="true" />
      {toast.items.value.map(item => (
        <div
          key={item.id}
          data-ui="toast"
          data-toast-id={item.id}
          data-tone={item.tone}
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
            onClick={e => close(e.currentTarget.parentElement!)}
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  )
}
