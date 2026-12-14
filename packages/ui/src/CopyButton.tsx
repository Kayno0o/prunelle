/** @jsxImportSource prunelle */
// Copies a value and says so twice: in the button's text and through a polite live region mounted up front.

import type { PrunelleChild } from 'prunelle'
import type { ButtonVariant, Size, Tone } from './static'
import { signal } from 'prunelle'
import { copyLabels } from './labels/copy'

export interface CopyButtonProps {
  value: string
  variant?: ButtonVariant | undefined
  tone?: Tone | undefined
  size?: Size | undefined
  /** The button's content (default: "Copy"). */
  children?: PrunelleChild | undefined
  copiedLabel?: string | undefined
  failedLabel?: string | undefined
  class?: string | undefined
}

const RESET_MS = 2000

export function CopyButton(props: CopyButtonProps) {
  const labels = copyLabels()
  const state = signal<'idle' | 'copied' | 'failed'>('idle')
  let timer: ReturnType<typeof setTimeout> | undefined
  const finish = (next: 'copied' | 'failed') => {
    state.value = next
    clearTimeout(timer)
    timer = setTimeout(() => { state.value = 'idle' }, RESET_MS)
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.value)
      finish('copied')
    }
    catch {
      finish('failed')
    }
  }
  const said = () => state.value === 'copied' ? (props.copiedLabel ?? labels.copied) : state.value === 'failed' ? (props.failedLabel ?? labels.failed) : ''

  return (
    <>
      <button
        data-ui="button"
        data-variant={props.variant ?? 'outline'}
        data-tone={props.tone}
        data-size={props.size}
        data-copied={state.value === 'copied' ? 'true' : undefined}
        class={props.class}
        type="button"
        onClick={copy}
      >
        {state.value === 'copied' ? (props.copiedLabel ?? labels.copied) : (props.children ?? labels.copy)}
      </button>
      <span class="pru-sr-only" role="status" aria-live="polite" aria-atomic="true">{said()}</span>
    </>
  )
}
