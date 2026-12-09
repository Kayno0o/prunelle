// Native `prunelle.config.ts` load, for the build, check and dev steps that run beside the bundled app.

import type { AppRuntimeContext } from './context'
import type { PrunelleConfig } from './types'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { assertKnownConfigKeys } from './config'
import { withSiteConfigPlugin } from './site-config'
import { createAppContext, getAppContext, importWithAppContext } from './context'

let configReloadSeq = 0
const PRUNELLE_SRC_DIR = resolve(import.meta.dir, '..')
const freshConfigStorage = new AsyncLocalStorage<boolean>()

/** Runs `fn` with every nested `loadConfig()` bypassing Bun's module cache (used by long-lived processes such as `prunelle mcp`). */
export function runWithFreshConfig<T>(fn: () => T): T {
  return freshConfigStorage.run(true, fn)
}

function evictLocalConfigImports(absRoot: string): void {
  const rootPrefix = absRoot.endsWith(sep) ? absRoot : `${absRoot}${sep}`
  const pruPrefix = PRUNELLE_SRC_DIR.endsWith(sep) ? PRUNELLE_SRC_DIR : `${PRUNELLE_SRC_DIR}${sep}`
  const nmSegment = `${sep}node_modules${sep}`
  for (const cached of Object.keys(require.cache)) {
    if (cached.startsWith(rootPrefix) && !cached.includes(nmSegment) && !cached.startsWith(pruPrefix))
      delete require.cache[cached]
  }
}

// Query follows file content so unchanged configs reuse loaded plugin instances while edits reload immediately; `fresh` forces a new evaluation.
function configSpecifier(configPath: string, fresh: boolean): string {
  if (fresh)
    return `${configPath}?v=fresh-${++configReloadSeq}`
  return `${configPath}?v=${Bun.hash(readFileSync(configPath)).toString(36)}`
}

export async function loadConfig(
  root: string,
  options?: { fresh?: boolean | undefined, dev?: boolean | undefined, nodeEnv?: string | undefined, appContext?: AppRuntimeContext | undefined },
): Promise<PrunelleConfig> {
  const absRoot = resolve(root)
  const configPath = join(absRoot, 'prunelle.config.ts')
  if (!existsSync(configPath))
    return {}
  const active = options?.appContext ?? getAppContext()
  const isDev = options?.dev ?? active?.dev ?? (process.env.PRUNELLE_DEV === '1' ? (await import('../server/env')).devFromEnv() : false)
  const resolvedNodeEnv = options?.nodeEnv ?? active?.nodeEnv
  const isFresh = options?.fresh ?? (freshConfigStorage.getStore() === true)
  if (isFresh)
    evictLocalConfigImports(absRoot)
  const spec = configSpecifier(configPath, isFresh)
  const ctx = active !== undefined && active.root === absRoot
    ? active
    : createAppContext({
        root: absRoot,
        outDir: join(absRoot, 'dist'),
        publicDir: join(absRoot, 'dist', 'public'),
        assetPrefix: '/_pru',
        dev: isDev,
        nodeEnv: resolvedNodeEnv,
      })
  let mod: { default?: PrunelleConfig }
  try {
    mod = await importWithAppContext(ctx, () => import(spec)) as { default?: PrunelleConfig }
  }
  catch (error) {
    // Several syntax errors arrive together; the first one names the line to fix.
    const first: unknown = (error as AggregateError).errors?.[0] ?? error
    throw new Error(`prunelle: ${configErrorLocation(first, configPath, absRoot)}: ${first instanceof Error ? first.message : String(first)}`, { cause: error })
  }
  const config = mod.default ?? {}
  assertKnownConfigKeys(config)
  return withSiteConfigPlugin(config)
}

const STACK_LOCATION_RE = /:(\d+):(\d+)\)?$/

// Where a config failed: the syntax error's position, else the config's own frame in the stack, which names the line calling a throwing plugin factory.
function configErrorLocation(error: unknown, configPath: string, root: string): string {
  const position = (error as { position?: { file?: string, line: number, column: number } }).position
  if (position?.file !== undefined)
    return `${relative(root, position.file)}:${position.line}:${position.column}`
  for (const frame of String((error as Error).stack ?? '').split('\n')) {
    const match = frame.includes(configPath) ? STACK_LOCATION_RE.exec(frame) : null
    if (match !== null)
      return `prunelle.config.ts:${match[1]}:${match[2]}`
  }
  return 'prunelle.config.ts'
}
