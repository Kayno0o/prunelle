// Names each module-level `signal()` and `store()` for the page to seed: the server renders a value an island wrote, and the browser starts from it.

import { parseSync } from 'oxc-parser'

const CALL_RE = /\b(?:signal|store)\s*\(/
const TS_LANG_RE = /\.[cm]?ts$/i
const IMPORT = "import { seedSignal as __pruSeedSignal, seedStore as __pruSeedStore } from 'prunelle/internal/seed';"

interface Node { type: string, start: number, end: number, [key: string]: unknown }

/** The id a module's signal or store has on the server and in the browser, which agree on the file and the name. */
export function seedId(file: string, name: string): string {
  return Bun.hash(`${file}#${name}`).toString(36).slice(0, 8)
}

/** Wraps each top-level `const x = signal(…)` or `store(…)` (the two imported from `prunelle`) in the seed call carrying its id. `file` is the project-relative path. */
export function nameModuleState(code: string, filename: string, file: string, target: 'server' | 'client'): string {
  if (!CALL_RE.test(code))
    return code
  const parsed = parseSync(filename, code, { lang: TS_LANG_RE.test(filename) ? 'ts' : 'tsx', sourceType: 'module' })
  if (parsed.errors.length > 0)
    return code
  const callees = new Map<string, 'signal' | 'store'>()
  for (const stmt of parsed.program.body) {
    if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type' || stmt.source.value !== 'prunelle')
      continue
    for (const spec of stmt.specifiers) {
      if (spec.type !== 'ImportSpecifier' || spec.importKind === 'type' || spec.imported.type !== 'Identifier')
        continue
      if (spec.imported.name === 'signal' || spec.imported.name === 'store')
        callees.set(spec.local.name, spec.imported.name)
    }
  }
  if (callees.size === 0)
    return code

  const edits: { at: number, text: string }[] = []
  for (const stmt of parsed.program.body) {
    const decl = (stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt) as Node | null | undefined
    if (decl?.type !== 'VariableDeclaration' || decl.kind !== 'const')
      continue
    for (const d of decl.declarations as { id: Node & { name?: string }, init: (Node & { callee?: Node & { name?: string } }) | null }[]) {
      const init = d.init
      if (d.id.type !== 'Identifier' || init?.type !== 'CallExpression' || init.callee?.type !== 'Identifier')
        continue
      const kind = callees.get(init.callee.name!)
      if (kind === undefined)
        continue
      const fn = kind === 'signal' ? '__pruSeedSignal' : '__pruSeedStore'
      // The server names the signal in the errors a write it cannot carry throws; the browser has no use for the name.
      const label = target === 'server' ? `, ${JSON.stringify(`${file}#${d.id.name}`)}` : ''
      edits.push({ at: init.start, text: `${fn}(` }, { at: init.end, text: `, ${JSON.stringify(seedId(file, d.id.name!))}${label})` })
    }
  }
  if (edits.length === 0)
    return code
  edits.sort((a, b) => a.at - b.at)
  let out = ''
  let cursor = 0
  for (const e of edits) {
    out += code.slice(cursor, e.at) + e.text
    cursor = e.at
  }
  return `${out}${code.slice(cursor)}\n${IMPORT}\n`
}
