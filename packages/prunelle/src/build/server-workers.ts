// Worker files of the server: `new Worker(new URL('./x.worker.ts', import.meta.url))` in server code names a file the bundle does not reach, so it is built as an entrypoint of its own and the URL is pointed at it.

import type { Node, Program } from 'oxc-parser'
import type { ModuleGraph } from './graph'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseTsx } from '../compiler/analyze'
import { walk } from '../compiler/ast'
import { formatLoc } from '../compiler/shared'
import { isInNodeModules, relPosix } from './files'

const WORKER_URL_RE = /(new\s+Worker\(\s*new\s+URL\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\2(\s*,\s*import\.meta\.url\s*\))/g
const JS_TO_TS: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.jsx': ['.tsx'] }

/** The workers each server module starts: module path, then the URL as written, to the worker's source file. */
export type ServerWorkers = Map<string, Map<string, string>>

export interface FoundWorkers {
  workers: ServerWorkers
  /** One line per `new Worker(` the build cannot embed, naming the file and the fix. */
  warnings: string[]
}

function isImportMetaUrl(node: Node | undefined): boolean {
  return node?.type === 'MemberExpression' && node.object.type === 'MetaProperty' && node.property.type === 'Identifier' && node.property.name === 'url'
}

/** The literal of `new URL('./x', import.meta.url)`, or undefined for any other argument. */
function workerLiteral(arg: Node | undefined): string | undefined {
  if (arg?.type !== 'NewExpression' || arg.callee.type !== 'Identifier' || arg.callee.name !== 'URL')
    return undefined
  const [path, base] = arg.arguments
  return path?.type === 'Literal' && typeof path.value === 'string' && isImportMetaUrl(base) ? path.value : undefined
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

const FIX = 'start it as new Worker(new URL(\'./x.worker.ts\', import.meta.url)) with a literal relative path to an existing file, so the build can embed it'

/** Finds the workers the server code of `graph` starts, in the modules outside `clientFiles` (island and other browser code starts workers of its own) and in the worker files themselves. */
export function findServerWorkers(graph: ModuleGraph, clientFiles: ReadonlySet<string>): FoundWorkers {
  const workers: ServerWorkers = new Map()
  const warnings: string[] = []
  const scanned = new Set<string>()
  const scan = (file: string, code: string, program: () => Program): void => {
    if (scanned.has(file) || !code.includes('new Worker'))
      return
    scanned.add(file)
    const rel = relPosix(graph.root, file)
    walk(program(), (node) => {
      if (node.type !== 'NewExpression' || node.callee.type !== 'Identifier' || node.callee.name !== 'Worker')
        return
      const literal = workerLiteral(node.arguments[0])
      if (literal === undefined || !/^\.{1,2}\//.test(literal)) {
        warnings.push(`${formatLoc(rel, code, node.start)}: warning: [build/worker-url] This Worker is not embedded in the build, and a --compile binary cannot start it: ${FIX}.`)
        return
      }
      const target = resolveWorkerFile(file, literal)
      if (target === undefined) {
        warnings.push(`${formatLoc(rel, code, node.start)}: warning: [build/worker-url] The Worker file ${literal} does not exist, so the build cannot embed it: ${FIX}.`)
        return
      }
      const urls = workers.get(file) ?? new Map<string, string>()
      urls.set(literal, target)
      workers.set(file, urls)
      if (!isInNodeModules(target)) {
        const source = readFileSync(target, 'utf8')
        scan(target, source, () => parseTsx(target, source))
      }
    })
  }
  for (const [file, analysis] of graph.analyses) {
    if (!clientFiles.has(file) && !isInNodeModules(file))
      scan(file, graph.source(file), () => analysis.program)
  }
  return { workers, warnings }
}

export function serverWorkerFiles(workers: ServerWorkers): string[] {
  return [...new Set([...workers.values()].flatMap(urls => [...urls.values()]))].sort()
}

/** Where the server build writes a worker, relative to the server folder. */
export function workerOutput(serverRoot: string, workerFile: string): string {
  return relPosix(serverRoot, workerFile).replace(/\.(?:tsx|ts)$/, '.js')
}

/** The module's source with each worker URL pointed at the built file, or at the source file in a split build, whose chunks sit elsewhere. A module in the single server bundle reads it from the server folder, a worker file that starts a worker from its own folder. */
export function rewriteWorkerUrls(code: string, urls: ReadonlyMap<string, string>, serverRoot: string, split: boolean, workerFile: string | undefined): string {
  return code.replace(WORKER_URL_RE, (whole, head: string, quote: string, literal: string, tail: string) => {
    const target = urls.get(literal)
    if (target === undefined)
      return whole
    const built = workerOutput(serverRoot, target)
    const fromOwnFolder = workerFile === undefined ? built : posix.relative(posix.dirname(workerOutput(serverRoot, workerFile)), built)
    const url = split ? pathToFileURL(target).href : `./${fromOwnFolder}`
    return `${head}${quote}${url}${quote}${tail}`
  })
}
