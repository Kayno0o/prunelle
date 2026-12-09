import type { PaginationLabels } from './en/pagination'
import { LABELS } from './en/pagination'

export type { PaginationLabels }
export function paginationLabels(): PaginationLabels {
  return LABELS
}
