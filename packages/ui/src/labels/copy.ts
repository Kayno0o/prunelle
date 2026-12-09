import type { CopyLabels } from './en/copy'
import { LABELS } from './en/copy'

export type { CopyLabels }
export function copyLabels(): CopyLabels {
  return LABELS
}
