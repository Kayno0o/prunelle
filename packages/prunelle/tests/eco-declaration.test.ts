import type { BundleReport, RouteBundleMetrics } from '../src/build/report'
import type { EcoFacts } from '../src/eco/index'
import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkProject } from '../src/cli/check'
import { runCli } from '../src/cli/index'
import { draftEcoDeclaration, evaluateEcoCriteria, runEco } from '../src/eco/index'

const PRUNELLE_PKG_DIR = resolve(import.meta.dir, '..')
const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs)
    rmSync(dir, { recursive: true, force: true })
})

const route = (path: string, jsGzip: number, requests?: number, external?: number): RouteBundleMetrics => ({
  path,
  jsRaw: jsGzip * 3,
  jsGzip,
  cssRaw: 0,
  cssGzip: 0,
  jsFiles: jsGzip === 0 ? 0 : 1,
  cssFiles: 0,
  fonts: 0,
  firstLoad: 0,
  islands: [],
  ecoIndex: requests === undefined
    ? undefined
    : { grade: 'A', score: 90, dom: 40, requests, weightBytes: 20_000, ghgGrams: 1.2, waterCl: 1.8, ...(external !== undefined ? { external } : {}) },
})
const report: BundleReport = { routes: [route('/', 0, 12), route('/app', 4_000, 30)], totalJsGzip: 4_000, totalCssGzip: 0, topModules: [] }
const base: EcoFacts = { report, warnings: [], assetPrefix: '/_pru', compress: true, firstLoadBudget: undefined }
const evidence = (facts: EcoFacts, id: string): string => evaluateEcoCriteria(facts).find(c => c.id === id)!.evidence

describe('#315 prunelle eco prefills what it saw and leaves every verdict to a person', () => {
  test('no criterion carries a verdict, whatever the app', () => {
    const warned = { ...base, warnings: ['src/routes/index.tsx:3:10: warning: [rgesn/autoplay] <video autoplay> in index.tsx downloads ...'] }
    for (const facts of [base, warned, { ...base, compress: false }, { ...base, firstLoadBudget: 1 }])
      expect(evaluateEcoCriteria(facts).filter(c => 'verdict' in c)).toEqual([])
  })

  test('the drafted page leaves each evaluation blank and never writes Validé', () => {
    const { content } = draftEcoDeclaration({ root: tmpdir(), facts: base, write: false })
    expect(content).not.toContain('<dd>Validé')
    expect(content).not.toContain('<dd>Non validé')
    expect(content.match(/<dt>Évaluation<\/dt><dd>\[à compléter : Validé, Non validé ou Non applicable\]<\/dd>/g)).toHaveLength(6)
  })

  test('a clean lint says what it cannot see', () => {
    for (const id of ['4.1', '4.4']) {
      expect(evidence(base, id)).toContain('valeurs dynamiques')
      expect(evidence(base, id)).toContain('composants')
      expect(evidence(base, id)).toContain('prunelle-ignore')
    }
  })

  test('with no prerendered page it claims nothing about JavaScript, requests or domains', () => {
    const empty: EcoFacts = { ...base, report: { ...report, routes: [] } }
    expect(evidence(empty, '6.5')).toStartWith('Aucune page n\'est prérendue')
    expect(evidence(empty, '6.5')).not.toContain('JavaScript ;')
    expect(evidence(empty, '6.7')).toContain('Aucune page n\'est prérendue')
    expect(evidence(empty, '6.7')).not.toContain('servis par le domaine des pages')
  })

  test('the measures table says the EcoIndex is a static estimate', () => {
    const { content } = draftEcoDeclaration({ root: tmpdir(), facts: base, write: false })
    expect(content).toContain('Estimation statique de l\'EcoIndex')
  })

  test('the declaration is a French page whatever the app\'s lang, <title> included', () => {
    const { content } = draftEcoDeclaration({ root: tmpdir(), facts: base, write: false })
    expect(content).toContain('export const prerender = true\n// Rédigée en français quelle que soit la langue du site : `lang` donne à toute la page, <title> compris, la langue de son texte.\nexport const lang = \'fr\'\n')
  })

  test('#412 a second draft refuses to overwrite a completed declaration unless forced', () => {
    const root = mkdtempSync(join(tmpdir(), 'prunelle-412-'))
    tempDirs.push(root)
    const { path } = draftEcoDeclaration({ root, facts: base })
    writeFileSync(path, 'hand-completed')
    expect(() => draftEcoDeclaration({ root, facts: base })).toThrow('already exists: pass --force')
    expect(readFileSync(path, 'utf8')).toBe('hand-completed')
    draftEcoDeclaration({ root, facts: base, force: true })
    expect(readFileSync(path, 'utf8')).not.toBe('hand-completed')
  })
})

