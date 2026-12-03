/** @jsxImportSource prunelle */
// Accessible Cmd+K / Ctrl+K CommandPalette built on native `<dialog>` + fine-grained signals.

import type { Signal } from 'prunelle'
import { computed, effect, onMount, signal } from 'prunelle'
import { findFirstEnabledIndex, handleListKeyDown, isDialogBackdropClick, navigateSafeHref, nextUiId, syncDialogOpen } from './behaviors'
import { foldText } from './fold'
import { paletteLabels } from './labels/palette'

export interface CommandItem {
  id: string
  label: string
  description?: string | undefined
  group?: string | undefined
  shortcut?: string | undefined
  href?: string | undefined
  disabled?: boolean | undefined
  onSelect?: (() => void) | undefined
}

export type CommandSource =
  | ((query: string) => CommandItem[] | Promise<CommandItem[]>)
  | { search: (query: string) => CommandItem[] | Promise<CommandItem[]> }

export interface CommandPaletteProps {
  id?: string | undefined
  items?: CommandItem[] | undefined
  /** Dynamic or lazy search source (invoked only once the palette opens, e.g. `createSearchSource()` from `@prunellejs/search/client`). */
  source?: CommandSource | undefined
  placeholder?: string | undefined
  inputLabel?: string | undefined
  ariaLabel?: string | undefined
  triggerLabel?: string | undefined
  emptyLabel?: string | undefined
  noResultsLabel?: string | undefined
  resultLabel?: string | undefined
  resultsLabel?: string | undefined
  shortcutKey?: string | undefined
  open?: Signal<boolean> | undefined
  onSelect?: ((id: string) => void) | undefined
}

const isItemDisabled = (it: CommandItem) => Boolean(it.disabled)

function filterStaticItems(items: CommandItem[], rawQuery: string): CommandItem[] {
  const q = foldText(rawQuery.trim())
  if (!q)
    return items
  return items.filter(it =>
    foldText(it.label).includes(q)
    || (it.group !== undefined && foldText(it.group).includes(q))
    || (it.description !== undefined && foldText(it.description).includes(q)),
  )
}

function createSourceLoader(
  getSource: () => CommandSource | undefined,
  sourceItems: Signal<CommandItem[]>,
  onLoaded: () => void,
): (q: string) => void {
  let seq = 0
  return (q: string) => {
    const source = getSource()
    if (!source)
      return
    const id = ++seq
    const out = typeof source === 'function' ? source(q) : source.search(q)
    Promise.resolve(out).then(
      (results) => {
        if (id === seq) {
          sourceItems.value = results
          onLoaded()
        }
      },
      () => {
        if (id === seq)
          sourceItems.value = []
      },
    )
  }
}

// Returns the shortcut as `aria-keyshortcuts` names it: on the trigger (the dialog without one) for screen readers, and so an `interaction` island hydrates on the shortcut itself.
function bindPaletteShortcut(shortcutKey: string, isOpen: Signal<boolean>): string {
  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === shortcutKey) {
        e.preventDefault()
        isOpen.value = !isOpen.value
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })
  const key = shortcutKey.toUpperCase()
  return `Control+${key} Meta+${key}`
}

function keepActiveInView(isOpen: Signal<boolean>, activeIdx: Signal<number>, option: (idx: number) => Element | null | undefined): void {
  effect(() => {
    const idx = activeIdx.value
    if (isOpen.value && idx >= 0)
      option(idx)?.scrollIntoView({ block: 'nearest' })
  })
}

function countLabel(n: number, none: string, one: string, many: string): string {
  return n === 0 ? none : n === 1 ? `1 ${one}` : `${n} ${many}`
}

function selectCommandItem(item: CommandItem, isOpen: Signal<boolean>, onSelect?: (id: string) => void): void {
  if (item.disabled)
    return
  isOpen.value = false
  item.onSelect?.()
  onSelect?.(item.id)
  if (item.href)
    navigateSafeHref(item.href)
}

