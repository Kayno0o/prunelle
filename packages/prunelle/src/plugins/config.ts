// Config helpers: `defineConfig`, `definePlugin`, the known `prunelle.config.ts` keys, and the merge of its runtime keys with caller overrides.

import type { PrunelleConfig, PrunellePlugin, ServerRuntimeConfig } from './types'
import { redirectProblems } from './redirects'
import { keepSiteConfigPlugin } from './site-config'

export function defineConfig(config: PrunelleConfig): PrunelleConfig {
  return config
}

// Typed as records so that a key added to the config types without being listed here fails the typecheck.
const RUNTIME_KEYS: Record<keyof ServerRuntimeConfig, true> = { site: true, lang: true, assetPrefix: true, security: true, trustedOrigins: true, cors: true, trustProxy: true, maxRequestBodySize: true, publicEnv: true, navigation: true, streamTimeout: true, consent: true, compress: true, routeCache: true, store: true, healthCheck: true, onError: true, log: true, http2: true, http3: true, tls: true, plugins: true }
const BUILD_KEYS: Record<Exclude<keyof PrunelleConfig, keyof ServerRuntimeConfig>, true> = { port: true, routesDir: true, outDir: true, publicDir: true, compliance: true, autoPrerender: true, budget: true, redirects: true, favicon: true, fonts: true }
const PUBLIC_ENV_NAME = /^PUBLIC_\w+$/
const BUILD_KEY_SET = new Set<string>(Object.keys(BUILD_KEYS))
const RUNTIME_CONFIG_KEYS = Object.keys(RUNTIME_KEYS) as (keyof ServerRuntimeConfig)[]
const CONFIG_KEYS = [...RUNTIME_CONFIG_KEYS, ...Object.keys(BUILD_KEYS)]

/** Forwards every runtime key from `prunelle.config.ts`, stripping build/CLI-only keys (`BUILD_KEYS`). */
export function pickRuntimeConfig(config: PrunelleConfig | undefined): ServerRuntimeConfig {
  if (config === undefined)
    return {}
  const entries: [string, unknown][] = []
  for (const [key, value] of Object.entries(config)) {
    if (!BUILD_KEY_SET.has(key))
      entries.push([key, value])
  }
  return Object.fromEntries(entries) as ServerRuntimeConfig
}

// Edit distance, two neighbours swapped counting as one edit.
function editDistance(a: string, b: string): number {
  let before: number[] = []
  let previous: number[] = []
  for (let j = 0; j <= b.length; j++)
    previous.push(j)
  for (let i = 0; i < a.length; i++) {
    const current = [i + 1]
    for (let j = 0; j < b.length; j++) {
      let cost = Math.min(previous[j + 1]! + 1, current[j]! + 1, previous[j]! + (a[i] === b[j] ? 0 : 1))
      if (i > 0 && j > 0 && a[i] === b[j - 1] && a[i - 1] === b[j])
        cost = Math.min(cost, before[j - 1]! + 1)
      current.push(cost)
    }
    before = previous
    previous = current
  }
  return previous[b.length]!
}

/** The name of `names` within two edits of `name` (one when either name is under four letters), the nearest first: the one a typo meant. */
export function closestName(name: string, names: readonly string[]): string | undefined {
  let best: string | undefined
  let bestDistance = 3
  for (const known of names) {
    const maxDistance = Math.min(name.length, known.length) < 4 ? 1 : 2
    const far = editDistance(name, known)
    if (far <= maxDistance && far < bestDistance) {
      best = known
      bestDistance = far
    }
  }
  return best
}

/** Throws on a key `prunelle.config.ts` sets that prunelle does not read, naming the key it most likely meant. */
export function assertKnownConfigKeys(config: object): void {
  const problems: string[] = []
  for (const key of Object.keys(config)) {
    if (CONFIG_KEYS.includes(key))
      continue
    const near = closestName(key, CONFIG_KEYS)
    problems.push(near === undefined ? `"${key}" is not a prunelle.config.ts key: remove it (the keys are ${CONFIG_KEYS.join(', ')})` : `"${key}" is not a prunelle.config.ts key: did you mean "${near}"?`)
  }
  const publicEnv: unknown = (config as { publicEnv?: unknown }).publicEnv
  if (publicEnv !== undefined && !(Array.isArray(publicEnv) && publicEnv.every(name => typeof name === 'string' && PUBLIC_ENV_NAME.test(name))))
    problems.push(`publicEnv in prunelle.config.ts lists ${Array.isArray(publicEnv) ? JSON.stringify(publicEnv.find(name => typeof name !== 'string' || !PUBLIC_ENV_NAME.test(name))) : String(publicEnv)}, which is not a PUBLIC_ variable name: give an array of names starting with PUBLIC_, so a reader of the code sees the value reaches the browser`)
  const redirects = (config as PrunelleConfig).redirects
  if (typeof redirects === 'object' && redirects !== null)
    problems.push(...redirectProblems(redirects).map(problem => `${problem} (prunelle.config.ts)`))
  if (problems.length > 0)
    throw new Error(`prunelle: ${problems.join('\nprunelle: ')}`)
}

/** Merges runtime options from `prunelle.config.ts` with explicit caller overrides (ignoring `undefined` override fields). */
export function resolveServerConfig(
  fileConfig: PrunelleConfig | undefined,
  overrides?: Partial<ServerRuntimeConfig> | undefined,
): ServerRuntimeConfig {
  const merged: Record<string, unknown> = { ...pickRuntimeConfig(fileConfig) }
  if (overrides !== undefined) {
    for (const key of RUNTIME_CONFIG_KEYS) {
      const value = overrides[key]
      if (value !== undefined)
        merged[key] = value
    }
    if (overrides.plugins !== undefined)
      merged.plugins = keepSiteConfigPlugin(overrides.plugins, fileConfig?.plugins)
  }
  return merged as ServerRuntimeConfig
}

export function definePlugin(plugin: PrunellePlugin): PrunellePlugin {
  return plugin
}
