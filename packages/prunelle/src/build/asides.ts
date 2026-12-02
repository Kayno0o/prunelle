// Modules an island imports only when a page needs them, each built on its own so the importing chunk names it through a define: a literal `import('./x')` would make Bun add its preload helper, 400 B, to every chunk that has one.

import type { BundleEnv } from './bundle'
import { join } from 'node:path'
import { relPosix, runBunBuild } from './files'
import { PRUNELLE_SRC_ROOT } from './resolve'

const ASIDE_MODULES = {
  /** The prop revivers, for an island whose props hold a Date, Map, Set or another tagged value. */
  PRUNELLE_REVIVE: 'dom/revive.ts',
  /** `useAction`'s field error marks, for a submit that failed with field errors. */
  PRUNELLE_FIELD_MARKS: 'dom/field-marks.ts',
  /** `useAction`'s XHR sender, for a submit holding a `File`, which reports upload progress. */
  PRUNELLE_UPLOAD: 'dom/upload.ts',
}

export interface Asides {
  reviveScript: string | undefined
  /** Relative to the client dir. */
  files: string[]
  external: string[]
  define: Record<string, string>
}

async function buildAside(env: BundleEnv, path: string): Promise<{ url: string, file: string }> {
  const built = await runBunBuild('client', env.root, () => {}, {
    entrypoints: [join(PRUNELLE_SRC_ROOT, path)],
    outdir: env.clientDir,
    target: 'browser',
    format: 'esm',
    minify: env.minify,
    naming: '[name]-[hash].[ext]',
  })
  const file = relPosix(env.clientDir, built.outputs[0]!.path)
  return { url: `${env.assetPrefix}/${file}`, file }
}

/** Builds them when the app has islands, with what the client build needs to leave them out of its chunks and name them. */
export async function buildAsides(env: BundleEnv, hasIslands: boolean): Promise<Asides> {
  const asides: Asides = { reviveScript: undefined, files: [], external: [], define: {} }
  if (!hasIslands)
    return asides
  const built = await Promise.all(Object.entries(ASIDE_MODULES).map(async ([name, path]) => ({ name, ...await buildAside(env, path) })))
  for (const { name, url, file } of built) {
    asides.files.push(file)
    asides.external.push(url)
    asides.define[name] = JSON.stringify(url)
  }
  asides.reviveScript = built.find(b => b.name === 'PRUNELLE_REVIVE')?.url
  return asides
}
