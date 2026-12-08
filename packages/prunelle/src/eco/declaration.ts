// Drafts an editable French RGESN 2024 eco-design declaration page, shaped like the State's declaration tool, from what a build and `prunelle check` measure.

import type { BundleReport } from '../build/report'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { escapeAttr, escapeJsxText, formatFrenchDate, layoutRendersMain, STATEMENT_PLACEHOLDER } from '../a11y/declaration'
import { relPosix } from '../build/files'
import { isInside } from '../build/is-inside'
import { fileToRoutePath } from '../build/routes'
import { parseOrigin } from '../compiler/compliance-urls'

export const DEFAULT_ECO_DECLARATION_PATH = 'src/routes/ecoconception.tsx'
const RGESN_URL = 'https://ecoresponsable.numerique.gouv.fr/publications/referentiel-general-ecoconception/'

/** What prunelle knows about an app when it drafts the declaration. */
export interface EcoFacts {
  report: BundleReport
  /** `prunelle check` warnings, as it prints them. */
  warnings: readonly string[]
  assetPrefix: string
  compress: boolean
  /** `budget.firstLoad` in bytes, when the config sets one. */
  firstLoadBudget: number | undefined
  /** Public site URL (`config.site`), used to tell a same-origin `assetPrefix` from another domain. */
  site?: string | undefined
  /** Compliance rules listed in `config.compliance.ignore`. */
  ignoredRules?: readonly string[] | undefined
  /** Configured `routesDir` relative to `root` (or absolute), when different from `'src/routes'`. */
  routesDir?: string | undefined
}

export interface EcoCriterion {
  id: string
  /** The criterion's wording in the RGESN 2024. */
  label: string
  priority: 'Prioritaire' | 'Recommandé' | 'Modéré'
  /** What prunelle saw: the verdict is a person's to write, a lint with partial coverage cannot back one. */
  evidence: string
}

export interface EcoDeclarationOptions {
  root: string
  /** Destination relative to `root` (or absolute). Default: `'<routesDir>/ecoconception.tsx'` (`'src/routes/ecoconception.tsx'`). */
  outPath?: string | undefined
  /** Routes directory relative to `root` (or absolute). Default: `'src/routes'`. */
  routesDir?: string | undefined
  facts: EcoFacts
  service?: string | undefined
  organization?: string | undefined
  contactEmail?: string | undefined
  date?: Date | undefined
  /** Write the page to disk (default: `true`). */
  write?: boolean | undefined
  /** Overwrite a declaration already at the destination (default: refuse). */
  force?: boolean | undefined
}

export interface EcoDeclarationResult {
  path: string
  relativePath: string
  criteria: EcoCriterion[]
  content: string
}

const WARNING_RE = /^(.+?):\d+:\d+: warning: \[([a-z]+\/[a-z-]+)\]/
const ABSOLUTE_URL_RE = /^(?:[a-z][a-z\d+.-]*:)?\/\//i
const frNumber = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 })

function ko(bytes: number): string {
  return `${frNumber.format(bytes / 1000)} ko`
}

function filesWarnedFor(warnings: readonly string[], rule: string): string[] {
  const files = new Set<string>()
  for (const warning of warnings) {
    const match = WARNING_RE.exec(warning)
    if (match !== null && match[2] === rule)
      files.add(match[1]!)
  }
  return [...files].sort()
}

function fill(what: string): string {
  return `${STATEMENT_PLACEHOLDER} : ${what}]`
}

function foreignAssetPrefix(assetPrefix: string, site: string | undefined): string | undefined {
  if (!ABSOLUTE_URL_RE.test(assetPrefix))
    return undefined
  const siteOrigin = parseOrigin(site)
  if (siteOrigin !== undefined) {
    const prefixUrl = assetPrefix.startsWith('//') ? `${new URL(siteOrigin).protocol}${assetPrefix}` : assetPrefix
    if (parseOrigin(prefixUrl) === siteOrigin)
      return undefined
  }
  return assetPrefix
}

// What `prunelle check` reads is the JSX of the source files: the rest of an app escapes it.
const LINT_LIMITS = 'Cette vérification lit le JSX : elle ne voit ni les valeurs dynamiques, ni le contenu des composants, ni les lignes ignorées (prunelle-ignore).'

