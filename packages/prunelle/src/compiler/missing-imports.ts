// Refuses a component tag or a prunelle function the file never imports nor declares: Bun strips types without checking them, so the build passes and the first request throws a ReferenceError.

import type { Node, Program } from 'oxc-parser'
import { walk } from './ast'
import { guarded, mistake } from './mistakes'
import { PRUNELLE_BARREL_MODULES } from './prunelle-exports'
import { collectPatternNames, isComponentTag, jsxTagName } from './shared'

const PRUNELLE_EXPORTS: ReadonlySet<string> = new Set(Object.values(PRUNELLE_BARREL_MODULES).flat())

interface Use { name: string, shown: string, start: number }

// Every name the file binds to a value, in any scope: a name bound in another function than its use is let through, which only `prunelle check` then reports.
function collectBinding(node: Node, names: Set<string>): boolean | void {
  switch (node.type) {
    case 'ImportDeclaration':
      if (node.importKind !== 'type') {
        for (const spec of node.specifiers) {
          if (spec.type !== 'ImportSpecifier' || spec.importKind !== 'type')
            names.add(spec.local.name)
        }
      }
      return false
    case 'VariableDeclarator':
      collectPatternNames(node.id, names)
      return
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      if (node.type !== 'ArrowFunctionExpression' && node.id !== null)
        names.add(node.id.name)
      for (const param of node.params)
        collectPatternNames(param, names)
  }
}

function useOf(node: Node): Use | undefined {
  if (node.type === 'JSXOpeningElement' && node.name.type !== 'JSXNamespacedName') {
    const tag = jsxTagName(node.name)
    return isComponentTag(tag) ? { name: tag.split('.')[0]!, shown: `<${tag}>`, start: node.start } : undefined
  }
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && PRUNELLE_EXPORTS.has(node.callee.name))
    return { name: node.callee.name, shown: `${node.callee.name}()`, start: node.start }
  return undefined
}

export interface MissingImportCollector {
  visit: (node: Node) => void
  finish: (filename: string) => void
}

/** Single-pass collector folded into `analyzeModule`'s body walk, avoiding a separate full-program traversal. */
export function createMissingImportCollector(importedNames: Iterable<string>): MissingImportCollector {
  const bound = new Set<string>(importedNames)
  const uses: Use[] = []
  return {
    visit(node: Node): void {
      const use = useOf(node)
      if (use !== undefined)
        uses.push(use)
      collectBinding(node, bound)
    },
    finish(filename: string): void {
      for (const { name, shown, start } of uses) {
        if (bound.has(name))
          continue
        guarded(start, () => {
          throw PRUNELLE_EXPORTS.has(name)
            ? mistake(`${shown} without an import`, filename, `add import { ${name} } from 'prunelle'`)
            : mistake(`${shown} without an import or a declaration`, filename, 'import it from the file that exports it')
        })
      }
    },
  }
}

export function checkMissingImports(program: Program, filename: string): void {
  const bound = new Set<string>()
  const uses: Use[] = []
  walk(program, (node) => {
    const use = useOf(node)
    if (use !== undefined)
      uses.push(use)
    return collectBinding(node, bound)
  })
  for (const { name, shown, start } of uses) {
    if (bound.has(name))
      continue
    guarded(start, () => {
      throw PRUNELLE_EXPORTS.has(name)
        ? mistake(`${shown} without an import`, filename, `add import { ${name} } from 'prunelle'`)
        : mistake(`${shown} without an import or a declaration`, filename, 'import it from the file that exports it')
    })
  }
}
