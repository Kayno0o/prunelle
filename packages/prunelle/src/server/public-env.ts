// The `env.js` module islands read declared `publicEnv` variables from: a script that sets one global, written at build for a static export and by the server at start otherwise.

export const globalPublicEnv = 'globalThis.__pruEnv'
/** Under the asset prefix, unhashed: its content is the server's, not the build's. */
export const PUBLIC_ENV_FILE = 'env.js'

/** The module for `declared`, with the values `source` holds now; a variable it does not hold is left out and reads as `undefined`. */
export function publicEnvModule(declared: readonly string[], source: Record<string, string | undefined> = process.env): string {
  const values: Record<string, string> = {}
  for (const name of declared) {
    const value = source[name]
    if (value !== undefined)
      values[name] = value
  }
  return `${globalPublicEnv}=Object.freeze(${JSON.stringify(values)});\n`
}

/** Says once at server start which declared variables are not set, since an island would read `undefined` for them. */
export function warnMissingPublicEnv(declared: readonly string[], source: Record<string, string | undefined> = process.env): void {
  const missing = declared.filter(name => source[name] === undefined)
  if (missing.length > 0)
    console.warn(`prunelle: publicEnv lists ${missing.join(', ')}, which ${missing.length > 1 ? 'are' : 'is'} not set at server start, so an island reads undefined: set ${missing.length > 1 ? 'them' : 'it'} in the server's environment.`)
}
