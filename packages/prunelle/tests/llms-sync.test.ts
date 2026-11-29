// Regression tests for #3609: every public export of prunelle and prunelle/server stays
// documented in packages/prunelle/llms.txt, and every first-party package ships their own llms.txt.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Glob } from 'bun'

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

  test('all 19 workspace packages declare llms.txt in files, ship a non-empty llms.txt, and pack it', async () => {
    const pkgPaths: string[] = []
    for await (const p of new Glob('packages/*/package.json').scan(REPO_ROOT))
      pkgPaths.push(p)
    pkgPaths.sort()
    expect(pkgPaths.length).toBe(19)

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
      expect(pack.stdout.toString()).toMatch(/packed [\d.]+K?B llms\.txt/)
    }
  })
})

describe('#247 quoted page weights follow scripts/bundle-weight.json', () => {
  test('the README and docs figures equal the recorded bench-app weights', async () => {
    const { figureEdits } = await import('../../../scripts/weight-figures')
    const weights = await Bun.file(join(REPO_ROOT, 'scripts/bundle-weight.json')).json()
    const stale = (await figureEdits(weights)).map(edit => edit.file)
    expect(stale, 'run `bun run bench:weight --update` to rewrite them').toEqual([])
  })

  test('formats a weight in KB of 1,024 B', async () => {
    const { formatKb } = await import('../../../scripts/weight-figures')
    expect(formatKb(4199)).toBe('4.10 KB')
    expect(formatKb(8540)).toBe('8.34 KB')
  })

  test('the configuration-and-security docs page quotes DEFAULT_CSP and DEFAULT_PERMISSIONS_POLICY as exported', async () => {
    const { DEFAULT_CSP, DEFAULT_PERMISSIONS_POLICY } = await import('../src/server/security')
    const page = readFileSync(join(REPO_ROOT, 'docs/src/content/docs/core/configuration-and-security.md'), 'utf8')
    expect(page).toContain(`(\`${DEFAULT_CSP}\`)`)
    expect(page).toContain(`(\`${DEFAULT_PERMISSIONS_POLICY}\`)`)
  })
})
