// Drafts the French privacy notice (RGPD art. 13) and the record of processing (art. 30) from what the plugins and the app's forms process.

import type { ProcessingDeclaration } from '../plugins/types'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { escapeAttr, escapeJsxText, formatFrenchDate, layoutRendersMain, STATEMENT_PLACEHOLDER } from '../a11y/declaration'
import { relPosix } from '../build/files'

/** The record of processing, kept beside the code and out of the site: it is for the controller and the CNIL. */
export const REGISTER_PATH = 'registre-des-traitements.md'

export interface PrivacyNoticeOptions {
  root: string
  /** The notice's path from `root`; default `<routesDir>/confidentialite.tsx`. */
  outPath?: string | undefined
  /** Default `'src/routes'`. */
  routesDir?: string | undefined
  processing: readonly ProcessingDeclaration[]
  organization?: string | undefined
  contactEmail?: string | undefined
  /** Day the drafts are dated (defaults to today). */
  date?: Date | undefined
  /** Write both files (default: `true`). */
  write?: boolean | undefined
  /** Overwrite files already there (default: `false`). */
  force?: boolean | undefined
}

export interface DraftedFile {
  path: string
  /** From the app root, such as `'src/routes/confidentialite.tsx'`. */
  relativePath: string
  content: string
}

export interface PrivacyNoticeDraft {
  notice: DraftedFile
  register: DraftedFile
}

const todo = (what: string): string => `${STATEMENT_PLACEHOLDER} : ${what}]`
const NO_TRANSFER = todo('aucun, ou les pays et les garanties')

interface Details { purpose: string, data: string, people: string, legalBasis: string, retention: string, recipients: string }

function detailsOf(p: ProcessingDeclaration): Details {
  return {
    purpose: p.purpose,
    data: p.data.join(' ; '),
    people: p.people ?? todo('personnes concernées'),
    legalBasis: p.legalBasis ?? todo('base légale (RGPD art. 6)'),
    retention: p.retention ?? todo('durée de conservation'),
    recipients: p.recipients === undefined || p.recipients.length === 0 ? todo('destinataires, ou aucun') : p.recipients.join(' ; '),
  }
}

function noticeSection(p: ProcessingDeclaration): string {
  const d = detailsOf(p)
  const rows: [string, string][] = [['Finalité', d.purpose], ['Données', d.data], ['Personnes concernées', d.people], ['Base légale', d.legalBasis], ['Durée de conservation', d.retention], ['Destinataires', d.recipients]]
  return [
    `        <h3>${escapeJsxText(p.name)}</h3>`,
    '        <dl>',
    ...rows.map(([term, value]) => `          <dt>${term}</dt><dd>${escapeJsxText(value)}</dd>`),
    '        </dl>',
  ].join('\n')
}

function registerSection(p: ProcessingDeclaration): string {
  const d = detailsOf(p)
  const security = p.security === undefined || p.security.length === 0 ? todo('mesures de sécurité') : `${p.security.join(' ; ')} ; ${todo('autres mesures')}`
  return [
    `### ${p.name}`,
    '',
    `- Finalité : ${d.purpose}`,
    `- Base légale : ${d.legalBasis}`,
    `- Personnes concernées : ${d.people}`,
    `- Données : ${d.data}`,
    `- Destinataires : ${d.recipients}`,
    `- Transferts hors de l'Union européenne : ${NO_TRANSFER}`,
    `- Durée de conservation : ${d.retention}`,
    `- Mesures de sécurité : ${security}`,
  ].join('\n')
}