function lintEvidence(
  files: readonly string[],
  ignored: boolean,
  rule: string,
  cleanText: string,
  foundPrefix: string,
  manualPrompt: string,
): string {
  if (files.length > 0)
    return `${foundPrefix}${files.join(', ')}. ${LINT_LIMITS}`
  if (ignored)
    return `La règle ${rule} est ignorée dans prunelle.config.ts (compliance.ignore) ; ${fill(manualPrompt)}.`
  return `${cleanText} ${LINT_LIMITS}`
}

function sameDomainEvidence(assetOrigin: string | undefined, externalPages: readonly string[], measured: number): string {
  const notMeasured = measured === 0 ? 'Aucune page n\'est prérendue : prunelle n\'a mesuré aucune requête des pages. ' : ''
  if (assetOrigin === undefined && externalPages.length === 0) {
    return measured === 0
      ? `${notMeasured}Les scripts et feuilles de style du build ne viennent pas d'un domaine distinct (assetPrefix).`
      : 'Les scripts et feuilles de style du build ne viennent pas d\'un domaine distinct (assetPrefix), et les pages prérendues ne chargent aucune ressource tierce que prunelle ait vue.'
  }
  if (assetOrigin !== undefined && externalPages.length === 0)
    return `${notMeasured}Les scripts et feuilles de style sont servis depuis ${assetOrigin}, un autre domaine que celui des pages.`
  const externalNote = `des ressources statiques sont chargées depuis un autre domaine sur : ${externalPages.join(', ')}`
  return assetOrigin === undefined
    ? `${externalNote[0]!.toUpperCase()}${externalNote.slice(1)}.`
    : `Les scripts et feuilles de style sont servis depuis ${assetOrigin}, un autre domaine que celui des pages ; ${externalNote}.`
}

function noJsEvidence(total: number, noJs: number): string {
  if (total === 0)
    return 'Aucune page n\'est prérendue : prunelle n\'a rien mesuré du JavaScript envoyé.'
  if (noJs === total)
    return 'Aucune page n\'envoie de JavaScript.'
  return `${noJs} page${noJs <= 1 ? '' : 's'} sur ${total} n'${noJs <= 1 ? 'envoie' : 'envoient'} aucun JavaScript ; les autres ne chargent que le code de leurs composants interactifs.`
}

