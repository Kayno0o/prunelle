// Whether a file renders components, directly or through what it imports: such packages are bundled so Prunelle's SSR compiler transforms them.

import type { ModuleGraph } from './graph'

export function createTsxReach(graph: ModuleGraph): (start: string) => boolean {
  const tsxReach = new Map<string, boolean>()
  return (start) => {
    const known = tsxReach.get(start)
    if (known !== undefined)
      return known
    if (start.endsWith('.tsx')) {
      tsxReach.set(start, true)
      return true
    }
    const seen = new Set<string>([start])
    const stack = [start]
    while (stack.length > 0) {
      for (const dep of graph.localDeps(stack.pop()!)) {
        if (dep.endsWith('.tsx') || tsxReach.get(dep) === true) {
          tsxReach.set(start, true)
          return true
        }
        if (tsxReach.get(dep) === false || seen.has(dep))
          continue
        seen.add(dep)
        stack.push(dep)
      }
    }
    for (const node of seen)
      tsxReach.set(node, false)
    return false
  }
}