export function CommandPalette(props: CommandPaletteProps) {
  const labels = paletteLabels()
  const baseId = props.id ?? nextUiId('pru-cmd')
  const listId = `${baseId}-list`
  const optionId = (idx: number) => `${baseId}-opt-${idx}`
  const staticItems = () => props.items ?? []
  const triggerText = () => props.triggerLabel ?? labels.trigger
  const inputText = () => props.inputLabel ?? labels.input

  const isOpen = props.open ?? signal(false)
  const query = signal('')
  const sourceItems = signal<CommandItem[]>([])
  const activeIdx = signal(findFirstEnabledIndex(staticItems(), isItemDisabled))
  let dialogEl: HTMLDialogElement | undefined
  let inputEl: HTMLInputElement | undefined

  const filtered = computed(() => {
    const base = filterStaticItems(staticItems(), query.value)
    const remote = sourceItems.value
    return remote.length ? (base.length ? [...base, ...remote] : remote) : base
  })

  const refreshSource = createSourceLoader(() => props.source, sourceItems, () => {
    activeIdx.value = findFirstEnabledIndex(filtered.value, isItemDisabled)
  })

  const activeOptionId = () => {
    const list = filtered.value
    const idx = activeIdx.value
    return !isOpen.value || idx < 0 || idx >= list.length || list[idx]?.disabled ? undefined : optionId(idx)
  }

  const statusText = () => isOpen.value
    ? countLabel(filtered.value.length, props.noResultsLabel ?? labels.noResults, props.resultLabel ?? labels.result, props.resultsLabel ?? labels.results)
    : ''

  const onOpened = () => {
    query.value = ''
    activeIdx.value = findFirstEnabledIndex(staticItems(), isItemDisabled)
    refreshSource('')
    queueMicrotask(() => inputEl?.focus())
  }

  const keyShortcuts = bindPaletteShortcut((props.shortcutKey ?? 'k').toLowerCase(), isOpen)
  effect(() => { syncDialogOpen(dialogEl, isOpen, isOpen.value, onOpened) })
  keepActiveInView(isOpen, activeIdx, idx => dialogEl?.ownerDocument.getElementById(optionId(idx)))

  const runItem = (item: CommandItem) => selectCommandItem(item, isOpen, props.onSelect)

  return (
    <div data-ui="command-root" data-state={isOpen.value ? 'open' : 'closed'}>
      {triggerText() && (
        <button
          data-ui="button"
          data-variant="outline"
          data-part="trigger"
          type="button"
          aria-haspopup="dialog"
          aria-keyshortcuts={keyShortcuts}
          aria-expanded={isOpen.value ? 'true' : 'false'}
          onClick={() => { isOpen.value = true }}
        >
          {triggerText()}
        </button>
      )}
      <dialog
        data-ui="command"
        data-part="content"
        aria-label={props.ariaLabel ?? labels.palette}
        aria-keyshortcuts={triggerText() ? undefined : keyShortcuts}
        ref={(el) => {
          dialogEl = el
          syncDialogOpen(dialogEl, isOpen, isOpen.peek(), onOpened)
        }}
        onClose={() => { isOpen.value = false }}
        onClick={(e) => {
          if (isDialogBackdropClick(e, dialogEl))
            isOpen.value = false
        }}
      >
        <div data-part="panel">
          <div data-part="input-wrap">
            <input
              ref={(el) => { inputEl = el }}
              data-part="input"
              type="text"
              role="combobox"
              aria-label={inputText()}
              aria-expanded={isOpen.value ? 'true' : 'false'}
              aria-autocomplete="list"
              aria-controls={filtered.value.length > 0 ? listId : undefined}
              aria-activedescendant={activeOptionId()}
              placeholder={props.placeholder ?? labels.placeholder}
              value={query.value}
              onInput={(e) => {
                const val = e.currentTarget.value
                query.value = val
                activeIdx.value = findFirstEnabledIndex(filtered.value, isItemDisabled)
                refreshSource(val)
              }}
              onKeyDown={(e) => {
                handleListKeyDown(e, {
                  items: () => filtered.value,
                  activeIndex: activeIdx,
                  isDisabled: isItemDisabled,
                  onSelect: runItem,
                  onClose: () => { isOpen.value = false },
                  selectOnSpace: false,
                  homeEnd: false,
                  closeOnTab: false,
                })
              }}
            />
          </div>
          {filtered.value.length > 0
            ? (
                <div id={listId} data-part="list" role="listbox" aria-label={inputText()}>
                  {filtered.value.map((item, idx) => (
                    <button
                      key={item.id}
                      id={optionId(idx)}
                      type="button"
                      role="option"
                      tabindex={-1}
                      disabled={item.disabled}
                      aria-disabled={item.disabled ? 'true' : undefined}
                      data-part="item"
                      data-highlighted={activeIdx.value === idx ? 'true' : undefined}
                      aria-selected={activeIdx.value === idx ? 'true' : 'false'}
                      onMouseEnter={() => {
                        if (!item.disabled)
                          activeIdx.value = idx
                      }}
                      onClick={() => runItem(item)}
                    >
                      <span data-part="item-label">{item.label}</span>
                      {item.description && <span data-part="item-description">{item.description}</span>}
                      {item.shortcut && <kbd data-part="kbd">{item.shortcut}</kbd>}
                    </button>
                  ))}
                </div>
              )
            : (
                <p data-part="empty">{props.emptyLabel ?? labels.empty}</p>
              )}
          <div class="pru-sr-only" role="status" aria-live="polite" aria-atomic="true">
            {statusText()}
          </div>
        </div>
      </dialog>
    </div>
  )
}
