import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pushRanges, runPrePush, testsReached, withoutGitVars } from '../../../scripts/pre-push'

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
      checkout: async () => ({ dir: root, cleanup: async () => {} }),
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

// #389
describe('runPrePush checks the pushed head, not the working tree', () => {
  function sh(cwd: string, ...args: string[]): string {
    const proc = Bun.spawnSync(args, { cwd, env: withoutGitVars(), stdout: 'pipe', stderr: 'pipe' })
    if (proc.exitCode !== 0)
      throw new Error(`${args.join(' ')}: ${proc.stderr.toString()}`)
    return proc.stdout.toString().trim()
  }

  // A repo whose `check` fails when state.txt says bad, or when the untracked node_modules of a package or of the docs is not linked into the checked tree.
  function repo(committed: string): { dir: string, base: string, head: string } {
    const dir = project({
      'package.json': '{"name":"r","scripts":{"check":"bun check.ts"}}\n',
      'check.ts': 'import { existsSync, readFileSync } from \'node:fs\'\nif (!existsSync(\'packages/p/node_modules/dep/index.js\') || !existsSync(\'docs/node_modules/astro/index.js\')) { console.error(\'missing dep\'); process.exit(1) }\nif (readFileSync(\'state.txt\', \'utf8\').trim() === \'bad\') { console.error(\'check: state is bad\'); process.exit(1) }\n',
      'state.txt': 'start\n',
      'packages/p/index.ts': '',
      'packages/p/node_modules/dep/index.js': '',
      'docs/package.json': '{"name":"docs"}\n',
      'docs/node_modules/astro/index.js': '',
      '.gitignore': 'node_modules\n',
    })
    sh(dir, 'git', 'init', '-q', '-b', 'main')
    sh(dir, 'git', 'add', '-A')
    sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base')
    const base = sh(dir, 'git', 'rev-parse', 'HEAD')
    writeFileSync(join(dir, 'state.txt'), `${committed}\n`)
    sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'change')
    return { dir, base, head: sh(dir, 'git', 'rev-parse', 'HEAD') }
  }

  async function push(dir: string, base: string, head: string): Promise<{ ok: boolean, errors: string[] }> {
    const errors: string[] = []
    const ok = await runPrePush(`refs/heads/main ${head} refs/heads/main ${base}\n`, { root: dir, logError: msg => errors.push(msg) })
    return { ok, errors }
  }

  test('clean pushed commits go through despite broken uncommitted edits', async () => {
    const { dir, base, head } = repo('good')
    writeFileSync(join(dir, 'state.txt'), 'bad\n')
    expect((await push(dir, base, head)).ok).toBe(true)
  })

  test('a broken pushed commit is refused despite an uncommitted fix, with the --no-verify hint', async () => {
    const { dir, base, head } = repo('bad')
    writeFileSync(join(dir, 'state.txt'), 'good\n')
    const { ok, errors } = await push(dir, base, head)
    expect(ok).toBe(false)
    expect(errors.some(line => line.includes('git push --no-verify'))).toBe(true)
  })

  test('a clean working tree gives the same result, and the temporary tree is removed', async () => {
    const good = repo('good')
    expect((await push(good.dir, good.base, good.head)).ok).toBe(true)
    const bad = repo('bad')
    expect((await push(bad.dir, bad.base, bad.head)).ok).toBe(false)
    for (const { dir } of [good, bad])
      expect(sh(dir, 'git', 'worktree', 'list').split('\n')).toHaveLength(1)
  })

  // A real push runs this hook with GIT_DIR set, and the hook's tests build repos of their own: a git variable reaching them writes into the real repo.
  test('a GIT_DIR in the environment reaches neither the fixture repos nor the checks the hook runs', async () => {
    const outer = project({ 'a.txt': 'outer\n' })
    sh(outer, 'git', 'init', '-q', '-b', 'main')
    sh(outer, 'git', 'add', '-A')
    sh(outer, 'git', '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-qm', 'outer')
    const outerHead = sh(outer, 'git', 'rev-parse', 'HEAD')
    const leaked = { ...process.env, GIT_DIR: join(outer, '.git') }
    const tests = Bun.spawn([process.execPath, 'test', import.meta.path, '-t', 'clean pushed commits go through'], { env: leaked, stdout: 'pipe', stderr: 'pipe' })
    expect(await tests.exited).toBe(0)
    expect(sh(outer, 'git', 'rev-parse', 'HEAD')).toBe(outerHead)

    const { dir, base } = repo('good')
    const seen = join(outer, 'seen.txt')
    writeFileSync(join(dir, 'check.ts'), `require('node:fs').writeFileSync(${JSON.stringify(seen)}, process.env.GIT_DIR ?? 'none')\n`)
    sh(dir, 'git', '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'record the env')
    const head = sh(dir, 'git', 'rev-parse', 'HEAD')
    const script = join(dir, 'hook.ts')
    writeFileSync(script, `import { runPrePush } from ${JSON.stringify(join(import.meta.dir, '../../../scripts/pre-push'))}
await runPrePush('refs/heads/main ${head} refs/heads/main ${base}\\n', { root: ${JSON.stringify(dir)} })
`)
    const hook = Bun.spawn([process.execPath, script], { cwd: dir, env: { ...process.env, GIT_DIR: join(dir, '.git') }, stdout: 'pipe', stderr: 'pipe' })
    await hook.exited
    expect(readFileSync(seen, 'utf8')).toBe('none')
  }, 30_000)

  test('Ctrl-C during the check removes the temporary tree before the hook exits', async () => {
    const { dir, base, head } = repo('good')
    const script = join(dir, 'interrupt.ts')
    writeFileSync(script, `import { runPrePush } from ${JSON.stringify(join(import.meta.dir, '../../../scripts/pre-push'))}
await runPrePush('refs/heads/main ${head} refs/heads/main ${base}\\n', { root: ${JSON.stringify(dir)}, run: async () => { console.log('running'); return await new Promise<boolean>(() => { setTimeout(() => {}, 60_000) }) } })
`)
    const child = Bun.spawn([process.execPath, script], { cwd: dir, env: withoutGitVars(), stdout: 'pipe', stderr: 'inherit' })
    const reader = child.stdout.getReader()
    let out = ''
    while (!out.includes('running'))
      out += new TextDecoder().decode((await reader.read()).value)
    expect(sh(dir, 'git', 'worktree', 'list').split('\n')).toHaveLength(2)
    child.kill('SIGINT')
    expect(await child.exited).toBe(130)
    expect(sh(dir, 'git', 'worktree', 'list').split('\n')).toHaveLength(1)
  })
})
