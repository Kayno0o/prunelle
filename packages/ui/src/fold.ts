// Case and diacritic folding shared by the DataTable search and the CommandPalette filter, so "emile" finds "Émile".

const MARKS_RE = /\p{M}/gu

export function foldText(text: string): string {
  return text.normalize('NFD').replace(MARKS_RE, '').toLowerCase()
}
