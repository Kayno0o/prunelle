// `prunelle check` warnings about what weakens an app's defences: dotfiles under public/, and the security opt-outs in its config.

import { relative } from 'node:path'
import { formatDiagnostic } from '../compiler/shared'
import { isHiddenPublicPath, walkAllFiles } from '../build/files'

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
