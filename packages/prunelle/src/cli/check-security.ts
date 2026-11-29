// `prunelle check` warnings about what weakens an app's defences: dotfiles under public/, and the security opt-outs in its config.

import type { SecurityHeadersOptions } from '../server/security'
import { relative } from 'node:path'
import { isHiddenPublicPath, walkAllFiles } from '../build/files'
import { formatDiagnostic } from '../compiler/shared'
import { resolveCspPolicy } from '../server/security'

/** One warning per dotfile in `public/` (other than `.well-known`): the build leaves it out, so it is either dead weight or a secret about to be committed. */
export function publicDotfileWarnings(publicDir: string, root: string): string[] {
  return walkAllFiles(publicDir)
    .map(abs => ({ abs, rel: relative(publicDir, abs) }))
    .filter(file => isHiddenPublicPath(file.rel))
    .sort((a, b) => a.rel.localeCompare(b.rel))
    .map(file => formatDiagnostic(`${relative(root, file.abs)}:1:1`, `[security/public-dotfile] "${file.rel}" is in public/ but the build does not copy dotfiles, so it is never served: delete it, or move it out of public/ (only .well-known/ is kept).`, 'warning'))
}

// `.redirect("https://…"` or `.redirect("//…"`: a literal address on another site, up to the closing parenthesis of the call.
const EXTERNAL_REDIRECT_RE = /\.redirect\(\s*(['"`])(?:https?:)?\/\/[^)]*\)/g

/** One warning per `ctx.redirect("https://other.site/…")` that lacks `{ external: true }`: since 0.x it throws at runtime. */
export function externalRedirectWarnings(files: readonly string[], read: (file: string) => string, locate: (file: string, offset: number) => string): string[] {
  const warnings: string[] = []
  for (const file of files) {
    const code = read(file)
    for (const match of code.matchAll(EXTERNAL_REDIRECT_RE)) {
      if (!match[0].includes('external'))
        warnings.push(formatDiagnostic(locate(file, match.index), '[security/external-redirect] ctx.redirect() to another site throws unless the app passes { external: true } as its third argument: add `{ external: true }` if the address is the app\'s own, and never pass one read from the request.', 'warning'))
    }
  }
  return warnings
}

// Fetch directives whose `'unsafe-inline'` lets an injected script or stylesheet run; `style-src-attr` is left out, as the default policy allows `style=""` attributes.
const INLINE_CODE_DIRECTIVES = new Set(['default-src', 'script-src', 'script-src-elem', 'style-src', 'style-src-elem'])

/** One warning for each way `security` in `prunelle.config.ts` turns a default defence off: all headers, the CSP, or `'unsafe-inline'` in it. */
export function securityConfigWarnings(security: SecurityHeadersOptions | false | undefined): string[] {
  const at = 'prunelle.config.ts:1:1'
  if (security === false)
    return [formatDiagnostic(at, '[security/headers-off] security: false sends no CSP, HSTS, nosniff, frame, referrer, permissions, opener or resource policy header: drop it, and relax only the one header an integration needs (`security: { frameOptions: false }`).', 'warning')]
  if (security?.csp === false)
    return [formatDiagnostic(at, '[security/csp-off] security.csp is false, so no page carries a Content-Security-Policy: drop it, or extend the default with `security: { csp: { \'img-src\': [\'https://cdn.example\'] } }`.', 'warning')]
  const csp = resolveCspPolicy(security)
  const loose = (csp ?? '').split(';')
    .map(part => part.trim().split(/\s+/))
    .filter(([name, ...tokens]) => INLINE_CODE_DIRECTIVES.has(name!.toLowerCase()) && tokens.includes('\'unsafe-inline\''))
    .map(([name]) => name!.toLowerCase())
  return loose.length === 0
    ? []
    : [formatDiagnostic(at, `[security/unsafe-inline] the CSP allows 'unsafe-inline' in ${loose.join(', ')}, which lets an injected script or style run: remove it, since prunelle hashes its own inline scripts and styles, or add a hash of the inline one you need.`, 'warning')]
}

const CSRF_OFF_RE = /export\s+const\s+csrf\s*=\s*false\b/g

/** One warning per route file that exports `csrf = false`: it accepts a cross-site POST, so it must check a signature or a token itself. */
export function csrfOffWarnings(files: readonly string[], read: (file: string) => string, locate: (file: string, offset: number) => string): string[] {
  const warnings: string[] = []
  for (const file of files) {
    for (const match of read(file).matchAll(CSRF_OFF_RE))
      warnings.push(formatDiagnostic(locate(file, match.index), '[security/csrf-off] this route skips the cross-site request check, so any site can post to it: keep it only for a webhook or bearer-token API that verifies a signature or token itself, and drop `export const csrf = false` for anything a browser form posts to.', 'warning'))
  }
  return warnings
}