describe('#123 prunelle eco reports what it measured of the RGESN 2024 criteria', () => {
  test('without a weight cap 6.1 says none is set, and 6.5 counts the pages with no JavaScript', () => {
    expect(evidence(base, '6.1')).toBe('Aucun poids maximum par écran n\'est fixé.')
    expect(evidence(base, '6.5')).toStartWith('1 page sur 2 n\'envoie aucun JavaScript ;')
    expect(evidence({ ...base, report: { ...report, routes: [route('/', 0, 1), route('/a', 0)] } }, '6.5')).toStartWith('Aucune page n\'envoie de JavaScript. [à compléter')
  })

  test('an autoplaying video and a third-party URL are named in 4.1 and 4.4, each file once', () => {
    const warnings = [
      'src/routes/index.tsx:3:10: warning: [rgesn/autoplay] <video autoplay> in index.tsx downloads ...',
      'src/routes/index.tsx:9:10: warning: [rgesn/autoplay] <video autoplay> in index.tsx downloads ...',
      'src/components/Map.tsx:2:5: warning: [rgpd/third-party-url] https://maps.example.com ...',
      'src/routes/about.tsx:1:1: warning: [rgesn/img-size] <img> in about.tsx ...',
    ]
    expect(evidence({ ...base, warnings }, '4.1')).toStartWith('Une lecture automatique reste dans : src/routes/index.tsx.')
    expect(evidence({ ...base, warnings }, '4.4')).toStartWith('Des ressources tierces se chargent sans consentement dans : src/components/Map.tsx.')
    expect(evidence({ ...base, warnings: warnings.slice(3) }, '4.1')).toStartWith('prunelle check ne signale aucune lecture automatique')
    expect(evidence({ ...base, warnings: warnings.slice(3) }, '4.4')).toStartWith('prunelle check ne signale aucune ressource tierce')
  })

  test('a weight cap writes its size and the busiest page\'s requests, leaving the request limit to fill', () => {
    const capped = { ...base, firstLoadBudget: 512_000 }
    expect(evidence(capped, '6.1')).toBe('Le premier chargement de chaque page est plafonné à 500 Kio, vérifié à chaque build. La page la plus sollicitée fait 30 requêtes ; [à compléter : limite de requêtes par écran].')
    expect(evidence({ ...capped, report: { ...report, routes: [route('/', 0, 1)] } }, '6.1')).toContain('fait 1 requête ;')
  })

  test('the declaration leaves its own page out of the sample it measures', () => {
    const withOwn = { ...report, routes: [route('/', 0, 12), route('/ecoconception', 0, 99)] }
    const { content, criteria } = draftEcoDeclaration({ root: tmpdir(), facts: { ...base, report: withOwn, firstLoadBudget: 1 }, write: false })
    expect(content).toContain('<dt>Échantillon de pages</dt>\n          <dd>/</dd>')
    expect(content).not.toContain('<code>/ecoconception</code>')
    expect(criteria.find(c => c.id === '6.1')!.evidence).toContain('fait 12 requêtes')
  })

  test('compress: false is reported in 6.3, and assets on another origin in 6.7', () => {
    expect(evidence({ ...base, compress: false }, '6.3')).toContain('compress: false')
    expect(evidence(base, '6.3')).toContain('minifiés')
    expect(evidence({ ...base, assetPrefix: 'https://cdn.example.com/_pru' }, '6.7')).toContain('un autre domaine')
    expect(evidence(base, '6.7')).not.toContain('un autre domaine')
    expect(evidence({ ...base, assetPrefix: '//cdn.example.com/_pru' }, '6.7')).toBe('Les scripts et feuilles de style sont servis depuis //cdn.example.com/_pru, un autre domaine que celui des pages.')
  })

  test('#217 says 4.1 and 4.4 were not checked when their check rule is in compliance.ignore', () => {
    const ignoredBoth: EcoFacts = { ...base, ignoredRules: ['rgesn/autoplay', 'rgpd/third-party-url'] }
    expect(evidence(ignoredBoth, '4.1')).toContain('rgesn/autoplay')
    expect(evidence(ignoredBoth, '4.1')).toContain('[à compléter')
    expect(evidence(ignoredBoth, '4.4')).toContain('rgpd/third-party-url')
    expect(evidence(ignoredBoth, '4.4')).toContain('[à compléter')
    expect(evidence({ ...base, ignoredRules: ['rgesn/autoplay'] }, '4.4')).toStartWith('prunelle check ne signale aucune ressource tierce')
  })

  test('#217 reads 6.7 against site origin and ecoIndex.external', () => {
    const sameOrigin: EcoFacts = { ...base, site: 'https://exemple.fr', assetPrefix: 'https://exemple.fr/_pru' }
    const other = (facts: EcoFacts): boolean => evidence(facts, '6.7').includes('un autre domaine')
    expect(other(sameOrigin)).toBe(false)
    expect(other({ ...base, site: 'https://exemple.fr', assetPrefix: '//exemple.fr/_pru' })).toBe(false)
    expect(other({ ...base, site: 'https://exemple.fr', assetPrefix: 'https://cdn.exemple.fr/_pru' })).toBe(true)
    expect(other({ ...base, site: 'https://exemple.fr', assetPrefix: 'http://exemple.fr/_pru' })).toBe(true)

    const withExternal: EcoFacts = {
      ...sameOrigin,
      report: { ...report, routes: [route('/', 0, 12, 0), route('/app', 0, 15, 2)] },
    }
    expect(other(withExternal)).toBe(true)
    expect(evidence(withExternal, '6.7')).toContain('/app')
  })

  test('#217 resolves ownPath against a custom routesDir', () => {
    const withOwn = { ...report, routes: [route('/', 0, 12), route('/ecoconception', 0, 99)] }
    const { content, relativePath, criteria } = draftEcoDeclaration({
      root: tmpdir(),
      outPath: 'src/pages/ecoconception.tsx',
      routesDir: 'src/pages',
      facts: { ...base, report: withOwn, firstLoadBudget: 1 },
      write: false,
    })
    expect(relativePath).toBe('src/pages/ecoconception.tsx')
    expect(content).toContain('<dt>Échantillon de pages</dt>\n          <dd>/</dd>')
    expect(content).not.toContain('<code>/ecoconception</code>')
    expect(criteria.find(c => c.id === '6.1')!.evidence).toContain('fait 12 requêtes')
  })
})

