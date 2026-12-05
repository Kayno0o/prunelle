// The generated entry files of the client build (the island runtime, the region bundle, one per island) and the hydrate strategies its loader keeps.

import type { BundleEnv } from './bundle'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { walk } from '../compiler/ast'
import { filterMeaningfulChildren, jsxTagName } from '../compiler/shared'

const LEADING_DOT_SLASH_RE = /^\.\//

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
  const [client, serverOutputs] = await Promise.all([clientPass(), serverPass(placeholders)])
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
