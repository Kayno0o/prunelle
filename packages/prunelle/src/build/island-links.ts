// Whether a page holds an island that can render a link or a form in the browser, which a plugin rewriting links on the server cannot reach.

import type { Program } from 'oxc-parser'
import type { ModuleGraph } from './graph'
import { walk } from '../compiler/ast'
import { jsxTagName } from '../compiler/shared'

const NOT_CODE_RE = /\.(?:css|json|svg|png|jpe?g|gif|webp|avif|ico|woff2?)$/

/** For a route's reachable files: true when an interactive module among them, or a module it imports, re-exports or loads with `import()`, renders an `<a>`, a `<form>` or a `formaction`. A file or package the graph does not analyse counts as one that might. */
export function createIslandLinkScanner(graph: ModuleGraph): (files: Iterable<string>) => boolean {
  const memo = new Map<string, boolean>()
  const rendersLinks = (file: string, visiting: Set<string>): boolean => {
    const known = memo.get(file)
    if (known !== undefined)
      return known
    if (visiting.has(file))
      return false
    const analysis = graph.analyses.get(file)
    if (analysis === undefined)
      return true
    visiting.add(file)
    let found = analysis.hasJsx && rendersLinkElement(analysis.program)
    if (!found) {
      for (const { source } of [...analysis.imports, ...analysis.reexports, ...analysis.dynamicImports]) {
        const resolved = graph.resolve(file, source)
        if (resolved !== undefined && graph.analyses.has(resolved) ? rendersLinks(resolved, visiting) : mightRenderLinks(source)) {
          found = true
          break
        }
      }
    }
    visiting.delete(file)
    // A false inside a cycle may still change once the cycle's other members are seen.
    if (found || visiting.size === 0)
      memo.set(file, found)
    return found
  }
  return (files) => {
    for (const file of files) {
      if (graph.analyses.get(file)?.isInteractive === true && rendersLinks(file, new Set()))
        return true
    }
    return false
  }
}

function rendersLinkElement(program: Program): boolean {
  let found = false
  walk(program, (node) => {
    if (node.type === 'JSXOpeningElement') {
      const tag = jsxTagName(node.name)
      found ||= tag === 'a' || tag === 'form' || node.attributes.some(attr => attr.type === 'JSXAttribute' && attr.name.type === 'JSXIdentifier' && attr.name.name.toLowerCase() === 'formaction')
    }
    return !found
  })
  return found
}

function mightRenderLinks(source: string): boolean {
  return !(source === 'prunelle' || source.startsWith('prunelle/') || source.startsWith('node:') || source === 'bun' || NOT_CODE_RE.test(source))
}
