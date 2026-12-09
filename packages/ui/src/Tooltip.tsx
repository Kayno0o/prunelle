/** @jsxImportSource prunelle */
// A short description of a control, shown on hover and on focus by CSS; the script only wires `aria-describedby` and lets Escape dismiss it, hovered or focused (WCAG 1.4.13).

import type { PrunelleChild } from 'prunelle'
import { onMount, useId } from 'prunelle'

export interface TooltipProps {
  /** A short plain text; the trigger keeps its own name. */
  label: string
  /** The trigger: one focusable control (a `Button`, a link). */
  children?: PrunelleChild | undefined
  class?: string | undefined
}

const FOCUSABLE = 'a[href],button,input,select,textarea,[tabindex]'

export function Tooltip(props: TooltipProps) {
  const id = useId('pru-tip')
  let root: HTMLElement | undefined
  onMount(() => {
    const trigger = root?.querySelector(FOCUSABLE)
    const described = new Set((trigger?.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean))
    trigger?.setAttribute('aria-describedby', [...described.add(id)].join(' '))
    // On the document, because Escape pressed while only hovering lands on the body.
    const dismiss = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && root?.matches(':hover, :focus-within') && !root.hasAttribute('data-dismissed')) {
        e.preventDefault()
        root.setAttribute('data-dismissed', '')
      }
    }
    document.addEventListener('keydown', dismiss)
    return () => document.removeEventListener('keydown', dismiss)
  })
  return (
    <span
      data-ui="tooltip"
      class={props.class}
      ref={(el) => { root = el }}
      onMouseLeave={e => e.currentTarget.removeAttribute('data-dismissed')}
      onFocusOut={e => e.currentTarget.removeAttribute('data-dismissed')}
    >
      {props.children}
      <span id={id} role="tooltip" data-part="bubble">{props.label}</span>
    </span>
  )
}
