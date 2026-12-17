/** @jsxImportSource prunelle */
// Live-region Toast stack driven by the reactive `toast` store.

import type { ToastItem } from './toast'
import { effect, signal } from 'prunelle'
import { toasterLabels } from './labels/toaster'
import { cancelToastTimer, pauseToasts, resumeToasts, toast } from './toast'

export interface ToasterProps {
  dismissLabel?: string | undefined
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return value !== null && typeof value === 'object' && 'then' in value && typeof (value as { then?: unknown }).then === 'function'
}

interface ToastRowProps {
  item: ToastItem
  isPending: boolean
  dismissLabel: string
  onAction: (item: ToastItem, toastEl: HTMLElement) => void
  onClose: (toastEl: HTMLElement) => void
}

function ToastRow(props: ToastRowProps) {
  return (
    <div
      data-ui="toast"
      data-toast-id={props.item.id}
      data-tone={props.item.tone}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented)
          return
        e.preventDefault()
        props.onClose(e.currentTarget)
      }}
    >
      <div>
        <strong data-part="title">{props.item.title}</strong>
        {props.item.description && <p data-part="description">{props.item.description}</p>}
      </div>
      {props.item.action && (
        <button
          data-part="action"
          type="button"
          disabled={props.isPending}
          aria-busy={props.isPending ? 'true' : undefined}
          onClick={e => props.onAction(props.item, e.currentTarget.closest<HTMLElement>('[data-ui="toast"]')!)}
        >
          {props.item.action.label}
        </button>
      )}
      <button
        data-part="close"
        type="button"
        aria-label={props.dismissLabel}
        onClick={e => props.onClose(e.currentTarget.closest<HTMLElement>('[data-ui="toast"]')!)}
      />
    </div>
  )
}

export function Toaster(props: ToasterProps = {}) {
  const labels = toasterLabels()
  let hovered = false
  let focused = false
  // Where focus was before it entered the toaster, given back when the last toast closes.
  let returnTo: HTMLElement | null = null
  const pending = signal<ReadonlySet<string>>(new Set())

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
  const close = (item: HTMLElement, forceFocus = false, savedReturnTo: HTMLElement | null = null) => {
    const hadFocus = forceFocus || item.contains(document.activeElement)
    const sibling = closeOf(item.nextElementSibling) ?? closeOf(item.previousElementSibling)
    toast.dismiss(item.getAttribute('data-toast-id') ?? '')
    if (!hadFocus)
      return
    const target = sibling ?? returnTo ?? savedReturnTo
    if (target?.isConnected)
      target.focus()
    if (rootEl !== undefined && (!rootEl.contains(document.activeElement) || item.contains(document.activeElement))) {
      focused = false
      returnTo = null
      resume()
    }
  }

  const finishAction = (id: string, toastEl: HTMLElement, hadFocus: boolean, savedReturnTo: HTMLElement | null) => {
    const after = new Set(pending.peek())
    if (after.delete(id))
      pending.value = after
    if (toast.items.peek().some(t => t.id === id))
      close(toastEl, hadFocus, savedReturnTo)
  }

  const awaitAction = async (id: string, toastEl: HTMLElement, promise: PromiseLike<void>, hadFocus: boolean, savedReturnTo: HTMLElement | null) => {
    try {
      await promise
    }
    finally {
      finishAction(id, toastEl, hadFocus, savedReturnTo)
    }
  }

  const runAction = (item: ToastItem, toastEl: HTMLElement) => {
    if (item.action === undefined || pending.peek().has(item.id))
      return
    cancelToastTimer(item.id)
    // Capture focus ownership before disabling the button blurs it.
    const hadFocus = toastEl.contains(document.activeElement)
    const savedReturnTo = returnTo
    let result: void | Promise<void>
    try {
      result = item.action.onClick()
    }
    catch (err) {
      finishAction(item.id, toastEl, hadFocus, savedReturnTo)
      throw err
    }
    if (isPromiseLike(result)) {
      const next = new Set(pending.peek())
      next.add(item.id)
      pending.value = next
      void awaitAction(item.id, toastEl, result, hadFocus, savedReturnTo)
    }
    else {
      finishAction(item.id, toastEl, hadFocus, savedReturnTo)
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
          if (pending.peek().size === 0)
            returnTo = null
          resume()
        }
      }}
    >
      <div class="pru-sr-only" role="status" aria-live="polite" aria-atomic="true" />
      <div class="pru-sr-only" role="alert" aria-live="assertive" aria-atomic="true" />
      {toast.items.value.map(item => (
        <ToastRow
          key={item.id}
          item={item}
          isPending={pending.value.has(item.id)}
          dismissLabel={props.dismissLabel ?? labels.dismiss}
          onAction={runAction}
          onClose={el => close(el)}
        />
      ))}
    </div>
  )
}