/** What prunelle saw of the RGESN 2024 criteria it can read from the build, `prunelle check` and the config: a person writes each verdict. */
export function evaluateEcoCriteria(facts: EcoFacts): EcoCriterion[] {
  const autoplay = filesWarnedFor(facts.warnings, 'rgesn/autoplay')
  const thirdParty = filesWarnedFor(facts.warnings, 'rgpd/third-party-url')
  const ignored = new Set(facts.ignoredRules ?? [])
  const measured = facts.report.routes.flatMap(r => r.ecoIndex === undefined ? [] : [r.ecoIndex])
  const requests = Math.max(0, ...measured.map(e => e.requests))
  const mostRequests = measured.length === 0 ? '' : ` La page la plus sollicitée fait ${requests} requête${requests > 1 ? 's' : ''} ;`
  const total = facts.report.routes.length
  const noJs = facts.report.routes.filter(r => r.jsGzip === 0).length
  const assetOrigin = foreignAssetPrefix(facts.assetPrefix, facts.site)
  const externalPages = [...new Set(
    facts.report.routes
      .filter(r => (r.ecoIndex?.external ?? 0) > 0)
      .map(r => r.ecoIndex?.url ?? r.path),
  )].sort()
  return [
    {
      id: '4.1',
      label: 'Le service numérique comporte-t-il uniquement des animations, vidéos et sons dont la lecture automatique est désactivée ?',
      priority: 'Prioritaire',
      evidence: lintEvidence(
        autoplay,
        ignored.has('rgesn/autoplay'),
        'rgesn/autoplay',
        'prunelle check ne signale aucune lecture automatique de vidéo ni de son (règle rgesn/autoplay).',
        'Une lecture automatique reste dans : ',
        'vérification manuelle de la lecture automatique',
      ),
    },
    {
      id: '4.4',
      label: 'Le service numérique permet-il à l\'utilisateur de décider de l\'activation d\'un service tiers ?',
      priority: 'Recommandé',
      evidence: lintEvidence(
        thirdParty,
        ignored.has('rgpd/third-party-url'),
        'rgpd/third-party-url',
        'prunelle check ne signale aucune ressource tierce chargée sans le consentement du visiteur (règle rgpd/third-party-url).',
        'Des ressources tierces se chargent sans consentement dans : ',
        'vérification manuelle des services tiers',
      ),
    },
    {
      id: '6.1',
      label: 'Le service numérique s\'astreint-il à un poids maximum et une limite de requête par écran ?',
      priority: 'Recommandé',
      evidence: facts.firstLoadBudget === undefined
        ? 'Aucun poids maximum par écran n\'est fixé.'
        : `Le premier chargement de chaque page est plafonné à ${frNumber.format(facts.firstLoadBudget / 1024)} Kio, vérifié à chaque build.${mostRequests} ${fill('limite de requêtes par écran')}.`,
    },
    {
      id: '6.3',
      label: 'Le service numérique a-t-il mis en place des techniques de compression pour les ressources transférées dont il a le contrôle ?',
      priority: 'Modéré',
      evidence: facts.compress
        ? 'Le JavaScript et les feuilles de style sont minifiés ; les fichiers sont précompressés en brotli et gzip au build, et les réponses dynamiques compressées à l\'envoi.'
        : `La compression du serveur est désactivée (compress: false) ; ${fill('compression assurée en amont, le cas échéant')}.`,
    },
    {
      id: '6.5',
      label: 'Le service numérique évite-t-il de déclencher le chargement de ressources et de contenus inutilisés pour chaque fonctionnalité ?',
      priority: 'Recommandé',
      evidence: `${noJsEvidence(total, noJs)} ${fill('images, polices et données chargées sans être affichées')}.`,
    },
    {
      id: '6.7',
      label: 'Le service numérique héberge-t-il toutes les ressources statiques transférées dont il est l\'émetteur sur un même domaine ?',
      priority: 'Modéré',
      evidence: sameDomainEvidence(assetOrigin, externalPages, measured.length),
    },
  ]
}

function measuresSection(report: BundleReport): string {
  const rows = report.routes.flatMap((r) => {
    const e = r.ecoIndex
    if (e === undefined)
      return []
    const url = e.url ?? r.path
    return [`              <tr><th scope="row"><code>${escapeJsxText(url)}</code></th><td>${e.grade} (${e.score})</td><td>${ko(e.weightBytes)}</td><td>${e.requests}</td><td>${frNumber.format(e.ghgGrams)}</td><td>${frNumber.format(e.waterCl)}</td></tr>`]
  })
  if (rows.length === 0)
    return `          <p>${fill('mesures des pages représentatives : aucune page n\'est prérendue, prunelle n\'a rien mesuré')}</p>`
  return [
    '          <table>',
    '            <caption>Estimation statique de l\'EcoIndex de chaque page prérendue, calculée par prunelle build sur le HTML et les fichiers du build (et non sur une visite dans un navigateur), avec les gaz à effet de serre (gCO2e) et l\'eau (cl) d\'une visite</caption>',
    '            <thead>',
    '              <tr><th scope="col">Page</th><th scope="col">EcoIndex</th><th scope="col">Poids</th><th scope="col">Requêtes</th><th scope="col">GES</th><th scope="col">Eau</th></tr>',
    '            </thead>',
    '            <tbody>',
    ...rows,
    '            </tbody>',
    '          </table>',
  ].join('\n')
}

function criteriaSections(criteria: readonly EcoCriterion[]): string {
  return criteria.map(c => [
    `          <h3>${c.id}. ${escapeJsxText(c.label)}</h3>`,
    '          <dl>',
    `            <dt>Priorité</dt><dd>${c.priority}</dd>`,
    `            <dt>Évaluation</dt><dd>${escapeJsxText(fill('Validé, Non validé ou Non applicable'))}</dd>`,
    `            <dt>Justification</dt><dd>${escapeJsxText(c.evidence)}</dd>`,
    '          </dl>',
  ].join('\n')).join('\n')
}

