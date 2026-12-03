import type { SelectLabels } from './en/select'
import { LABELS } from './en/select'

export type { SelectLabels }
export function selectLabels(): SelectLabels {
  return LABELS
}
