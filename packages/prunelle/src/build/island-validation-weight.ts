// A validation library (zod, valibot, arktype, yup) reaching an island through an app file it imports for something else: the bundler keeps every top-level `z.object(...)` of that file, so the island ships the library whole.

import type { ComplianceConfig } from '../compiler/compliance'
import type { IslandPlan } from './islands'
import type { ModuleGraph } from './graph'
import { readFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { isIgnoredAt, isRuleIgnored, parsePrunelleIgnores } from '../compiler/compliance'
import { formatDiagnostic, formatLoc } from '../compiler/shared'
import { isInNodeModules, relPosix } from './files'

const RULE = 'rgesn/island-schema-weight'
const VALIDATION_LIBS = ['zod', 'valibot', 'arktype', 'yup']

/** What a build knows that `prunelle check` does not: the client metafile, to say how much of the library an island's eager JS carries. */
export interface ClientWeights {
  metafile: Bun.BuildOutput['metafile']
  clientDir: string
  assetPrefix: string
  /** Island key to the chunk URL it loads. */
  islandChunks: ReadonlyMap<string, string>
}

interface Reach { island: string, key: string, file: string, lib: string, via: string, importStart: number }

const libOf = (source: string): string | undefined => VALIDATION_LIBS.find(lib => source === lib || source.startsWith(`${lib}/`))

const importedLibs = (graph: ModuleGraph, file: string): Set<string> => {
  const libs = new Set<string>()
  for (const stmt of graph.analyses.get(file)?.program.body ?? []) {
    let source: string | undefined
    if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
      // `import { type A } from 'zod'` is erased like `import type`; a bare `import 'zod'` is not.
      if (stmt.specifiers.length === 0 || !stmt.specifiers.every(spec => spec.type === 'ImportSpecifier' && spec.importKind === 'type'))
        source = stmt.source.value
    }
    // `export { z } from 'zod'` and `export * from 'zod'` pull the library in as an import does.
    else if ((stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') && stmt.source !== null && stmt.exportKind !== 'type') {
      source = stmt.source.value
    }
    const lib = source === undefined ? undefined : libOf(source)
    if (lib !== undefined)
      libs.add(lib)
  }
  return libs
}

// For each island, the first app file that imports a validation library the island does not import itself, and the island's own import that leads there.
function reaches(graph: ModuleGraph, islands: IslandPlan): Reach[] {
  const found: Reach[] = []
  const seenIslands = new Set<string>()
  for (const [key, target] of islands.targets) {
    if (seenIslands.has(target.file))
      continue
    seenIslands.add(target.file)
    const own = importedLibs(graph, target.file)
    const reported = new Set<string>()
    // Shared by the island's imports: a file one import already walked had its libraries reported then.
    const seen = new Set<string>([target.file])
    for (const imp of graph.analyses.get(target.file)?.imports ?? []) {
      const first = graph.resolve(target.file, imp.source)
      if (first === undefined)
        continue
      const queue = [first]
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        if (seen.has(file) || isInNodeModules(file) || !islands.clientFiles.has(file) || islands.clientKeep.has(file))
          continue
        seen.add(file)
        for (const lib of importedLibs(graph, file)) {
          if (own.has(lib) || reported.has(lib))
            continue
          reported.add(lib)
          const name = target.local ?? (target.exportName === 'default' ? basename(target.file, extname(target.file)) : target.exportName)
          found.push({ island: name, key, file: target.file, lib, via: file, importStart: imp.start })
        }
        queue.push(...graph.localDeps(file))
      }
    }
  }
  return found
}

const LIB_INPUT_RE = (lib: string): RegExp => new RegExp(`(?:^|/)node_modules/${lib}/`)

// The library's share of every chunk the island loads eagerly, gzipped at each chunk's own ratio; `undefined` without a metafile or when the island's own chunk is not in it, 0 when the bundler left the library out.
export function libGzipBytes(weights: ClientWeights, chunkUrl: string | undefined, lib: string): number | undefined {
  const { metafile, clientDir, assetPrefix } = weights
  if (metafile === undefined || chunkUrl === undefined)
    return undefined
  const prefix = `${assetPrefix.replace(/\/$/, '')}/`
  const inLib = LIB_INPUT_RE(lib)
  const seen = new Set<string>()
  const queue = [chunkUrl.slice(prefix.length)]
  let gzip = 0
  for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
    if (seen.has(rel))
      continue
    seen.add(rel)
    const output = metafile.outputs[rel] ?? metafile.outputs[`./${rel}`]
    if (output === undefined) {
      // The island's own chunk is not in the metafile: its weight is unknown, not nil.
      if (seen.size === 1)
        return undefined
      continue
    }
    let raw = 0
    for (const [input, info] of Object.entries(output.inputs ?? {})) {
      if (inLib.test(input))
        raw += info.bytesInOutput
    }
    if (raw > 0) {
      const bytes = readFileSync(join(clientDir, rel))
      gzip += raw * (Bun.gzipSync(bytes, { level: 9 }).byteLength / bytes.byteLength)
    }
    for (const imp of output.imports ?? []) {
      if (imp.kind === 'import-statement')
        queue.push(imp.path.replace(/^\.\//, ''))
    }
  }
  return Math.round(gzip)
}

/** Formats `[rgesn/island-schema-weight]` warnings for `prunelle check` and production `prunelle build`, honoring `compliance.ignore` and `prunelle-ignore`. */
export function formatIslandSchemaWarnings(
  graph: ModuleGraph,
  islands: IslandPlan,
  sourceOf: (file: string) => string,
  compliance: ComplianceConfig | undefined,
  weights?: ClientWeights,
): string[] {
  if (isRuleIgnored(RULE, compliance))
    return []
  const warnings: string[] = []
  for (const reach of reaches(graph, islands)) {
    const code = sourceOf(reach.file)
    const ignores = parsePrunelleIgnores(code)
    if (ignores.fileRules.has(RULE) || isIgnoredAt(ignores, RULE, reach.importStart))
      continue
    const gzip = weights === undefined ? undefined : libGzipBytes(weights, weights.islandChunks.get(reach.key), reach.lib)
    if (gzip === 0)
      continue
    const size = gzip === undefined ? '' : ` (${(gzip / 1024).toFixed(1)} KB gzip)`
    const via = relPosix(graph.root, reach.via)
    warnings.push(formatDiagnostic(formatLoc(relPosix(graph.root, reach.file), code, reach.importStart), `[${RULE}] ${reach.island} reaches ${via}, which imports ${reach.lib}, so the island ships ${reach.lib}${size} whole even if it uses none of it: move what ${reach.island} needs into a file without schemas, or // prunelle-ignore ${RULE} when ${reach.island} should ship ${reach.lib}.`, 'warning'))
  }
  return warnings
}
