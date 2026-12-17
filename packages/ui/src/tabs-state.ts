// Tabs behavior (roving arrow-key + Home/End navigation).

import type { Signal } from 'prunelle'
import { selector, signal } from 'prunelle'

export interface TabsBehavior {
  readonly active: Signal<string>
  select(id: string): void
  isActive(id: string): boolean
  onKeyDown(e: KeyboardEvent, ids: readonly string[]): void
}

export function handleTabKeyDown(e: KeyboardEvent, ids: readonly string[], currentId: string, onSelect: (id: string) => void): void {
  const idx = ids.indexOf(currentId)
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
  onSelect(ids[next]!)
  const tablist = (e.currentTarget as HTMLElement | null)?.closest('[role="tablist"]')
  const buttons = tablist?.querySelectorAll<HTMLElement>('[role="tab"]')
  buttons?.[next]?.focus()
}

export function createTabs(initial: string): TabsBehavior {
  const active = signal(initial)
  const sel = selector(() => active.value)

  return {
    active,
    select(id: string) { active.value = id },
    isActive: (id: string) => sel.is(id),
    onKeyDown(e: KeyboardEvent, ids: readonly string[]) {
      handleTabKeyDown(e, ids, active.value, id => { active.value = id })
    },
  }
}
