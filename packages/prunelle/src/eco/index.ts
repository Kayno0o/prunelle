// `prunelle eco`: builds the app, then judges the RGESN 2024 criteria prunelle can measure and, with --declaration, drafts the declaration page.

import type { BundleReport } from '../build/report'
import type { EcoCriterion, EcoDeclarationResult, EcoFacts } from './declaration'
import { parseByteSize } from '../build/byte-size'
import { loadConfig } from '../plugins/load'
import { draftEcoDeclaration, evaluateEcoCriteria } from './declaration'

export { DEFAULT_ECO_DECLARATION_PATH, draftEcoDeclaration, evaluateEcoCriteria } from './declaration'
export type { EcoCriterion, EcoDeclarationOptions, EcoDeclarationResult, EcoFacts } from './declaration'

export interface EcoRunOptions {
  root: string
  /** Write the declaration page, at this path (`''` for `<routesDir>/ecoconception.tsx`). */
  declaration?: string | undefined
  /** Overwrite a declaration already there. */
  force?: boolean | undefined
  service?: string | undefined
  organization?: string | undefined
  contactEmail?: string | undefined
}

export interface EcoRunResult {
  criteria: EcoCriterion[]
  declaration?: EcoDeclarationResult | undefined
}

export async function collectEcoFacts(root: string): Promise<EcoFacts> {
  const { build } = await import('../build/index')
  const { checkProject } = await import('../cli/check')
  let report: BundleReport = { routes: [], totalJsGzip: 0, totalCssGzip: 0, topModules: [] }
  await build({ root, onAnalyze: (built) => { report = built } })
  const { warnings } = await checkProject(root, { skipTypecheck: true })
  const config = await loadConfig(root)
  return {
    report,
    warnings,
    assetPrefix: config.assetPrefix ?? '/_pru',
    compress: config.compress !== false,
    firstLoadBudget: config.budget?.firstLoad === undefined ? undefined : parseByteSize(config.budget.firstLoad),
    site: config.site,
    ignoredRules: config.compliance?.ignore,
    routesDir: config.routesDir,
  }
}

export async function runEco(options: EcoRunOptions): Promise<EcoRunResult> {
  const facts = await collectEcoFacts(options.root)
  if (options.declaration === undefined)
    return { criteria: evaluateEcoCriteria(facts) }
  const declaration = draftEcoDeclaration({
    root: options.root,
    outPath: options.declaration === '' ? undefined : options.declaration,
    routesDir: facts.routesDir,
    facts,
    force: options.force,
    service: options.service,
    organization: options.organization,
    contactEmail: options.contactEmail,
  })
  return { criteria: declaration.criteria, declaration }
}

export function formatEcoResult(result: EcoRunResult): string {
  const lines = ['prunelle eco: what prunelle saw of the RGESN 2024 criteria it can read from the build, prunelle check and the config']
  for (const c of result.criteria)
    lines.push(`  ${c.id.padEnd(4)} ${c.evidence}`)
  lines.push(result.declaration === undefined
    ? 'The verdicts are for a person to write: prunelle eco --declaration drafts the page that holds them all.'
    : `prunelle eco: drafted the RGESN 2024 eco-design declaration at ${result.declaration.relativePath}: write each verdict and fill in each [à compléter ...] before publishing it.`)
  return lines.join('\n')
}
