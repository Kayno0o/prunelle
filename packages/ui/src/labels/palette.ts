import type { PaletteLabels } from './en/palette'
import { LABELS } from './en/palette'

export type { PaletteLabels }
export function paletteLabels(): PaletteLabels {
  return LABELS
}
