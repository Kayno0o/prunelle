// The literal third-party URLs a file gives to the props its components render as a `src`, reported at the call site like the literal element (rgpd/third-party-url).

import type { JSXElement, Node, Program } from 'oxc-parser'
import type { ImportInfo, ModuleAnalysis } from './analyze'
import type { CompilerWarning } from './mistakes'
import { visitorKeys } from 'oxc-parser'
import { isInNodeModules } from '../build/files'
import { isIgnoredAt, parsePrunelleIgnores } from './compliance'
import { collectForwardedSrc } from './compliance-forwarded'
import { findAttr } from './compliance-rgaa'
import { THIRD_PARTY_FIX } from './compliance-third-party'
import { thirdPartyPropLoads } from './compliance-urls'
import { isComponentTag, jsxTagName, resolvePrunelleTag } from './shared'

// A literal `src`, `href` or `url` on any component is already reported where the component cannot be read.
const READ_WITHOUT_FOLLOWING = new Set(['src', 'href', 'url'])

/** What `prunelle build` and `prunelle check` give to find a component's file and read it. */
export interface ForwardedGraph {
  resolve: (from: string, specifier: string) => string | undefined
  exportTarget: (file: string, exportName: string) => { file: string, exportName: string }
  load: (file: string) => { program: Program, exportLocals: ReadonlyMap<string, string> }
}

interface ForwardedProps { found?: ReadonlySet<string> | undefined, gated?: ReadonlySet<string> | undefined }

// What `tag` hands to a `src`, found through the import that names it or the module's own declaration: the props it renders ungated, and those only inside its own gate.
function forwardedOf(tag: string, file: string, program: Program, imports: readonly ImportInfo[], graph: ForwardedGraph): ForwardedProps {
  const [head, member] = tag.split('.') as [string, string | undefined]
  for (const imp of imports) {
    const spec = imp.specifiers.find(s => s.local === head)
    if (spec === undefined)
      continue
    const imported = member === undefined ? spec.imported : spec.imported === '*' ? member : undefined
    const target = imported === undefined || imported === '*' ? undefined : graph.resolve(file, imp.source)
    if (target === undefined)
      return {}
    const exported = graph.exportTarget(target, imported!)
    const analysis = graph.load(exported.file)
    const name = analysis.exportLocals.get(exported.exportName) ?? exported.exportName
    const forwarded = collectForwardedSrc(analysis.program)
    return { found: forwarded.components.get(name), gated: forwarded.gated.get(name) }
  }
  if (member !== undefined)
    return {}
  const forwarded = collectForwardedSrc(program)
  return { found: forwarded.components.get(head), gated: forwarded.gated.get(head) }
}

// A gate on the essential category always renders its children, so it holds nothing back.
function opensGate(element: JSXElement, tag: string, imports: readonly ImportInfo[]): boolean {
  if (resolvePrunelleTag(tag, imports) !== 'ConsentGate')
    return false
  const value = findAttr(element.openingElement.attributes, 'category')?.value
  return !(value?.type === 'Literal' && value.value === 'essential')
}

type GraphWithSources = ForwardedGraph & { analyses: ReadonlyMap<string, ModuleAnalysis>, source: (file: string) => string }

/** The warnings of every app file of a loaded graph, a package under node_modules never reporting its own markup. `unparsable` lists the files that failed to parse: with one, reading a component's file could throw, and the syntax error is reported already. */
export function graphForwardedSrcWarnings(graph: GraphWithSources, unparsable: ReadonlySet<string> = new Set()): { file: string, warning: CompilerWarning }[] {
  const out: { file: string, warning: CompilerWarning }[] = []
  if (unparsable.size > 0)
    return out
  for (const [file, analysis] of graph.analyses) {
    if (!analysis.hasJsx || isInNodeModules(file))
      continue
    for (const warning of forwardedSrcWarnings(file, graph.source(file), analysis.program, analysis.imports, graph))
      out.push({ file, warning })
  }
  return out
}

/** The literal `src`, `href` or `url` of component calls that the per-file check reports though the component renders it only inside its own gate: those warnings are dropped. */
export function gatedForwardLoads(graph: GraphWithSources, unparsable: ReadonlySet<string> = new Set()): { file: string, start: number }[] {
  const out: { file: string, start: number }[] = []
  if (unparsable.size > 0)
    return out
  for (const [file, analysis] of graph.analyses) {
    if (!analysis.hasJsx || isInNodeModules(file))
      continue
    forEachUngatedComponent(analysis.program, analysis.imports, (element, tag) => {
      const { found, gated } = forwardedOf(tag, file, analysis.program, analysis.imports, graph)
      const props = [...gated ?? []].filter(name => READ_WITHOUT_FOLLOWING.has(name) && found?.has(name) !== true)
      for (const load of thirdPartyPropLoads(element, props))
        out.push({ file, start: load.start })
    })
  }
  return out
}

/** `items` without the `rgpd/third-party-url` warnings that `gatedForwardLoads` takes back; any other warning at the same place stays. */
export function withoutGatedForwardLoads<T extends { file: string, warning: CompilerWarning }>(items: readonly T[], graph: GraphWithSources, unparsable: ReadonlySet<string> = new Set()): T[] {
  const gated = new Set(gatedForwardLoads(graph, unparsable).map(load => `${load.file}\0${load.start}`))
  return items.filter(({ file, warning }) => warning.rule !== 'rgpd/third-party-url' || !gated.has(`${file}\0${warning.start}`))
}

function forwardedSrcWarnings(file: string, code: string, program: Program, imports: readonly ImportInfo[], graph: ForwardedGraph): CompilerWarning[] {
  const ignores = parsePrunelleIgnores(code)
  const warnings: CompilerWarning[] = []
  forEachUngatedComponent(program, imports, (element, tag) => {
    const props = forwardedOf(tag, file, program, imports, graph).found
    if (props === undefined)
      return
    for (const load of thirdPartyPropLoads(element, [...props].filter(name => !READ_WITHOUT_FOLLOWING.has(name)))) {
      if (isIgnoredAt(ignores, 'rgpd/third-party-url', load.start))
        continue
      warnings.push({
        rule: 'rgpd/third-party-url',
        urlOrigin: load.origin,
        start: load.start,
        message: `[rgpd/third-party-url] <${tag} ${load.attr}="${load.url}"> in ${file} loads a third-party resource without consent: ${THIRD_PARTY_FIX}.`,
      })
    }
  })
  return warnings
}

// Calls `each` for every component element of `program` that no `<ConsentGate>` wraps.
function forEachUngatedComponent(program: Program, imports: readonly ImportInfo[], each: (element: JSXElement, tag: string) => void): void {
  const visit = (node: unknown, gated: boolean): void => {
    if (node === null || typeof node !== 'object')
      return
    if (Array.isArray(node)) {
      for (const item of node)
        visit(item, gated)
      return
    }
    const ast = node as Node
    if (typeof ast.type !== 'string')
      return
    let childGated = gated
    if (ast.type === 'JSXElement') {
      const tag = jsxTagName(ast.openingElement.name)
      if (isComponentTag(tag)) {
        if (!gated)
          each(ast, tag)
        childGated = gated || opensGate(ast, tag, imports)
      }
    }
    const rec = ast as unknown as Record<string, unknown>
    for (const key of visitorKeys[ast.type] ?? [])
      visit(rec[key], childGated)
  }
  visit(program, false)
}
