// Regression tests for #3609: every public export of prunelle and prunelle/server stays
// documented in packages/prunelle/llms.txt, and every first-party package ships their own llms.txt.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Glob } from 'bun'
import { isExperimentalPackage } from '../src/cli/check-tiers'

const REPO_ROOT = resolve(import.meta.dir, '../../..')
const CORE_LLMS_PATH = join(REPO_ROOT, 'packages/prunelle/llms.txt')

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

describe('#3609 llms.txt export sync & first-party package coverage', () => {
  test('every public value export of prunelle and prunelle/server is documented in packages/prunelle/llms.txt', async () => {
    const llms = readFileSync(CORE_LLMS_PATH, 'utf8')
    const coreMod = await import('../src/index')
    const serverMod = await import('../src/server/public')

    const coreExports = Object.keys(coreMod).sort()
    const serverExports = Object.keys(serverMod).sort()
    expect(coreExports.length).toBeGreaterThan(0)
    expect(serverExports.length).toBeGreaterThan(0)

    const missingCore = coreExports.filter(name => !new RegExp(`\\b${escapeRe(name)}\\b`).test(llms))
    const missingServer = serverExports.filter(name => !new RegExp(`\\b${escapeRe(name)}\\b`).test(llms))

    expect(missingCore).toEqual([])
    expect(missingServer).toEqual([])
  })

  test('all 21 workspace packages declare llms.txt in files, ship a non-empty llms.txt, and pack it', async () => {
    const pkgPaths: string[] = []
    for await (const p of new Glob('packages/*/package.json').scan(REPO_ROOT))
      pkgPaths.push(p)
    pkgPaths.sort()
    expect(pkgPaths.length).toBe(21)

    const coreLlms = readFileSync(CORE_LLMS_PATH, 'utf8')

    for (const rel of pkgPaths) {
      const pkgDir = dirname(join(REPO_ROOT, rel))
      const pkg = JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf8')) as {
        name: string
        files?: string[]
      }

      expect(pkg.files).toContain('llms.txt')

      const llmsFile = join(pkgDir, 'llms.txt')
      expect(existsSync(llmsFile)).toBe(true)
      const content = readFileSync(llmsFile, 'utf8').trim()
      expect(content.length).toBeGreaterThan(100)
      if (pkg.name !== 'prunelle') {
        expect(content).toContain(pkg.name)
        expect(coreLlms).toContain(`node_modules/${pkg.name}/llms.txt`)
      }

      const pack = Bun.spawnSync(['bun', 'pm', 'pack', '--dry-run'], {
        cwd: pkgDir,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      expect(pack.exitCode).toBe(0)
      expect(Bun.stripANSI(pack.stdout.toString())).toMatch(/packed [\d.]+K?B llms\.txt/)
    }
  })
})

describe('#317 quoted benchmark figures follow bench-compare/results.json', () => {
  test('the README, the benchmarks page and the landing hold the tables the last run wrote', async () => {
    const { publishEdits } = await import('../../../bench-compare/publish')
    const { readResults } = await import('../../../bench-compare/results')
    const stale = (await publishEdits(await readResults())).map(edit => edit.file)
    expect(stale, 'run `bun bench-compare/publish.ts` to rewrite them, or `bun run bench:compare` to measure again').toEqual([])
  })

  test('the README opening line quotes the products page JS the last run sent', async () => {
    const { readResults } = await import('../../../bench-compare/results')
    const { kilobytes } = await import('../../../bench-compare/format')
    const prunelle = (await readResults()).apps.find(app => app.app === 'prunelle')!
    expect(readFileSync(join(REPO_ROOT, 'README.md'), 'utf8').split('\n')[3]).toContain(`ships ${kilobytes(prunelle.products.js.sent)} of JS over the network`)
  })

  test('the configuration-and-security docs page quotes DEFAULT_CSP and DEFAULT_PERMISSIONS_POLICY as exported', async () => {
    const { DEFAULT_CSP, DEFAULT_PERMISSIONS_POLICY } = await import('../src/server/security')
    const page = readFileSync(join(REPO_ROOT, 'docs/src/content/docs/core/configuration-and-security.md'), 'utf8')
    expect(page).toContain(`(\`${DEFAULT_CSP}\`)`)
    expect(page).toContain(`(\`${DEFAULT_PERMISSIONS_POLICY}\`)`)
  })
})

describe('#501 every package states the same tier everywhere an app reads it', () => {
  const STABLE = ['prunelle', '@prunellejs/content', '@prunellejs/i18n', '@prunellejs/icons', '@prunellejs/images', '@prunellejs/seo', '@prunellejs/tailwind', '@prunellejs/ui']

  test('its llms.txt, the README table, the docs table and prunelle check agree', async () => {
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    const ecosystem = readFileSync(join(REPO_ROOT, 'docs/src/content/docs/plugins/ecosystem.md'), 'utf8')
    const disagree: string[] = []
    for await (const rel of new Glob('packages/*/package.json').scan(REPO_ROOT)) {
      const { name } = JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf8')) as { name: string }
      const tier = STABLE.includes(name) ? 'stable' : 'experimental'
      const row = new RegExp(`^\\| (?:\\*\\*)?\`${escapeRe(name)}\`(?:\\*\\*)? \\| ${tier} \\|`, 'm')
      if (!readFileSync(join(REPO_ROOT, dirname(rel), 'llms.txt'), 'utf8').includes(`\nTier: ${tier}. `))
        disagree.push(`${name} llms.txt`)
      if (!row.test(readme))
        disagree.push(`${name} README.md`)
      if (!row.test(ecosystem))
        disagree.push(`${name} ecosystem.md`)
      if (isExperimentalPackage(name) !== (tier === 'experimental'))
        disagree.push(`${name} check-tiers.ts`)
    }
    expect(disagree).toEqual([])
  })
})
