// `prunelle rgpd`: the personal data the plugins declare and the app's forms collect, and the privacy notice and record of processing drafted from it.

import type { ProcessingDeclaration } from '../plugins/types'
import type { PrivacyNoticeDraft } from './draft'
import { resolve } from 'node:path'
import { loadConfig } from '../plugins/load'
import { draftPrivacyNotice } from './draft'
import { formProcessing } from './forms'

export { draftPrivacyNotice, REGISTER_PATH } from './draft'
export type { DraftedFile, PrivacyNoticeDraft, PrivacyNoticeOptions } from './draft'

export interface RgpdRunOptions {
  root: string
  /** Draft the notice, at this path (`''` for `<routesDir>/confidentialite.tsx`), and the record of processing. */
  draft?: string | undefined
  force?: boolean | undefined
  organization?: string | undefined
  contactEmail?: string | undefined
}

export interface RgpdRunResult {
  processing: ProcessingDeclaration[]
  drafted?: PrivacyNoticeDraft | undefined
}

export async function runRgpd(options: RgpdRunOptions): Promise<RgpdRunResult> {
  const root = resolve(options.root)
  const config = await loadConfig(root)
  const routesDir = resolve(root, config.routesDir ?? 'src/routes')
  const declared = (config.plugins ?? []).flatMap(plugin => typeof plugin.processing === 'function' ? plugin.processing({ site: config.site }) : plugin.processing ?? [])
  const processing = [...declared, ...formProcessing(root, routesDir, declared.flatMap(p => p.formActions ?? []))]
  if (options.draft === undefined)
    return { processing }
  const drafted = draftPrivacyNotice({
    root,
    routesDir,
    outPath: options.draft === '' ? undefined : options.draft,
    processing,
    organization: options.organization,
    contactEmail: options.contactEmail,
    force: options.force,
  })
  return { processing, drafted }
}

export function formatRgpdResult(result: RgpdRunResult): string {
  const lines = ['prunelle rgpd: the personal data the plugins declare and the app\'s forms collect']
  for (const p of result.processing)
    lines.push(`  ${p.name}: ${p.data.join(', ')}`)
  if (result.processing.length === 0)
    lines.push('  none found')
  lines.push(result.drafted === undefined
    ? 'prunelle rgpd --draft writes the privacy notice and the record of processing from it.'
    : `prunelle rgpd: drafted the privacy notice at ${result.drafted.notice.relativePath} and the record of processing at ${result.drafted.register.relativePath}: fill in each [à compléter ...] before publishing the notice, and keep the record out of the site.`)
  return lines.join('\n')
}
