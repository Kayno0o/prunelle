import type { DndLabels } from './en/dnd'
import { LABELS } from './en/dnd'

export type { DndLabels }
export function dndLabels(): DndLabels {
  return LABELS
}
