// Generates an editable French RGAA 4.1.2 accessibility declaration page (Décret n° 2019-768).

import type { A11yAuditReport } from './index'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { relPosix } from '../build/files'
import { STATEMENT_PLACEHOLDER } from '../compiler/compliance-rules'

export type ComplianceStatus = 'full' | 'partial' | 'none'

/** The manual RGAA audit a statement reports: the day it ended and the share of applicable criteria met. */
export interface ManualAudit {
  date: Date
  /** Applicable RGAA criteria met, in percent (0 to 100). */
  rate: number
}

export interface AccessibilityDeclarationOptions {
  /** Application root directory. */
  root: string
  /** Destination path relative to `root` (or absolute). Default: `'src/routes/accessibilite.tsx'`. */
  outPath?: string | undefined
  /** Optional audit report from `auditAccessibility()` used to pre-fill test results and non-conformities. */
  report?: A11yAuditReport | undefined
  /** Organization or publisher name (editable placeholder by default). */
  organization?: string | undefined
  /** Public site URL (editable placeholder by default). */
  siteUrl?: string | undefined
  /** Contact email for accessibility feedback (editable placeholder by default). */
  contactEmail?: string | undefined
  /** The manual RGAA audit behind the compliance level; without one the statement says "non conforme". */
  audit?: ManualAudit | undefined
  /** Day the statement is drawn up (defaults to today). */
  date?: Date | undefined
  /** Write the generated TSX page to disk (default: `true`). */
  write?: boolean | undefined
  /** Overwrite an existing declaration file at `outPath` (default: `false`). */
  force?: boolean | undefined
}

export interface AccessibilityDeclarationResult {
  /** Absolute path of the target declaration file. */
  path: string
  /** Root-relative POSIX path (e.g. `'src/routes/accessibilite.tsx'`). */
  relativePath: string
  /** Compliance status written into the declaration. */
  status: ComplianceStatus
  /** Generated TSX source code. */
  content: string
}

export const DEFAULT_DECLARATION_PATH = 'src/routes/accessibilite.tsx'
/** Marks a fact a drafted statement still lacks: `prunelle check` warns while a published statement holds one. */
export { STATEMENT_PLACEHOLDER } from '../compiler/compliance-rules'

const STATUS_LABELS: Readonly<Record<ComplianceStatus, string>> = {
  full: 'totalement conforme',
  partial: 'partiellement conforme',
  none: 'non conforme',
}

/** The RGAA compliance level a manual audit supports: all criteria met, at least half, or less, or no audit at all. Automated checks never raise it. */
export function inferComplianceStatus(audit: ManualAudit | undefined): ComplianceStatus {
  if (audit === undefined)
    return 'none'
  if (Number.isNaN(audit.date.getTime()))
    throw new Error('prunelle: the manual audit date is not a valid date: pass the day the audit ended, such as 2026-03-31.')
  if (!(audit.rate >= 0 && audit.rate <= 100))
    throw new Error(`prunelle: the manual audit rate must be a percentage from 0 to 100, got ${audit.rate}.`)
  if (audit.rate === 100)
    return 'full'
  return audit.rate >= 50 ? 'partial' : 'none'
}

export function escapeJsxText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('{', '&#123;')
    .replaceAll('}', '&#125;')
}

export function escapeAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

// The day in Paris: a draft written between midnight and 2 a.m. there is still dated by the UTC day before otherwise.
export function formatFrenchDate(date: Date): { iso: string, human: string } {
  const timeZone = 'Europe/Paris'
  const iso = new Intl.DateTimeFormat('en-CA', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone }).format(date)
  const human = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone }).format(date)
  return { iso, human }
}

