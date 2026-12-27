// Opt-in stateless CSRF tokens backed by Bun 1.5's `Bun.CSRF`, bound to a session ID alongside prunelle's built-in `verifyOrigin`.

import { deriveKey } from './app-secret'

/** Default hidden form field name for stateless CSRF tokens (`<input type="hidden" name="_pru_csrf" value={token} />`). */
export const CSRF_FIELD = '_pru_csrf'
/** Default request header name for stateless CSRF tokens (`x-csrf-token`). */
export const CSRF_HEADER = 'x-csrf-token'

export interface CsrfTokenOptions {
  /** Principal (e.g. `ctx.locals.session?.id` from `@prunellejs/auth`) the token is bound to. A token generated with a `sessionId` verifies only when the same `sessionId` is passed. */
  sessionId?: string | undefined
  /** Explicit signing secret (defaults to the HKDF-derived `'csrf'` key from `PRUNELLE_FORM_SECRET` / `AUTH_SECRET` / `startSecret()`). */
  secret?: string | undefined
  /** Token lifetime in milliseconds for `createCsrfToken` (default 24 hours). */
  expiresIn?: number | undefined
  /** Maximum accepted token age in milliseconds for `verifyCsrfToken` (default 24 hours; `0` disables expiry). */
  maxAge?: number | undefined
  /** Token encoding (`'base64url'` default, `'base64'`, or `'hex'`). */
  encoding?: 'base64' | 'base64url' | 'hex' | undefined
}

function csrfSecret(secret?: string): string {
  return deriveKey('csrf', secret).toString('hex')
}

/** Issues a stateless HMAC CSRF token via `Bun.CSRF.generate()`, optionally bound to `sessionId`. */
export function createCsrfToken(options: CsrfTokenOptions = {}): string {
  return Bun.CSRF.generate(csrfSecret(options.secret), {
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.expiresIn !== undefined ? { expiresIn: options.expiresIn } : {}),
    ...(options.encoding !== undefined ? { encoding: options.encoding } : {}),
  })
}

/** Verifies a stateless CSRF token via `Bun.CSRF.verify()`. Returns `false` for missing, malformed, expired, or wrong-session tokens. */
export function verifyCsrfToken(token: string | null | undefined, options: CsrfTokenOptions = {}): boolean {
  if (typeof token !== 'string' || token.length === 0)
    return false
  return Bun.CSRF.verify(token, {
    secret: csrfSecret(options.secret),
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    ...(options.maxAge !== undefined ? { maxAge: options.maxAge } : {}),
    ...(options.encoding !== undefined ? { encoding: options.encoding } : {}),
  })
}

/** Extracts a CSRF token from the `x-csrf-token` header first, falling back to `_pru_csrf` in `formData` (or cloned form body when `formData` is omitted). */
export async function readCsrfToken(request: Request, formData?: FormData): Promise<string | undefined> {
  const fromHeader = request.headers.get(CSRF_HEADER)
  if (fromHeader !== null && fromHeader.length > 0)
    return fromHeader
  let fields = formData
  if (fields === undefined) {
    const ct = (request.headers.get('content-type') ?? '').toLowerCase()
    if (!ct.includes('application/x-www-form-urlencoded') && !ct.includes('multipart/form-data'))
      return undefined
    try {
      fields = await request.clone().formData()
    }
    catch (err) {
      if (err instanceof Error)
        return undefined
      return undefined
    }
  }
  const fromForm = fields.get(CSRF_FIELD)
  return typeof fromForm === 'string' && fromForm.length > 0 ? fromForm : undefined
}
