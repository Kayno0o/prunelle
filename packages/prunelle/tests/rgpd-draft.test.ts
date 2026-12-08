import type { ProcessingDeclaration } from '../src/plugins/types'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkProject } from '../src/cli/check'
import { runCli } from '../src/cli/index'
import { draftPrivacyNotice } from '../src/rgpd/index'

const PRUNELLE_PKG_DIR = resolve(import.meta.dir, '..')
const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

function tempApp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-332-rgpd-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
  return dir
}

async function cli(dir: string, args: string[]): Promise<{ code: number, out: string }> {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const error = spyOn(console, 'error').mockImplementation(() => {})
  const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    const code = await runCli(args, { cwd: dir })
    return { code, out: [...log.mock.calls, ...error.mock.calls, ...stderr.mock.calls].flat().join('\n') }
  }
  finally {
    log.mockRestore()
    error.mockRestore()
    stderr.mockRestore()
  }
}

const accounts: ProcessingDeclaration = {
  name: 'Comptes',
  purpose: 'Vous connecter.',
  people: 'les personnes inscrites',
  data: ['adresse e-mail', 'empreinte du mot de passe'],
  legalBasis: 'Exécution du contrat (RGPD art. 6.1.b).',
  retention: 'Jusqu\'à la suppression du compte.',
  recipients: ['le service d\'envoi d\'e-mails'],
  security: ['mots de passe hachés avec Argon2id'],
}
const date = new Date('2026-12-02T10:00:00Z')