function renderNonConformities(report: A11yAuditReport | undefined): string {
  if (report === undefined)
    return '          <p>Aucun audit n\'a encore été réalisé : les non-conformités ne sont pas encore connues.</p>'
  const routesWithIssues = report?.routes.filter(r => r.violations.length > 0) ?? []
  if (routesWithIssues.length === 0) {
    return [
      '          <p>',
      '            {/* TODO: compléter avec les non-conformités relevées lors de l\'audit manuel RGAA 4.1.2 */}',
      '            Aucune non-conformité n\'a été détectée par l\'audit automatisé axe-core.',
      '          </p>',
    ].join('\n')
  }

  const items: string[] = []
  for (const route of routesWithIssues) {
    for (const v of route.violations) {
      const rgaaLabel = v.rgaa.length > 0
        ? `RGAA ${v.rgaa.map(c => c.id).join(', ')}`
        : 'WCAG / axe-core'
      const count = v.nodes.length
      const elemWord = count === 1 ? 'élément' : 'éléments'
      const line = `${route.route} — ${rgaaLabel} (${v.id}, impact ${v.impact}, ${count} ${elemWord}) : ${v.help}.`
      items.push(`            <li>${escapeJsxText(line)}</li>`)
    }
  }
  return [
    '          <p>Les non-conformités suivantes ont été détectées automatiquement par axe-core :</p>',
    '          <ul>',
    ...items,
    '          </ul>',
  ].join('\n')
}

function renderAuditedRoutes(report: A11yAuditReport | undefined): string {
  const routes = report?.routes ?? []
  if (routes.length === 0) {
    return [
      '          <ul>',
      `            <li>${STATEMENT_PLACEHOLDER} : pages de l'échantillon audité]</li>`,
      '          </ul>',
    ].join('\n')
  }
  const items = routes.map((r) => {
    const summary = r.violations.length === 0
      ? '0 violation automatisée'
      : `${r.violations.length} violation${r.violations.length === 1 ? '' : 's'} automatisée${r.violations.length === 1 ? '' : 's'}`
    return `            <li><code>${escapeJsxText(r.route)}</code> (${escapeJsxText(summary)})</li>`
  })
  return [
    '          <ul>',
    ...items,
    '          </ul>',
  ].join('\n')
}

function automatedResultParagraph(report: A11yAuditReport | undefined, axeLabel: string): string {
  if (report === undefined)
    return '          <p>Aucun audit automatisé n\'a encore été réalisé.</p>'
  const routeCount = report.routes.length
  const violationCount = report.totalViolations
  return [
    '          <p>',
    `            L'audit automatisé réalisé via <code>prunelle a11y</code> (${escapeJsxText(axeLabel)}, règles de balises ${escapeJsxText(report.tags.join(', '))})`,
    `            a porté sur <strong>${routeCount}</strong> page${routeCount === 1 ? '' : 's'} et a relevé{' '}`,
    `            <strong>${violationCount}</strong> violation${violationCount === 1 ? '' : 's'} automatisée${violationCount === 1 ? '' : 's'}.`,
    '          </p>',
  ].join('\n')
}

function testEnvironmentItems(report: A11yAuditReport | undefined, axeLabel: string): string {
  if (report === undefined)
    return `            <li>${STATEMENT_PLACEHOLDER} : navigateurs et technologies d'assistance de l'audit]</li>`
  return [
    '            <li>Navigateur : Chromium (headless via Playwright)</li>',
    `            <li>Moteur d'analyse : ${escapeJsxText(axeLabel)}</li>`,
    '            {/* TODO: ajouter les combinaisons navigateur et lecteur d\'écran de l\'audit manuel (ex. Firefox + NVDA, Safari + VoiceOver) */}',
  ].join('\n')
}

function buildStatusParagraph(status: ComplianceStatus, siteUrl: string, audit: ManualAudit | undefined): string {
  const reason = audit === undefined
    ? ' en l\'absence d\'audit de conformité RGAA 4.1.2'
    : status === 'full' ? '' : ' en raison des non-conformités listées ci-dessous'
  return [
    `          <p>`,
    `            <strong>${escapeJsxText(siteUrl)}</strong> est <strong>${STATUS_LABELS[status]}</strong> avec le référentiel général d'amélioration de l'accessibilité (RGAA), version 4.1.2${escapeJsxText(reason)}.`,
    `          </p>`,
  ].join('\n')
}

