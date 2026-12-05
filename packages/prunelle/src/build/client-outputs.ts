// What the client build's metafile and chunks are read for: env keys left un-inlined, and the files each entry emitted.

import type { BundleEnv, ClientBuild } from './bundle'
import { existsSync } from 'node:fs'
import { readsPrivateEnv } from '../compiler/server-only'
import { isInNodeModules, isTsFile, relPosix } from './files'

const LEADING_DOT_SLASH_RE = /^\.\//

// A process.env or Bun.env left in a chunk is a key the build did not inline: name the app module that put it there.
export async function scanEnvLeaks(
  outputs: readonly Bun.BuildArtifact[],
  metafile: ClientBuild['metafile'],
  env: BundleEnv,
  resolveMetaPath: (p: string) => string,
  inlinedEnvKey: (key: string) => boolean,
  clientLeaks: Set<string>,
): Promise<void> {
  const { root, clientDir, graph } = env
  const jsOutputs = outputs.filter(output => output.path.endsWith('.js'))
  await Promise.all(jsOutputs.map(async (output) => {
    const js = await output.text()
    if (!js.includes('process.env') && !js.includes('Bun.env'))
      return
    const relFile = relPosix(clientDir, output.path)
    const info = metafile?.outputs[relFile] ?? metafile?.outputs[`./${relFile}`]
    for (const [inKey, input] of Object.entries(info?.inputs ?? {})) {
      if (input.bytesInOutput <= 0)
        continue
      const abs = resolveMetaPath(inKey)
      let program = graph.analyses.get(abs)?.program
      if (program === undefined && existsSync(abs) && isTsFile(abs) && !isInNodeModules(abs))
        program = graph.load(abs).program
      if (program !== undefined && readsPrivateEnv(program, inlinedEnvKey))
        clientLeaks.add(`${relPosix(root, abs)} reads process.env or Bun.env (only a process.env.PUBLIC_* set at build time is inlined)`)
    }
  }))
}

// Each emitted file of the metafile into the result: the runtime and region scripts, the island chunks and the stylesheets.
export function recordMetafileOutputs(
  result: ClientBuild,
  metafile: ClientBuild['metafile'],
  env: BundleEnv,
  islandEntryToKey: ReadonlyMap<string, string>,
  runtimeEntryPath: string | undefined,
  regionEntryPath: string | undefined,
  resolveMetaPath: (p: string) => string,
): void {
  const { assetPrefix } = env
  for (const [outKey, info] of Object.entries(metafile?.outputs ?? {})) {
    const relOut = outKey.replace(LEADING_DOT_SLASH_RE, '')
    const url = `${assetPrefix}/${relOut}`
    const entry = info.entryPoint === undefined ? undefined : resolveMetaPath(info.entryPoint)
    if (entry !== undefined && entry === runtimeEntryPath && relOut.endsWith('.js'))
      result.runtimeScript = url
    if (entry !== undefined && entry === regionEntryPath && relOut.endsWith('.js'))
      result.regionScript = url
    const entryKey = entry === undefined ? undefined : islandEntryToKey.get(entry)
    if (entryKey !== undefined && relOut.endsWith('.js'))
      result.islandChunks.set(entryKey, url)
    if (relOut.endsWith('.css')) {
      if (entry?.endsWith('.css'))
        result.srcCssToUrl.set(entry, url)
      for (const inKey of Object.keys(info.inputs ?? {})) {
        if (inKey.endsWith('.css'))
          result.srcCssToUrl.set(resolveMetaPath(inKey), url)
      }
    }
    const cssBundle = (info as { cssBundle?: string }).cssBundle
    if (cssBundle !== undefined && entryKey !== undefined)
      result.islandCssUrl.set(entryKey, `${assetPrefix}/${cssBundle.replace(LEADING_DOT_SLASH_RE, '')}`)
  }
}
