/** @jsxImportSource prunelle */
// Interactive DataTable island powered by headless `createDataTable()` signals (sort, filter, select, paginate).

import type { DataTableState } from './table-state'
import { effect, signal } from 'prunelle'
import * as TABLE_LABELS from './labels/table'
import { createDataTable } from './table-state'

export interface DataTableColumn {
  key: string
  label: string
  sortable?: boolean | undefined
}

export interface DataTableProps {
  rows: Array<Record<string, string | number>>
  columns: DataTableColumn[]
  rowKey?: string | undefined
  /** Column whose value names a row's checkbox; the first column by default. */
  rowLabelKey?: string | undefined
  pageSize?: number | undefined
  /** Language of the sort order; `<html lang>` by default. */
  locale?: string | undefined
  /** Called with the selected row keys each time the selection changes. */
  onSelect?: ((keys: Array<string | number>) => void) | undefined
  searchable?: boolean | undefined
  selectable?: boolean | undefined
  caption?: string | undefined
  ariaLabel?: string | undefined
  placeholder?: string | undefined
  searchLabel?: string | undefined
  selectColumnLabel?: string | undefined
  selectRowLabel?: string | undefined
  selectAllLabel?: string | undefined
  ascendingLabel?: string | undefined
  descendingLabel?: string | undefined
  rowsLabel?: string | undefined
  selectedLabel?: string | undefined
  pageLabel?: string | undefined
  prevLabel?: string | undefined
  nextLabel?: string | undefined
  emptyLabel?: string | undefined
}

type Row = Record<string, string | number>

// Rows without a key, or sharing one, would select together: refuse them with the fix.
function checkedRows(rows: Row[], rowKey: string): Row[] {
  const seen = new Map<string, number>()
  for (const [i, row] of rows.entries()) {
    const key = row[rowKey]
    if (key === undefined || key === null || key === '')
      throw new Error(`prunelle: DataTable row ${i} has no "${rowKey}" value: give every row a unique "${rowKey}", or pass rowKey="<column>" naming a column that is unique.`)
    const first = seen.get(String(key))
    if (first !== undefined)
      throw new Error(`prunelle: DataTable rows ${first} and ${i} share the key "${String(key)}": pass rowKey="<column>" naming a column that is unique.`)
    seen.set(String(key), i)
  }
  return rows
}

// When a pager button disables itself, focus moves to the other one instead of falling to <body>.
function Pager({ table, pageLabel, prevLabel, nextLabel }: { table: DataTableState<Row>, pageLabel: string, prevLabel: string, nextLabel: string }) {
  const turn = (by: number, other: Element | null) => {
    table.page.value += by
    const page = table.page.peek()
    const total = table.totalPages.peek()
    const atEnd = by < 0 ? page <= 1 : page >= total
    const otherEnabled = by < 0 ? page < total : page > 1
    if (atEnd && otherEnabled && other instanceof HTMLButtonElement) {
      // Enable before focusing: delegated onClick runs inside batch(), so reactive `disabled` updates flush after turn() returns.
      other.disabled = false
      other.focus()
    }
  }
  return (
    <div data-part="pagination" data-layout="split">
      <span data-part="meta" role="status">
        {`${pageLabel} ${table.page.value} / ${table.totalPages.value}`}
      </span>
      <div data-layout="cluster">
        <button
          data-ui="button"
          data-variant="outline"
          data-size="sm"
          type="button"
          disabled={table.page.value <= 1}
          onClick={e => turn(-1, e.currentTarget.nextElementSibling)}
        >
          {prevLabel}
        </button>
        <button
          data-ui="button"
          data-variant="outline"
          data-size="sm"
          type="button"
          disabled={table.page.value >= table.totalPages.value}
          onClick={e => turn(1, e.currentTarget.previousElementSibling)}
        >
          {nextLabel}
        </button>
      </div>
    </div>
  )
}

