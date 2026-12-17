/** @jsxImportSource prunelle */
// Interactive DataTable island powered by headless `createDataTable()` signals (sort, filter, select, paginate).

import type { PrunelleChild } from 'prunelle'
import type { TableLabels } from './labels/table'
import type { DataTableState } from './table-state'
import { signal } from 'prunelle'
import { tableLabels } from './labels/table'
import { createDataTable } from './table-state'

type DataTableRow = Record<string, unknown>

export interface DataTableColumn<T extends DataTableRow = Record<string, string | number>> {
  key: string
  label: string
  sortable?: boolean | undefined
  /** Custom cell renderer for links, badges, formatted dates, or interactive controls. */
  render?: ((row: T, index: number) => PrunelleChild) | undefined
}

export interface DataTableProps<T extends DataTableRow = Record<string, string | number>> {
  rows: T[]
  columns: DataTableColumn<T>[]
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

// Rows without a key, or sharing one, would select together: refuse them with the fix.
function checkedRows<T extends DataTableRow>(rows: T[], rowKey: string): T[] {
  const seen = new Map<string, number>()
  for (let i = 0; i < rows.length; i++) {
    const key = rows[i]![rowKey]
    if (key === undefined || key === null || key === '')
      throw new Error(`prunelle: DataTable row ${i} has no "${rowKey}" value: give every row a unique "${rowKey}", or pass rowKey="<column>" naming a column that is unique.`)
    const k = String(key)
    const first = seen.get(k)
    if (first !== undefined)
      throw new Error(`prunelle: DataTable rows ${first} and ${i} share the key "${k}": pass rowKey="<column>" naming a column that is unique.`)
    seen.set(k, i)
  }
  return rows
}

// When a pager button disables itself, focus moves to the other one instead of falling to <body>.
function Pager<T extends DataTableRow>(props: { table: DataTableState<T>, pageLabel: string, prevLabel: string, nextLabel: string }) {
  const turn = (by: number, other: Element | null) => {
    props.table.page.value += by
    const page = props.table.page.peek()
    const total = props.table.totalPages.peek()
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
        {`${props.pageLabel} ${props.table.page.value} / ${props.table.totalPages.value}`}
      </span>
      <div data-layout="cluster">
        <button
          data-ui="button"
          data-variant="outline"
          data-size="sm"
          type="button"
          disabled={props.table.page.value <= 1}
          onClick={e => turn(-1, e.currentTarget.nextElementSibling)}
        >
          {props.prevLabel}
        </button>
        <button
          data-ui="button"
          data-variant="outline"
          data-size="sm"
          type="button"
          disabled={props.table.page.value >= props.table.totalPages.value}
          onClick={e => turn(1, e.currentTarget.previousElementSibling)}
        >
          {props.nextLabel}
        </button>
      </div>
    </div>
  )
}

function TableToolbar<T extends DataTableRow>(props: { table: DataTableState<T>, dt: DataTableProps<T>, labels: TableLabels }) {
  return (
    <div data-part="toolbar" data-layout="split">
      <input
        data-part="search"
        type="search"
        aria-label={props.dt.searchLabel ?? props.labels.search}
        placeholder={props.dt.placeholder ?? props.labels.placeholder}
        value={props.table.query.value}
        onInput={(e) => {
          props.table.query.value = e.currentTarget.value
          props.table.page.value = 1
        }}
      />
      <span data-part="meta" role="status" aria-live="polite">
        {`${props.table.filtered.value.length} ${props.dt.rowsLabel ?? props.labels.rows}${props.dt.selectable && props.table.selected.value.size > 0 ? ` · ${props.table.selected.value.size} ${props.dt.selectedLabel ?? props.labels.selected}` : ''}`}
      </span>
    </div>
  )
}

export function DataTable<T extends DataTableRow = Record<string, string | number>>(props: DataTableProps<T>) {
  const labels = tableLabels()
  const rowKey = () => props.rowKey ?? 'id'
  const selectable = () => props.selectable ?? false
  const keyOf = (r: T): string | number => {
    const val = r[rowKey()]
    return typeof val === 'number' ? val : String(val ?? '')
  }
  const labelKey = () => props.rowLabelKey ?? props.columns[0]?.key ?? rowKey()
  const sortOf = (k: string) => (table.sortBy.value === k ? table.sortDir.value : undefined)
  // What a sort just changed, for screen readers: aria-sort alone changes silently.
  const said = signal('')

  const table = createDataTable<T>({
    rows: () => checkedRows(props.rows, rowKey()),
    getKey: keyOf,
    get locale() { return props.locale },
    onSelect: keys => props.onSelect?.(keys),
    get pageSize() { return props.pageSize ?? 10 },
    searchText: r => props.columns.map(c => String(r[c.key] ?? '')).join(' '),
  })
  // The header checkbox covers the rows the filter shows.
  const shownKeys = () => table.filtered.value.map(keyOf)
  const allShownSelected = () => shownKeys().length > 0 && shownKeys().every(k => table.selected.value.has(k))
  const someShownSelected = () => shownKeys().some(k => table.selected.value.has(k))

  return (
    <div data-ui="datatable">
      {(props.searchable ?? true) && <TableToolbar table={table} dt={props} labels={labels} />}

      <div data-part="scroll">
        <table data-ui="table" aria-label={props.caption ? undefined : props.ariaLabel}>
          {props.caption && <caption data-part="caption">{props.caption}</caption>}
          <thead>
            <tr>
              {selectable() && (
                <th scope="col" data-part="select-col">
                  <span class="pru-sr-only">{props.selectColumnLabel ?? labels.selectColumn}</span>
                  <input
                    type="checkbox"
                    aria-label={props.selectAllLabel ?? labels.selectAll}
                    disabled={table.filtered.value.length === 0}
                    checked={allShownSelected()}
                    indeterminate={someShownSelected() && !allShownSelected()}
                    onChange={() => table.setSelected(shownKeys(), !allShownSelected())}
                  />
                </th>
              )}
              {props.columns.map(col => (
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
                            said.value = `${col.label}, ${table.sortDir.peek() === 'asc' ? (props.ascendingLabel ?? labels.ascending) : (props.descendingLabel ?? labels.descending)}`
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
            {table.visible.value.length === 0 && (
              <tr data-part="empty">
                <td colspan={Math.max(1, props.columns.length + (selectable() ? 1 : 0))}>
                  {props.emptyLabel ?? labels.empty}
                </td>
              </tr>
            )}
            {table.visible.value.map((row, index) => (
              <tr key={String(keyOf(row))} data-selected={table.isSelected(keyOf(row)) ? 'true' : undefined}>
                {selectable() && (
                  <td data-part="select-col">
                    <input
                      type="checkbox"
                      checked={table.isSelected(keyOf(row))}
                      aria-label={`${props.selectRowLabel ?? labels.selectRow} ${String(row[labelKey()] ?? keyOf(row))}`}
                      onChange={() => table.toggleSelect(keyOf(row))}
                    />
                  </td>
                )}
                {props.columns.map(col => (
                  <td key={col.key}>{col.render ? col.render(row, index) : String(row[col.key] ?? '')}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {table.totalPages.value > 1 && (
        <Pager
          table={table}
          pageLabel={props.pageLabel ?? labels.page}
          prevLabel={props.prevLabel ?? labels.prev}
          nextLabel={props.nextLabel ?? labels.next}
        />
      )}
      <span data-part="announce" class="pru-sr-only" role="status">{said.value}</span>
    </div>
  )
}
