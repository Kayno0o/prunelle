/** @jsxImportSource prunelle */
// Accessible confirmation dialog built on ControlledDialog with async pending state and EN/FR defaults.

import type { PrunelleChild, Signal } from 'prunelle'
import type { ButtonVariant, Tone } from './static'
import { signal } from 'prunelle'
import { ControlledDialog } from './Dialog'
import { dialogLabels } from './labels/dialog'
import { Button } from './static'

export type ConfirmTone = 'danger' | 'primary' | 'default'

export interface ConfirmDialogProps {
  id?: string | undefined
  open: Signal<boolean>
  title: string
  message?: PrunelleChild | undefined
  children?: PrunelleChild | undefined
  confirmLabel?: string | undefined
  cancelLabel?: string | undefined
  closeLabel?: string | undefined
  /** Visual emphasis of the confirm button: `'danger'` (default), `'primary'`, or `'default'`. */
  tone?: ConfirmTone | undefined
  busy?: boolean | Signal<boolean> | undefined
  onConfirm: () => void | Promise<void>
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return value !== null && typeof value === 'object' && 'then' in value && typeof (value as { then?: unknown }).then === 'function'
}

function confirmButtonStyle(tone: ConfirmTone): { variant: ButtonVariant, tone: Tone } {
  if (tone === 'default')
    return { variant: 'outline', tone: 'neutral' }
  return { variant: 'solid', tone: tone === 'primary' ? 'accent' : 'danger' }
}

export function ConfirmDialog(props: ConfirmDialogProps) {
  const labels = dialogLabels()
  const pending = signal(false)

  const isBusy = () => {
    if (pending.value)
      return true
    if (typeof props.busy === 'boolean')
      return props.busy
    return props.busy?.value ?? false
  }

  const runAsync = async (promise: PromiseLike<void>) => {
    pending.value = true
    try {
      await promise
      pending.value = false
      props.open.value = false
    }
    catch {
      pending.value = false
    }
  }

  const handleConfirm = () => {
    if (isBusy())
      return
    const result = props.onConfirm()
    if (isPromiseLike(result))
      void runAsync(result)
    else
      props.open.value = false
  }

  const style = () => confirmButtonStyle(props.tone ?? 'danger')

  return (
    <ControlledDialog
      id={props.id}
      open={props.open}
      title={props.title}
      closeLabel={props.closeLabel}
    >
      {props.message !== undefined && <p data-part="message">{props.message}</p>}
      {props.children}
      <footer data-part="footer" data-layout="cluster">
        <Button
          data-part="cancel"
          type="button"
          variant="outline"
          disabled={isBusy()}
          onClick={() => {
            if (!isBusy())
              props.open.value = false
          }}
        >
          {props.cancelLabel ?? labels.cancel}
        </Button>
        <Button
          data-part="confirm"
          type="button"
          variant={style().variant}
          tone={style().tone}
          disabled={isBusy()}
          aria-busy={isBusy() ? 'true' : undefined}
          onClick={handleConfirm}
        >
          {props.confirmLabel ?? labels.confirm}
        </Button>
      </footer>
    </ControlledDialog>
  )
}
