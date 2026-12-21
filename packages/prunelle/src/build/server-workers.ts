// Worker files of the server: `new Worker(new URL('./x.worker.ts', import.meta.url))` in server code names a file the bundle does not reach, so it is built as an entrypoint of its own and the URL is pointed at it.

import type { Node, Program, Statement } from 'oxc-parser'
import type { ModuleGraph } from './graph'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseTsx } from '../compiler/analyze'
import { walk } from '../compiler/ast'
import { formatLoc, unwrapTsExpr } from '../compiler/shared'
import { isInNodeModules, relPosix } from './files'

const JS_TO_TS: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.jsx': ['.tsx'] }
const BROWSER_GUARD_GLOBALS = new Set(['window', 'document'])
const DEFINED_TYPEOF_VALUES = new Set(['object', 'function'])

export interface WorkerSite {
  /** Byte range of the URL string literal inside `new Worker(new URL(<literal>, import.meta.url))`. */
  start: number
  end: number
  literal: string
  target: string
}

export interface ModuleWorkers {
  sites: WorkerSite[]
  /** Original source text whose byte offsets match `sites`. */
  source: string
}

/** The workers each server module starts: module path to its detected URL literal spans and original source. */
export type ServerWorkers = Map<string, ModuleWorkers>

export interface FoundWorkers {
  workers: ServerWorkers
  /** One line per `new Worker(` the build cannot embed, naming the file and the fix. */
  warnings: string[]
}

function isImportMetaUrl(node: Node | undefined): boolean {
  if (node === undefined)
    return false
  const inner = unwrapTsExpr(node)
  return inner.type === 'MemberExpression' && inner.object.type === 'MetaProperty' && inner.property.type === 'Identifier' && inner.property.name === 'url'
}

/** The URL literal node of `new URL('./x', import.meta.url)`, or undefined for any other argument. */
function workerLiteralNode(arg: Node | undefined): { start: number, end: number, value: string } | undefined {
  if (arg === undefined || arg.type === 'SpreadElement')
    return undefined
  const inner = unwrapTsExpr(arg)
  if (inner.type !== 'NewExpression' || inner.callee.type !== 'Identifier' || inner.callee.name !== 'URL')
    return undefined
  const [pathArg, base] = inner.arguments
  if (pathArg === undefined || pathArg.type === 'SpreadElement' || base === undefined || base.type === 'SpreadElement')
    return undefined
  const lit = unwrapTsExpr(pathArg)
  return lit.type === 'Literal' && typeof lit.value === 'string' && isImportMetaUrl(base)
    ? { start: lit.start, end: lit.end, value: lit.value }
    : undefined
}

/** The file a literal names, where a `.js` path may stand for the `.ts` file beside it, as in TypeScript imports. */
function resolveWorkerFile(from: string, literal: string): string | undefined {
  const target = resolve(dirname(from), literal)
  if (existsSync(target))
    return target
  const dot = target.lastIndexOf('.')
  for (const ext of JS_TO_TS[target.slice(dot)] ?? []) {
    const candidate = target.slice(0, dot) + ext
    if (existsSync(candidate))
      return candidate
  }
  return undefined
}

function isTypeofBrowserGlobal(node: Node): boolean {
  const inner = unwrapTsExpr(node)
  return inner.type === 'UnaryExpression' && inner.operator === 'typeof' && inner.argument.type === 'Identifier' && BROWSER_GUARD_GLOBALS.has(inner.argument.name)
}

function stringLiteral(node: Node): string | undefined {
  const inner = unwrapTsExpr(node)
  return inner.type === 'Literal' && typeof inner.value === 'string' ? inner.value : undefined
}

