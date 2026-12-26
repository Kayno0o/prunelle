// The module graph of one build: every .ts/.tsx file reachable from the routes, analyzed once (and reused across `prunelle dev` rebuilds while mtime and size match).

import type { Node } from 'oxc-parser'
import type { LocalTypeDef, LocalTypeMap, ModuleAnalysis } from '../compiler/index'
import type { Stats } from 'node:fs'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { analyzeModule, parseTsx } from '../compiler/analyze'
import { computeJsxNodes } from '../compiler/ast'
import { collectLocalTypes } from '../compiler/expr-types'
import { inferArrayLiteralElemKind, inferLiteralPrimKind, isSafeStringFunction } from '../compiler/expr-ssr-kinds'
import { isSignalCallExpr } from '../compiler/expr-types'
import { PrunelleMistake } from '../compiler/mistakes'
import { formatCodeFrame, formatDiagnostic, formatLoc, unwrapTsExpr } from '../compiler/shared'
import { isInNodeModules, isTsFile, relPosix } from './files'
import { resolveExportTarget } from './island-promote'
import { resolveImportPath } from './resolve'

export interface FileStamp {
  mtimeMs: number
  size: number
}

export interface CachedClientBuild {
  signature: string
  clientDir: string
  inputStamps: Map<string, FileStamp>
  islandChunks: Map<string, string>
  srcCssToUrl: Map<string, string>
  islandCssUrl: Map<string, string>
  assetFiles: string[]
  styleUrls: string[]
  runtimeScript: string | undefined
  regionScript: string | undefined
  reviveScript: string | undefined
  chunkImports: Record<string, string[]>
  directEagerIslands?: boolean | undefined
}

export interface CachedServerBuild {
  signature: string
  serverDir: string
  inputStamps: Map<string, FileStamp>
}

export interface BuildCacheStats {
  clientBuilds: number
  clientSkips: number
  serverBuilds: number
  serverSkips: number
}

/** An analysis without the AST and what is keyed by its nodes: the cache outlives a build, the AST (many times the size of the source) does not need to. */
export type SlimAnalysis = Omit<ModuleAnalysis, 'program' | 'jsxNodes' | 'exprContext'>

export function slimAnalysis(analysis: ModuleAnalysis): SlimAnalysis {
  const { program: _program, jsxNodes: _jsxNodes, exprContext: _exprContext, ...slim } = analysis
  return slim
}

/** The analysis again, its program and JSX node set parsed together on first use: the node set only matches the program it was computed from. */
export function reviveAnalysis(slim: SlimAnalysis, code: string): ModuleAnalysis {
  let program: ModuleAnalysis['program'] | undefined
  let jsxNodes: ModuleAnalysis['jsxNodes'] | undefined
  const parsed = (): ModuleAnalysis['program'] => program ??= parseTsx(slim.filename, code)
  return Object.defineProperties({ ...slim } as ModuleAnalysis, {
    program: { get: parsed, enumerable: true, configurable: true },
    jsxNodes: { get: () => jsxNodes ??= slim.hasJsx ? computeJsxNodes(parsed()) : new WeakSet(), enumerable: true, configurable: true },
    exprContext: { value: undefined, writable: true, enumerable: true, configurable: true },
  })
}

export interface BuildCache {
  analyses: Map<string, FileStamp & { hash?: string | undefined, code: string, analysis: SlimAnalysis }>
  domCompiled: Map<string, FileStamp & { hash?: string | undefined, key?: string | undefined, code: string }>
  ssrCompiled: Map<string, FileStamp & { hash?: string | undefined, key: string, code: string }>
  lastClient?: CachedClientBuild | undefined
  lastServer?: CachedServerBuild | undefined
  watchedFiles: Set<string>
  stats: BuildCacheStats
  /** True when the cache only persists per-file analysis/compile entries across CLI runs (never whole-dir bundle reuse). */
  persistentOnly?: boolean | undefined
  /** Set when new or refreshed entries are written so disk persistence skips clean hits. */
  dirty?: boolean | undefined
}

export function createBuildCache(): BuildCache {
  return {
    analyses: new Map(),
    domCompiled: new Map(),
    ssrCompiled: new Map(),
    watchedFiles: new Set(),
    stats: { clientBuilds: 0, clientSkips: 0, serverBuilds: 0, serverSkips: 0 },
  }
}

export function clearBuildCache(cache: BuildCache): void {
  cache.analyses.clear()
  cache.domCompiled.clear()
  cache.ssrCompiled.clear()
  cache.lastClient = undefined
  cache.lastServer = undefined
  cache.watchedFiles.clear()
}

export function stampFiles(files: Iterable<string>): Map<string, FileStamp> {
  const out = new Map<string, FileStamp>()
  for (const file of files) {
    if (out.has(file))
      continue
    const st = statOrUndefined(file)
    if (st?.isFile())
      out.set(file, { mtimeMs: st.mtimeMs, size: st.size })
  }
  return out
}

