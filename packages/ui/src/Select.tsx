/** @jsxImportSource prunelle */
// Accessible custom Select (listbox) primitive with aria-activedescendant navigation. It renders a native <select> first, so a form posts the choice without JS, and keeps it as the hidden field once mounted.

import type { Signal } from 'prunelle'
import { onMount, signal } from 'prunelle'
import { createListPopup, nextUiId, useFieldContext } from './behaviors'
import { selectLabels } from './labels/select'

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean | undefined
}

export interface SelectProps {
  id?: string | undefined
  options: SelectOption[]
  value?: Signal<string> | undefined
  defaultValue?: string | undefined
  name?: string | undefined
  placeholder?: string | undefined
  ariaLabel?: string | undefined
  onChange?: ((value: string) => void) | undefined
}

export function Select(props: SelectProps) {
  const field = useFieldContext()
  const labels = selectLabels()
  const baseId = props.id ?? field?.id ?? nextUiId('pru-select')
  const triggerId = signal(props.id ?? field?.id ?? `${baseId}-trigger`)
  const describedBy = signal(field?.describedBy)
  const invalid = signal(field?.invalid ?? false)
  const required = signal(field?.required ?? false)
  const listboxId = `${baseId}-listbox`
  const optionId = (idx: number) => `${baseId}-opt-${idx}`
  const placeholder = () => props.placeholder ?? labels.placeholder

  const selected = props.value ?? signal(props.defaultValue ?? '')
  const currentLabel = () => props.options.find(o => o.value === selected.value)?.label ?? placeholder()

  const pick = (opt: SelectOption) => {
    if (opt.disabled)
      return
    selected.value = opt.value
    if (nativeEl)
      nativeEl.value = opt.value
    props.onChange?.(opt.value)
    popup.close(true)
  }

  const popup = createListPopup<SelectOption>({
    items: () => props.options,
    itemId: optionId,
    isDisabled: opt => Boolean(opt.disabled),
    onSelect: pick,
    initialIndex: () => props.options.findIndex(o => o.value === selected.value && !o.disabled),
  })

  let rootEl: HTMLElement | undefined
  const syncFieldLabel = (el: HTMLElement | undefined) => {
    if (!el || props.id || field)
      return
    const labelFor = el.closest('[data-ui="field"]')?.querySelector('label')?.htmlFor
    if (labelFor)
      triggerId.value = labelFor
  }
  // Until the island mounts, the native <select> is the control, so a page with JS off or still loading posts the user's choice.
  const enhanced = signal(false)
  let nativeEl: HTMLSelectElement | undefined
  onMount(() => {
    syncFieldLabel(rootEl)
    if (nativeEl) {
      if (nativeEl.value !== selected.value)
        selected.value = nativeEl.value // a choice made before the island mounted
      if (!field) {
        const desc = nativeEl.getAttribute('aria-describedby')
        if (desc)
          describedBy.value = desc
        if (nativeEl.getAttribute('aria-invalid') === 'true')
          invalid.value = true
        if (nativeEl.hasAttribute('required') || nativeEl.getAttribute('aria-required') === 'true')
          required.value = true
      }
      else if (field.required) {
        nativeEl.required = true
      }
    }
    enhanced.value = true
  })
  const hasEmptyOption = () => props.options.some(o => o.value === '')

  return (
    <div
      data-ui="select"
      data-enhanced={enhanced.value ? 'true' : undefined}
      data-state={popup.open.value ? 'open' : 'closed'}
      ref={(el) => {
        rootEl = el
        popup.setRoot(el)
        syncFieldLabel(el)
      }}
    >
      <button
        id={enhanced.value ? triggerId.value : undefined}
        hidden={!enhanced.value}
        data-part="trigger"
        type="button"
        role="combobox"
        aria-label={props.ariaLabel}
        aria-describedby={describedBy.value}
        aria-invalid={invalid.value ? 'true' : undefined}
        aria-required={required.value ? 'true' : undefined}
        aria-haspopup="listbox"
        aria-expanded={popup.open.value ? 'true' : 'false'}
        aria-controls={popup.open.value ? listboxId : undefined}
        aria-activedescendant={popup.activeDescendantId()}
        onClick={e => popup.toggle(e)}
        onKeyDown={e => popup.onTriggerKeyDown(e)}
      >
        <span data-part="value">{currentLabel()}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {popup.open.value && (
        <div
          id={listboxId}
          data-part="listbox"
          role="listbox"
          aria-label={props.ariaLabel}
          aria-labelledby={props.ariaLabel ? undefined : triggerId.value}
          popover="auto"
          ref={popup.mountPopup}
        >
          {props.options.map((opt, idx) => (
            <button
              key={opt.value}
              id={optionId(idx)}
              data-part="option"
              data-selected={selected.value === opt.value ? 'true' : undefined}
              data-highlighted={popup.highlighted.value === idx ? 'true' : undefined}
              role="option"
              type="button"
              tabindex={-1}
              disabled={opt.disabled}
              aria-disabled={opt.disabled ? 'true' : undefined}
              aria-selected={selected.value === opt.value ? 'true' : 'false'}
              onClick={() => pick(opt)}
            >
              <span>{opt.label}</span>
              <span aria-hidden="true">{selected.value === opt.value ? '✓' : ''}</span>
            </button>
          ))}
        </div>
      )}
      <select
        id={enhanced.value ? undefined : triggerId.value}
        aria-hidden={enhanced.value ? 'true' : undefined}
        tabindex={enhanced.value ? -1 : undefined}
        name={props.name}
        aria-label={props.ariaLabel}
        ref={(el) => { nativeEl = el }}
      >
        {!hasEmptyOption() && <option value="" selected={selected.value === ''}>{placeholder()}</option>}
        {props.options.map(opt => (
          <option key={opt.value} value={opt.value} disabled={opt.disabled} selected={selected.value === opt.value}>{opt.label}</option>
        ))}
      </select>
    </div>
  )
}
