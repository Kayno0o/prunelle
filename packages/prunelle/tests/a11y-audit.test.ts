// End-to-end tests for the built-in `prunelle a11y` CLI command, axe-core + Chromium route audit, RGAA 4.1 mapping, and accessibility declaration drafter (#18, #381).

import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { A11yAuditReport } from '../src/a11y/index'
import { formatFrenchDate } from '../src/a11y/declaration'
import { auditAccessibility, draftAccessibilityStatement, formatA11yReport, inferComplianceStatus, rgaaCriteriaForAxeRule } from '../src/a11y/index'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { builtinCommands } from '../src/cli/commands'
import { runCli } from '../src/cli/index'

const PRUNELLE_PKG_DIR = resolve(import.meta.dir, '..')

function makeTempApp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
  return dir
}

function readAllFiles(dir: string): string[] {
  if (!existsSync(dir))
    return []
  const out: string[] = []
  for (const ent of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (ent.isFile())
      out.push(join(ent.parentPath, ent.name))
  }
  return out
}

describe('built-in prunelle a11y command, RGAA 4.1 audit & declaration draft (#18, #381)', () => {
  let appDir: string

  beforeAll(() => {
    appDir = makeTempApp('prunelle-a11y-e2e-')

    writeFileSync(join(appDir, 'prunelle.config.ts'), `
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  lang: 'fr',
  site: 'https://exemple.fr',
  compliance: {
    publicBody: true,
    legalNotice: false,
  },
})
`)

    // Interactive island to ensure dist/client/ emits JS chunks and never bundles a11y/axe-core/playwright-core
    mkdirSync(join(appDir, 'src/components'), { recursive: true })
    writeFileSync(join(appDir, 'src/components/Counter.tsx'), `
import { signal } from 'prunelle'

export function Counter() {
  const count = signal(0)
  return <button type="button" onClick={() => count.value++}>Compteur : {count.value}</button>
}
`)

    // Clean, accessible prerendered route (0 axe-core violations)
    writeFileSync(join(appDir, 'src/routes/index.tsx'), `
import { Head } from 'prunelle'
import { Counter } from '../components/Counter'

export const prerender = true

export default function Home() {
  return (
    <>
      <Head>
        <title>Accueil — Exemple</title>
      </Head>
      <main>
        <h1>Bienvenue sur le site</h1>
        <p>Une page accessible conforme aux vérifications automatisées.</p>
        <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" alt="Illustration de bienvenue" />
        <Counter />
      </main>
    </>
  )
}
`)

    // Intentionally inaccessible prerendered route (missing img alt, empty button name, unlabeled input)
    writeFileSync(join(appDir, 'src/routes/broken.tsx'), `
import { Head } from 'prunelle'

export const prerender = true

export default function Broken() {
  return (
    <>
      <Head>
        <title>Page avec défauts</title>
      </Head>
      <main>
        <h1>Page défectueuse</h1>
        {/* prunelle-ignore rgaa/img-alt */}
        <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" />
        {/* prunelle-ignore rgaa/accessible-name */}
        <button type="button"></button>
        {/* prunelle-ignore rgaa/form-label */}
        <input type="text" name="email" />
        <p style="background-image: url(data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)">Texte sur une image de fond</p>
      </main>
      <p>Texte hors de tout repère</p>
    </>
  )
}
`)
  })

  afterAll(() => {
    rmSync(appDir, { recursive: true, force: true })
  })

  it('#315 names the routes it did not open', async () => {
    mkdirSync(join(appDir, 'src/routes/posts'), { recursive: true })
    writeFileSync(join(appDir, 'src/routes/posts/[slug].tsx'), `export default function Post() {\n  return <main><h1>Article</h1></main>\n}\n`)
    try {
      const report = await auditAccessibility({ root: appDir })
      expect(report.routes.map(r => r.route)).toEqual(['/', '/broken'])
      expect(report.skipped).toEqual(['/posts/:slug'])
      expect((await auditAccessibility({ root: appDir, routes: ['/'] })).skipped).toEqual([])
    }
    finally {
      rmSync(join(appDir, 'src/routes/posts'), { recursive: true, force: true })
    }
  }, 60_000)

  it('maps common axe-core rules and prefix families to French RGAA 4.1 criteria', () => {
    expect(rgaaCriteriaForAxeRule('image-alt').map(c => c.id)).toEqual(['1.1'])
    expect(rgaaCriteriaForAxeRule('color-contrast').map(c => c.id)).toEqual(['3.2'])
    expect(rgaaCriteriaForAxeRule('html-has-lang').map(c => c.id)).toEqual(['8.3'])
    expect(rgaaCriteriaForAxeRule('document-title').map(c => c.id)).toEqual(['8.5'])
    expect(rgaaCriteriaForAxeRule('heading-order').map(c => c.id)).toEqual(['9.1'])
    expect(rgaaCriteriaForAxeRule('landmark-one-main').map(c => c.id)).toEqual(['9.2'])
    expect(rgaaCriteriaForAxeRule('label').map(c => c.id)).toEqual(['11.1'])
    expect(rgaaCriteriaForAxeRule('link-name').map(c => c.id)).toEqual(['6.2'])
    expect(rgaaCriteriaForAxeRule('button-name').map(c => c.id)).toEqual(['11.9'])
    expect(rgaaCriteriaForAxeRule('aria-valid-attr-value').map(c => c.id)).toEqual(['7.1'])
    expect(rgaaCriteriaForAxeRule('frame-title').map(c => c.id)).toEqual(['2.1'])
    expect(rgaaCriteriaForAxeRule('td-headers-attr').map(c => c.id)).toEqual(['5.7'])
    expect(rgaaCriteriaForAxeRule('bypass').map(c => c.id)).toEqual(['12.7'])
    expect(rgaaCriteriaForAxeRule('meta-viewport').map(c => c.id)).toEqual(['10.4'])
  })

  it('maps every rule axe-core tags with an RGAA test to the criterion axe names, with its label', async () => {
    expect(rgaaCriteriaForAxeRule('link-in-text-block').map(c => c.id)).toEqual(['10.6'])
    expect(rgaaCriteriaForAxeRule('video-caption').map(c => c.id)).toEqual(['4.3'])
    expect(rgaaCriteriaForAxeRule('th-has-data-cells').map(c => c.id)).toEqual(['5.7'])
    expect(rgaaCriteriaForAxeRule('valid-lang').map(c => c.id)).toEqual(['8.8'])
    expect(rgaaCriteriaForAxeRule('region').map(c => c.id)).toEqual(['9.2'])
    expect(rgaaCriteriaForAxeRule('skip-link').map(c => c.id)).toEqual(['12.7'])
    // A result's own tags win over the table, so a newer axe-core that moves a rule is followed.
    expect(rgaaCriteriaForAxeRule('image-alt', ['wcag2a', 'RGAAv4', 'RGAA-1.1.1', 'RGAA-1.1.2', 'RGAA-1.2.1']).map(c => c.id)).toEqual(['1.1', '1.2'])

    // Pinned to the axe-core installed here: an upgrade that moves a rule fails this until the table follows.
    const axe = await import('axe-core') as unknown as { getRules: () => Array<{ ruleId: string, tags: string[] }> }
    const drift: string[] = []
    for (const rule of axe.getRules()) {
      const fromAxe = [...new Set(rule.tags.filter(t => t.startsWith('RGAA-')).map(t => t.slice(5).split('.').slice(0, 2).join('.')))]
      if (fromAxe.length === 0)
        continue
      const mapped = rgaaCriteriaForAxeRule(rule.ruleId)
      if (mapped.map(c => c.id).join() !== fromAxe.join() || mapped.some(c => c.label === ''))
        drift.push(`${rule.ruleId}: axe ${fromAxe.join(',')}, table ${mapped.map(c => c.id).join(',')}`)
    }
    expect(drift).toEqual([])
  })

  it('audits prerendered routes with axe-core in Chromium, reports clean vs broken routes with RGAA 4.1 criteria', async () => {
    const report = await auditAccessibility({ root: appDir })

    expect(report.ok).toBe(false)
    expect(report.routes.map(r => r.route)).toEqual(['/', '/broken'])

    const home = report.routes.find(r => r.route === '/')!
    expect(home.violations).toEqual([])
    expect(home.passes).toBeGreaterThan(0)
    expect(home.pageErrors).toEqual([])

    const broken = report.routes.find(r => r.route === '/broken')!
    const ruleIds = broken.violations.map(v => v.id)
    expect(ruleIds).toContain('image-alt')
    expect(ruleIds).toContain('button-name')
    expect(ruleIds).toContain('label')

    const imgViolation = broken.violations.find(v => v.id === 'image-alt')!
    expect(imgViolation.rgaa.map(c => c.id)).toEqual(['1.1'])
    expect(imgViolation.nodes.length).toBe(1)

    const btnViolation = broken.violations.find(v => v.id === 'button-name')!
    expect(btnViolation.rgaa.map(c => c.id)).toEqual(['11.9'])

    // axe's RGAA rules run too: content outside every landmark fails RGAA 9.2.
    expect(report.tags).toContain('RGAAv4')
    expect(broken.violations.find(v => v.id === 'region')!.rgaa.map(c => c.id)).toEqual(['9.2'])

    // What axe cannot decide is reported to check by hand, not dropped.
    const contrast = broken.toCheck.find(v => v.id === 'color-contrast')!
    expect(contrast.rgaa.map(c => c.id)).toEqual(['3.2'])
    expect(contrast.nodes.length).toBe(1)

    const labelViolation = broken.violations.find(v => v.id === 'label')!
    expect(labelViolation.rgaa.map(c => c.id)).toEqual(['11.1'])

    const formatted = formatA11yReport(report)
    expect(formatted).toContain('✓ / (0 violations')
    expect(formatted).toContain('✗ /broken')
    expect(formatted).toContain('RGAA 1.1')
    expect(formatted).toContain('RGAA 11.9')
    expect(formatted).toContain('to check by hand: color-contrast (RGAA 3.2), 1 element')
    expect(formatted).toContain('RGAA 11.1')
  }, 60_000)

  it('drafts an editable RGAA 4.1.2 declaration page that satisfies prunelle check with zero errors and zero RGAA warnings', async () => {
    const draftDir = makeTempApp('prunelle-a11y-draft-')
    try {
      writeFileSync(join(draftDir, 'prunelle.config.ts'), `
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  lang: 'fr',
  site: 'https://mairie.exemple.fr',
  compliance: {
    publicBody: true,
    legalNotice: false,
  },
})
`)
      writeFileSync(join(draftDir, 'src/routes/index.tsx'), `
import { Head } from 'prunelle'

export const prerender = true

export default function Home() {
  return (
    <>
      <Head><title>Accueil</title></Head>
      <main><h1>Accueil</h1><p>Contenu principal.</p></main>
    </>
  )
}
`)

      // Before drafting, publicBody: true warns about missing rgaa/accessibility-statement
      const before = await checkProject(draftDir, { skipTypecheck: true })
      expect(before.ok).toBe(true)
      expect(before.warnings.some(w => w.includes('rgaa/accessibility-statement'))).toBe(true)

      const audit = await auditAccessibility({ root: draftDir })
      expect(audit.ok).toBe(true)

      const drafted = draftAccessibilityStatement({
        root: draftDir,
        report: audit,
        organization: 'Mairie Exemple',
        siteUrl: 'https://mairie.exemple.fr',
        contactEmail: 'accessibilite@mairie.exemple.fr',
        audit: { date: new Date('2026-03-31T00:00:00Z'), rate: 75 },
      })

      expect(drafted.relativePath).toBe('src/routes/accessibilite.tsx')
      expect(drafted.status).toBe('partial')
      expect(existsSync(drafted.path)).toBe(true)
      expect(drafted.content).toContain('<Head>')
      expect(drafted.content).toContain('Déclaration d\'accessibilité')
      expect(drafted.content).toContain('État de conformité')
      expect(drafted.content).toContain('partiellement conforme')
      expect(drafted.content).toContain('Résultats des tests')
      expect(drafted.content).toContain('Contenus non accessibles')
      expect(drafted.content).toContain('Établissement de cette déclaration d\'accessibilité')
      expect(drafted.content).toContain('Retour d\'information et contact')
      expect(drafted.content).toContain('Voies de recours')
      expect(drafted.content).toContain('Défenseur des droits')
      expect(drafted.content).toContain('Mairie Exemple')

      // After drafting, prunelle check reports 0 errors and only the derogations a person still has to write (#315).
      const after = await checkProject(draftDir, { skipTypecheck: true })
      expect(after.errors).toEqual([])
      expect(after.warnings).toEqual([expect.stringContaining('[rgaa/accessibility-statement] The accessibility statement still holds')])
      writeFileSync(drafted.path, readFileSync(drafted.path, 'utf8').replaceAll('[à compléter', '[rempli'))
      expect((await checkProject(draftDir, { skipTypecheck: true })).warnings).toEqual([])

      // Auditing the app again now includes the generated /accessibilite page and it passes axe-core cleanly!
      const postAudit = await auditAccessibility({ root: draftDir })
      expect(postAudit.ok).toBe(true)
      expect(postAudit.routes.map(r => r.route)).toEqual(['/', '/accessibilite'])
    }
    finally {
      rmSync(draftDir, { recursive: true, force: true })
    }
  }, 60_000)

  it('exposes `a11y` as a built-in CLI command without any plugin and supports --routes, --json, --draft, and non-zero exit on violations', async () => {
    expect(builtinCommands(appDir).a11y).toBeDefined()

    // Auditing only the clean `/` route exits 0
    const cleanCode = await runCli(['a11y', '--routes', '/'], { cwd: appDir })
    expect(cleanCode).toBe(0)

    // Auditing `/broken` exits 1 when violations exist
    const brokenCode = await runCli(['a11y', '--routes', '/broken'], { cwd: appDir })
    expect(brokenCode).toBe(1)

    // Auditing `/broken` with --no-fail exits 0
    const noFailCode = await runCli(['a11y', '--routes', '/broken', '--no-fail'], { cwd: appDir })
    expect(noFailCode).toBe(0)

    // Auditing with --draft writes the declaration and exits 0 even when violations exist
    const draftRel = 'src/routes/declaration-cli.tsx'
    // A rate of 100 contradicts the violations found in the same run (#315): nothing is written.
    expect(await runCli(['a11y', '--routes', '/broken', '--draft', draftRel, '--audit-date', '2026-03-31', '--rate', '100'], { cwd: appDir })).toBe(1)
    expect(existsSync(join(appDir, draftRel))).toBe(false)
    const draftCode = await runCli(['a11y', '--routes', '/broken', '--draft', draftRel, '--audit-date', '2026-03-31', '--rate', '90', '--org', 'Mairie Exemple', '--contact', 'a11y@exemple.fr'], { cwd: appDir })
    expect(draftCode).toBe(0)
    const draftFile = join(appDir, draftRel)
    expect(existsSync(draftFile)).toBe(true)
    const draftSource = readFileSync(draftFile, 'utf8')
    expect(draftSource).toContain('<strong>https://exemple.fr</strong> est <strong>partiellement conforme</strong>')
    expect(draftSource).toContain('achevé le <time dateTime="2026-03-31">31 mars 2026</time>')
    expect(draftSource).toContain('Mairie Exemple')
    expect(draftSource).toContain('a11y@exemple.fr')
    expect(draftSource).toContain('RGAA 1.1')
    expect(draftSource).toContain('/broken')

    // Re-running --draft on an existing file refuses to overwrite unless --force is passed (#239)
    writeFileSync(draftFile, `${draftSource}\n// HAND-WRITTEN\n`)
    const refusedCode = await runCli(['a11y', '--routes', '/broken', '--draft', draftRel], { cwd: appDir })
    expect(refusedCode).toBe(1)
    expect(readFileSync(draftFile, 'utf8')).toContain('HAND-WRITTEN')

    const forcedCode = await runCli(['a11y', '--routes', '/broken', '--draft', draftRel, '--force', '--audit-date', '2026-03-31', '--rate', '90'], { cwd: appDir })
    expect(forcedCode).toBe(0)
    expect(readFileSync(draftFile, 'utf8')).not.toContain('HAND-WRITTEN')
    rmSync(draftFile, { force: true })
  }, 60_000)

  it('never bundles axe-core or playwright-core into dist/client/ or dist/server/', async () => {
    const outDir = join(appDir, 'dist-bundle-check')
    try {
      await build({ root: appDir, outDir })

      const clientFiles = readAllFiles(join(outDir, 'client'))
      expect(clientFiles.some(f => f.endsWith('.js'))).toBe(true)
      for (const file of clientFiles) {
        const text = readFileSync(file, 'utf8')
        expect(text).not.toContain('axe-core')
        expect(text).not.toContain('playwright-core')
        expect(text).not.toContain('auditAccessibility')
      }

      const serverJsFiles = readAllFiles(join(outDir, 'server')).filter(f => f.endsWith('.js'))
      expect(serverJsFiles.length).toBeGreaterThan(0)
      for (const file of serverJsFiles) {
        const text = readFileSync(file, 'utf8')
        expect(text).not.toContain('playwright-core')
        expect(text).not.toContain('axe.min.js')
        expect(text).not.toMatch(/from\s+["']axe-core["']/)
        expect(text).not.toMatch(/from\s+["']@kaynooo\/cli-kit["']/)
      }
    }
    finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('accessibility statement from a recorded manual audit (#106)', () => {
  const day = new Date('2026-03-31T00:00:00Z')
  const statementApp = (layout?: string): string => {
    const dir = makeTempApp('prunelle-a11y-statement-')
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { compliance: { legalNotice: false } }\n`)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() {\n  return <main><h1>Accueil</h1></main>\n}\n`)
    if (layout !== undefined)
      writeFileSync(join(dir, 'src/routes/_layout.tsx'), layout)
    return dir
  }
  const auditOf = (routes: string[]): A11yAuditReport => ({
    root: '/app',
    auditedAt: '2026-03-31T00:00:00.000Z',
    tags: ['wcag2a'],
    routes: routes.map(route => ({ route, url: `http://127.0.0.1${route}`, violations: [], passes: 12, incomplete: 0, toCheck: [], pageErrors: [] })),
    skipped: [],
    totalViolations: 0,
    totalNodes: 0,
    ok: true,
  })
  const statementWarnings = async (dir: string): Promise<string[]> =>
    (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('rgaa/accessibility-statement'))

  it('takes the compliance level from the manual audit rate alone', () => {
    expect(inferComplianceStatus(undefined)).toBe('none')
    expect(inferComplianceStatus({ date: day, rate: 49 })).toBe('none')
    expect(inferComplianceStatus({ date: day, rate: 50 })).toBe('partial')
    expect(inferComplianceStatus({ date: day, rate: 99.9 })).toBe('partial')
    expect(inferComplianceStatus({ date: day, rate: 100 })).toBe('full')
    expect(() => inferComplianceStatus({ date: day, rate: 101 })).toThrow('prunelle: the manual audit rate must be a percentage from 0 to 100, got 101.')
    expect(() => inferComplianceStatus({ date: day, rate: -1 })).toThrow('got -1')
    expect(() => inferComplianceStatus({ date: day, rate: Number.NaN })).toThrow('got NaN')
    expect(() => inferComplianceStatus({ date: new Date('nope'), rate: 80 })).toThrow('prunelle: the manual audit date is not a valid date')
  })

  it('says "non conforme" with no audit and marks every missing fact instead of inventing one', () => {
    const { content, status } = draftAccessibilityStatement({ root: '/app', write: false })
    expect(status).toBe('none')
    expect(content).toContain('est <strong>non conforme</strong> avec le référentiel général d\'amélioration de l\'accessibilité (RGAA), version 4.1.2 en l\'absence d\'audit de conformité RGAA 4.1.2.')
    expect(content).toContain('Aucun audit de conformité manuel RGAA 4.1.2 n\'a encore été réalisé')
    expect(content).toContain('<strong>[à compléter : nom de l\'organisme]</strong> s\'engage')
    expect(content).toContain('s\'applique à <strong>[à compléter : adresse du site]</strong>')
    expect(content).toContain('<li>Envoyer un courriel : [à compléter : adresse de contact accessibilité]</li>')
    expect(content).not.toContain('mailto:')
    expect(content).not.toContain('XX %')
    expect(content).not.toContain('exemple.fr')
  })

  it('reports the audit with its own date and rate, apart from the day the statement is drawn up', () => {
    const { content, status } = draftAccessibilityStatement({ root: '/app', write: false, audit: { date: day, rate: 87.5 }, date: new Date('2026-04-02T00:00:00Z'), contactEmail: 'a11y@mairie.fr' })
    expect(status).toBe('partial')
    expect(content).toContain('est <strong>partiellement conforme</strong> avec le référentiel général d\'amélioration de l\'accessibilité (RGAA), version 4.1.2 en raison des non-conformités listées ci-dessous.')
    expect(content).toContain('L\'audit de conformité manuel RGAA 4.1.2, achevé le <time dateTime="2026-03-31">31 mars 2026</time>, révèle que <strong>87,5 %</strong> des critères')
    expect(content).toContain('Cette déclaration a été établie le <time dateTime="2026-04-02">2 avril 2026</time>.')
    expect(content).toContain('<li>Envoyer un courriel : <a href="mailto:a11y@mairie.fr">a11y@mairie.fr</a></li>')
    const full = draftAccessibilityStatement({ root: '/app', write: false, audit: { date: day, rate: 100 } })
    expect(full.content).toContain('est <strong>totalement conforme</strong> avec le référentiel général d\'amélioration de l\'accessibilité (RGAA), version 4.1.2.')
  })

  it('claims no automated result before an audit ran, and asks for the audited pages (#107)', () => {
    const none = draftAccessibilityStatement({ root: '/app', write: false }).content
    expect(none).toContain('<p>Aucun audit automatisé n\'a encore été réalisé.</p>')
    expect(none).toContain('<p>Aucun audit n\'a encore été réalisé : les non-conformités ne sont pas encore connues.</p>')
    expect(none).toContain('<li>[à compléter : pages de l\'échantillon audité]</li>')
    expect(none).toContain('<li>[à compléter : navigateurs et technologies d\'assistance de l\'audit]</li>')
    expect(none).toContain('<p>Aucun audit de conformité manuel RGAA 4.1.2 n\'a encore été réalisé.</p>')
    expect(none).not.toContain('a porté sur')
    expect(none).not.toContain('Playwright')
    expect(none).not.toContain('TODO : lister')
    const audited = draftAccessibilityStatement({ root: '/app', write: false, report: auditOf(['/', '/contact']) }).content
    expect(audited).toContain('a porté sur <strong>2</strong> pages et a relevé{\' \'}')
    expect(audited).toContain('Aucune non-conformité n\'a été détectée par l\'audit automatisé axe-core.')
    expect(audited).toContain('<li><code>/contact</code> (0 violation automatisée)</li>')
    expect(audited).toContain('<li>Navigateur : Chromium (headless via Playwright)</li>')
    expect(audited).toContain('seules les vérifications automatisées ci-dessus ont été menées.</p>')
    expect(audited).not.toContain('[à compléter : pages')
  })

  it('opens <main> only when no layout above the page renders one', () => {
    const withMain = statementApp('export default function Layout(props: { children?: unknown }) {\n  return <main id="content">{props.children}</main>\n}\n')
    const nested = draftAccessibilityStatement({ root: withMain, outPath: 'src/routes/aide/accessibilite.tsx', write: false }).content
    expect(nested).toContain('      <article lang="fr">\n        <h1>')
    expect(nested).toContain('      </article>\n    </>')
    expect(nested).not.toContain('<main')
    const withoutMain = statementApp('export default function Layout(props: { children?: unknown }) {\n  return <div>{props.children}</div>\n}\n')
    const alone = draftAccessibilityStatement({ root: withoutMain, write: false }).content
    expect(alone).toContain('      <main lang="fr">\n        <h1>')
    expect(alone).toContain('      </main>\n    </>')
    rmSync(withMain, { recursive: true, force: true })
    rmSync(withoutMain, { recursive: true, force: true })
  })

  const violation = { id: 'image-alt', impact: 'critical' as const, description: 'd', help: 'Images must have alternative text', helpUrl: 'https://example.test', tags: [], rgaa: [], nodes: [{ target: ['img'], html: '<img>' }] }
  const brokenAudit = (): A11yAuditReport => {
    const base = auditOf(['/'])
    return { ...base, routes: [{ ...base.routes[0]!, violations: [violation] }], totalViolations: 1, totalNodes: 1, ok: false }
  }

  it('#315 refuses "totalement conforme" when the same run found axe violations', () => {
    expect(() => draftAccessibilityStatement({ root: '/app', write: false, report: brokenAudit(), audit: { date: day, rate: 100 } }))
      .toThrow('prunelle: the manual audit says "totalement conforme" (rate 100) but the axe-core run in this same command found 1 violation')
    expect(draftAccessibilityStatement({ root: '/app', write: false, report: brokenAudit(), audit: { date: day, rate: 90 } }).status).toBe('partial')
    expect(draftAccessibilityStatement({ root: '/app', write: false, report: auditOf(['/']), audit: { date: day, rate: 100 } }).status).toBe('full')
  })

  it('#315 leaves the derogations and the out-of-scope contents to fill, and names the axe tags that ran', () => {
    const { content } = draftAccessibilityStatement({ root: '/app', write: false, report: { ...auditOf(['/']), tags: ['wcag2a', 'RGAAv4'] } })
    expect(content).toContain('<p>[à compléter : dérogations justifiées pour charge disproportionnée')
    expect(content).toContain('<p>[à compléter : contenus tiers ou archives hors périmètre')
    expect(content).not.toContain('Aucune.')
    expect(content).not.toContain('Aucun.')
    expect(content).toContain('règles de balises wcag2a, RGAAv4')
    expect(content).not.toContain('WCAG 2.1')
  })

  it('#315 shows what axe could not decide, the page errors and the skipped routes beside the result', () => {
    const base = auditOf(['/', '/contact'])
    const report: A11yAuditReport = {
      ...base,
      routes: [{ ...base.routes[0]!, incomplete: 2 }, { ...base.routes[1]!, incomplete: 1, pageErrors: ['TypeError: x is undefined'] }],
      skipped: ['/posts/:slug'],
    }
    const text = formatA11yReport(report)
    expect(text).toContain('3 checks axe could not decide: to check by hand.')
    expect(text).toContain('    page error: TypeError: x is undefined')
    expect(text).toContain('1 JavaScript error on the audited pages')
    expect(text).toContain('not audited: /posts/:slug (pass them with --routes to audit them)')
    expect(formatA11yReport(auditOf(['/']))).not.toContain('not audited')
  })

  it('prunelle check warns about a published statement still holding placeholders, on any site', async () => {
    const dir = statementApp()
    draftAccessibilityStatement({ root: dir })
    expect(await statementWarnings(dir)).toEqual([
      'src/routes/accessibilite.tsx:18:19: warning: [rgaa/accessibility-statement] The accessibility statement still holds "[à compléter ...]" placeholders: the RGAA requires it to name the publisher, the site it covers and the pages audited, and to give a contact for accessibility feedback; replace every placeholder in src/routes/accessibilite.tsx.',
    ])
    const filled = draftAccessibilityStatement({ root: dir, force: true, organization: 'Mairie', siteUrl: 'https://mairie.fr', contactEmail: 'a11y@mairie.fr', report: auditOf(['/']) })
    expect(await statementWarnings(dir)).toHaveLength(1)
    writeFileSync(filled.path, filled.content.replaceAll('[à compléter', '[rempli'))
    expect(await statementWarnings(dir)).toEqual([])
    draftAccessibilityStatement({ root: dir, force: true })
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { compliance: { legalNotice: false, ignore: ['rgaa/accessibility-statement'] } }\n`)
    expect(await statementWarnings(dir)).toEqual([])
    rmSync(dir, { recursive: true, force: true })
  })

  it('prunelle a11y refuses --status and a rate without its date before auditing anything', async () => {
    const dir = statementApp()
    expect(await runCli(['a11y', '--draft', '--status', 'full'], { cwd: dir })).toBe(2)
    expect(await runCli(['a11y', '--draft', '--rate', '80'], { cwd: dir })).toBe(2)
    expect(await runCli(['a11y', '--draft', '--audit-date', '2026-03-31'], { cwd: dir })).toBe(2)
    expect(await runCli(['a11y', '--draft', '--audit-date', '2026-03-31', '--rate', ''], { cwd: dir })).toBe(2)
    expect(await runCli(['a11y', '--draft', '--audit-date', '2026-03-31', '--rate', '   '], { cwd: dir })).toBe(2)
    expect(existsSync(join(dir, 'src/routes/accessibilite.tsx'))).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses an --audit-date that is not a real day instead of rolling it over (#418)', async () => {
    const dir = statementApp()
    expect(await runCli(['a11y', '--draft', '--audit-date', '2026-02-30', '--rate', '90'], { cwd: dir })).toBe(2)
    expect(await runCli(['a11y', '--draft', '--audit-date', '2026-04-31', '--rate', '90'], { cwd: dir })).toBe(2)
    expect(existsSync(join(dir, 'src/routes/accessibilite.tsx'))).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  it('dates a draft by the day in Paris, not in UTC (#418)', () => {
    expect(formatFrenchDate(new Date('2026-07-01T22:30:00Z'))).toEqual({ iso: '2026-07-02', human: '2 juillet 2026' })
    expect(formatFrenchDate(new Date('2026-01-01T22:30:00Z'))).toEqual({ iso: '2026-01-01', human: '1 janvier 2026' })
    expect(formatFrenchDate(new Date('2026-03-31T00:00:00Z'))).toEqual({ iso: '2026-03-31', human: '31 mars 2026' })
  })

  it('prunelle check warns when prunelle.config.ts still imports removed a11y() from prunelle/config (#381)', async () => {
    const dir = statementApp()
    try {
      writeFileSync(join(dir, 'prunelle.config.ts'), `import { a11y } from 'prunelle/config'\nexport default { plugins: [a11y()] }\n`)
      const res = await checkProject(dir, { skipTypecheck: true })
      expect(res.warnings.some(w => w.includes('`a11y()` was removed from prunelle/config') && w.includes('built-in CLI command'))).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to overwrite an existing statement unless --force is given (#239)', async () => {
    const dir = statementApp()
    try {
      const opts = { root: dir, organization: 'Acme', audit: { date: day, rate: 80 }, contactEmail: 'a@x.fr' }
      const first = draftAccessibilityStatement(opts)
      writeFileSync(first.path, `${readFileSync(first.path, 'utf8')}\n// HAND-WRITTEN\n`)

      // Direct API refuses without force and preserves hand-written edits
      expect(() => draftAccessibilityStatement(opts)).toThrow('prunelle: src/routes/accessibilite.tsx already exists: pass --force to overwrite it.')
      expect(readFileSync(first.path, 'utf8')).toContain('HAND-WRITTEN')

      // write: false still computes without touching disk
      expect(draftAccessibilityStatement({ ...opts, write: false }).relativePath).toBe('src/routes/accessibilite.tsx')
      expect(readFileSync(first.path, 'utf8')).toContain('HAND-WRITTEN')

      // CLI --draft refuses before auditing, naming the file and --force
      const errs: string[] = []
      const err = spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { errs.push(String(chunk)); return true })
      try {
        expect(await runCli(['a11y', '--draft'], { cwd: dir })).toBe(1)
      }
      finally {
        err.mockRestore()
      }
      expect(errs.join('')).toContain('src/routes/accessibilite.tsx')
      expect(errs.join('')).toContain('--force')
      expect(readFileSync(first.path, 'utf8')).toContain('HAND-WRITTEN')

      // force: true overwrites as before
      const overwritten = draftAccessibilityStatement({ ...opts, force: true })
      expect(overwritten.path).toBe(first.path)
      expect(readFileSync(first.path, 'utf8')).not.toContain('HAND-WRITTEN')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
