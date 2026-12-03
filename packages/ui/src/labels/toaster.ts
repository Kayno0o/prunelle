import type { ToasterLabels } from './en/toaster'
import { LABELS } from './en/toaster'

export type { ToasterLabels }
export function toasterLabels(): ToasterLabels {
  return LABELS
}
