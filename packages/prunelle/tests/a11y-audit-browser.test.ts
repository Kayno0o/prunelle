// Chromium E2E tests for the built-in `prunelle a11y` CLI command, axe-core + Chromium route audit, and accessibility declaration drafter (#18, #381).

import { beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditAccessibility, draftAccessibilityStatement, formatA11yReport } from '../src/a11y/index'
import { checkProject } from '../src/cli/check'
import { builtinCommands } from '../src/cli/commands'
import { runCli } from '../src/cli/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-a11y-')

describe('built-in prunelle a11y command, RGAA 4.1 audit & declaration draft in Chromium (#18, #381)', () => {
  let appDir: string

  beforeAll(() => {
    appDir = fixtures.makeApp({
      'prunelle.config.ts': `
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  lang: 'fr',
  site: 'https://exemple.fr',
  compliance: {
    publicBody: true,
    legalNotice: false,
  },
})
`,
      // Interactive island to ensure dist/client/ emits JS chunks and never bundles a11y/axe-core/playwright-core
      'src/components/Counter.tsx': `
import { signal } from 'prunelle'

export function Counter() {
  const count = signal(0)
  return <button type="button" onClick={() => count.value++}>Compteur : {count.value}</button>
}
`,
      // Clean, accessible prerendered route (0 axe-core violations)
      'src/routes/index.tsx': `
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
`,
      // Intentionally inaccessible prerendered route (missing img alt, empty button name, unlabeled input)
      'src/routes/broken.tsx': `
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
`,
    }, { prefix: 'prunelle-a11y-e2e-', linkWorkspace: true })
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
    const draftDir = fixtures.makeApp({
      'prunelle.config.ts': `
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  lang: 'fr',
  site: 'https://mairie.exemple.fr',
  compliance: {
    publicBody: true,
    legalNotice: false,
  },
})
`,
      'src/routes/index.tsx': `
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
`,
    }, { prefix: 'prunelle-a11y-draft-', linkWorkspace: true })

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
})
