// Worker files of the server: `new Worker(new URL('./x.worker.ts', import.meta.url))` in server code names a file the bundle does not reach, so it is built as an entrypoint of its own and the URL is pointed at it.

import type { ModuleGraph } from './graph'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isInNodeModules, relPosix } from './files'

const WORKER_URL_RE = /(new\s+Worker\(\s*new\s+URL\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\2(\s*,\s*import\.meta\.url\s*\))/g

/** The workers each server module starts: module path, then the URL as written, to the worker's source file. */
export type ServerWorkers = Map<string, Map<string, string>>

export function findServerWorkers(graph: ModuleGraph): ServerWorkers {
  const found: ServerWorkers = new Map()
  for (const file of graph.analyses.keys()) {
    if (isInNodeModules(file))
      continue
    const source = graph.source(file)
    if (!source.includes('new Worker'))
      continue
    for (const match of source.matchAll(WORKER_URL_RE)) {
      const target = resolve(dirname(file), match[3]!)
      if (!existsSync(target))
        continue
      const urls = found.get(file) ?? new Map<string, string>()
      urls.set(match[3]!, target)
      found.set(file, urls)
    }
  }
  return found
}

export function serverWorkerFiles(workers: ServerWorkers): string[] {
  return [...new Set([...workers.values()].flatMap(urls => [...urls.values()]))].sort()
}

/** Where the server build writes a worker, relative to the server folder. */
export function workerOutput(serverRoot: string, workerFile: string): string {
  return relPosix(serverRoot, workerFile).replace(/\.(?:tsx|ts)$/, '.js')
}

/** The module's source with each worker URL pointed at the built file beside the single server bundle, or at the source file in a split (dev) build, whose chunks sit elsewhere. */
export function rewriteWorkerUrls(code: string, urls: ReadonlyMap<string, string>, serverRoot: string, split: boolean): string {
  return code.replace(WORKER_URL_RE, (whole, head: string, quote: string, literal: string, tail: string) => {
    const target = urls.get(literal)
    if (target === undefined)
      return whole
    const url = split ? pathToFileURL(target).href : `./${workerOutput(serverRoot, target)}`
    return `${head}${quote}${url}${quote}${tail}`
  })
}
