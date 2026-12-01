import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pushRanges, runPrePush, testsReached } from '../../../scripts/pre-push'

const tempDirs: string[] = []

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-pre-push-'))
  tempDirs.push(dir)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0)
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// #262
describe('testsReached', () => {
  const files = {
    'packages/prunelle/src/signals.ts': 'export const signal = 1\n',
    'packages/prunelle/src/index.ts': 'export { signal } from \'./signals\'\n',
    'packages/prunelle/src/unused.ts': 'export const unused = 1\n',
    'packages/plugin-a/src/index.tsx': 'import { signal } from \'../../prunelle/src/index\'\nexport const a = signal\n',
    'packages/prunelle/tests/signals.test.ts': 'import { signal } from \'../src/index\'\n',
    'packages/prunelle/tests/plugin-a.test.tsx': 'import { a } from \'../../plugin-a/src/index\'\n',
    'packages/prunelle/tests/size.test.ts': 'import { cap } from \'../../../scripts/size\'\nimport { x } from \'bun:test\'\n',
    'packages/prunelle/tests/helpers.ts': 'import { unused } from \'../src/unused\'\n',
    'packages/prunelle/tests/publish.test.ts': 'const SCRIPT = join(ROOT, \'scripts/publish.sh\')\n',
    'packages/prunelle/src/release.ts': 'export const run = () => Bun.spawn([\'sh\', \'scripts/publish.sh\'])\n',
    'packages/prunelle/tests/release.test.ts': 'import { run } from \'../src/release\'\n',
    'scripts/size.ts': 'export const cap = 1\n',
    'scripts/cli.ts': '#!/usr/bin/env bun\nimport { cap } from \'./size\'\n',
    'scripts/publish.sh': 'exit 0\n',
  }

  test('finds the tests that import a changed source through other modules', async () => {
    const root = project(files)
    expect(await testsReached(root, ['packages/prunelle/src/signals.ts'])).toEqual([
      'packages/prunelle/tests/plugin-a.test.tsx',
      'packages/prunelle/tests/signals.test.ts',
    ])
  })

  test('finds a test reaching a changed script, and a changed test itself', async () => {
    const root = project(files)
    expect(await testsReached(root, ['scripts/size.ts', 'packages/prunelle/tests/signals.test.ts'])).toEqual([
      'packages/prunelle/tests/signals.test.ts',
      'packages/prunelle/tests/size.test.ts',
    ])
  })

  test('finds a test naming a changed file that is run rather than imported', async () => {
    const root = project(files)
    expect(await testsReached(root, ['scripts/publish.sh'])).toEqual([
      'packages/prunelle/tests/publish.test.ts',
      'packages/prunelle/tests/release.test.ts',
    ])
  })

  test('finds no test for a source only a helper imports, a deleted file, or a doc whose guarding tests are absent', async () => {
    const root = project(files)
    expect(await testsReached(root, ['packages/prunelle/src/unused.ts', 'packages/prunelle/src/gone.ts', 'packages/prunelle/tests/gone.test.ts', 'README.md'])).toEqual([])
  })
})

// #318
describe('testsReached for files the tests read rather than import', () => {
  const guards = {
    'packages/prunelle/tests/llms-sync.test.ts': '',
    'packages/prunelle/tests/docs-cli.test.ts': '',
    'packages/prunelle/tests/hardening.test.ts': '',
    'packages/prunelle/tests/compiler-entities-svg.test.ts': '',
    'packages/prunelle/tests/ecosystem-packaging.test.ts': '',
    'packages/prunelle/tests/signals.test.ts': '',
  }

  test('an llms.txt, a docs page or a README runs the tests that hold them to the code', async () => {
    const root = project(guards)
    expect(await testsReached(root, ['packages/plugin-auth/llms.txt'])).toEqual(['packages/prunelle/tests/docs-cli.test.ts', 'packages/prunelle/tests/llms-sync.test.ts'])
    expect(await testsReached(root, ['docs/src/content/docs/plugins/auth.md', 'README.md'])).toEqual(['packages/prunelle/tests/llms-sync.test.ts'])
  })

  test('a template file runs the tests that scaffold and check the templates', async () => {
    const root = project(guards)
    expect(await testsReached(root, ['packages/prunelle/templates/app/src/routes/index.tsx'])).toEqual([
      'packages/prunelle/tests/compiler-entities-svg.test.ts',
      'packages/prunelle/tests/ecosystem-packaging.test.ts',
      'packages/prunelle/tests/hardening.test.ts',
    ])
  })
})