export function DataTable(props: DataTableProps) {
  const rowKey = props.rowKey ?? 'id'
  const searchable = props.searchable ?? true
  const selectable = props.selectable ?? false
  const caption = props.caption
  const ariaLabel = props.ariaLabel
  const placeholder = props.placeholder ?? TABLE_LABELS.placeholder
  const searchLabel = props.searchLabel ?? TABLE_LABELS.search
  const selectColumnLabel = props.selectColumnLabel ?? TABLE_LABELS.selectColumn
  const selectRowLabel = props.selectRowLabel ?? TABLE_LABELS.selectRow
  const selectAllLabel = props.selectAllLabel ?? TABLE_LABELS.selectAll
  const ascendingLabel = props.ascendingLabel ?? TABLE_LABELS.ascending
  const descendingLabel = props.descendingLabel ?? TABLE_LABELS.descending
  const rowsLabel = props.rowsLabel ?? TABLE_LABELS.rows
  const selectedLabel = props.selectedLabel ?? TABLE_LABELS.selected
  const pageLabel = props.pageLabel ?? TABLE_LABELS.page
  const prevLabel = props.prevLabel ?? TABLE_LABELS.prev
  const nextLabel = props.nextLabel ?? TABLE_LABELS.next
  const emptyLabel = props.emptyLabel ?? TABLE_LABELS.empty
  const columns = props.columns
  const keyOf = (r: Row) => String(r[rowKey] ?? '')
  const labelKey = props.rowLabelKey ?? columns[0]?.key ?? rowKey
  const sortOf = (k: string) => (table.sortBy.value === k ? table.sortDir.value : undefined)
  // What a sort just changed, for screen readers: aria-sort alone changes silently.
  const said = signal('')

  const table = createDataTable({
    rows: () => checkedRows(props.rows, rowKey),
    getKey: keyOf,
    locale: props.locale,
    onSelect: props.onSelect,
    pageSize: props.pageSize ?? 10,
    searchText: r => columns.map(c => String(r[c.key] ?? '')).join(' '),
  })
  // The header checkbox covers the rows the filter shows.
  const shownKeys = () => table.filtered.value.map(keyOf)
  const allShownSelected = () => shownKeys().length > 0 && shownKeys().every(k => table.selected.value.has(k))
  const someShownSelected = () => shownKeys().some(k => table.selected.value.has(k))

  return (
    <div data-ui="datatable">
      {searchable && (
        <div data-part="toolbar" data-layout="split">
          <input
            data-part="search"
            type="search"
            aria-label={searchLabel}
            placeholder={placeholder}
            value={table.query.value}
            onInput={(e) => {
              table.query.value = e.currentTarget.value
              table.page.value = 1
            }}
          />
          <span data-part="meta" role="status" aria-live="polite">
            {`${table.filtered.value.length} ${rowsLabel}${selectable && table.selected.value.size > 0 ? ` · ${table.selected.value.size} ${selectedLabel}` : ''}`}
          </span>
        </div>
      )}

      <div data-part="scroll">
        <table data-ui="table" aria-label={caption ? undefined : ariaLabel}>
          {caption && <caption data-part="caption">{caption}</caption>}
          <thead>
            <tr>
              {selectable && (
                <th scope="col" data-part="select-col">
                  <span class="kui-sr-only">{selectColumnLabel}</span>
                  <input
                    type="checkbox"
                    aria-label={selectAllLabel}
                    disabled={table.filtered.value.length === 0}
                    checked={allShownSelected()}
                    ref={(el: HTMLInputElement) => effect(() => { el.indeterminate = someShownSelected() && !allShownSelected() })}
                    onChange={() => table.setSelected(shownKeys(), !allShownSelected())}
                  />
                </th>
              )}
              {columns.map(col => (
                <th
                  key={col.key}
                  scope="col"
                  aria-sort={col.sortable === false ? undefined : sortOf(col.key) === 'asc' ? 'ascending' : sortOf(col.key) === 'desc' ? 'descending' : 'none'}
                >
                  {col.sortable !== false
                    ? (
                        <button
                          type="button"
                          data-part="sort"
                          data-active={sortOf(col.key) ? 'true' : undefined}
                          onClick={() => {
                            table.toggleSort(col.key)
                            said.value = `${col.label}, ${table.sortDir.peek() === 'asc' ? ascendingLabel : descendingLabel}`
                          }}
                        >
                          {col.label}
                          <span aria-hidden="true">{sortOf(col.key) === 'asc' ? ' ↑' : sortOf(col.key) === 'desc' ? ' ↓' : ''}</span>
                        </button>
                      )
                    : col.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.visible.value.length === 0
              ? (
                  <tr data-part="empty">
                    <td colspan={Math.max(1, columns.length + (selectable ? 1 : 0))}>
                      {emptyLabel}
                    </td>
                  </tr>
                )
              : table.visible.value.map(row => (
                  <tr key={keyOf(row)} data-selected={table.isSelected(keyOf(row)) ? 'true' : undefined}>
                    {selectable && (
                      <td data-part="select-col">
                        <input
                          type="checkbox"
                          checked={table.isSelected(keyOf(row))}
                          aria-label={`${selectRowLabel} ${String(row[labelKey] ?? keyOf(row))}`}
                          onChange={() => table.toggleSelect(keyOf(row))}
                        />
                      </td>
                    )}
                    {columns.map(col => (
                      <td key={col.key}>{String(row[col.key] ?? '')}</td>
                    ))}
                  </tr>
                ))}
          </tbody>
        </table>
      </div>

      {table.totalPages.value > 1 && <Pager table={table} pageLabel={pageLabel} prevLabel={prevLabel} nextLabel={nextLabel} />}
      <span data-part="announce" class="kui-sr-only" role="status">{said.value}</span>
    </div>
  )
}