/** Generates (and by default writes) a draft RGESN 2024 eco-design declaration page in TSX. */
export function draftEcoDeclaration(options: EcoDeclarationOptions): EcoDeclarationResult {
  const root = resolve(options.root)
  const routesDir = resolve(root, options.routesDir ?? options.facts.routesDir ?? 'src/routes')
  const dest = options.outPath !== undefined ? resolve(root, options.outPath) : join(routesDir, 'ecoconception.tsx')
  const relativePath = relPosix(root, dest)
  // A second run finds the declaration among the built pages: it is not part of the service it describes.
  const ownPath = isInside(routesDir, dest) ? fileToRoutePath(routesDir, dest) : undefined
  const report = { ...options.facts.report, routes: options.facts.report.routes.filter(r => r.path !== ownPath) }
  const criteria = evaluateEcoCriteria({ ...options.facts, report })
  const { iso, human } = formatFrenchDate(options.date ?? new Date())
  const service = options.service?.trim() || fill('nom du service')
  const org = options.organization?.trim() || fill('entité qui procède à l\'évaluation')
  const contact = options.contactEmail?.trim()
  const pages = report.routes.map(r => r.ecoIndex?.url ?? r.path)
  const wrapper = layoutRendersMain(root, dest) ? 'article' : 'main'

  const content = `// Brouillon de déclaration d'écoconception RGESN 2024 généré par \`prunelle eco --declaration\`.
// prunelle indique ce qu'il a constaté pour chaque critère ; l'évaluation de chacun, et chaque mention entre crochets, sont à compléter avant publication : \`prunelle check\` signale celles qui restent.

import { Head } from 'prunelle'

export const prerender = true
// Rédigée en français quelle que soit la langue du site : \`lang\` donne à toute la page, <title> compris, la langue de son texte.
export const lang = 'fr'

export default function Ecoconception() {
  return (
    <>
      <Head>
        <title>Déclaration d'écoconception</title>
      </Head>
      <${wrapper}>
        <h1>Déclaration d'écoconception</h1>
        <p>
          <strong>${escapeJsxText(service)}</strong> s'inscrit dans une démarche d'écoconception visant à réduire ses impacts environnementaux.
          Cette déclaration suit le <a href="${RGESN_URL}">référentiel général de l'écoconception des services numériques</a> (RGESN, version 2024).
        </p>
        <dl>
          <dt>Service évalué</dt>
          <dd>${escapeJsxText(service)}</dd>
          <dt>Échantillon de pages</dt>
          <dd>${escapeJsxText(pages.length > 0 ? pages.join(', ') : fill('pages représentatives des fonctionnalités principales'))}</dd>
          <dt>Entité qui procède à l'évaluation</dt>
          <dd>${escapeJsxText(org)}</dd>
          <dt>Responsable de l'évaluation</dt>
          <dd>${escapeJsxText(fill('nom du ou de la référente en écoconception'))}</dd>
          <dt>Contact</dt>
          <dd>${contact ? `<a href="mailto:${escapeAttr(contact)}">${escapeJsxText(contact)}</a>` : escapeJsxText(fill('adresse de contact'))}</dd>
          <dt>Date de l'évaluation</dt>
          <dd><time dateTime="${iso}">${human}</time></dd>
          <dt>Score global</dt>
          <dd>${escapeJsxText(fill('part des critères applicables validés, en %'))}</dd>
          <dt>Profil matériel minimum</dt>
          <dd>${escapeJsxText(fill('plus ancien terminal et navigateur sur lesquels le service fonctionne'))}</dd>
        </dl>

        <section>
          <h2>Mesures</h2>
${measuresSection(report)}
        </section>

        <section>
          <h2>Objectifs et plan d'action</h2>
          <p>${escapeJsxText(fill('objectifs de réduction des impacts, actions envisagées et fréquence des revues'))}</p>
        </section>

        <section>
          <h2>Critères évalués</h2>
${criteriaSections(criteria)}
          <p>${escapeJsxText(fill('évaluation des autres critères applicables du RGESN 2024, avec leur justification'))}</p>
        </section>
      </${wrapper}>
    </>
  )
}
`

  if (options.write !== false) {
    if (existsSync(dest) && options.force !== true)
      throw new Error(`prunelle: ${relativePath} already exists: pass --force to overwrite it.`)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, content)
  }
  return { path: dest, relativePath, criteria, content }
}
