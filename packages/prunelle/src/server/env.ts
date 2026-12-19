// Typed environment variable loader using any Standard Schema validator.

import type { InferOutput, StandardSchemaV1 } from './standard-schema'
import { getAppContext } from '../plugins/context'
import { formatIssuePath, validateSchemaSync } from './standard-schema'

const NODE_ENV_KEY = 'NODE_ENV'

/** Reads NODE_ENV at runtime (preferring the active AppRuntimeContext when set): the dynamic key keeps Bun.build from constant-folding it in compiled binaries. */
export function nodeEnv(): string | undefined {
  return getAppContext()?.nodeEnv ?? process.env[NODE_ENV_KEY]
}

const DEV_KEY = 'PRUNELLE_DEV'
// A compiled binary runs its entry from Bun's embedded filesystem.
const BINARY_MAIN_RE = /^\/\$bunfs\//

/** Whether `PRUNELLE_DEV=1` asks for dev mode where the caller did not say; it throws under NODE_ENV=production and inside a compiled binary, where the dev-only routes would reach visitors. */
export function devFromEnv(): boolean {
  if (process.env[DEV_KEY] !== '1')
    return false
  const where = (Bun.isStandaloneExecutable || BINARY_MAIN_RE.test(Bun.main)) ? 'inside a compiled binary' : nodeEnv() === 'production' ? 'with NODE_ENV=production' : undefined
  if (where !== undefined)
    throw new Error(`prunelle: PRUNELLE_DEV=1 is set ${where}, where dev mode would open the mail outbox and the other dev-only routes to visitors: unset PRUNELLE_DEV, or use prunelle dev.`)
  return true
}

export function defineEnv<S extends StandardSchemaV1>(
  schema: S,
  source: Record<string, string | undefined> = process.env,
): Readonly<InferOutput<S>> {
  const result = validateSchemaSync(
    schema,
    source,
    'prunelle: defineEnv() requires a synchronous Standard Schema validator',
  )
  if (!result.ok) {
    const details = result.issues
      .map(issue => `  - ${formatIssuePath(issue) || '(root)'}: ${issue.message}`)
      .join('\n')
    throw new Error(`prunelle: invalid environment variables:\n${details}`)
  }

  return typeof result.value === 'object' && result.value !== null
    ? Object.freeze({ ...result.value })
    : result.value
}
