export interface DndLabels {
  /** A handle with no text of its own, as in "Reorder". */
  readonly handle: string
  /** A handle named after its item; `{item}` is the item's text. */
  readonly handleItem: string
  /** Said after a move by key within one list; `{position}` and `{count}`. */
  readonly moved: string
  /** Said after a move by key into another container; `{column}`, `{position}` and `{count}`. */
  readonly movedTo: string
}

export const LABELS: DndLabels = {
  handle: 'Reorder',
  handleItem: 'Reorder {item}',
  moved: 'Moved to {position} of {count}',
  movedTo: 'Moved to {column}, {position} of {count}',
}
