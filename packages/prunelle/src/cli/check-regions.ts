// `prunelle check` rule for `<Region>`: reports static `data-pru-target="<name>"` attributes that name no `<Region name="<name>">` in the project, using parsed JSX AST and scoping dynamic `<Region name={expr}>` to the routes reaching them.

import type { JSXAttribute, Node } from 'oxc-parser'
import type { ModuleGraph } from '../build/graph'
import type { ModuleAnalysis } from '../compiler/analyze'
import { isInNodeModules } from '../build/files'
import { pageLayoutFiles } from '../build/routes'
import { walk } from '../compiler/ast'
import { formatDiagnostic, jsxTagName, resolvePrunelleTag, staticLiteral, unwrapTsExpr } from '../compiler/shared'

interface TargetRef {
  file: string
  name: string
  offset: number
}

/** A dynamic `<Region name={expr}>`: `pattern` narrows template literals (e.g. `` `tab-${id}` ``), or `undefined` for arbitrary expressions. */
interface DynamicRegion {
  pattern: RegExp | undefined
}

function jsxAttrName(attr: JSXAttribute): string {
  return attr.name.type === 'JSXIdentifier' ? attr.name.name : `${attr.name.namespace.name}:${attr.name.name.name}`
}

function jsxStaticString(attr: JSXAttribute): string | undefined {
  if (attr.value === null)
    return undefined
  if (attr.value.type === 'Literal')
    return typeof attr.value.value === 'string' ? attr.value.value : undefined
  if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
    const lit = staticLiteral(attr.value.expression as Node)
    return lit.ok && typeof lit.value === 'string' ? lit.value : undefined
  }
  return undefined
}

function templatePattern(expr: Node): RegExp | undefined {
  const inner = unwrapTsExpr(expr)
  if (inner.type !== 'TemplateLiteral' || inner.expressions.length === 0)
    return undefined
  const parts = inner.quasis.map(q => RegExp.escape(q.value.cooked ?? q.value.raw))
  return new RegExp(`^${parts.join('.*')}$`)
}

function collectFileRegions(
  file: string,
  analysis: ModuleAnalysis,
  staticRegions: Set<string>,
  dynamicByFile: Map<string, DynamicRegion[]>,
  targets: TargetRef[],
): void {
  walk(analysis.program, (node) => {
    if (node.type !== 'JSXOpeningElement')
      return
    const tag = jsxTagName(node.name)
    if (resolvePrunelleTag(tag, analysis.imports) === 'Region') {
      let nameAttr: JSXAttribute | undefined
      let hasSpread = false
      for (const attr of node.attributes) {
        if (attr.type === 'JSXSpreadAttribute')
          hasSpread = true
        else if (jsxAttrName(attr) === 'name')
          nameAttr = attr
      }
      if (nameAttr !== undefined) {
        const staticName = jsxStaticString(nameAttr)
        if (staticName !== undefined) {
          staticRegions.add(staticName)
        }
        else {
          const expr = nameAttr.value?.type === 'JSXExpressionContainer' && nameAttr.value.expression.type !== 'JSXEmptyExpression'
            ? nameAttr.value.expression as Node
            : undefined
          const list = dynamicByFile.get(file) ?? []
          list.push({ pattern: expr === undefined ? undefined : templatePattern(expr) })
          dynamicByFile.set(file, list)
        }
      }
      else if (hasSpread) {
        const list = dynamicByFile.get(file) ?? []
        list.push({ pattern: undefined })
        dynamicByFile.set(file, list)
      }
      return
    }
    if (tag !== 'a' && tag !== 'form')
      return
    for (const attr of node.attributes) {
      if (attr.type !== 'JSXAttribute' || jsxAttrName(attr) !== 'data-pru-target')
        continue
      const target = jsxStaticString(attr)
      if (target !== undefined && target !== '')
        targets.push({ file, name: target, offset: attr.start })
    }
  })
}

function reachableFiles(roots: readonly string[], graph: ModuleGraph): Set<string> {
  const seen = new Set<string>(roots)
  const stack = [...roots]
  while (stack.length > 0) {
    const cur = stack.pop()!
    for (const dep of graph.localDeps(cur)) {
      if (!seen.has(dep)) {
        seen.add(dep)
        stack.push(dep)
      }
    }
  }
  return seen
}

function matchesDynamic(name: string, dynamics: readonly DynamicRegion[] | undefined): boolean {
  if (dynamics === undefined)
    return false
  for (const dyn of dynamics) {
    if (dyn.pattern === undefined || dyn.pattern.test(name))
      return true
  }
  return false
}

export function checkRegionTargets(options: {
  graph: ModuleGraph
  routesDir: string
  pageFiles: readonly string[]
  locate: (file: string, offset: number) => string
}): string[] {
  const { graph, routesDir, pageFiles, locate } = options
  const staticRegions = new Set<string>()
  const dynamicByFile = new Map<string, DynamicRegion[]>()
  const targets: TargetRef[] = []

  for (const [file, analysis] of graph.analyses) {
    if (isInNodeModules(file) || !file.endsWith('.tsx'))
      continue
    collectFileRegions(file, analysis, staticRegions, dynamicByFile, targets)
  }

  if (targets.length === 0)
    return []

  const dynamicsForFile = new Map<string, DynamicRegion[]>()
  const addDynamics = (file: string, list: readonly DynamicRegion[]): void => {
    const existing = dynamicsForFile.get(file) ?? []
    existing.push(...list)
    dynamicsForFile.set(file, existing)
  }
  for (const [file, list] of dynamicByFile)
    addDynamics(file, list)

  if (dynamicByFile.size > 0) {
    for (const pageFile of pageFiles) {
      const layouts = pageLayoutFiles(routesDir, pageFile, graph.analyses.get(pageFile))
      const files = reachableFiles([...layouts, pageFile], graph)
      const routeDynamics: { file: string, entry: DynamicRegion }[] = []
      for (const f of files) {
        const list = dynamicByFile.get(f)
        if (list !== undefined) {
          for (const entry of list)
            routeDynamics.push({ file: f, entry })
        }
      }
      if (routeDynamics.length === 0)
        continue
      for (const f of files) {
        const extra = routeDynamics.filter(d => d.file !== f).map(d => d.entry)
        if (extra.length > 0)
          addDynamics(f, extra)
      }
    }
  }

  const errors: string[] = []
  for (const target of targets) {
    if (staticRegions.has(target.name) || matchesDynamic(target.name, dynamicsForFile.get(target.file)))
      continue
    errors.push(formatDiagnostic(
      locate(target.file, target.offset),
      `[regions] data-pru-target="${target.name}" names no <Region name="${target.name}"> in src/: add the region, or fix the name`,
    ))
  }
  return errors
}
