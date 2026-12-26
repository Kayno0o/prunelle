// OXC TSX/TS parsing with HTML entity decoding on JSX string attributes, plus server `load`/`clientData` declaration discovery.

import type { ExportNamedDeclaration, Node, Program, Statement } from 'oxc-parser'
import { parseSync } from 'oxc-parser'
import { walk } from './ast'
import { frontmatterMistake } from './mistakes'
import { decodeHtmlEntities, formatCodeFrame, formatDiagnostic, formatLoc } from './shared'

const ENTITY_HINT_RE = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i
const FRONTMATTER_RE = /^\s*---[ \t]*\r?\n/

export function exportedName(node: { type: string, name?: string, value?: string }): string | undefined {
  return node.type === 'Identifier' ? node.name : node.value
}

// The server-only code behind a module's `load` / `clientData` exports: a function declaration or declarator initialiser, in any export form.
export function loadDeclarations(program: Program): Node[] {
  const SERVER_ROUTE_EXPORTS = new Set(['load', 'clientData'])
  const localNames = new Set<string>()
  const found: Node[] = []
  const collect = (stmt: Statement | ExportNamedDeclaration['declaration'], names: Set<string>): void => {
    if (stmt?.type === 'FunctionDeclaration' && stmt.id !== null && names.has(stmt.id.name))
      found.push(stmt)
    else if (stmt?.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) {
        if (d.id.type === 'Identifier' && names.has(d.id.name) && d.init !== null)
          found.push(d.init)
      }
    }
  }
  for (const stmt of program.body) {
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.source !== null)
      continue
    if (stmt.declaration !== null)
      collect(stmt.declaration, SERVER_ROUTE_EXPORTS)
    for (const spec of stmt.specifiers) {
      const exp = exportedName(spec.exported)
      if (exp !== undefined && SERVER_ROUTE_EXPORTS.has(exp) && spec.local.type === 'Identifier')
        localNames.add(spec.local.name)
    }
  }
  if (localNames.size > 0) {
    for (const stmt of program.body)
      collect(stmt, localNames)
  }
  return found
}

// JSX string attributes hold HTML entities as text children do (TypeScript and Babel decode both): decoded once here, every compile target reads the value. `innerHTML` stays as written, since it is markup.
function decodeAttributeEntities(program: Program): void {
  walk(program, (node) => {
    if (node.type !== 'JSXAttribute' || node.value?.type !== 'Literal' || typeof node.value.value !== 'string')
      return
    if (node.name.type === 'JSXIdentifier' && node.name.name === 'innerHTML')
      return
    node.value.value = decodeHtmlEntities(node.value.value)
  })
}

export function parseTsx(filename: string, code: string): Program {
  const lang = /\.[cm]?ts$/i.test(filename) ? 'ts' : 'tsx'
  const result = parseSync(filename, code, { lang, sourceType: 'module' })
  if (result.errors.length > 0) {
    const frontmatter = FRONTMATTER_RE.exec(code)
    if (frontmatter !== null)
      throw frontmatterMistake(filename, frontmatter[0].indexOf('---'))
    const first = result.errors[0]!
    const label = first.labels?.[0]
    const offset = label?.start ?? 0
    const loc = formatLoc(filename, code, offset)
    const frame = formatCodeFrame(code, offset, label?.end)
    const header = formatDiagnostic(loc, `prunelle compiler: syntax error: ${first.message}`)
    throw new Error(frame ? `${header}\n${frame}` : header)
  }
  if (ENTITY_HINT_RE.test(code))
    decodeAttributeEntities(result.program)
  return result.program
}
