// Row cost of the compiled DOM output in Chromium: a list of Tabs-like rows (class, three attributes, one text binding).
// Usage: bun bench-app/effects-bench.ts [rows] [rounds]; prints the median creation time, the median time to update one signal read by every row, and the effects created per row.

import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { compileDom } from '../packages/prunelle/src/compiler/index'

interface Result { median: number, update: number, effects: number }

const ROWS = Number(process.argv[2] ?? 2000)
const ROUNDS = Number(process.argv[3] ?? 15)
const DIR = import.meta.dir

const SRC = `
import { root, signal } from 'prunelle'
globalThis.__effects = 0
export const label = signal('x')
export function Row({ cls, id, title, label }) {
  return <button class={cls} data-id={id} title={title} aria-selected={id > 1}>{String(label)}</button>
}
`
const compiled = compileDom('Row.tsx', SRC).code.replace(/\beffect as __effect\b/, 'effect as __effect0')
const entry = join(DIR, '.effects-entry.ts')
// Count the effects the compiled rows create by wrapping the runtime's `effect`.
const wrapped = compiled.replace(/const _t0/, 'const __effect = (fn) => { globalThis.__effects++; return __effect0(fn) };\nconst _t0')
writeFileSync(entry, `${wrapped}
const host = document.createElement('div')
const times: number[] = []
document.body.append(host)
const fill = (rows: number): void => {
  for (let i = 0; i < rows; i++) {
    host.appendChild(Row({
      get cls() { return i % 2 === 0 ? 'a' : 'b' },
      get id() { return i },
      get title() { return 't' + i },
      get label() { return label.value },
    }) as Node)
  }
}
const create = (rows: number): number => {
  const t0 = performance.now()
  root((dispose) => {
    fill(rows)
    const ms = performance.now() - t0
    host.textContent = ''
    dispose()
    times.push(ms)
  })
  return 0
}
const g = globalThis as unknown as { __effects: number, run: (rows: number, rounds: number) => unknown }
g.run = (rows: number, rounds: number) => {
  create(rows)
  g.__effects = 0
  times.length = 0
  for (let r = 0; r < rounds; r++)
    create(rows)
  times.sort((a, b) => a - b)
  const created = g.__effects
  // Update: every row's text follows one signal while its other bindings stay put.
  const updates: number[] = []
  root(() => {
    fill(rows)
    for (let r = 0; r < rounds; r++) {
      const t0 = performance.now()
      label.value = 'y' + r
      updates.push(performance.now() - t0)
    }
  })
  updates.sort((a, b) => a - b)
  return { median: times[Math.floor(rounds / 2)], update: updates[Math.floor(rounds / 2)], effects: created / (rows * rounds) }
}
`)
try {
  const out = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'iife', define: { 'process.env.NODE_ENV': '"production"', 'PRUNELLE_BROWSER': 'true' } })
  if (!out.success)
    throw new Error(out.logs.join('\n'))
  const js = await out.outputs[0]!.text()
  const chromePath = process.env.BUN_CHROME_PATH || chromium.executablePath()
  if (!existsSync(chromePath)) {
    console.log(`Skipping: no Chromium at ${chromePath}`)
    process.exit(0)
  }
  const browser = await chromium.launch({ headless: true, executablePath: chromePath })
  const page = await browser.newPage()
  await page.setContent('<!doctype html><body></body>')
  await page.addScriptTag({ content: js })
  const res = await page.evaluate(([rows, rounds]) => (globalThis as unknown as { run: (r: number, n: number) => Result }).run(rows, rounds), [ROWS, ROUNDS] as const)
  console.log(`${ROWS} rows: create median ${res.median.toFixed(1)} ms, update one signal in every row median ${res.update.toFixed(2)} ms, ${res.effects.toFixed(1)} effects per row`)
  await browser.close()
}
finally {
  rmSync(entry, { force: true })
}
