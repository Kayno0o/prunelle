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

export interface CommandSourceContext {
  signal: AbortSignal
}

export type CommandSource =
  | ((query: string, context: CommandSourceContext) => CommandItem[] | Promise<CommandItem[]>)
  | { search: (query: string, context: CommandSourceContext) => CommandItem[] | Promise<CommandItem[]> }

export interface CommandPaletteProps {
  id?: string | undefined
  items?: CommandItem[] | undefined
  /** Dynamic or lazy search source (invoked only once the palette opens, e.g. `createSearchSource()` from `@prunellejs/search/client`). */
  source?: CommandSource | undefined
  /** Debounce delay in ms applied to `source` lookups while typing (default `0`). */
  debounceMs?: number | undefined
  /** Dynamic action appended to the filtered list for the current query (reachable via arrows and Enter). */
  fallbackAction?: ((query: string) => CommandItem | null | undefined) | undefined
  /** Opens the palette on plain `/` when focus is outside inputs and no modal dialog is open. */
  slashShortcut?: boolean | undefined
  /** Additional plain-key triggers (e.g. `['/']`) ignored inside editable elements and modal dialogs. */
  shortcuts?: readonly string[] | undefined
  placeholder?: string | undefined
  inputLabel?: string | undefined
  ariaLabel?: string | undefined
  triggerLabel?: string | undefined
  emptyLabel?: string | undefined
  loadingLabel?: string | undefined
  noResultsLabel?: string | undefined
  resultLabel?: string | undefined
  resultsLabel?: string | undefined
  shortcutKey?: string | undefined
  open?: Signal<boolean> | undefined
  onSelect?: ((id: string) => void) | undefined
}

const isItemDisabled = (it: CommandItem) => Boolean(it.disabled)

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return value !== null && typeof value === 'object' && 'then' in value && typeof (value as { then?: unknown }).then === 'function'
}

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

interface SourceLoader {
  run(q: string, immediate?: boolean): void
  cancel(): void
}

function createSourceLoader(
  getSource: () => CommandSource | undefined,
  getDebounceMs: () => number,
  sourceItems: Signal<CommandItem[]>,
  loading: Signal<boolean>,
  onLoaded: () => void,
): SourceLoader {
  let seq = 0
  let controller: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const cancel = () => {
    seq++
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (controller !== undefined) {
      controller.abort()
      controller = undefined
    }
    loading.value = false
  }

  const settle = async (id: number, activeController: AbortController, promise: PromiseLike<CommandItem[]>) => {
    try {
      const results = await promise
      if (id === seq && !activeController.signal.aborted) {
        sourceItems.value = results
        loading.value = false
        onLoaded()
      }
    }
    catch {
      if (id === seq && !activeController.signal.aborted) {
        sourceItems.value = []
        loading.value = false
      }
    }
  }

  const invoke = (id: number, q: string) => {
    const source = getSource()
    if (!source) {
      loading.value = false
      return
    }
    const activeController = new AbortController()
    controller = activeController
    const ctx: CommandSourceContext = { signal: activeController.signal }
    const out = typeof source === 'function' ? source(q, ctx) : source.search(q, ctx)
    if (isPromiseLike<CommandItem[]>(out)) {
      loading.value = true
      void settle(id, activeController, out)
      return
    }
    if (id === seq && !activeController.signal.aborted) {
      sourceItems.value = out
      loading.value = false
      onLoaded()
    }
  }

  const run = (q: string, immediate = false) => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (controller !== undefined) {
      controller.abort()
      controller = undefined
    }
    const source = getSource()
    if (!source) {
      loading.value = false
      return
    }
    const id = ++seq
    const delay = immediate ? 0 : Math.max(0, getDebounceMs())
    if (delay > 0) {
      timer = setTimeout(() => {
        timer = undefined
        invoke(id, q)
      }, delay)
    }
    else {
      invoke(id, q)
    }
  }

  return { run, cancel }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element))
    return false
  if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null)
    return true
  return (target as HTMLElement).isContentEditable === true
}

function hasOpenModalDialog(doc: Document): boolean {
  for (const dialog of doc.querySelectorAll('dialog[open]')) {
    try {
      if (dialog.matches(':modal'))
        return true
    }
    catch {
      return true
    }
  }
  return false
}

// Returns the shortcut as `aria-keyshortcuts` names it: on the trigger (the dialog without one) for screen readers, and so an `interaction` island hydrates on the shortcut itself.
function bindPaletteShortcut(shortcutKey: string, plainKeys: readonly string[], isOpen: Signal<boolean>): string {
  const plainSet = new Set(plainKeys)
  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.key === 'Process')
        return
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === shortcutKey) {
        e.preventDefault()
        isOpen.value = !isOpen.value
        return
      }
      if (plainSet.size === 0 || isOpen.peek() || e.metaKey || e.ctrlKey || e.altKey || !plainSet.has(e.key))
        return
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement) || hasOpenModalDialog(document))
        return
      e.preventDefault()
      isOpen.value = true
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })
  const key = shortcutKey.toUpperCase()
  const base = `Control+${key} Meta+${key}`
  return plainKeys.length > 0 ? `${base} ${plainKeys.join(' ')}` : base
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