describe('pushRanges', () => {
  const zero = '0'.repeat(40)
  const a = 'a'.repeat(40)
  const b = 'b'.repeat(40)

  test('diffs an updated branch from the remote sha, a new branch from its base, and skips a deletion', () => {
    expect(pushRanges(`refs/heads/main ${a} refs/heads/main ${b}\nrefs/heads/new ${a} refs/heads/new ${zero}\n(delete) ${zero} refs/heads/old ${b}\n`)).toEqual([
      { base: b, head: a },
      { base: undefined, head: a },
    ])
  })
})

// #303
describe('runPrePush', () => {
  const zero = '0'.repeat(40)
  const a = 'a'.repeat(40)
  const b = 'b'.repeat(40)

  test('returns early without running check on branch deletions or empty stdin', async () => {
    const ran: string[][] = []
    const okDelete = await runPrePush(`(delete) ${zero} refs/heads/old ${b}\n`, {
      git: async () => { throw new Error('git must not run') },
      run: async (cmd) => { ran.push(cmd); return true },
    })
    const okEmpty = await runPrePush('', {
      git: async () => { throw new Error('git must not run') },
      run: async (cmd) => { ran.push(cmd); return true },
    })
    expect(okDelete).toBe(true)
    expect(okEmpty).toBe(true)
    expect(ran).toEqual([])
  })

  test('prints the --no-verify hint cleanly when git range resolution fails on a missing remote SHA', async () => {
    const errors: string[] = []
    const ran: string[][] = []
    const ok = await runPrePush(`refs/heads/main ${a} refs/heads/main ${b}\n`, {
      git: async (args) => { throw new Error(`pre-push: git ${args.join(' ')} failed`) },
      run: async (cmd) => { ran.push(cmd); return true },
      logError: msg => errors.push(msg),
    })
    expect(ok).toBe(false)
    expect(ran).toEqual([])
    expect(errors.some(line => line.includes('git diff --name-only'))).toBe(true)
    expect(errors.some(line => line.includes('git push --no-verify'))).toBe(true)
  })

  test('resolves a new branch merge-base via remote HEAD / main fallback instead of hardcoding origin/main', async () => {
    const root = project({
      'packages/prunelle/src/a.ts': 'export const a = 1\n',
      'packages/prunelle/tests/a.test.ts': 'import { a } from \'../src/a\'\n',
    })
    const triedRefs: string[] = []
    const ran: string[][] = []
    const ok = await runPrePush(`refs/heads/feat ${a} refs/heads/feat ${zero}\n`, {
      root,
      remote: 'upstream',
      tryGit: async (args) => {
        triedRefs.push(args[2]!)
        return args[2] === 'refs/remotes/upstream/HEAD' ? b : undefined
      },
      git: async (args) => {
        expect(args).toEqual(['diff', '--name-only', b, a])
        return 'packages/prunelle/src/a.ts\n'
      },
      run: async (cmd) => { ran.push(cmd); return true },
    })
    expect(ok).toBe(true)
    expect(triedRefs).toEqual(['refs/remotes/upstream/HEAD'])
    expect(ran).toEqual([
      ['bun', 'run', 'check'],
      ['bun', 'test', 'packages/prunelle/tests/a.test.ts'],
    ])
  })
})
