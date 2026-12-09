// The git pre-push hook: runs `bun run check`, then the test files that import a source the pushed commits change.
//   bun scripts/pre-push.ts < <git's pre-push lines>

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { Glob } from 'bun'

const ROOT = resolve(import.meta.dir, '..')
const ZERO_SHA = /^0+$/
const SHEBANG = /^#!.*/
const SOURCE_FILES = ['packages/*/{src,tests}/**/*.{ts,tsx}', 'scripts/*.ts']
const TEST_FILE = /^packages\/[^/]+\/tests\/.*\.test\.tsx?$/
const EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']

// Files the tests read rather than import, and the tests that hold them to the code.
const READ_BY_TESTS: readonly [RegExp, readonly string[]][] = [
  [/(?:^|\/)llms\.txt$/, ['llms-sync.test.ts', 'docs-cli.test.ts']],
  [/^docs\/src\/content\/|(?:^|\/)README\.md$/, ['llms-sync.test.ts']],
  [/^packages\/prunelle\/templates\//, ['hardening.test.ts', 'compiler-entities-svg.test.ts', 'ecosystem-packaging.test.ts']],
]

/** The commit ranges of git's pre-push lines; `base` is undefined for a new branch. */
export function pushRanges(lines: string): { base: string | undefined, head: string }[] {
  const ranges: { base: string | undefined, head: string }[] = []
  for (const line of lines.split('\n')) {
    const [, head, , remote] = line.trim().split(' ')
    if (head === undefined || remote === undefined || ZERO_SHA.test(head))
      continue
    ranges.push({ base: ZERO_SHA.test(remote) ? undefined : remote, head })
  }
  return ranges
}

function resolveImport(root: string, from: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.'))
    return undefined
  const base = join(root, dirname(from), specifier)
  for (const extension of EXTENSIONS) {
    if (existsSync(base + extension) && (extension !== '' || /\.tsx?$/.test(base)))
      return relative(root, base + extension)
  }
  return undefined
}

/** The test files under `root` that import one of `changed` (repo-relative paths), directly or through other modules, plus the changed test files. */
export async function testsReached(root: string, changed: readonly string[]): Promise<string[]> {
  const transpilers = { ts: new Bun.Transpiler({ loader: 'ts' }), tsx: new Bun.Transpiler({ loader: 'tsx' }) }
  const importers = new Map<string, string[]>()
  const texts = new Map<string, string>()
  for (const pattern of SOURCE_FILES) {
    for await (const file of new Glob(pattern).scan(root)) {
      const transpiler = file.endsWith('.tsx') ? transpilers.tsx : transpilers.ts
      const text = (await Bun.file(join(root, file)).text()).replace(SHEBANG, '')
      texts.set(file, text)
      for (const { path } of transpiler.scanImports(text)) {
        const target = resolveImport(root, file, path)
        if (target !== undefined)
          importers.set(target, [...(importers.get(target) ?? []), file])
      }
    }
  }
  // A shell script or fixture is run, not imported: the module running it names its path.
  for (const file of changed.filter(path => !/\.tsx?$/.test(path))) {
    for (const [runner, text] of texts) {
      if (text.includes(`'${file}'`))
        importers.set(file, [...(importers.get(file) ?? []), runner])
    }
  }
  const reached = new Set<string>()
  const queue = [...changed, ...changed.flatMap(file => READ_BY_TESTS.filter(([pattern]) => pattern.test(file)).flatMap(([, tests]) => tests.map(test => `packages/prunelle/tests/${test}`)))]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (reached.has(file))
      continue
    reached.add(file)
    queue.push(...(importers.get(file) ?? []))
  }
  return [...reached].filter(file => TEST_FILE.test(file) && existsSync(join(root, file))).sort()
}

const REFUSED_HINT = 'pre-push: the push is refused; fix the failure above, or skip this check with git push --no-verify'

async function git(args: string[], cwd = ROOT): Promise<string> {
  const proc = Bun.spawn(['git', ...args], { cwd, env: withoutGitVars(), stdout: 'pipe', stderr: 'inherit' })
  const out = await new Response(proc.stdout).text()
  if (await proc.exited !== 0)
    throw new Error(`pre-push: git ${args.join(' ')} failed`)
  return out
}

async function tryGit(args: string[], cwd = ROOT): Promise<string | undefined> {
  const proc = Bun.spawn(['git', ...args], { cwd, env: withoutGitVars(), stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(proc.stdout).text()
  return await proc.exited === 0 ? out : undefined
}

async function resolveMergeBase(head: string, tryGitFn: (args: string[]) => Promise<string | undefined>, remote = 'origin'): Promise<string> {
  const candidates = remote === 'origin'
    ? ['refs/remotes/origin/HEAD', 'origin/main', 'main']
    : [`refs/remotes/${remote}/HEAD`, `${remote}/main`, 'refs/remotes/origin/HEAD', 'origin/main', 'main']
  for (const ref of candidates) {
    const sha = (await tryGitFn(['merge-base', head, ref]))?.trim()
    if (sha !== undefined && sha !== '')
      return sha
  }
  throw new Error(`pre-push: could not find a merge-base for ${head} against ${candidates.join(', ')}`)
}

/** The environment without the GIT_* variables git hands its hooks, so a check or a test that runs git in a folder of its own never writes into this repo. */
export function withoutGitVars(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !key.startsWith('GIT_'))
      out[key] = value
  }
  return out
}

