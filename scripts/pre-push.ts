// The git pre-push hook: runs `bun run check`, then the test files that import a source the pushed commits change.
//   bun scripts/pre-push.ts < <git's pre-push lines>

import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { Glob } from 'bun'

const ROOT = resolve(import.meta.dir, '..')
const ZERO_SHA = /^0+$/
const SHEBANG = /^#!.*/
const SOURCE_FILES = ['packages/*/{src,tests}/**/*.{ts,tsx}', 'scripts/*.ts']
const TEST_FILE = /^packages\/[^/]+\/tests\/.*\.test\.tsx?$/
const EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx']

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
  const queue = [...changed]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (reached.has(file))
      continue
    reached.add(file)
    queue.push(...(importers.get(file) ?? []))
  }
  return [...reached].filter(file => TEST_FILE.test(file) && existsSync(join(root, file))).sort()
}

async function git(args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', ...args], { cwd: ROOT, stdout: 'pipe', stderr: 'inherit' })
  const out = await new Response(proc.stdout).text()
  if (await proc.exited !== 0)
    throw new Error(`pre-push: git ${args.join(' ')} failed`)
  return out
}

async function run(command: string[]): Promise<boolean> {
  console.log(`pre-push: ${command.join(' ')}`)
  return await Bun.spawn(command, { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] }).exited === 0
}

if (import.meta.main) {
  const changed = new Set<string>()
  for (const { base, head } of pushRanges(await Bun.stdin.text())) {
    const from = base ?? (await git(['merge-base', head, 'origin/main'])).trim()
    for (const file of (await git(['diff', '--name-only', from, head])).split('\n'))
      if (file !== '')
        changed.add(file)
  }
  const tests = await testsReached(ROOT, [...changed])
  const ok = await run(['bun', 'run', 'check']) && (tests.length === 0 || await run(['bun', 'test', ...tests]))
  if (!ok) {
    console.error('pre-push: the push is refused; fix the failure above, or skip this check with git push --no-verify')
    process.exit(1)
  }
}
