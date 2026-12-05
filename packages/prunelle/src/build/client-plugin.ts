// The Bun plugin of the client build: prunelle specifiers, action stubs, compiled islands, and imports of the `prunelle` barrel pointed at the module holding each name.

import type { BunPlugin } from 'bun'
import type { BuildCache, ModuleGraph } from './graph'
import type { ActionsByFile } from './islands'
import { readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { parseSync } from 'oxc-parser'
import { compileDom } from '../compiler/index'
import { SERVER_ONLY_FILTER } from '../compiler/server-only'
import { pruneForClient } from './client-prune'
import { isInNodeModules, relPosix } from './files'
import { PRUNELLE_SRC_ROOT, resolveImportPath, resolvePrunelleSpecifier } from './resolve'
import { nameModuleState } from './seed-ids'

export const PRUNELLE_SPECIFIER_FILTER = /^prunelle(?:\/.*)?$/
export const TS_FILTER = /\.(?:ts|tsx)$/
const TS_LANG_RE = /\.[cm]?ts$/i
const BARREL_IMPORT_RE = /['"]prunelle['"]/
const REEXPORT_HINT_RE = /\bexport\s+(?:\*|\{)/
const PRUNELLE_SRC_PREFIX = `${PRUNELLE_SRC_ROOT}${sep}`

interface BarrelTarget {
  file: string
  exportName: string
}

interface ParsedReexports {
  named: Map<string, { source: string, local: string }>
  stars: string[]
  declared: Set<string>
}

let barrelExportMap: Map<string, BarrelTarget> | undefined

function exportNameOf(node: { type: string, name?: string, value?: string }): string | undefined {
  return node.type === 'Identifier' ? node.name : node.value
}

function parseBarrelReexports(file: string, cache: Map<string, ParsedReexports | null>, force = false): ParsedReexports | null {
  const cached = cache.get(file)
  if (cached !== undefined)
    return cached
  const src = readFileSync(file, 'utf8')
  if (!force && !REEXPORT_HINT_RE.test(src)) {
    cache.set(file, null)
    return null
  }
  const parsed = parseSync(file, src, { lang: TS_LANG_RE.test(file) ? 'ts' : 'tsx', sourceType: 'module' })
  const info: ParsedReexports = { named: new Map(), stars: [], declared: new Set() }
  for (const stmt of parsed.program.body) {
    if (stmt.type === 'ExportNamedDeclaration' && stmt.exportKind !== 'type') {
      if (stmt.source !== null) {
        const target = resolveImportPath(file, stmt.source.value)
        if (target === undefined)
          continue
        for (const spec of stmt.specifiers) {
          if (spec.exportKind === 'type')
            continue
          const exported = exportNameOf(spec.exported)
          const local = exportNameOf(spec.local)
          if (exported !== undefined && local !== undefined)
            info.named.set(exported, { source: target, local })
        }
      }
      else {
        for (const spec of stmt.specifiers) {
          if (spec.exportKind === 'type')
            continue
          const exported = exportNameOf(spec.exported)
          if (exported !== undefined)
            info.declared.add(exported)
        }
        if (stmt.declaration?.type === 'FunctionDeclaration' || stmt.declaration?.type === 'ClassDeclaration') {
          if (stmt.declaration.id !== null)
            info.declared.add(stmt.declaration.id.name)
        }
        else if (stmt.declaration?.type === 'VariableDeclaration') {
          for (const d of stmt.declaration.declarations) {
            if (d.id.type === 'Identifier')
              info.declared.add(d.id.name)
          }
        }
      }
    }
    else if (stmt.type === 'ExportAllDeclaration' && stmt.exportKind !== 'type' && stmt.exported === null) {
      const target = resolveImportPath(file, stmt.source.value)
      if (target !== undefined)
        info.stars.push(target)
    }
  }
  cache.set(file, info)
  return info
}

function followBarrelTarget(file: string, exportName: string, cache: Map<string, ParsedReexports | null>, seen: Set<string>): BarrelTarget {
  const key = `${file}\0${exportName}`
  if (seen.has(key))
    return { file, exportName }
  seen.add(key)
  const info = parseBarrelReexports(file, cache)
  if (info === null)
    return { file, exportName }
  const direct = info.named.get(exportName)
  if (direct !== undefined)
    return followBarrelTarget(direct.source, direct.local, cache, seen)
  if (info.declared.has(exportName))
    return { file, exportName }
  for (const starFile of info.stars) {
    const starInfo = parseBarrelReexports(starFile, cache, true)
    if (starInfo !== null && (starInfo.declared.has(exportName) || starInfo.named.has(exportName)))
      return followBarrelTarget(starFile, exportName, cache, seen)
  }
  return { file, exportName }
}

function getBarrelExportMap(barrel: string): Map<string, BarrelTarget> {
  if (barrelExportMap !== undefined)
    return barrelExportMap
  const cache = new Map<string, ParsedReexports | null>()
  const map = new Map<string, BarrelTarget>()
  const root = parseBarrelReexports(barrel, cache, true)
  if (root !== null) {
    for (const [exported, { source, local }] of root.named)
      map.set(exported, followBarrelTarget(source, local, cache, new Set([`${barrel}\0${exported}`])))
  }
  barrelExportMap = map
  return map
}

export interface ClientTransforms {
  active: boolean
  key: string
  /** The first hook that threw, named, rethrown once the build is done. */
  failure: Error | undefined
  apply: (code: string, id: string, target: 'server' | 'client') => string
}

export interface ClientPluginEnv {
  root: string
  isDev: boolean
  graph: ModuleGraph
  cache: BuildCache | undefined
  actionsByFile: ActionsByFile
  transforms: ClientTransforms
  /** Collects each server-only import a browser file makes, reported once the build ends. */
  leaks: Set<string>
  /** Per file, the `export { … }` statement naming the islands it does not export itself. */
  localExports: ReadonlyMap<string, string>
  /** Per file the browser loads only for its own islands, the top-level names its client copy keeps. */
  clientKeep: ReadonlyMap<string, ReadonlySet<string>>
  /** Some module could write module state while an island renders, so the module's signals and stores are named for the page to seed. */
  seedsModuleState: boolean
}

/** The `export { … }` statement each file needs so the client entry can import the islands the file does not export. */
export function localIslandExports(targets: Iterable<{ file: string, exportName: string, local?: string | undefined }>): Map<string, string> {
  const names = new Map<string, string[]>()
  for (const t of targets) {
    if (t.local === undefined)
      continue
    const list = names.get(t.file) ?? []
    list.push(t.local === t.exportName ? t.local : `${t.local} as ${t.exportName}`)
    names.set(t.file, list)
  }
  return new Map([...names].map(([file, list]) => [file, `\nexport { ${list.join(', ')} };\n`]))
}

/**
 * Rewrites top-level `import { a, b } from 'prunelle'` statements to import each name from the module declaring it.
 * Through the barrel every island reaches every module it re-exports, and Bun then places a module only some islands use (the action runtime) in the shared chunk in one build and in the island's own chunk in the next (#3598).
 */
export function directPrunelleImports(code: string, _graph?: ModuleGraph, filename = 'module.tsx'): string {
  // Compiled DOM output imports `prunelle/internal/…` only, so it is parsed again only when the module itself imports the barrel.
  if (!BARREL_IMPORT_RE.test(code))
    return code
  const barrel = resolvePrunelleSpecifier('prunelle')!
  const lang = TS_LANG_RE.test(filename) ? 'ts' : 'tsx'
  const parsed = parseSync(filename, code, { lang, sourceType: 'module' })
  if (parsed.errors.length > 0)
    return code

  const exportMap = getBarrelExportMap(barrel)
  const edits: { start: number, end: number, text: string }[] = []
  for (const stmt of parsed.program.body) {
    if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type' || stmt.source.value !== 'prunelle')
      continue
    if (stmt.specifiers.length === 0 || stmt.specifiers.some(s => s.type !== 'ImportSpecifier'))
      continue

    const byFile = new Map<string, string[]>()
    const kept: string[] = []
    for (const spec of stmt.specifiers) {
      if (spec.type !== 'ImportSpecifier')
        continue
      const imported = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
      const importedRaw = spec.imported.type === 'Identifier' ? imported : JSON.stringify(imported)
      const local = spec.local.name
      const rawSpec = imported === local && spec.imported.type === 'Identifier' ? local : `${importedRaw} as ${local}`
      if (spec.importKind === 'type') {
        kept.push(`type ${rawSpec}`)
        continue
      }
      const target = exportMap.get(imported)
      if (target === undefined || target.file === barrel) {
        kept.push(rawSpec)
        continue
      }
      const names = byFile.get(target.file) ?? []
      names.push(target.exportName === local ? local : `${target.exportName} as ${local}`)
      byFile.set(target.file, names)
    }
    if (byFile.size === 0)
      continue

    const lines = [...byFile].map(([file, names]) => `import { ${names.join(', ')} } from ${JSON.stringify(file)};`)
    if (kept.length > 0)
      lines.push(`import { ${kept.join(', ')} } from 'prunelle';`)
    const stmtText = code.slice(stmt.start, stmt.end)
    // Same line count, so later positions in the module stay where they were.
    edits.push({ start: stmt.start, end: stmt.end, text: `${lines.join(' ')}${'\n'.repeat(stmtText.split('\n').length - 1)}` })
  }

  if (edits.length === 0)
    return code
  let out = ''
  let cursor = 0
  for (const edit of edits) {
    out += code.slice(cursor, edit.start) + edit.text
    cursor = edit.end
  }
  return out + code.slice(cursor)
}

export function clientPlugin(env: ClientPluginEnv): BunPlugin {
  const { root, isDev, graph, cache, actionsByFile, transforms, leaks, localExports, clientKeep, seedsModuleState } = env
  const entriesPrefix = `${join(root, '.prunelle-cache', 'entries')}${sep}`
  return {
    name: 'prunelle-client',
    setup(b) {
      // Bun swaps node built-ins for empty shims in a browser build, so a server-only import would ship silently.
      b.onResolve({ filter: SERVER_ONLY_FILTER }, (args) => {
        if (!isInNodeModules(args.importer))
          leaks.add(`${relPosix(root, args.importer)} imports server-only module "${args.path}"`)
        return undefined
      })
      b.onResolve({ filter: PRUNELLE_SPECIFIER_FILTER }, (args) => {
        const resolved = resolvePrunelleSpecifier(args.path)
        return resolved !== undefined ? { path: resolved } : undefined
      })
      b.onLoad({ filter: TS_FILTER }, (args) => {
        const actions = actionsByFile.get(args.path)
        if (actions !== undefined) {
          if (graph.analyses.get(args.path)?.isInteractive) {
            leaks.add(`${relPosix(root, args.path)} exports server actions and uses browser interactivity (move actions to a separate non-interactive file)`)
            return undefined
          }
          const lines = [`import { actionStub } from 'prunelle/internal/action';`]
          for (const a of actions)
            lines.push(`export const ${a.exportName} = actionStub(${JSON.stringify(a.url)});`)
          return { contents: `${lines.join('\n')}\n`, loader: 'ts' }
        }

        if (!args.path.endsWith('.tsx')) {
          if (args.path.startsWith(PRUNELLE_SRC_PREFIX) || args.path.startsWith(entriesPrefix))
            return undefined
          const raw = graph.source(args.path)
          const named = isInNodeModules(args.path) || !seedsModuleState ? raw : nameModuleState(raw, args.path, relPosix(root, args.path), 'client')
          const own = transforms.active && !isInNodeModules(args.path) ? transforms.apply(named, args.path, 'client') : named
          const direct = directPrunelleImports(own, graph, args.path)
          return direct !== raw ? { contents: direct, loader: 'ts' } : undefined
        }

        const stamp = graph.stamp(args.path)
        const extraExports = localExports.get(args.path) ?? ''
        const keep = clientKeep.get(args.path)
        const extTypes = graph.externalTypesFor(args.path)
        const key = `${isDev ? 'd:' : ''}${seedsModuleState ? 'n:' : ''}${transforms.key}${extraExports}${keep === undefined ? '' : `|keep=${[...keep].sort().join(',')}`}${extTypes.key}`
        const cachedDom = stamp !== undefined ? cache?.domCompiled.get(args.path) : undefined
        if (cachedDom !== undefined && cachedDom.mtimeMs === stamp!.mtimeMs && cachedDom.size === stamp!.size && (cachedDom.key ?? '') === key)
          return { contents: cachedDom.code, loader: 'tsx' }
        const analysis = graph.analyses.get(args.path)
        const source = graph.source(args.path)
        const clientSource = keep === undefined || analysis === undefined ? source : pruneForClient(source, analysis.program, keep, { preserveLines: isDev })
        const dom = compileDom(args.path, clientSource, {
          ...(clientSource === source ? { analysis } : {}),
          externalTypes: extTypes.types,
          devSourceRoot: isDev ? root : undefined,
        })
        const named = isInNodeModules(args.path) || !seedsModuleState ? dom.code : nameModuleState(dom.code, args.path, relPosix(root, args.path), 'client')
        const compiled = directPrunelleImports(transforms.apply(named, args.path, 'client'), graph, args.path) + extraExports
        if (cache !== undefined && stamp !== undefined)
          cache.domCompiled.set(args.path, { mtimeMs: stamp.mtimeMs, size: stamp.size, key, code: compiled })
        return { contents: compiled, loader: 'tsx' }
      })
    },
  }
}