/** A file that vanished or cannot be read has no stamp: the caller treats it as missing. */
function statOrUndefined(file: string): Stats | undefined {
  try {
    return statSync(file)
  }
  catch {
    return undefined
  }
}

export function stampsMatch(inputStamps: ReadonlyMap<string, FileStamp>): boolean {
  for (const [file, prev] of inputStamps) {
    if (!existsSync(file))
      return false
    try {
      const st = statSync(file)
      if (st.mtimeMs !== prev.mtimeMs || st.size !== prev.size)
        return false
    }
    catch {
      return false
    }
  }
  return true
}


export interface ResolvedExternalTypes {
  types: LocalTypeMap
  key: string
}

const EMPTY_EXTERNAL_TYPES: ResolvedExternalTypes = { types: new Map(), key: '' }

function exportSpecifierName(node: { type: string, name?: string, value?: unknown }): string | undefined {
  return node.type === 'Identifier' ? node.name : typeof node.value === 'string' ? node.value : undefined
}

function inferConstValueType(
  d: Extract<Node, { type: 'VariableDeclarator' }>,
  types: LocalTypeMap,
  out: ReadonlyMap<string, LocalTypeDef>,
): LocalTypeDef | undefined {
  const ann = d.id.type === 'Identifier' ? d.id.typeAnnotation?.typeAnnotation : undefined
  const init = d.init != null ? unwrapTsExpr(d.init) : null
  if (ann != null) {
    if (init != null && (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') && !init.async && isSafeStringFunction(init, types))
      return { type: 'ExternalFnReturn', returnType: init.returnType?.typeAnnotation, safeString: true }
    return { type: 'ExternalVarType', typeAnnotation: ann }
  }
  if (init == null)
    return undefined
  if ((init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') && !init.async) {
    const safe = isSafeStringFunction(init, types)
    if (init.returnType != null || safe)
      return { type: 'ExternalFnReturn', returnType: init.returnType?.typeAnnotation, safeString: safe || undefined }
    return undefined
  }
  if (init.type !== 'CallExpression')
    return undefined
  const sig = isSignalCallExpr(init)
  if (sig !== undefined) {
    if (sig.call.typeArguments?.params.length === 1)
      return { type: 'ExternalSignalKind', innerType: sig.call.typeArguments.params[0]! }
    if (sig.kind === 'signal' && sig.call.arguments[0] != null && sig.call.arguments[0].type !== 'SpreadElement') {
      const primKind = inferLiteralPrimKind(sig.call.arguments[0])
      const arrayElemKind = primKind === undefined ? inferArrayLiteralElemKind(sig.call.arguments[0]) : undefined
      if (primKind !== undefined || arrayElemKind !== undefined)
        return { type: 'ExternalSignalKind', primKind, arrayElemKind }
    }
    return undefined
  }
  if (init.callee.type === 'Identifier') {
    const calleeRet = out.get(init.callee.name)
    if (calleeRet?.type === 'ExternalFnReturn' && calleeRet.returnType !== undefined)
      return { type: 'ExternalVarType', typeAnnotation: calleeRet.returnType }
  }
  return undefined
}

export class ModuleGraph {
  readonly analyses = new Map<string, ModuleAnalysis>()
  private readonly sources = new Map<string, string>()
  private readonly hashes = new Map<string, string>()
  private readonly stamps = new Map<string, FileStamp>()
  private readonly resolved = new Map<string, string | undefined>()
  private readonly deps = new Map<string, string[]>()
  private readonly localTypesCache = new Map<string, Map<string, LocalTypeDef[]>>()
  private readonly localValueTypesCache = new Map<string, Map<string, LocalTypeDef>>()
  private readonly externalTypesCache = new Map<string, ResolvedExternalTypes>()

  /** `root` is the app's folder, for the root-relative paths in errors. */
  constructor(readonly root: string, private readonly cache?: BuildCache) {}

  /** The file's mtime and size; only tracked when a cache is in use. */
  stamp(file: string): FileStamp | undefined {
    const known = this.stamps.get(file)
    if (known !== undefined || this.cache === undefined)
      return known
    try {
      const st = statSync(file)
      const stamp = { mtimeMs: st.mtimeMs, size: st.size }
      this.stamps.set(file, stamp)
      return stamp
    }
    catch {
      return undefined
    }
  }

  /** The text of a file, read once per build. */
  source(file: string): string {
    let code = this.sources.get(file)
    if (code === undefined) {
      code = readFileSync(file, 'utf8')
      this.sources.set(file, code)
    }
    return code
  }

  /** Fast content hash of a file's text, memoized per build. */
  sourceHash(file: string): string {
    let h = this.hashes.get(file)
    if (h === undefined) {
      h = Bun.hash(this.source(file)).toString(36)
      this.hashes.set(file, h)
    }
    return h
  }

  /** `resolveImportPath`, remembered for the build. */
  resolve(from: string, specifier: string): string | undefined {
    const key = `${from}\0${specifier}`
    if (this.resolved.has(key))
      return this.resolved.get(key)
    const target = resolveImportPath(from, specifier)
    this.resolved.set(key, target)
    return target
  }

  /** The .ts/.tsx modules a loaded file imports or re-exports from. */
  localDeps(file: string): string[] {
    let list = this.deps.get(file)
    if (list === undefined) {
      list = []
      const analysis = this.analyses.get(file)
      for (const { source } of [...(analysis?.imports ?? []), ...(analysis?.reexports ?? [])]) {
        const target = this.resolve(file, source)
        if (target !== undefined && isTsFile(target))
          list.push(target)
      }
      if (analysis !== undefined)
        this.deps.set(file, list)
    }
    return list
  }

  /** Analyzes `file` and everything it imports. */
  load(file: string): ModuleAnalysis {
    const existing = this.analyses.get(file)
    if (existing !== undefined)
      return existing
    const stamp = this.stamp(file)
    const cached = stamp === undefined ? undefined : this.cache?.analyses.get(file)
    let analysis: ModuleAnalysis | undefined
    if (cached !== undefined && cached.size === stamp!.size) {
      if (cached.mtimeMs === stamp!.mtimeMs) {
        analysis = reviveAnalysis(cached.analysis, cached.code)
        this.sources.set(file, cached.code)
        if (cached.hash !== undefined)
          this.hashes.set(file, cached.hash)
      }
      else if (cached.hash !== undefined) {
        const hash = this.sourceHash(file)
        if (hash === cached.hash) {
          cached.mtimeMs = stamp!.mtimeMs
          if (this.cache !== undefined)
            this.cache.dirty = true
          analysis = reviveAnalysis(cached.analysis, this.source(file))
        }
      }
    }
    if (analysis === undefined) {
      const code = this.source(file)
      analysis = this.analyze(file, code)
      if (this.cache !== undefined && stamp !== undefined) {
        const hash = Bun.hash(code).toString(36)
        this.hashes.set(file, hash)
        this.cache.analyses.set(file, { mtimeMs: stamp.mtimeMs, size: stamp.size, hash, code, analysis: slimAnalysis(analysis) })
        this.cache.dirty = true
      }
    }
    this.analyses.set(file, analysis)
    for (const dep of this.localDeps(file))
      this.load(dep)
    return analysis
  }

  /** `analyzeModule`, its errors naming the file from the app's root, a mistake at its line with a code frame as a syntax error has. */
  private analyze(file: string, code: string): ModuleAnalysis {
    try {
      return analyzeModule(file, code)
    }
    catch (err) {
      if (!(err instanceof Error))
        throw err
      const rel = relPosix(this.root, file)
      err.message = err.message.replaceAll(file, rel)
      if (err instanceof PrunelleMistake && err.start !== undefined) {
        const frame = formatCodeFrame(code, err.start)
        err.message = `${formatDiagnostic(formatLoc(rel, code, err.start), err.message)}${frame === '' ? '' : `\n${frame}`}`
      }
      throw err
    }
  }

  /** The module that declares `exportName`, following re-export chains and loading each file (parse errors are never swallowed). */
  exportTarget(file: string, exportName: string): { file: string, exportName: string } {
    return resolveExportTarget(this, f => this.load(f), file, exportName) ?? { file, exportName }
  }

  private localTypes(file: string): Map<string, LocalTypeDef[]> {
    let map = this.localTypesCache.get(file)
    if (map === undefined) {
      const analysis = this.load(file)
      map = collectLocalTypes(analysis.program)
      this.localTypesCache.set(file, map)
    }
    return map
  }

  private localValueTypes(file: string): Map<string, LocalTypeDef> {
    let out = this.localValueTypesCache.get(file)
    if (out !== undefined)
      return out
    const analysis = this.load(file)
    const types = this.localTypes(file)
    out = new Map<string, LocalTypeDef>()
    for (const stmt of analysis.program.body) {
      const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
      if (decl?.type === 'FunctionDeclaration' && decl.id != null && !decl.async) {
        const safe = isSafeStringFunction(decl, types)
        if (decl.returnType != null || safe)
          out.set(decl.id.name, { type: 'ExternalFnReturn', returnType: decl.returnType?.typeAnnotation, safeString: safe || undefined })
      }
      else if (decl?.type === 'VariableDeclaration' && decl.kind === 'const') {
        for (const d of decl.declarations) {
          if (d.id.type !== 'Identifier')
            continue
          const inferred = inferConstValueType(d, types, out)
          if (inferred !== undefined)
            out.set(d.id.name, inferred)
        }
      }
    }
    this.localValueTypesCache.set(file, out)
    return out
  }

  private resolveTypeExport(file: string, name: string, seen: Set<string>): { file: string, defs: LocalTypeDef[], peerTypes: Map<string, LocalTypeDef[]>, isValue?: boolean } | undefined {
    const visitKey = `${file}\0${name}`
    if (seen.has(visitKey))
      return undefined
    seen.add(visitKey)
    const own = this.localTypes(file)
    const direct = own.get(name)
    if (direct !== undefined)
      return { file, defs: direct, peerTypes: own }
    const valDef = this.localValueTypes(file).get(name)
    if (valDef !== undefined)
      return { file, defs: [valDef], peerTypes: own, isValue: true }
    const analysis = this.analyses.get(file)
    if (analysis === undefined)
      return undefined
    for (const stmt of analysis.program.body) {
      if (stmt.type === 'ExportNamedDeclaration' && stmt.source != null) {
        for (const spec of stmt.specifiers) {
          if (exportSpecifierName(spec.exported) !== name)
            continue
          const local = exportSpecifierName(spec.local)
          const target = local !== undefined ? this.resolve(file, stmt.source.value) : undefined
          if (target !== undefined && isTsFile(target) && !isInNodeModules(target)) {
            const found = this.resolveTypeExport(target, local!, seen)
            if (found !== undefined)
              return found
          }
        }
      }
      else if (stmt.type === 'ExportNamedDeclaration' && stmt.source == null) {
        for (const spec of stmt.specifiers) {
          if (exportSpecifierName(spec.exported) !== name)
            continue
          const local = exportSpecifierName(spec.local)
          if (local === undefined)
            continue
          for (const imp of analysis.program.body) {
            if (imp.type !== 'ImportDeclaration')
              continue
            const match = imp.specifiers.find(s => s.type === 'ImportSpecifier' && s.local.name === local)
            if (match?.type !== 'ImportSpecifier')
              continue
            const imported = exportSpecifierName(match.imported)
            const target = imported !== undefined ? this.resolve(file, imp.source.value) : undefined
            if (target !== undefined && isTsFile(target) && !isInNodeModules(target)) {
              const found = this.resolveTypeExport(target, imported!, seen)
              if (found !== undefined)
                return found
            }
          }
        }
      }
      else if (stmt.type === 'ExportAllDeclaration') {
        const target = this.resolve(file, stmt.source.value)
        if (target !== undefined && isTsFile(target) && !isInNodeModules(target)) {
          const found = this.resolveTypeExport(target, name, seen)
          if (found !== undefined)
            return found
        }
      }
    }
    return undefined
  }

  /** Imported `interface` / `type` declarations for `file`, shared identically by SSR and DOM compilation. */
  externalTypesFor(file: string): ResolvedExternalTypes {
    const cached = this.externalTypesCache.get(file)
    if (cached !== undefined)
      return cached
    const analysis = this.analyses.get(file)
    if (analysis === undefined || isInNodeModules(file)) {
      this.externalTypesCache.set(file, EMPTY_EXTERNAL_TYPES)
      return EMPTY_EXTERNAL_TYPES
    }
    const types = new Map<string, LocalTypeDef[]>()
    const peerPools: Map<string, LocalTypeDef[]>[] = []
    const depFiles = new Set<string>()
    for (const stmt of analysis.program.body) {
      if (stmt.type !== 'ImportDeclaration')
        continue
      const target = this.resolve(file, stmt.source.value)
      if (target === undefined || !isTsFile(target) || isInNodeModules(target))
        continue
      for (const spec of stmt.specifiers) {
        if (spec.type !== 'ImportSpecifier')
          continue
        const imported = exportSpecifierName(spec.imported)
        if (imported === undefined)
          continue
        const resolved = this.resolveTypeExport(target, imported, new Set())
        if (resolved === undefined)
          continue
        types.set(resolved.isValue ? `val:${spec.local.name}` : spec.local.name, resolved.defs)
        peerPools.push(resolved.peerTypes)
        depFiles.add(resolved.file)
      }
    }
    if (types.size === 0) {
      this.externalTypesCache.set(file, EMPTY_EXTERNAL_TYPES)
      return EMPTY_EXTERNAL_TYPES
    }
    for (const pool of peerPools) {
      for (const [k, v] of pool) {
        if (!types.has(k))
          types.set(k, v)
      }
    }
    let key = ''
    for (const dep of [...depFiles].sort()) {
      const st = this.stamp(dep)
      key += st !== undefined ? `|t:${dep}@${st.mtimeMs}:${st.size}` : `|t:${dep}`
    }
    const result: ResolvedExternalTypes = { types, key }
    this.externalTypesCache.set(file, result)
    return result
  }
}
