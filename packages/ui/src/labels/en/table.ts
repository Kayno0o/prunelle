export interface TableLabels {
  readonly placeholder: string
  readonly search: string
  readonly selectColumn: string
  readonly selectRow: string
  readonly selectAll: string
  readonly ascending: string
  readonly descending: string
  readonly rows: string
  readonly selected: string
  readonly page: string
  readonly prev: string
  readonly next: string
  readonly empty: string
}

export const LABELS: TableLabels = {
  placeholder: 'Filter rows...',
  search: 'Search',
  selectColumn: 'Select',
  selectRow: 'Select row',
  selectAll: 'Select all rows',
  ascending: 'ascending',
  descending: 'descending',
  rows: 'rows',
  selected: 'selected',
  page: 'Page',
  prev: 'Prev',
  next: 'Next',
  empty: 'No matching rows.',
}
