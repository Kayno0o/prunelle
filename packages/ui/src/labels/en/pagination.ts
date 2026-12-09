export interface PaginationLabels {
  readonly label: string
  readonly previous: string
  readonly next: string
  /** `{page}` is the page number. */
  readonly page: string
}

export const LABELS: PaginationLabels = {
  label: 'Pagination',
  previous: 'Previous',
  next: 'Next',
  page: 'Page {page}',
}