interface CommandListProps {
  listId: string
  inputLabel: string
  items: CommandItem[]
  activeIdx: Signal<number>
  optionId: (idx: number) => string
  onSelect: (item: CommandItem) => void
}

function CommandList(props: CommandListProps) {
  return (
    <div id={props.listId} data-part="list" role="listbox" aria-label={props.inputLabel}>
      {props.items.map((item, idx) => (
        <button
          key={item.id}
          id={props.optionId(idx)}
          type="button"
          role="option"
          tabindex={-1}
          disabled={item.disabled}
          aria-disabled={item.disabled ? 'true' : undefined}
          data-part="item"
          data-highlighted={props.activeIdx.value === idx ? 'true' : undefined}
          aria-selected={props.activeIdx.value === idx ? 'true' : 'false'}
          onMouseEnter={() => {
            if (!item.disabled)
              props.activeIdx.value = idx
          }}
          onClick={() => props.onSelect(item)}
        >
          <span data-part="item-label">{item.label}</span>
          {item.description && <span data-part="item-description">{item.description}</span>}
          {item.shortcut && <kbd data-part="kbd">{item.shortcut}</kbd>}
        </button>
      ))}
    </div>
  )
}

function CommandTrigger(props: { label: string, shortcuts: string, isOpen: Signal<boolean> }) {
  return (
    <button
      data-ui="button"
      data-variant="outline"
      data-part="trigger"
      type="button"
      aria-haspopup="dialog"
      aria-keyshortcuts={props.shortcuts}
      aria-expanded={props.isOpen.value ? 'true' : 'false'}
      onClick={() => { props.isOpen.value = true }}
    >
      {props.label}
    </button>
  )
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
  const loading = signal(false)
  const activeIdx = signal(findFirstEnabledIndex(staticItems(), isItemDisabled))
  let dialogEl: HTMLDialogElement | undefined
  let inputEl: HTMLInputElement | undefined

  const filtered = computed(() => {
    const base = filterStaticItems(staticItems(), query.value)
    const remote = sourceItems.value
    const list = remote.length ? (base.length ? [...base, ...remote] : remote) : base
    const fallback = props.fallbackAction?.(query.value)
    return fallback !== null && fallback !== undefined ? [...list, fallback] : list
  })

  const loader = createSourceLoader(
    () => props.source,
    () => props.debounceMs ?? 0,
    sourceItems,
    loading,
    () => {
      activeIdx.value = findFirstEnabledIndex(filtered.value, isItemDisabled)
    },
  )
  onMount(() => () => loader.cancel())

  const activeOptionId = () => {
    const list = filtered.value
    const idx = activeIdx.value
    return !isOpen.value || idx < 0 || idx >= list.length || list[idx]?.disabled ? undefined : optionId(idx)
  }

  const statusText = () => {
    if (!isOpen.value)
      return ''
    if (loading.value)
      return props.loadingLabel ?? labels.loading
    return countLabel(filtered.value.length, props.noResultsLabel ?? labels.noResults, props.resultLabel ?? labels.result, props.resultsLabel ?? labels.results)
  }

  const onOpened = () => {
    query.value = ''
    activeIdx.value = findFirstEnabledIndex(filtered.value, isItemDisabled)
    loader.run('', true)
    queueMicrotask(() => inputEl?.focus())
  }

  const plainKeys = [...new Set([...(props.slashShortcut ? ['/'] : []), ...(props.shortcuts ?? [])])]
  const keyShortcuts = bindPaletteShortcut((props.shortcutKey ?? 'k').toLowerCase(), plainKeys, isOpen)
  effect(() => {
    const open = isOpen.value
    if (!open)
      loader.cancel()
    syncDialogOpen(dialogEl, isOpen, open, onOpened)
  })
  keepActiveInView(isOpen, activeIdx, idx => dialogEl?.ownerDocument.getElementById(optionId(idx)))

  const runItem = (item: CommandItem) => selectCommandItem(item, isOpen, props.onSelect)

  return (
    <div data-ui="command-root" data-state={isOpen.value ? 'open' : 'closed'}>
      {triggerText() && <CommandTrigger label={triggerText()} shortcuts={keyShortcuts} isOpen={isOpen} />}
      <dialog
        data-ui="command"
        data-part="content"
        aria-label={props.ariaLabel ?? labels.palette}
        aria-keyshortcuts={triggerText() ? undefined : keyShortcuts}
        ref={(el) => {
          dialogEl = el
          syncDialogOpen(dialogEl, isOpen, isOpen.peek(), onOpened)
        }}
        onClose={() => {
          if (!dialogEl?.open) {
            loader.cancel()
            isOpen.value = false
          }
        }}
        onClick={(e) => {
          if (isDialogBackdropClick(e, dialogEl))
            isOpen.value = false
        }}
      >
        <div data-part="panel" aria-busy={loading.value ? 'true' : undefined}>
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
                loader.run(val)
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
          {loading.value && <p data-part="loading" role="status">{props.loadingLabel ?? labels.loading}</p>}
          {filtered.value.length > 0
            ? (
                <CommandList
                  listId={listId}
                  inputLabel={inputText()}
                  items={filtered.value}
                  activeIdx={activeIdx}
                  optionId={optionId}
                  onSelect={runItem}
                />
              )
            : !loading.value && (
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
