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