describe('#217 runEco threads compliance.ignore, site and routesDir from prunelle.config.ts', () => {
  test('respects ignored rules, same-origin assetPrefix and custom routesDir across consecutive runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-217-eco-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/pages'), { recursive: true })
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
    writeFileSync(join(dir, 'src/pages/index.tsx'), 'export const prerender = true\nexport default function Home() { return <main><h1>Accueil</h1></main> }\n')
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'fr', site: 'https://exemple.fr', assetPrefix: 'https://exemple.fr/_pru', routesDir: 'src/pages', compliance: { legalNotice: false, ignore: ['rgesn/autoplay'] } }\n`)

    const first = await runEco({ root: dir, declaration: '' })
    expect(first.declaration?.relativePath).toBe('src/pages/ecoconception.tsx')
    expect(first.criteria.find(c => c.id === '4.1')?.evidence).toContain('rgesn/autoplay')
    expect(first.criteria.find(c => c.id === '4.4')?.evidence).toStartWith('prunelle check ne signale aucune ressource tierce')
    expect(first.criteria.find(c => c.id === '6.7')?.evidence).not.toContain('un autre domaine')

    const second = await runEco({ root: dir, declaration: '', force: true })
    expect(second.declaration?.content).toContain('<dt>Échantillon de pages</dt>\n          <dd>/</dd>')
    expect(second.declaration?.content).not.toContain('<code>/ecoconception</code>')
  })
})

describe('#123 prunelle eco --declaration drafts the page and prunelle check holds it to its placeholders', () => {
  test('the page carries the build\'s EcoIndex and the verdicts, passes prunelle check but for its placeholders, and stops warning once they are filled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-123-eco-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'import { Head } from \'prunelle\'\nexport const prerender = true\nexport default function Home() { return <main><Head><title>Accueil</title></Head><h1>Accueil</h1></main> }\n')
    writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'fr', budget: { firstLoad: '200kb' }, compliance: { legalNotice: false } }\n`)
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await runCli(['eco', '--declaration', '--service', 'Mon service', '--contact', 'eco@example.fr'], { cwd: dir })).toBe(0)
      expect(log.mock.calls.flat().join('\n')).toContain('prunelle eco: drafted the RGESN 2024 eco-design declaration at src/routes/ecoconception.tsx')
    }
    finally {
      log.mockRestore()
    }
    const page = readFileSync(join(dir, 'src/routes/ecoconception.tsx'), 'utf8')
    expect(page).toContain('<strong>Mon service</strong> s\'inscrit dans une démarche d\'écoconception')
    expect(page).toContain('<a href="mailto:eco@example.fr">eco@example.fr</a>')
    expect(page).toMatch(/<tr><th scope="row"><code>\/<\/code><\/th><td>A \(\d+\)<\/td><td>[\d,]+ ko<\/td><td>\d+<\/td><td>[\d,]+<\/td><td>[\d,]+<\/td><\/tr>/)
    expect(page).toContain('<dt>Justification</dt><dd>Le premier chargement de chaque page est plafonné à 200 Kio, vérifié à chaque build.')

    const checked = await checkProject(dir, { skipTypecheck: true })
    expect(checked.errors).toEqual([])
    expect(checked.warnings).toEqual([expect.stringMatching(/^src\/routes\/ecoconception\.tsx:\d+:\d+: warning: \[rgesn\/declaration\] The eco-design declaration still holds "\[à compléter \.\.\.\]" placeholders: the RGESN 2024 asks/)])

    writeFileSync(join(dir, 'src/routes/ecoconception.tsx'), page.replaceAll('[à compléter', '[rempli'))
    expect((await checkProject(dir, { skipTypecheck: true })).warnings).toEqual([])
  })
})