function manualAuditParagraph(audit: ManualAudit | undefined, automated: boolean): string {
  if (audit === undefined && !automated)
    return '          <p>Aucun audit de conformité manuel RGAA 4.1.2 n\'a encore été réalisé.</p>'
  if (audit === undefined)
    return '          <p>Aucun audit de conformité manuel RGAA 4.1.2 n\'a encore été réalisé : seules les vérifications automatisées ci-dessus ont été menées.</p>'
  const { iso, human } = formatFrenchDate(audit.date)
  const rate = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 }).format(audit.rate)
  return [
    `          <p>`,
    `            L'audit de conformité manuel RGAA 4.1.2, achevé le <time dateTime="${escapeAttr(iso)}">${escapeJsxText(human)}</time>, révèle que <strong>${rate} %</strong> des critères du RGAA version 4.1.2 sont respectés.`,
    `          </p>`,
  ].join('\n')
}

function contactLine(contactEmail: string | undefined): string {
  if (contactEmail === undefined)
    return `            <li>Envoyer un courriel : ${STATEMENT_PLACEHOLDER} : adresse de contact accessibilité]</li>`
  return `            <li>Envoyer un courriel : <a href="mailto:${escapeAttr(contactEmail)}">${escapeJsxText(contactEmail)}</a></li>`
}

// The layouts above the page, nearest first, up to the app root: one already rendering <main> holds the statement, which must not open a second.
export function layoutRendersMain(root: string, dest: string): boolean {
  for (let dir = dirname(dest); dir.startsWith(root); dir = dirname(dir)) {
    const layout = join(dir, '_layout.tsx')
    if (existsSync(layout) && /<main[\s>]/.test(readFileSync(layout, 'utf8')))
      return true
    if (dir === root)
      break
  }
  return false
}

