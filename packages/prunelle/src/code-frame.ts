// A few lines of source around one position with a caret under it, for compile errors and the dev error page alike; free of the compiler, so the server can draw one.

/** The 1-based `line` with one line of context on each side, and `span` carets from `col`, held to the end of that line. */
export function codeFrame(lines: readonly string[], line: number, col: number, span = 1): string {
  const lineIdx = Math.min(line - 1, lines.length - 1)
  const startIdx = Math.max(0, lineIdx - 1)
  const endIdx = Math.min(lines.length - 1, lineIdx + 1)
  const gutterWidth = String(endIdx + 1).length
  const pad = (n: number | ''): string => String(n).padStart(gutterWidth, ' ')
  const caretLen = Math.max(1, Math.min(span, (lines[lineIdx] ?? '').length - (col - 1)))
  const out: string[] = []
  for (let i = startIdx; i <= endIdx; i++) {
    out.push(`  ${pad(i + 1)} | ${lines[i] ?? ''}`)
    if (i === lineIdx)
      out.push(`  ${pad('')} | ${' '.repeat(Math.max(0, col - 1))}${'^'.repeat(caretLen)}`)
  }
  return out.join('\n')
}