describe('#332 prunelle rgpd --draft writes the privacy notice and the record of processing', () => {
  test('a processing that gives every detail is written as given, in the notice and in the record', () => {
    const { notice, register } = draftPrivacyNotice({ root: tempApp(), processing: [accounts], date, write: false })
    expect(notice.content).toContain([
      '        <h3>Comptes</h3>',
      '        <dl>',
      '          <dt>Finalité</dt><dd>Vous connecter.</dd>',
      '          <dt>Données</dt><dd>adresse e-mail ; empreinte du mot de passe</dd>',
      '          <dt>Personnes concernées</dt><dd>les personnes inscrites</dd>',
      '          <dt>Base légale</dt><dd>Exécution du contrat (RGPD art. 6.1.b).</dd>',
      '          <dt>Durée de conservation</dt><dd>Jusqu\'à la suppression du compte.</dd>',
      '          <dt>Destinataires</dt><dd>le service d\'envoi d\'e-mails</dd>',
      '        </dl>',
    ].join('\n'))
    expect(register.content).toContain([
      '### Comptes',
      '',
      '- Finalité : Vous connecter.',
      '- Base légale : Exécution du contrat (RGPD art. 6.1.b).',
      '- Personnes concernées : les personnes inscrites',
      '- Données : adresse e-mail ; empreinte du mot de passe',
      '- Destinataires : le service d\'envoi d\'e-mails',
      '- Transferts hors de l\'Union européenne : [à compléter : aucun, ou les pays et les garanties]',
      '- Durée de conservation : Jusqu\'à la suppression du compte.',
      '- Mesures de sécurité : mots de passe hachés avec Argon2id ; [à compléter : autres mesures]',
    ].join('\n'))
  })

  test('a detail the plugin cannot tell is left for the publisher to write', () => {
    const bare: ProcessingDeclaration = { name: 'Lettre', purpose: 'Envoyer la lettre.', people: 'les abonnés', data: ['adresse e-mail'], recipients: [] }
    const { notice, register } = draftPrivacyNotice({ root: tempApp(), processing: [bare], date, write: false })
    expect(notice.content).toContain('<dt>Base légale</dt><dd>[à compléter : base légale (RGPD art. 6)]</dd>')
    expect(notice.content).toContain('<dt>Durée de conservation</dt><dd>[à compléter : durée de conservation]</dd>')
    expect(notice.content).toContain('<dt>Destinataires</dt><dd>[à compléter : destinataires, ou aucun]</dd>')
    expect(register.content).toContain('- Mesures de sécurité : [à compléter : mesures de sécurité]')
  })

  test('text from a plugin is escaped in the page, and the controller and contact fill their places', () => {
    const odd: ProcessingDeclaration = { ...accounts, name: 'Cas <b>{x}</b>' }
    const { notice, register } = draftPrivacyNotice({ root: tempApp(), processing: [odd], organization: 'Acme & fils', contactEmail: 'dpo@acme.fr', date, write: false })
    expect(notice.content).toContain('<h3>Cas &lt;b&gt;&#123;x&#125;&lt;/b&gt;</h3>')
    expect(notice.content).toContain('<p>Acme &amp; fils est responsable des traitements décrits sur cette page. Pour toute question sur vos données, ou pour exercer vos droits, écrivez à <a href="mailto:dpo@acme.fr">dpo@acme.fr</a>.</p>')
    expect(register.content).toContain('- Nom : Acme & fils')
    expect(register.content).toContain('- Contact : dpo@acme.fr')
  })

  test('with no processing found, the notice says so instead of an empty list', () => {
    const { notice } = draftPrivacyNotice({ root: tempApp(), processing: [], date, write: false })
    expect(notice.content).toContain('<p>[à compléter : les traitements de données personnelles du site]</p>')
    expect(notice.content).not.toContain('<h3>')
  })

  test('under a layout that renders <main>, the notice is an <article>', () => {
    const dir = tempApp()
    writeFileSync(join(dir, 'src/routes/_layout.tsx'), 'export default function Layout(props: { children: unknown }) { return <main>{props.children}</main> }\n')
    expect(draftPrivacyNotice({ root: dir, processing: [], date, write: false }).notice.content).toContain('      <article>\n')
    expect(draftPrivacyNotice({ root: tempApp(), processing: [], date, write: false }).notice.content).toContain('      <main>\n')
  })

  test('the notice is a French page whatever the app\'s lang, <title> included', () => {
    expect(draftPrivacyNotice({ root: tempApp(), processing: [], date, write: false }).notice.content).toContain('export const prerender = true\n// Rédigée en français quelle que soit la langue du site : `lang` donne à toute la page, <title> compris, la langue de son texte.\nexport const lang = \'fr\'\n')
  })

  test('the plugins\' processing and the app\'s forms make the notice, which prunelle check holds to its placeholders', async () => {
    const dir = tempApp()
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    mkdirSync(join(dir, 'src/routes/demo'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/demo/signin.ts'), 'export function POST() { return new Response(null, { status: 303 }) }\n')
    writeFileSync(join(dir, 'src/routes/_layout.tsx'), 'import { Head } from \'prunelle\'\nexport default function Layout(props: { children: unknown }) { return <><Head><title>Acme</title></Head>{props.children}</> }\n')
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'fr', compliance: { legalNotice: false }, plugins: [{ name: 'demo', processing: () => [{ name: 'Comptes', purpose: 'Vous connecter.', people: 'les personnes inscrites', data: ['adresse e-mail'], formActions: ['/demo/'] }] }] }\n`)
    writeFileSync(join(dir, 'src/routes/contact.tsx'), 'export default function Contact() { return <main><h1>Contact</h1><form method="post"><label>E-mail <input type="email" name="email" autocomplete="email" /></label><label>Message <textarea name="message" /></label><button>Envoyer</button></form></main> }\n')
    writeFileSync(join(dir, 'src/routes/login.tsx'), 'export default function Login() { return <main><h1>Connexion</h1><form method="post" action="/demo/signin"><label>E-mail <input type="email" name="email" autocomplete="email" /></label><button>Entrer</button></form></main> }\n')
    writeFileSync(join(dir, 'src/components/Callback.tsx'), 'export function Callback() { return <label>Téléphone <input name="phone" autocomplete="tel" /></label> }\n')

    const drafted = await cli(dir, ['rgpd', '--draft', '--org', 'Acme', '--contact', 'dpo@acme.fr'])
    expect(drafted).toEqual({ code: 0, out: expect.stringContaining('prunelle rgpd: drafted the privacy notice at src/routes/confidentialite.tsx and the record of processing at registre-des-traitements.md') })
    const page = readFileSync(join(dir, 'src/routes/confidentialite.tsx'), 'utf8')
    expect([...page.matchAll(/<h3>(.*)<\/h3>/g)].map(m => m[1])).toEqual(['Comptes', 'Formulaire de src/components/Callback.tsx', 'Formulaire de la page /contact'])
    expect(page).toContain('<dt>Données</dt><dd>numéro de téléphone (champ phone)</dd>')
    expect(page).toContain('<dt>Données</dt><dd>adresse e-mail (champ email) ; champ message</dd>')
    expect(page).toContain('<CookieTable />')
    expect(readFileSync(join(dir, 'registre-des-traitements.md'), 'utf8')).toContain('### Formulaire de la page /contact')

    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.errors).toEqual([])
    expect(checked.warnings).toEqual([expect.stringMatching(/^src\/routes\/confidentialite\.tsx:\d+:\d+: warning: \[rgpd\/privacy-notice\] The privacy notice still holds "\[à compléter \.\.\.\]" placeholders: /)])
    writeFileSync(join(dir, 'src/routes/confidentialite.tsx'), page.replaceAll('[à compléter', '[rempli'))
    expect((await checkProject(dir, { skipTypecheck: true })).warnings).toEqual([])
  })

  test('it overwrites neither file without --force, even when only the record exists', async () => {
    const dir = tempApp()
    writeFileSync(join(dir, 'registre-des-traitements.md'), 'mon registre\n')
    expect(await cli(dir, ['rgpd', '--draft'])).toEqual({ code: 1, out: expect.stringContaining('registre-des-traitements.md already exists: pass --force to overwrite it.') })
    expect(existsSync(join(dir, 'src/routes/confidentialite.tsx'))).toBe(false)
    expect(readFileSync(join(dir, 'registre-des-traitements.md'), 'utf8')).toBe('mon registre\n')

    expect((await cli(dir, ['rgpd', '--draft', '--force'])).code).toBe(0)
    expect(readFileSync(join(dir, 'registre-des-traitements.md'), 'utf8')).toStartWith('# Registre des activités de traitement')
    expect(await cli(dir, ['rgpd', '--draft'])).toEqual({ code: 1, out: expect.stringContaining('src/routes/confidentialite.tsx already exists: pass --force to overwrite it.') })
  })

  test('without --draft it lists the forms collecting personal data, and writes nothing', async () => {
    const dir = tempApp()
    writeFileSync(join(dir, 'src/routes/contact.tsx'), 'export default function Contact() { return <main><form method="post"><input name="email" /></form></main> }\n')
    writeFileSync(join(dir, 'src/routes/search.tsx'), 'export default function Search() { return <main><form><input name="q" /></form></main> }\n')
    const listed = await cli(dir, ['rgpd'])
    expect(listed.code).toBe(0)
    expect(listed.out).toContain('prunelle rgpd: the personal data the plugins declare and the app\'s forms collect\n  Formulaire de la page /contact: adresse e-mail (champ email)\nprunelle rgpd --draft')
    expect(existsSync(join(dir, 'registre-des-traitements.md'))).toBe(false)
  })
})
