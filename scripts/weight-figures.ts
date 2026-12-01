// The bench-app page weights quoted in the README, the docs benchmarks page and the docs landing, rewritten from scripts/bundle-weight.json.

import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')

type Weights = Record<string, Record<string, number>>

export function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(2)} KB`
}

// Each file, and the pattern whose two groups end right before the products and the table figures.
const SPOTS: { file: string, products: RegExp, table: RegExp }[] = [
  { file: 'README.md', products: /(\| Products page eager JS \(gzip, `bench:weight`\) \| )[\d.]+ KB/, table: /(\| Table page eager JS \(gzip, `bench:weight`\) \| )[\d.]+ KB/ },
  { file: 'docs/src/content/docs/production/benchmarks.md', products: /(\| Products page eager JS \(gzip\), `bench:weight` \| )[\d.]+ KB/, table: /(\| Table page eager JS \(gzip\), `bench:weight` \| )[\d.]+ KB/ },
  { file: 'docs/src/routes/index.tsx', products: /(name: 'prunelle', products: ')[\d.]+ KB/, table: /(name: 'prunelle', products: '[\d.]+ KB', table: ')[\d.]+ KB/ },
]

/** The files whose quoted figures differ from `weights`, with their rewritten text. */
export async function figureEdits(weights: Weights): Promise<{ file: string, text: string }[]> {
  const app = weights['bench-app']
  if (app?.['/'] === undefined || app['/table'] === undefined)
    throw new Error('weight-figures: bundle-weight.json has no bench-app "/" and "/table" pages')
  const products = formatKb(app['/'])
  const table = formatKb(app['/table'])
  const edits: { file: string, text: string }[] = []
  for (const spot of SPOTS) {
    const before = await Bun.file(join(ROOT, spot.file)).text()
    if (!spot.products.test(before) || !spot.table.test(before))
      throw new Error(`weight-figures: the products or table figure is missing from ${spot.file}: restore its row, or update SPOTS in scripts/weight-figures.ts`)
    const text = before.replace(spot.products, `$1${products}`).replace(spot.table, `$1${table}`)
    if (text !== before)
      edits.push({ file: spot.file, text })
  }
  return edits
}

export async function writeFigures(weights: Weights): Promise<string[]> {
  const edits = await figureEdits(weights)
  for (const edit of edits)
    await Bun.write(join(ROOT, edit.file), edit.text)
  return edits.map(edit => edit.file)
}
