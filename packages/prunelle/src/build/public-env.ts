// `PUBLIC_*` values in the client bundle: inlined at build, or for a variable `publicEnv` declares, read from `<assetPrefix>/env.js`, which the server writes at start.

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { globalPublicEnv, PUBLIC_ENV_FILE, publicEnvModule } from '../server/public-env'

export { PUBLIC_ENV_FILE, publicEnvModule }

/** The `process.env.PUBLIC_*` reads Bun.build replaces: a declared name reads the global `env.js` sets, every other one the value the build saw. */
export function publicEnvDefines(declared: readonly string[] = []): Record<string, string> {
  const defines: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('PUBLIC_') && value !== undefined)
      defines[`process.env.${key}`] = JSON.stringify(value)
  }
  for (const name of declared)
    defines[`process.env.${name}`] = `${globalPublicEnv}.${name}`
  return defines
}

/** Whether any of `sources` reads a declared variable, so only an app that uses one loads `env.js`. */
export function readsDeclaredEnv(declared: readonly string[] | undefined, sources: Iterable<string>): boolean {
  if (declared === undefined || declared.length === 0)
    return false
  const reads = declared.map(name => `process.env.${name}`)
  for (const src of sources) {
    if (reads.some(read => src.includes(read)))
      return true
  }
  return false
}

/** Writes `env.js` with the values the build sees, for a static export to serve and a server to replace, and returns its name relative to the client dir. */
export function writePublicEnvFile(env: { clientDir: string, publicEnv?: readonly string[] | undefined, isStatic?: boolean | undefined }): string {
  const declared = env.publicEnv ?? []
  writeFileSync(join(env.clientDir, PUBLIC_ENV_FILE), publicEnvModule(declared))
  if (env.isStatic === true)
    console.warn(`prunelle: --static has no server start to read ${declared.join(', ')} at, so the export keeps the value they had at build time: set them before prunelle build --static, or serve the app with prunelle start to read them when it starts.`)
  return PUBLIC_ENV_FILE
}