function noticeContent(options: PrivacyNoticeOptions, wrapper: string): string {
  const org = options.organization?.trim() || todo('nom de la personne ou de l\'organisme qui publie le site')
  const email = options.contactEmail?.trim()
  const contact = email ? `<a href="mailto:${escapeAttr(email)}">${escapeJsxText(email)}</a>` : todo('adresse de contact')
  const { iso, human } = formatFrenchDate(options.date ?? new Date())
  const sections = options.processing.length === 0 ? `        <p>${todo('les traitements de données personnelles du site')}</p>` : options.processing.map(noticeSection).join('\n')
  return `// Brouillon de politique de confidentialité (RGPD art. 13) généré par \`prunelle rgpd --draft\`, d'après les plugins et les formulaires de l'app.
// Remplacez chaque mention entre crochets avant publication : \`prunelle check\` signale celles qui restent.
// Le registre des traitements (RGPD art. 30) est dans ${REGISTER_PATH} : tenez-les à jour ensemble.

import { CookieTable, Head } from 'prunelle'

export const prerender = true
// Rédigée en français quelle que soit la langue du site : \`lang\` donne à toute la page, <title> compris, la langue de son texte.
export const lang = 'fr'

export default function Confidentialite() {
  return (
    <>
      <Head>
        <title>Politique de confidentialité</title>
      </Head>
      <${wrapper}>
        <h1>Politique de confidentialité</h1>
        <p>Mise à jour le <time dateTime="${escapeAttr(iso)}">${escapeJsxText(human)}</time>.</p>
        <h2>Responsable du traitement</h2>
        <p>${escapeJsxText(org)} est responsable des traitements décrits sur cette page. Pour toute question sur vos données, ou pour exercer vos droits, écrivez à ${contact}.</p>
        <p>Délégué à la protection des données : ${todo('son nom et son contact, ou aucun')}</p>
        <h2>Données traitées</h2>
${sections}
        <h2>Cookies</h2>
        <CookieTable />
        <h2>Transferts hors de l'Union européenne</h2>
        <p>${NO_TRANSFER}</p>
        <h2>Vos droits</h2>
        <p>Vous pouvez accéder à vos données, les faire rectifier ou effacer, limiter leur traitement ou vous y opposer et, dans les cas prévus par le RGPD, les recevoir dans un format réutilisable (articles 15 à 21). Si un traitement repose sur votre consentement, vous pouvez le retirer à tout moment. Vous pouvez aussi définir des directives sur le sort de vos données après votre décès.</p>
        <p>Si vous estimez, après nous avoir écrit, que vos droits ne sont pas respectés, vous pouvez adresser une réclamation à la CNIL (<a href="https://www.cnil.fr">www.cnil.fr</a>).</p>
      </${wrapper}>
    </>
  )
}
`
}

function registerContent(options: PrivacyNoticeOptions): string {
  const { human } = formatFrenchDate(options.date ?? new Date())
  const sections = options.processing.length === 0 ? todo('les traitements de données personnelles') : options.processing.map(registerSection).join('\n\n')
  return `# Registre des activités de traitement

Brouillon généré par \`prunelle rgpd --draft\` le ${human}, d'après les plugins et les formulaires de l'app. Le RGPD (art. 30) demande au responsable du traitement de tenir ce registre à jour et de le présenter à la CNIL si elle le demande : il reste hors du site. Remplacez chaque mention entre crochets, et ajoutez les traitements que prunelle ne voit pas, comme la paie, le fichier clients ou la prospection.

## Responsable du traitement

- Nom : ${options.organization?.trim() || todo('nom')}
- Adresse : ${todo('adresse')}
- Contact : ${options.contactEmail?.trim() || todo('adresse de contact')}
- Délégué à la protection des données : ${todo('nom et contact, ou aucun')}

## Mesures de sécurité communes

- Par défaut, prunelle applique une politique de sécurité du contenu (CSP) stricte, protège les formulaires contre la falsification de requêtes (CSRF) et limite la taille des requêtes : vérifiez que la configuration de l'app n'en désactive aucune.
- ${todo('chiffrement des échanges (HTTPS), sauvegardes, accès au serveur, journalisation')}

## Traitements

${sections}
`
}

/** Drafts both files, and writes them unless `write` is false; refuses before writing either when one exists and `force` is not set. */
export function draftPrivacyNotice(options: PrivacyNoticeOptions): PrivacyNoticeDraft {
  const root = resolve(options.root)
  const routesDir = resolve(root, options.routesDir ?? 'src/routes')
  const noticePath = options.outPath === undefined ? resolve(routesDir, 'confidentialite.tsx') : resolve(root, options.outPath)
  const registerPath = resolve(root, REGISTER_PATH)
  const wrapper = layoutRendersMain(root, noticePath) ? 'article' : 'main'
  const notice = { path: noticePath, relativePath: relPosix(root, noticePath), content: noticeContent(options, wrapper) }
  const register = { path: registerPath, relativePath: REGISTER_PATH, content: registerContent(options) }
  if (options.write !== false) {
    const taken = [notice, register].find(file => existsSync(file.path))
    if (taken !== undefined && options.force !== true)
      throw new Error(`prunelle: ${taken.relativePath} already exists: pass --force to overwrite it.`)
    for (const file of [notice, register]) {
      mkdirSync(dirname(file.path), { recursive: true })
      writeFileSync(file.path, file.content)
    }
  }
  return { notice, register }
}
