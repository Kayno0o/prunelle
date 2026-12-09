// The app's signing and encryption secrets: the current one first, then the ones retired by a rotation that still have to open what they made.

import { deriveKey, nodeEnv, startSecret } from 'prunelle/server'

const MIN_PROD_SECRET_BYTES = 32

function listed(value: string | undefined): string[] {
  return (value ?? '').split(',').map(entry => entry.trim()).filter(entry => entry.length > 0)
}

/** `secret` (one or a list, current first), else `AUTH_SECRET`, then `AUTH_SECRET_PREVIOUS` (comma separated); `undefined` when none is set. */
export function configuredSecrets(option: string | readonly string[] | undefined): string[] | undefined {
  const own = typeof option === 'string' ? [option] : [...option ?? []]
  const envSecret = process.env.AUTH_SECRET
  const current = own.length > 0 ? own : envSecret !== undefined && envSecret.trim().length > 0 ? [envSecret] : []
  if (current.length === 0)
    return undefined
  return [...new Set([...current, ...listed(process.env.AUTH_SECRET_PREVIOUS)])]
}

// What production refuses in a secret; anywhere else a missing one is a key made at start.
export function secretProblem(configured: readonly string[] | undefined): string | undefined {
  if (configured === undefined)
    return `no \`secret\`, so TOTP seeds are encrypted, and the two-factor, passkey and OAuth cookies signed, with a key made at each start, and after a restart no one with two-factor sign-in can sign in: set \`AUTH_SECRET\` to ${MIN_PROD_SECRET_BYTES} random bytes or more (\`openssl rand -base64 32\`), or pass \`secret\` to \`createAuth()\`.`
  for (const secret of configured) {
    const bytes = Buffer.byteLength(secret, 'utf8')
    if (bytes < MIN_PROD_SECRET_BYTES)
      return `\`secret\` is ${bytes} bytes, too short to resist guessing: give it ${MIN_PROD_SECRET_BYTES} random bytes or more (\`openssl rand -base64 32\`).`
  }
  return undefined
}

// The secrets, resolved at first use rather than when prunelle.config.ts imports the app's auth: a build signs nothing, and a production start refuses a missing one through `requires`.
export function lazySecrets(option: string | readonly string[] | undefined): () => readonly string[] {
  if (typeof option === 'string' ? option.trim().length === 0 : option?.some(secret => secret.trim().length === 0))
    throw new Error('prunelle: @prunellejs/auth `secret` is empty: give it 32 random bytes or more, or leave it out and set `AUTH_SECRET`.')
  let resolved: readonly string[] | undefined
  return () => {
    if (resolved !== undefined)
      return resolved
    const configured = configuredSecrets(option)
    const problem = nodeEnv() === 'production' ? secretProblem(configured) : undefined
    if (problem !== undefined)
      throw new Error(`prunelle: @prunellejs/auth: ${problem}`)
    // startSecret() outlives a config reload in `prunelle dev` and is shared by the workers of one start, so a seed or cookie made before still checks.
    resolved = configured ?? [deriveKey('auth-secret', startSecret()).toString('hex')]
    return resolved
  }
}
