import type { DialogLabels } from './en/dialog'
import { LABELS } from './en/dialog'

export type { DialogLabels }
export function dialogLabels(): DialogLabels {
  return LABELS
}