/** Generates (and optionally writes) a draft French RGAA 4.1.2 accessibility declaration page in TSX. */
export function draftAccessibilityStatement(options: AccessibilityDeclarationOptions): AccessibilityDeclarationResult {
  const root = resolve(options.root)
  const dest = resolve(root, options.outPath ?? DEFAULT_DECLARATION_PATH)
  const relativePath = relPosix(root, dest)
  const status = inferComplianceStatus(options.audit)
  if (status === 'full' && options.report !== undefined && options.report.totalViolations > 0)
    throw new Error(`prunelle: the manual audit says "totalement conforme" (rate 100) but the axe-core run in this same command found ${options.report.totalViolations} violation${options.report.totalViolations === 1 ? '' : 's'}: fix them, or lower --rate to the share of criteria the manual audit really found met.`)
  const org = options.organization?.trim() || `${STATEMENT_PLACEHOLDER} : nom de l'organisme]`
  const siteUrl = options.siteUrl?.trim() || `${STATEMENT_PLACEHOLDER} : adresse du site]`
  const { iso, human } = formatFrenchDate(options.date ?? new Date())
  const axeLabel = options.report?.axeVersion ? `axe-core ${options.report.axeVersion}` : 'axe-core'
  const wrapper = layoutRendersMain(root, dest) ? 'article' : 'main'

  const content = `// Brouillon de déclaration d'accessibilité RGAA 4.1.2 (Décret n° 2019-768) généré par \`prunelle a11y --draft\`.
// Les vérifications automatisées axe-core ne couvrent qu'une partie des 106 critères du RGAA 4.1.2 : le niveau de conformité vient de l'audit manuel (\`--audit-date\` et \`--rate\`).
// Remplacez chaque mention entre crochets avant publication : \`prunelle check\` signale celles qui restent.

import { Head } from 'prunelle'

export const prerender = true
// Rédigée en français quelle que soit la langue du site : \`lang\` donne à toute la page, <title> compris, la langue de son texte.
export const lang = 'fr'

export default function Accessibilite() {
  return (
    <>
      <Head>
        <title>Déclaration d'accessibilité</title>
      </Head>
      <${wrapper}>
        <h1>Déclaration d'accessibilité</h1>
        <p>
          <strong>${escapeJsxText(org)}</strong> s'engage à rendre ses sites internet, intranet, extranet et ses progiciels
          accessibles (et ses applications mobiles et mobilier urbain numérique) conformément à l'article 47 de la loi n° 2005-102
          du 11 février 2005.
        </p>
        <p>
          Cette déclaration d'accessibilité s'applique à <strong>${escapeJsxText(siteUrl)}</strong>.
        </p>

        <section>
          <h2>État de conformité</h2>
${buildStatusParagraph(status, siteUrl, options.audit)}
        </section>

        <section>
          <h2>Résultats des tests</h2>
${automatedResultParagraph(options.report, axeLabel)}
${manualAuditParagraph(options.audit, options.report !== undefined)}
        </section>

        <section>
          <h2>Contenus non accessibles</h2>

          <h3>Non-conformités</h3>
${renderNonConformities(options.report)}

          <h3>Dérogations pour charge disproportionnée</h3>
          <p>${STATEMENT_PLACEHOLDER} : dérogations justifiées pour charge disproportionnée, ou « Aucune » si le site n'en invoque pas]</p>

          <h3>Contenus non soumis à l'obligation d'accessibilité</h3>
          <p>${STATEMENT_PLACEHOLDER} : contenus tiers ou archives hors périmètre, ou « Aucun » s'il n'y en a pas]</p>
        </section>

        <section>
          <h2>Établissement de cette déclaration d'accessibilité</h2>
          <p>
            Cette déclaration a été établie le <time dateTime="${escapeAttr(iso)}">${escapeJsxText(human)}</time>.
          </p>

          <h3>Technologies utilisées pour la réalisation du site</h3>
          <ul>
            <li>HTML5</li>
            <li>CSS</li>
            <li>JavaScript</li>
            <li>Prunelle</li>
          </ul>

          <h3>Environnement de test</h3>
          <p>
            Les vérifications de restitution de contenus ont été réalisées dans l'environnement suivant :
          </p>
          <ul>
${testEnvironmentItems(options.report, axeLabel)}
          </ul>

          <h3>Outils pour évaluer l'accessibilité</h3>
          <ul>
            <li><code>prunelle a11y</code> (${escapeJsxText(axeLabel)})</li>
            <li><code>prunelle check</code> (vérifications statiques RGAA sur le JSX)</li>
          </ul>

          <h3>Pages du site ayant fait l'objet de la vérification de conformité</h3>
${renderAuditedRoutes(options.report)}
        </section>

        <section>
          <h2>Retour d'information et contact</h2>
          <p>
            Si vous n'arrivez pas à accéder à un contenu ou à un service, vous pouvez contacter le responsable de{' '}
            <strong>${escapeJsxText(siteUrl)}</strong> pour être orienté vers une alternative accessible ou obtenir le contenu sous une autre forme.
          </p>
          <ul>
${contactLine(options.contactEmail?.trim() || undefined)}
            {/* TODO: ajouter si besoin l'adresse postale ou le lien du formulaire de contact */}
          </ul>
        </section>

        <section>
          <h2>Voies de recours</h2>
          <p>
            Cette procédure est à utiliser dans le cas suivant : vous avez signalé au responsable du site internet un défaut
            d'accessibilité qui vous empêche d'accéder à un contenu ou à un des services du portail et vous n'avez pas obtenu
            de réponse satisfaisante.
          </p>
          <ul>
            <li>
              <a href="https://formulaire.defenseurdesdroits.fr/">Écrire un message au Défenseur des droits</a>
            </li>
            <li>
              <a href="https://www.defenseurdesdroits.fr/saisir/delegues">Contacter le délégué du Défenseur des droits dans votre région</a>
            </li>
            <li>
              Envoyer un courrier par la poste (gratuit, ne pas mettre de timbre) : Défenseur des droits, Libre réponse 71120, 75342 Paris CEDEX 07.
            </li>
          </ul>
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

  return {
    path: dest,
    relativePath,
    status,
    content,
  }
}