async function run(command: string[], cwd = ROOT): Promise<boolean> {
  console.log(`pre-push: ${command.join(' ')}`)
  return await Bun.spawn(command, { cwd, env: withoutGitVars(), stdio: ['ignore', 'inherit', 'inherit'] }).exited === 0
}

/** A tree of the repo at a pushed head, plus the cleanup that removes it. */
export interface Checkout {
  dir: string
  cleanup: () => Promise<void>
}

/** Mirrors every `node_modules` entry of `source` into `target`: a link is copied as it is, so a workspace link such as `prunelle -> ../packages/prunelle` points inside `target`, and a folder is linked to the checkout's own. */
function linkModules(source: string, target: string): void {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    symlinkSync(entry.isSymbolicLink() ? readlinkSync(from) : from, join(target, entry.name))
  }
}

/** A temporary worktree at `head` that reuses the checkout's installed `node_modules`, so no install runs per push. */
async function checkoutHead(root: string, head: string): Promise<Checkout> {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-pre-push-head-'))
  // Ctrl-C during the push kills the hook before any `finally`: the tree goes first.
  const interrupted = (signal: NodeJS.Signals): void => {
    void cleanup().then(() => process.exit(signal === 'SIGINT' ? 130 : 143))
  }
  const cleanup = async (): Promise<void> => {
    process.off('SIGINT', interrupted)
    process.off('SIGTERM', interrupted)
    await tryGit(['worktree', 'remove', '--force', dir], root)
    rmSync(dir, { recursive: true, force: true })
    await tryGit(['worktree', 'prune'], root)
  }
  process.once('SIGINT', interrupted)
  process.once('SIGTERM', interrupted)
  try {
    await git(['worktree', 'add', '--detach', '--force', dir, head], root)
    const packages = existsSync(join(root, 'packages')) ? readdirSync(join(root, 'packages')).map(name => join('packages', name)) : []
    const homes = ['', 'docs', ...packages]
    for (const home of homes) {
      if (existsSync(join(root, home, 'node_modules')) && existsSync(join(dir, home)))
        linkModules(join(root, home, 'node_modules'), join(dir, home, 'node_modules'))
    }
  }
  catch (err) {
    await cleanup()
    throw err
  }
  return { dir, cleanup }
}

export interface RunPrePushOptions {
  root?: string | undefined
  remote?: string | undefined
  git?: ((args: string[]) => Promise<string>) | undefined
  tryGit?: ((args: string[]) => Promise<string | undefined>) | undefined
  run?: ((command: string[], cwd: string) => Promise<boolean>) | undefined
  checkout?: ((head: string) => Promise<Checkout>) | undefined
  logError?: ((message: string) => void) | undefined
}

/** Runs the pre-push check for git's stdin lines; returns `true` when the push may proceed. */
export async function runPrePush(stdin: string, options: RunPrePushOptions = {}): Promise<boolean> {
  const ranges = pushRanges(stdin)
  if (ranges.length === 0)
    return true
  const root = options.root ?? ROOT
  const gitFn = options.git ?? (args => git(args, root))
  const tryGitFn = options.tryGit ?? (args => tryGit(args, root))
  const runFn = options.run ?? run
  const checkoutFn = options.checkout ?? (head => checkoutHead(root, head))
  const logError = options.logError ?? (message => console.error(message))
  // Each pushed head is checked in a tree of its own commit, so the working tree (another session's edits included) neither fails nor rescues the push.
  const changedByHead = new Map<string, Set<string>>()
  try {
    for (const { base, head } of ranges) {
      const from = base ?? await resolveMergeBase(head, tryGitFn, options.remote)
      const changed = changedByHead.get(head) ?? new Set<string>()
      changedByHead.set(head, changed)
      for (const file of (await gitFn(['diff', '--name-only', from, head])).split('\n')) {
        if (file !== '')
          changed.add(file)
      }
    }
  }
  catch (err) {
    logError(err instanceof Error ? err.message : String(err))
    logError(REFUSED_HINT)
    return false
  }
  for (const [head, changed] of changedByHead) {
    let tree: Checkout
    try {
      tree = await checkoutFn(head)
    }
    catch (err) {
      logError(err instanceof Error ? err.message : String(err))
      logError(REFUSED_HINT)
      return false
    }
    try {
      const tests = await testsReached(tree.dir, [...changed])
      const ok = await runFn(['bun', 'run', 'check'], tree.dir) && (tests.length === 0 || await runFn(['bun', 'test', ...tests], tree.dir))
      if (!ok) {
        logError(REFUSED_HINT)
        return false
      }
    }
    finally {
      await tree.cleanup()
    }
  }
  return true
}

if (import.meta.main) {
  const ok = await runPrePush(await Bun.stdin.text(), { remote: process.argv[2] })
  if (!ok)
    process.exit(1)
}