function extractBrowserGuard(node: Node): { positive: boolean, negative: boolean } {
  const inner = unwrapTsExpr(node)
  if (inner.type === 'UnaryExpression' && inner.operator === '!') {
    const sub = extractBrowserGuard(inner.argument)
    return { positive: sub.negative, negative: sub.positive }
  }
  if (inner.type === 'LogicalExpression') {
    const left = extractBrowserGuard(inner.left)
    const right = extractBrowserGuard(inner.right)
    if (inner.operator === '&&')
      return { positive: left.positive || right.positive, negative: false }
    if (inner.operator === '||')
      return { positive: false, negative: left.negative || right.negative }
    return { positive: false, negative: false }
  }
  if (inner.type === 'BinaryExpression' && (inner.operator === '===' || inner.operator === '==' || inner.operator === '!==' || inner.operator === '!=')) {
    const leftIsGuard = isTypeofBrowserGlobal(inner.left)
    const rightIsGuard = isTypeofBrowserGlobal(inner.right)
    const lit = leftIsGuard ? stringLiteral(inner.right) : rightIsGuard ? stringLiteral(inner.left) : undefined
    if (lit !== undefined) {
      const isNeg = inner.operator === '!==' || inner.operator === '!='
      if (lit === 'undefined')
        return { positive: isNeg, negative: !isNeg }
      if (DEFINED_TYPEOF_VALUES.has(lit))
        return { positive: !isNeg, negative: isNeg }
    }
  }
  return { positive: false, negative: false }
}

function definitelyExits(stmt: Statement): boolean {
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement')
    return true
  if (stmt.type === 'BlockStatement')
    return stmt.body.length > 0 && definitelyExits(stmt.body[stmt.body.length - 1]!)
  if (stmt.type === 'IfStatement')
    return stmt.alternate !== null && definitelyExits(stmt.consequent) && definitelyExits(stmt.alternate)
  return false
}

// Byte ranges that only execute in a browser (`if (typeof window !== 'undefined')`, `if (typeof document === 'undefined') return; ...`).
function collectBrowserGuardSpans(program: Program): Array<[number, number]> {
  const spans: Array<[number, number]> = []
  const add = (node: Node | null | undefined): void => {
    if (node !== null && node !== undefined)
      spans.push([node.start, node.end])
  }
  walk(program, (node) => {
    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      const guard = extractBrowserGuard(node.test)
      if (guard.positive)
        add(node.consequent)
      if (guard.negative)
        add(node.alternate)
    }
    else if (node.type === 'LogicalExpression') {
      const guard = extractBrowserGuard(node.left)
      if (node.operator === '&&' && guard.positive)
        add(node.right)
      else if (node.operator === '||' && guard.negative)
        add(node.right)
    }
    else if (node.type === 'BlockStatement' || node.type === 'Program') {
      const lastEnd = node.body[node.body.length - 1]?.end
      if (lastEnd === undefined)
        return
      for (let i = 0; i < node.body.length - 1; i++) {
        const stmt = node.body[i]!
        if (stmt.type === 'IfStatement' && definitelyExits(stmt.consequent) && extractBrowserGuard(stmt.test).negative)
          spans.push([node.body[i + 1]!.start, lastEnd])
      }
    }
  })
  return spans
}

function inAnySpan(offset: number, spans: readonly [number, number][]): boolean {
  return spans.some(([start, end]) => offset >= start && offset < end)
}

const FIX = 'start it as new Worker(new URL(\'./x.worker.ts\', import.meta.url)) with a literal relative path to an existing file, so the build can embed it'

// Server-reachable modules: everything outside `clientFiles`, plus any non-interactive shared module they reach (skipping interactive island subgraphs).
function serverReachableFiles(graph: ModuleGraph, clientFiles: ReadonlySet<string>): Set<string> {
  const reachable = new Set<string>()
  const queue: string[] = []
  for (const file of graph.analyses.keys()) {
    if (!clientFiles.has(file) && !isInNodeModules(file)) {
      reachable.add(file)
      queue.push(file)
    }
  }
  for (let i = 0; i < queue.length; i++) {
    for (const dep of graph.localDeps(queue[i]!)) {
      if (isInNodeModules(dep) || reachable.has(dep))
        continue
      if (graph.analyses.get(dep)?.isInteractive === true)
        continue
      reachable.add(dep)
      queue.push(dep)
    }
  }
  return reachable
}

