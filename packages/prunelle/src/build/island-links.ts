// Whether a page holds an island that can render a link or a form in the browser, which a plugin rewriting links on the server cannot reach.

import type { Program } from 'oxc-parser'
import type { ModuleGraph } from './graph'
import { walk } from '../compiler/ast'
import { jsxTagName } from '../compiler/shared'

/** For a route's reachable files: true when an interactive module among them, or a module it imports, renders an `<a>` or a `<form>`. A package the graph does not analyse counts as one that might. */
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
      for (const imp of analysis.imports) {
        const resolved = graph.resolve(file, imp.source)
        if (resolved === undefined ? isUnknownPackage(imp.source) : graph.analyses.has(resolved) && rendersLinks(resolved, visiting)) {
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
      found ||= tag === 'a' || tag === 'form'
    }
    return !found
  })
  return found
}

function isUnknownPackage(source: string): boolean {
  return !(source === 'prunelle' || source.startsWith('prunelle/') || source.startsWith('node:') || source === 'bun' || source.endsWith('.css'))
}
