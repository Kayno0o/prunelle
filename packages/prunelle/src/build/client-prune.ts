// The browser's copy of a module it loads only for the islands declared in it: the code those islands reach, without the server code around them.

import type { Declaration, ImportDeclaration, ModuleExportName, Node, Program, Statement } from 'oxc-parser'
import type { ModuleAnalysis } from '../compiler/analyze'
import { parseTsx } from '../compiler/analyze'
import { computeJsxNodes } from '../compiler/ast'
import { clientReach, statementKeptBy } from '../compiler/interactivity'
import { SourceEditor } from '../compiler/patch'
import { referencesAny } from '../compiler/scope'
import { collectPatternNames } from '../compiler/shared'

/** The top-level names the browser needs to run the islands `localNames` of a module: the bindings they reach and the imports those name. */
export function clientNeeds(analysis: Pick<ModuleAnalysis, 'bindings'>, localNames: readonly string[]): Set<string> {
  const keep = new Set<string>()
  for (const b of clientReach(analysis.bindings, localNames)) {
    if (b.name !== '')
      keep.add(b.name)
    for (const ref of b.refs.keys())
      keep.add(ref)
  }
  return keep
}

/** The analysis of the client copy `keep` gives, for the walk of what the browser loads: its imports, dynamic imports and lazy pruned program. */
export function clientView(analysis: ModuleAnalysis, code: string, keep: ReadonlySet<string>): ModuleAnalysis {
  const spans = analysis.bindings.filter(b => b.name === '' ? statementKeptBy(b, keep) : keep.has(b.name))
  const imports = analysis.imports.flatMap((imp) => {
    if (imp.specifiers.length === 0)
      return [imp]
    const specifiers = imp.specifiers.filter(s => keep.has(s.local))
    return specifiers.length === 0 ? [] : [{ ...imp, specifiers }]
  })
  const dynamicImports = analysis.dynamicImports.filter(d => spans.some(b => d.start >= b.start && d.start < b.end))
  let program: Program | undefined
  // Copy descriptors so lazy AST getters on a revived cached analysis stay unevaluated unless `.program` is read.
  const view = Object.defineProperties({}, Object.getOwnPropertyDescriptors(analysis)) as ModuleAnalysis
  return Object.defineProperties(view, {
    imports: { value: imports, enumerable: true, configurable: true },
    reexports: { value: [], enumerable: true, configurable: true },
    dynamicImports: { value: dynamicImports, enumerable: true, configurable: true },
    program: {
      get(): Program {
        if (program === undefined) {
          const pruned = pruneForClient(code, analysis.program, keep)
          program = pruned === code ? analysis.program : parseTsx(analysis.filename, pruned)
        }
        return program
      },
      enumerable: true,
      configurable: true,
    },
  })
}

function padPreservingLines(original: string, replacement: string): string {
  if (replacement === '')
    return original.replace(/[^\r\n]/g, ' ')
  const origNewlines = original.split('\n').length - 1
  const nextNewlines = replacement.split('\n').length - 1
  return origNewlines > nextNewlines ? `${replacement}${'\n'.repeat(origNewlines - nextNewlines)}` : replacement
}

function padToLength(original: string, replacement: string): string | undefined {
  if (replacement === '')
    return original.replace(/[^\r\n]/g, ' ')
  if (replacement.length > original.length)
    return undefined
  const origNewlines = original.split('\n').length - 1
  const nextNewlines = replacement.split('\n').length - 1
  const extraNewlines = Math.max(0, origNewlines - nextNewlines)
  const padSpaces = original.length - replacement.length - extraNewlines
  if (padSpaces < 0)
    return undefined
  return `${replacement}${' '.repeat(padSpaces)}${'\n'.repeat(extraNewlines)}`
}

/**
 * Prunes server-only declarations while returning a ready `ModuleAnalysis` for `compileDom`:
 * pads shrunk edits to preserve exact byte offsets so kept AST nodes and `jsxNodes` reuse directly with zero re-parse and zero re-analysis.
 */