/** Finds the workers server code of `graph` starts, including shared modules imported by both server entries and islands, while skipping browser-only island spans and browser-guarded workers. */
export function findServerWorkers(graph: ModuleGraph, clientFiles: ReadonlySet<string>): FoundWorkers {
  const workers: ServerWorkers = new Map()
  const warnings: string[] = []
  const scanned = new Set<string>()
  const scan = (file: string, code: string, program: () => Program, browserSpans: readonly [number, number][] = []): void => {
    if (scanned.has(file) || !code.includes('new Worker'))
      return
    scanned.add(file)
    const rel = relPosix(graph.root, file)
    const ast = program()
    const guardSpans = code.includes('typeof') ? collectBrowserGuardSpans(ast) : []
    walk(ast, (node) => {
      if (node.type !== 'NewExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'Worker')
        return
      if (inAnySpan(node.start, browserSpans) || inAnySpan(node.start, guardSpans))
        return
      const lit = workerLiteralNode(node.arguments[0])
      if (lit === undefined || !/^\.{1,2}\//.test(lit.value)) {
        warnings.push(`${formatLoc(rel, code, node.start)}: warning: [build/worker-url] This Worker is not embedded in the build, and a --compile binary cannot start it: ${FIX}.`)
        return
      }
      const target = resolveWorkerFile(file, lit.value)
      if (target === undefined) {
        warnings.push(`${formatLoc(rel, code, node.start)}: warning: [build/worker-url] The Worker file ${lit.value} does not exist, so the build cannot embed it: ${FIX}.`)
        return
      }
      const mod = workers.get(file) ?? { sites: [], source: code }
      mod.sites.push({ start: lit.start, end: lit.end, literal: lit.value, target })
      workers.set(file, mod)
      if (!isInNodeModules(target)) {
        const source = readFileSync(target, 'utf8')
        scan(target, source, () => parseTsx(target, source))
      }
    })
  }
  const serverFiles = serverReachableFiles(graph, clientFiles)
  for (const [file, analysis] of graph.analyses) {
    if (isInNodeModules(file))
      continue
    if (serverFiles.has(file))
      scan(file, graph.source(file), () => analysis.program, analysis.browserSpans)
    else if (analysis.isInteractive)
      scan(file, graph.source(file), () => analysis.program, analysis.browserSpans)
  }
  return { workers, warnings }
}

export function serverWorkerFiles(workers: ServerWorkers): string[] {
  return [...new Set([...workers.values()].flatMap(mod => mod.sites.map(site => site.target)))].sort()
}

/** Where the server build writes a worker, relative to the server folder. */
export function workerOutput(serverRoot: string, workerFile: string): string {
  const rel = relPosix(serverRoot, workerFile).replace(/\.(?:tsx|ts)$/, '.js')
  if (!rel.startsWith('../') && rel !== '..')
    return rel
  const hash = new Bun.CryptoHasher('sha256').update(workerFile).digest('hex').slice(0, 8)
  return `_worker-${hash}-${posix.basename(rel)}`
}

function locateWorkerSites(code: string, filename: string, sites: readonly WorkerSite[]): Array<{ start: number, end: number, target: string }> {
  const byLiteral = new Map<string, string>()
  for (const site of sites)
    byLiteral.set(site.literal, site.target)
  const ast = parseTsx(filename, code)
  const guardSpans = code.includes('typeof') ? collectBrowserGuardSpans(ast) : []
  const located: Array<{ start: number, end: number, target: string }> = []
  walk(ast, (node) => {
    if (node.type !== 'NewExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'Worker')
      return
    if (inAnySpan(node.start, guardSpans))
      return
    const lit = workerLiteralNode(node.arguments[0])
    if (lit === undefined)
      return
    const target = byLiteral.get(lit.value)
    if (target !== undefined)
      located.push({ start: lit.start, end: lit.end, target })
  })
  return located
}

/** The module's source with each detected worker URL literal pointed at the built file, or at the source file in a split build, whose chunks sit elsewhere. */
export function rewriteWorkerUrls(code: string, mod: ModuleWorkers, serverRoot: string, split: boolean, workerFile: string | undefined, filename = 'module.ts'): string {
  const spans = code === mod.source ? mod.sites : locateWorkerSites(code, filename, mod.sites)
  if (spans.length === 0)
    return code
  const ordered = [...spans].sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = 0
  for (const span of ordered) {
    const built = workerOutput(serverRoot, span.target)
    const fromOwnFolder = workerFile === undefined ? built : posix.relative(posix.dirname(workerOutput(serverRoot, workerFile)), built)
    const relBuilt = fromOwnFolder.startsWith('.') ? fromOwnFolder : `./${fromOwnFolder}`
    const url = split ? pathToFileURL(span.target).href : relBuilt
    out += code.slice(cursor, span.start) + JSON.stringify(url)
    cursor = span.end
  }
  return out + code.slice(cursor)
}
