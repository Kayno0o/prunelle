/** @jsxImportSource prunelle */
// Accessible Tabs primitive with rich labels, controlled/uncontrolled/signal state, optional decoupled panels, and roving keyboard navigation.

import type { PrunelleChild, Signal } from 'prunelle'
import { computed } from 'prunelle'
import { nextUiId } from './behaviors'
import { createTabs } from './tabs-state'

export interface TabDef {
  id: string
  label: PrunelleChild | (() => PrunelleChild)
  /** Omit to render a decoupled tablist without tabpanel elements or `aria-controls`. */
  content?: PrunelleChild | (() => PrunelleChild) | undefined
}

export interface TabsProps {
  id?: string | undefined
  items: TabDef[]
  defaultValue?: string | undefined
  /** Controlled active tab ID (plain string or reactive Signal). */
  value?: string | Signal<string> | undefined
  /** Controlled active tab Signal (alias for passing a Signal to `value`). */
  active?: Signal<string> | undefined
  /** Called whenever a tab is selected via click or keyboard navigation. */
  onChange?: ((id: string) => void) | undefined
  label?: string | undefined
  class?: string | undefined
}

function isSignal(value: unknown): value is Signal<string> {
  return typeof value === 'object' && value !== null && 'value' in value && 'peek' in value
}

export function Tabs(props: TabsProps) {
  const baseId = props.id ?? nextUiId('pru-tabs')
  const uncontrolled = createTabs(props.defaultValue ?? '')
  // Lazy computed evaluates `props.items` once per update inside JSX so JSX labels/content are never constructed before hydration enters the list or duplicated across triggers and panels.
  const items = computed(() => props.items)
  const itemIds = computed(() => items.value.map(i => i.id))
  const firstId = () => itemIds.value[0] ?? ''

  const activeId = (): string => {
    if (props.active !== undefined)
      return props.active.value
    if (isSignal(props.value))
      return props.value.value
    if (props.value !== undefined)
      return props.value
    return uncontrolled.active.value || firstId()
  }

  const isActive = (id: string): boolean => {
    if (props.active === undefined && props.value === undefined) {
      const cur = uncontrolled.active.value
      return cur ? uncontrolled.isActive(id) : id === firstId()
    }
    return activeId() === id
  }

  const select = (id: string) => {
    if (props.active !== undefined)
      props.active.value = id
    else if (isSignal(props.value))
      props.value.value = id
    else if (props.value === undefined)
      uncontrolled.select(id)
    props.onChange?.(id)
  }

  const onKeyDown = (e: KeyboardEvent) => {
    const ids = itemIds.peek()
    const idx = ids.indexOf(activeId())
    if (idx === -1 || ids.length === 0)
      return
    let next = -1
    if (e.key === 'ArrowRight') next = (idx + 1) % ids.length
    else if (e.key === 'ArrowLeft') next = (idx - 1 + ids.length) % ids.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = ids.length - 1
    if (next === -1)
      return
    e.preventDefault()
    select(ids[next]!)
    const tablist = (e.currentTarget as HTMLElement | null)?.closest('[role="tablist"]')
    const buttons = tablist?.querySelectorAll<HTMLElement>('[role="tab"]')
    buttons?.[next]?.focus()
  }

  return (
    <div data-ui="tabs" class={props.class}>
      <div data-part="list" role="tablist" aria-label={props.label}>
        {items.value.map(item => (
          <button
            key={item.id}
            id={`${baseId}-tab-${item.id}`}
            data-part="trigger"
            data-state={isActive(item.id) ? 'active' : 'inactive'}
            role="tab"
            type="button"
            aria-selected={isActive(item.id) ? 'true' : 'false'}
            aria-controls={item.content !== undefined ? `${baseId}-panel-${item.id}` : undefined}
            tabIndex={isActive(item.id) ? 0 : -1}
            onClick={() => select(item.id)}
            onKeyDown={onKeyDown}
          >
            {typeof item.label === 'function' ? item.label() : item.label}
          </button>
        ))}
      </div>
      {items.value.filter(item => item.content !== undefined).map(item => (
        <div
          key={item.id}
          id={`${baseId}-panel-${item.id}`}
          data-part="panel"
          data-state={isActive(item.id) ? 'active' : 'inactive'}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${item.id}`}
          tabIndex={0}
          hidden={!isActive(item.id)}
        >
          {typeof item.content === 'function' ? item.content() : item.content}
        </div>
      ))}
    </div>
  )
}