export function pruneForClientWithAnalysis(
  code: string,
  analysis: ModuleAnalysis,
  keep: ReadonlySet<string>,
  options?: { preserveLines?: boolean | undefined },
): { code: string, analysis: ModuleAnalysis } {
  const program = analysis.program
  const editor = new SourceEditor(code)
  const preserveLines = options?.preserveLines === true
  const prunedNames = new Set<string>()
  const planned: { stmt: Statement, text: string | undefined }[] = []
  for (const stmt of program.body) {
    const text = keptText(stmt, code, keep)
    planned.push({ stmt, text })
    collectPrunedNames(stmt, text, keep, prunedNames)
  }

  let offsetsPreserved = true
  let modified = false
  const keptBody: Statement[] = []
  const rawEdits: { start: number, end: number, orig: string, next: string }[] = []
  for (const { stmt, text } of planned) {
    let next = text
    if (next === undefined && prunedNames.size > 0 && stmt.type.endsWith('Statement') && referencesAny(stmt, prunedNames))
      next = ''
    if (next === undefined) {
      keptBody.push(stmt)
      continue
    }
    modified = true
    const orig = code.slice(stmt.start, stmt.end)
    if (next !== '')
      keptBody.push(stmt)
    rawEdits.push({ start: stmt.start, end: stmt.end, orig, next })
  }
  if (!modified)
    return { code, analysis }

  for (const edit of rawEdits) {
    const padded = padToLength(edit.orig, edit.next)
    if (padded === undefined) {
      offsetsPreserved = false
      break
    }
  }
  for (const edit of rawEdits) {
    const replacement = offsetsPreserved
      ? padToLength(edit.orig, edit.next)!
      : preserveLines
        ? padPreservingLines(edit.orig, edit.next)
        : edit.next
    editor.replace(edit.start, edit.end, replacement)
  }
  const prunedCode = editor.toString()

  const imports = analysis.imports.flatMap((imp) => {
    if (imp.specifiers.length === 0)
      return [imp]
    const specifiers = imp.specifiers.filter(s => keep.has(s.local))
    return specifiers.length === 0 ? [] : [{ ...imp, specifiers }]
  })

  if (offsetsPreserved) {
    const prunedProgram: Program = { ...program, body: keptBody }
    return {
      code: prunedCode,
      analysis: {
        ...analysis,
        program: prunedProgram,
        jsxNodes: analysis.jsxNodes,
        exprContext: undefined,
        imports,
        reexports: [],
      },
    }
  }

  const reparsed = parseTsx(analysis.filename, prunedCode)
  return {
    code: prunedCode,
    analysis: {
      ...analysis,
      program: reparsed,
      jsxNodes: analysis.hasJsx ? computeJsxNodes(reparsed) : new WeakSet(),
      exprContext: undefined,
      imports,
      reexports: [],
    },
  }
}

/** `code` with each top-level declaration, import, re-export, and pruned-binding statement outside `keep` removed. Everything else stays. */
export function pruneForClient(code: string, program: Program, keep: ReadonlySet<string>, options?: { preserveLines?: boolean | undefined }): string {
  const editor = new SourceEditor(code)
  const preserveLines = options?.preserveLines === true
  const prunedNames = new Set<string>()
  const planned: { stmt: Node, text: string | undefined }[] = []
  for (const stmt of program.body) {
    const text = keptText(stmt, code, keep)
    planned.push({ stmt, text })
    collectPrunedNames(stmt, text, keep, prunedNames)
  }
  for (const { stmt, text } of planned) {
    let next = text
    if (next === undefined && prunedNames.size > 0 && stmt.type.endsWith('Statement') && referencesAny(stmt, prunedNames))
      next = ''
    if (next !== undefined)
      editor.replace(stmt.start, stmt.end, preserveLines ? padPreservingLines(code.slice(stmt.start, stmt.end), next) : next)
  }
  return editor.toString()
}

