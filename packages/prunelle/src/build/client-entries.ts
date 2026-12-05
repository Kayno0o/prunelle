// The generated entry files of the client build (the island runtime, the region bundle, one per island) and the hydrate strategies its loader keeps.

import type { BundleEnv } from './bundle'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { walk } from '../compiler/ast'
import { filterMeaningfulChildren, isComponentTag, jsxTagName, unwrapTsExpr } from '../compiler/shared'
import { matchJsxMapCall } from '../compiler/slots'
import { isTsFile } from './files'

const LEADING_DOT_SLASH_RE = /^\.\//
const COMPUTED_RE = /\b(?:computed|resource|store|createStore)\s*(?:<|\()/
const CATCH_RE = /<Catch\b|\b(?:catchBoundary|onEffectError)\b/
const RECORD_WRITES_RE = /\b(?:useAction|recordWrites)\s*(?:<|\()/

export interface ClientRuntimeFeatures {
  hasComputed: boolean
  hasCatch: boolean
  hasRecordWrites: boolean
  hasReviveProps: boolean
  hasLoopMulti: boolean
}

function isPlainStaticPropExpr(expr: Parameters<typeof unwrapTsExpr>[0]): boolean {
  const cur = unwrapTsExpr(expr)
  if (cur.type === 'Literal')
    return !(cur.value instanceof RegExp) && typeof cur.value !== 'bigint'
  if (cur.type === 'Identifier')
    return cur.name === 'undefined' || cur.name === 'NaN' || cur.name === 'Infinity'
  if (cur.type === 'UnaryExpression')
    return (cur.operator === '-' || cur.operator === '+' || cur.operator === '!') && isPlainStaticPropExpr(cur.argument)
  if (cur.type === 'TemplateLiteral')
    return cur.expressions.every(e => isPlainStaticPropExpr(e))
  return false
}

function isSingleElementJsxExpr(node: Parameters<typeof unwrapTsExpr>[0]): boolean {
  const cur = unwrapTsExpr(node)
  if (cur.type === 'JSXElement')
    return !isComponentTag(jsxTagName(cur.openingElement.name))
  if (cur.type === 'ConditionalExpression')
    return isSingleElementJsxExpr(cur.consequent) && isSingleElementJsxExpr(cur.alternate)
  return false
}

function isSingleElementMapBody(body: Parameters<typeof unwrapTsExpr>[0], isJsxBody: boolean): boolean {
  if (isJsxBody)
    return isSingleElementJsxExpr(body)
  if (body.type !== 'BlockStatement')
    return false
  let foundReturn = false
  let multi = false
  walk(body, (n) => {
    if (multi)
      return false
    if (n !== body && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression'))
      return false
    if (n.type === 'ReturnStatement') {
      foundReturn = true
      if (n.argument == null || !isSingleElementJsxExpr(n.argument)) {
        multi = true
        return false
      }
    }
    return undefined
  })
  return foundReturn && !multi
}

function resolveClientImport(env: BundleEnv, from: string, source: string): string | undefined {
  const local = env.graph.resolve(from, source)
  if (local !== undefined)
    return local
  if (source.startsWith('.'))
    return undefined
  try {
    const resolved = Bun.resolveSync(source, dirname(from))
    return isTsFile(resolved) ? resolved : undefined
  }
  catch {
    return undefined
  }
}

function collectClientFiles(env: BundleEnv, pluginClientEntries: readonly string[]): { files: Set<string>, hasExternalDep: boolean } {
  const files = new Set<string>()
  const queue: string[] = []
  let hasExternalDep = false
  const enqueue = (file: string): void => {
    if (files.has(file) || env.actionsByFile.has(file))
      return
    files.add(file)
    if (!env.graph.analyses.has(file)) {
      if (!isTsFile(file) || !existsSync(file)) {
        hasExternalDep = true
        return
      }
      try {
        env.graph.load(file)
      }
      catch {
        hasExternalDep = true
        return
      }
    }
    queue.push(file)
  }
  for (const entry of pluginClientEntries)
    enqueue(entry)
  for (const target of env.islands.targets.values())
    enqueue(target.file)
  for (const file of env.islands.reach)
    enqueue(file)
  while (queue.length > 0) {
    const file = queue.pop()!
    const analysis = env.graph.analyses.get(file)
    if (analysis === undefined) {
      hasExternalDep = true
      continue
    }
    for (const imp of analysis.imports) {
      if (imp.source === 'prunelle' || imp.source.startsWith('prunelle/') || imp.source.endsWith('.css'))
        continue
      const target = resolveClientImport(env, file, imp.source)
      if (target === undefined) {
        if (!imp.source.startsWith('.'))
          hasExternalDep = true
        continue
      }
      if (env.actionsByFile.has(target))
        continue
      // Follow named imports through package barrels (e.g. `@prunellejs/ui`) so unused peer exports don't trigger features.
      if (imp.specifiers.length > 0 && imp.specifiers.every(s => s.imported !== '*' && s.imported !== 'default')) {
        let barrelOk = true
        try {
          const targetAnalysis = env.graph.load(target)
          if (targetAnalysis.reexports.length > 0 && targetAnalysis.imports.length === 0) {
            for (const spec of imp.specifiers)
              enqueue(env.graph.exportTarget(target, spec.imported).file)
            continue
          }
        }
        catch {
          barrelOk = false
        }
        if (!barrelOk) {
          hasExternalDep = true
          continue
        }
      }
      enqueue(target)
    }
  }
  return { files, hasExternalDep }
}

/** Static client-bundle feature flags so `Bun.build({ define })` dead-code-eliminates unused reactivity/loader paths. */
export function clientRuntimeFeatures(env: BundleEnv, pluginClientEntries: readonly string[], hasScriptProps: boolean): ClientRuntimeFeatures {
  const { files, hasExternalDep } = collectClientFiles(env, pluginClientEntries)
  let hasComputed = hasExternalDep || env.isDev
  let hasCatch = hasExternalDep || env.isDev
  let hasRecordWrites = hasExternalDep || env.isDev
  let hasLoopMulti = hasExternalDep || env.isDev
  for (const file of files) {
    if (hasComputed && hasCatch && hasRecordWrites && hasLoopMulti)
      break
    const analysis = env.graph.analyses.get(file)
    const src = analysis !== undefined ? env.graph.source(file) : (existsSync(file) ? readFileSync(file, 'utf8') : '')
    if (!hasComputed && COMPUTED_RE.test(src))
      hasComputed = true
    if (!hasCatch && CATCH_RE.test(src))
      hasCatch = true
    if (!hasRecordWrites && RECORD_WRITES_RE.test(src))
      hasRecordWrites = true
    if (!hasLoopMulti && src.includes('.map(')) {
      if (analysis === undefined) {
        hasLoopMulti = true
      }
      else {
        walk(analysis.program, (node) => {
          if (hasLoopMulti)
            return false
          const match = matchJsxMapCall(node, analysis.jsxNodes)
          if (match === undefined)
            return undefined
          if (!isSingleElementMapBody(match.body, match.isJsxBody)) {
            hasLoopMulti = true
            return false
          }
          return undefined
        })
      }
    }
  }
  let hasReviveProps = hasScriptProps || env.isDev
  if (!hasReviveProps && env.islands.targets.size > 0) {
    for (const [file, bindings] of env.islands.pageBindings) {
      const analysis = env.graph.analyses.get(file)
      if (analysis === undefined)
        continue
      walk(analysis.program, (node) => {
        if (hasReviveProps)
          return false
        if (node.type !== 'JSXElement')
          return undefined
        if (!bindings.has(jsxTagName(node.openingElement.name)))
          return undefined
        for (const attr of node.openingElement.attributes) {
          if (attr.type === 'JSXSpreadAttribute') {
            hasReviveProps = true
            return false
          }
          const name = jsxTagName(attr.name)
          if (name === 'key' || name === '$hydrate' || name === 'children')
            continue
          if (attr.value?.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression' && !isPlainStaticPropExpr(attr.value.expression)) {
            hasReviveProps = true
            return false
          }
        }
        return undefined
      })
      if (hasReviveProps)
        break
    }
  }
  return { hasComputed, hasCatch, hasRecordWrites, hasReviveProps, hasLoopMulti }
}

/** The lazy strategies some island of the app hydrates with, so the loader keeps only theirs. A mode computed at runtime (`*`) may be any of them. */
export function hydrateStrategies(analyses: Iterable<{ defaultHydrate?: string | undefined, hydrateModes: Set<string> }>): { strategies: Record<'visible' | 'idle' | 'interaction' | 'media', boolean>, hasClientOnlyHydrate: boolean } {
  const strategies = { visible: false, idle: false, interaction: false, media: false }
  let hasClientOnlyHydrate = false
  for (const analysis of analyses) {
    for (const mode of [analysis.defaultHydrate, ...analysis.hydrateModes]) {
      const any = mode === '*'
      hasClientOnlyHydrate ||= any || mode === 'client'
      strategies.visible ||= any || mode === 'visible'
      strategies.idle ||= any || mode === 'idle'
      strategies.interaction ||= any || mode === 'interaction'
      strategies.media ||= any || (mode?.startsWith('media(') ?? false)
    }
  }
  return { strategies, hasClientOnlyHydrate }
}

/** Whether any island in the app receives JSX children / slots, or uses page-level `<script data-pru-props>`. */
export function islandLoaderFeatures(env: BundleEnv): { hasSlots: boolean, hasScriptProps: boolean } {
  let hasScriptProps = false
  for (const target of env.islands.targets.values()) {
    if (target.exportName === 'default') {
      hasScriptProps = true
      break
    }
  }
  let hasSlots = false
  for (const [file, bindings] of env.islands.pageBindings) {
    const analysis = env.graph.analyses.get(file)
    if (analysis === undefined)
      continue
    walk(analysis.program, (node) => {
      if (hasSlots)
        return false
      if (node.type !== 'JSXElement')
        return undefined
      const tag = jsxTagName(node.openingElement.name)
      if (!bindings.has(tag))
        return undefined
      if (filterMeaningfulChildren(node.children).length > 0
        || node.openingElement.attributes.some(a => a.type === 'JSXSpreadAttribute' || (a.type === 'JSXAttribute' && jsxTagName(a.name) === 'children'))) {
        hasSlots = true
        return false
      }
      return undefined
    })
    if (hasSlots)
      break
  }
  return { hasSlots, hasScriptProps }
}

/** Runs client and server builds in parallel on uncached builds with islands by substituting hashed chunk URLs into emitted server files once both finish. */
export async function runParallelIslandBuild<T extends { islandChunks: Map<string, string> }>(
  islandKeys: Iterable<string>,
  clientPass: () => Promise<T>,
  serverPass: (chunks: Map<string, string>) => Promise<string[]>,
): Promise<T> {
  const nonce = Math.random().toString(36).slice(2, 10)
  const placeholders = new Map<string, string>()
  let idx = 0
  for (const key of islandKeys)
    placeholders.set(key, `__PRU_IC_${nonce}_${idx++}__`)
  const [clientRes, serverRes] = await Promise.allSettled([clientPass(), serverPass(placeholders)])
  if (clientRes.status === 'rejected')
    throw clientRes.reason
  if (serverRes.status === 'rejected')
    throw serverRes.reason
  const client = clientRes.value
  const serverOutputs = serverRes.value
  const prefix = `__PRU_IC_${nonce}_`
  for (const outPath of serverOutputs) {
    let text = readFileSync(outPath, 'utf8')
    if (!text.includes(prefix))
      continue
    for (const [key, token] of placeholders) {
      const real = client.islandChunks.get(key)
      if (real !== undefined)
        text = text.replaceAll(token, real)
    }
    writeFileSync(outPath, text)
  }
  return client
}

// Another build of the same app (`prunelle build` beside `prunelle dev`) may be reading the file, hence the rename.
function writeEntry(path: string, contents: string): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === contents)
    return
  const tmpPath = `${path}.${process.pid}.tmp`
  writeFileSync(tmpPath, contents)
  renameSync(tmpPath, path)
}

export interface ClientEntryFiles {
  entryPoints: string[]
  islandEntryToKey: Map<string, string>
  runtimeEntryPath: string | undefined
  /** The core `<Region>` client bundle, built apart so only the routes that render a `<Region>` load it. */
  regionEntryPath: string | undefined
}

export function writeClientEntries(env: BundleEnv, entriesDir: string, options: { pluginClientEntries: string[], hasRegions: boolean, hasClientOnlyHydrate: boolean, standaloneCss: string[] }): ClientEntryFiles {
  const { pluginClientEntries, hasRegions, hasClientOnlyHydrate } = options
  const out: ClientEntryFiles = { entryPoints: [], islandEntryToKey: new Map(), runtimeEntryPath: undefined, regionEntryPath: undefined }
  if (env.islands.targets.size > 0 || pluginClientEntries.length > 0) {
    const runtimeLines: string[] = []
    if (env.islands.targets.size > 0) {
      runtimeLines.push(`import { defineIslandElement } from 'prunelle/internal/island';`)
      runtimeLines.push(`defineIslandElement();`)
    }
    for (const pe of pluginClientEntries)
      runtimeLines.push(`import ${JSON.stringify(pe)};`)
    out.runtimeEntryPath = join(entriesDir, 'runtime.ts')
    writeEntry(out.runtimeEntryPath, `${runtimeLines.join('\n')}\n`)
    out.entryPoints.push(out.runtimeEntryPath)
  }
  if (hasRegions) {
    out.regionEntryPath = join(entriesDir, 'regions.ts')
    writeEntry(out.regionEntryPath, `import { initRegions } from 'prunelle/internal/regions';\ninitRegions();\n`)
    out.entryPoints.push(out.regionEntryPath)
  }

  out.entryPoints.push(...options.standaloneCss)

  // Each island hands the loader the DOM runtime its chunk imports anyway, so a page whose islands all wait downloads the loader alone.
  const domExports = `export { hydrate${hasClientOnlyHydrate ? ', mount' : ''} } from 'prunelle/internal/dom';\n${env.isDev ? `export { hotMount } from 'prunelle/internal/hot';\n` : ''}`
  for (const [key, target] of env.islands.targets) {
    const entryPath = join(entriesDir, `${target.id}.ts`)
    const exportStmt = target.exportName === 'default'
      ? `export { default } from ${JSON.stringify(target.file)};\n`
      : `export { ${target.exportName} as default } from ${JSON.stringify(target.file)};\n`
    writeEntry(entryPath, exportStmt + domExports)
    out.entryPoints.push(entryPath)
    out.islandEntryToKey.set(entryPath, key)
  }
  return out
}

/** For each JS entry of the client build with static imports, every chunk it imports, transitively: the page preloads them beside the entry, so the browser fetches them at once rather than one level at a time. */
export function entryStaticImports(metafile: Bun.BuildOutput['metafile'], assetPrefix: string): Record<string, string[]> {
  const deps = new Map<string, string[]>()
  const entries: string[] = []
  for (const [outKey, info] of Object.entries(metafile?.outputs ?? {})) {
    const rel = outKey.replace(LEADING_DOT_SLASH_RE, '')
    if (!rel.endsWith('.js'))
      continue
    deps.set(rel, (info.imports ?? []).filter(imp => imp.kind === 'import-statement').map(imp => imp.path.replace(LEADING_DOT_SLASH_RE, '')))
    if (info.entryPoint !== undefined)
      entries.push(rel)
  }
  const out: Record<string, string[]> = {}
  for (const entry of entries) {
    const seen = new Set<string>()
    const stack = [...deps.get(entry)!]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (seen.has(cur) || cur === entry)
        continue
      seen.add(cur)
      stack.push(...deps.get(cur) ?? [])
    }
    if (seen.size > 0)
      out[`${assetPrefix}/${entry}`] = [...seen].sort().map(rel => `${assetPrefix}/${rel}`)
  }
  return out
}
