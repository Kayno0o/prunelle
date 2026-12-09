/** @jsxImportSource prunelle */
// A real `<input type="file">` laid over the drop zone: the keyboard and the picker work as they do everywhere, a form posts the files with JS off, and the script only filters what was chosen and says so.

import { signal } from 'prunelle'
import { filedropLabels } from './labels/filedrop'

export interface FileDropProps {
  name?: string | undefined
  /** As the input's `accept`: extensions (`.pdf`), types (`image/png`) or wildcards (`image/*`). */
  accept?: string | undefined
  /** The size cap of one file, in bytes. */
  maxSize?: number | undefined
  multiple?: boolean | undefined
  disabled?: boolean | undefined
  /** Replaces the prompt text. */
  label?: string | undefined
  /** The files that passed `accept` and `maxSize`. */
  onFiles?: ((files: File[]) => void) | undefined
  class?: string | undefined
}

const bytes = (n: number): string => n >= 1e6
  ? new Intl.NumberFormat(undefined, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 }).format(n / 1e6)
  : new Intl.NumberFormat(undefined, { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 0 }).format(Math.max(1, Math.round(n / 1e3)))

function acceptedType(file: File, accept: string | undefined): boolean {
  const rules = (accept ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean)
  const type = file.type.toLowerCase()
  const name = file.name.toLowerCase()
  return rules.length === 0 || rules.some(rule => rule.startsWith('.') ? name.endsWith(rule) : rule.endsWith('/*') ? type.startsWith(rule.slice(0, -1)) : type === rule)
}

export function FileDrop(props: FileDropProps) {
  const labels = filedropLabels()
  const selected = signal('')
  const problems = signal('')

  const choose = (input: HTMLInputElement) => {
    const files = [...input.files ?? []]
    const errors: string[] = []
    const kept = files.filter((file) => {
      if (!acceptedType(file, props.accept))
        errors.push(labels.wrongType.replace('{name}', file.name))
      else if (props.maxSize !== undefined && file.size > props.maxSize)
        errors.push(labels.tooLarge.replace('{name}', file.name).replace('{max}', bytes(props.maxSize)))
      else
        return true
      return false
    })
    if (kept.length !== files.length) {
      const transfer = new DataTransfer()
      for (const file of kept)
        transfer.items.add(file)
      input.files = transfer.files
    }
    problems.value = errors.join(' ')
    selected.value = kept.length === 0 ? '' : labels.selected.replace('{files}', kept.length > 3 ? labels.count.replace('{count}', String(kept.length)) : kept.map(f => f.name).join(', '))
    props.onFiles?.(kept)
  }

  return (
    <div
      data-ui="filedrop"
      class={props.class}
      data-disabled={props.disabled ? 'true' : undefined}
      onDragEnter={e => e.currentTarget.setAttribute('data-dragging', '')}
      onDragLeave={e => e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget) ? undefined : e.currentTarget.removeAttribute('data-dragging')}
      onDrop={e => e.currentTarget.removeAttribute('data-dragging')}
    >
      <label data-part="zone">
        <input
          type="file"
          name={props.name}
          accept={props.accept}
          multiple={props.multiple}
          disabled={props.disabled}
          onChange={e => choose(e.currentTarget)}
        />
        <span data-part="prompt">{props.label ?? labels.prompt}</span>
      </label>
      <p data-part="status" role="status">{selected.value}</p>
      <p data-part="error" role="alert">{problems.value}</p>
    </div>
  )
}