function collectPrunedNames(stmt: Node, text: string | undefined, keep: ReadonlySet<string>, out: Set<string>): void {
  if (stmt.type === 'ImportDeclaration') {
    if (text === undefined || stmt.importKind === 'type')
      return
    for (const s of stmt.specifiers) {
      if (!keep.has(s.local.name) && !(s.type === 'ImportSpecifier' && s.importKind === 'type'))
        out.add(s.local.name)
    }
    return
  }
  if (text !== '')
    return
  if (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration' || stmt.type === 'VariableDeclaration') {
    for (const n of declaredNames(stmt) ?? [])
      out.add(n)
  }
  else if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration !== null && stmt.declaration !== undefined) {
    for (const n of declaredNames(stmt.declaration) ?? [])
      out.add(n)
  }
  else if (stmt.type === 'ExportDefaultDeclaration') {
    const decl = stmt.declaration
    if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id !== null)
      out.add(decl.id.name)
  }
}

const nameOf = (name: ModuleExportName): string => name.type === 'Identifier' ? name.name : String(name.value)

function declaredNames(decl: Declaration): string[] | undefined {
  if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration')
    return decl.id === null ? undefined : [decl.id.name]
  if (decl.type !== 'VariableDeclaration')
    return undefined
  const names = new Set<string>()
  for (const d of decl.declarations)
    collectPatternNames(d.id, names)
  return [...names]
}

/** The text replacing a top-level statement: `''` to drop it, `undefined` to leave it as written. */
function keptText(stmt: Node, code: string, keep: ReadonlySet<string>): string | undefined {
  switch (stmt.type) {
    case 'ImportDeclaration':
      return keptImport(stmt, code, keep)
    case 'FunctionDeclaration':
    case 'ClassDeclaration':
    case 'VariableDeclaration': {
      const names = declaredNames(stmt)
      return names === undefined || names.some(n => keep.has(n)) ? undefined : ''
    }
    case 'ExportNamedDeclaration': {
      if (stmt.exportKind === 'type')
        return undefined
      if (stmt.declaration !== null && stmt.declaration !== undefined) {
        const names = declaredNames(stmt.declaration)
        return names === undefined || names.some(n => keep.has(n)) ? undefined : ''
      }
      if (stmt.source !== null)
        return ''
      const specs = stmt.specifiers.filter(s => keep.has(nameOf(s.local)))
      if (specs.length === stmt.specifiers.length)
        return undefined
      return specs.length === 0 ? '' : `export { ${specs.map(s => code.slice(s.start, s.end)).join(', ')} };`
    }
    case 'ExportDefaultDeclaration': {
      const decl = stmt.declaration
      const name = decl.type === 'Identifier' ? decl.name : (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id !== null ? decl.id.name : 'default'
      return keep.has(name) ? undefined : ''
    }
    case 'ExportAllDeclaration':
      return stmt.exportKind === 'type' ? undefined : ''
    default:
      return undefined
  }
}

function keptImport(stmt: ImportDeclaration, code: string, keep: ReadonlySet<string>): string | undefined {
  // A type import stays as written; a side-effect import keeps all of its zero specifiers.
  if (stmt.importKind === 'type')
    return undefined
  // A type specifier is erased with the types, so it stays whatever uses it.
  const specs = stmt.specifiers.filter(s => keep.has(s.local.name) || (s.type === 'ImportSpecifier' && s.importKind === 'type'))
  if (specs.length === stmt.specifiers.length)
    return undefined
  if (specs.length === 0)
    return ''
  if ((stmt.attributes?.length ?? 0) > 0)
    return undefined
  const source = code.slice(stmt.source.start, stmt.source.end)
  return specs.map((s) => {
    if (s.type === 'ImportDefaultSpecifier')
      return `import ${s.local.name} from ${source};`
    if (s.type === 'ImportNamespaceSpecifier')
      return `import * as ${s.local.name} from ${source};`
    return `import { ${code.slice(s.start, s.end)} } from ${source};`
  }).join(' ')
}
