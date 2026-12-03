export interface PaletteLabels {
  readonly placeholder: string
  readonly input: string
  readonly palette: string
  readonly trigger: string
  readonly empty: string
  readonly noResults: string
  readonly result: string
  readonly results: string
}

export const LABELS: PaletteLabels = {
  placeholder: 'Type a command or search...',
  input: 'Search commands',
  palette: 'Command palette',
  trigger: 'Search (⌘K)',
  empty: 'No matching commands.',
  noResults: 'No results',
  result: 'result',
  results: 'results',
}
