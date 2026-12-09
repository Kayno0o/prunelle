// The benchmark tables of the README, the docs benchmarks page and the docs landing, rewritten from `results.json`: `bun bench-compare/publish.ts` rewrites them without measuring again.
import type { Results } from './results'
import { join, resolve } from 'node:path'
import { comparisonTable, landingRows, measuredLine, OPEN_LINE } from './report'
import { readResults } from './results'

const ROOT = resolve(import.meta.dir, '..')

interface Spot {
  file: string
  start: string
  end: string
  content: (results: Results) => string
}

const MARKDOWN = { start: '<!-- bench:start -->', end: '<!-- bench:end -->' }

function markdownBlock(results: Results): string {
  return `${measuredLine(results.environment)} ${OPEN_LINE}\n\n${comparisonTable(results)}`
}

function landingBlock(results: Results): string {
  const rows = landingRows(results).map(row => `  { name: '${row.name}', kind: '${row.kind}', products: '${row.products}', table: '${row.table}', ssr: '${row.ssr}', rows: '${row.rows}', build: '${row.build}' },`)

  return `const BENCH = [\n${rows.join('\n')}\n]`
}

export const SPOTS: Spot[] = [
  { file: 'README.md', ...MARKDOWN, content: markdownBlock },
  { file: 'docs/src/content/docs/production/benchmarks.md', ...MARKDOWN, content: markdownBlock },
  { file: 'docs/src/routes/index.tsx', start: '// bench:start', end: '// bench:end', content: landingBlock },
]

// `text` with what sits between the `start` and `end` markers replaced by `content`.
export function replaceBlock(text: string, start: string, end: string, content: string): string {
  const from = text.indexOf(start)
  const to = text.indexOf(end)

  if (from === -1 || to < from)
    throw new Error(`bench-compare: the ${start} and ${end} markers are missing: restore them where the benchmark figures go`)

  return `${text.slice(0, from + start.length)}\n${content}\n${text.slice(to)}`
}

// The files whose figures differ from `results`, with their rewritten text.
export async function publishEdits(results: Results): Promise<{ file: string, text: string }[]> {
  const edits: { file: string, text: string }[] = []

  for (const spot of SPOTS) {
    const before = await Bun.file(join(ROOT, spot.file)).text()
    const text = replaceBlock(before, spot.start, spot.end, spot.content(results))

    if (text !== before)
      edits.push({ file: spot.file, text })
  }

  return edits
}

export async function publish(results: Results): Promise<string[]> {
  const edits = await publishEdits(results)

  for (const edit of edits)
    await Bun.write(join(ROOT, edit.file), edit.text)

  return edits.map(edit => edit.file)
}

if (import.meta.main)
  console.log(`rewrote ${(await publish(await readResults())).join(', ') || 'nothing: the tables already match results.json'}`)
