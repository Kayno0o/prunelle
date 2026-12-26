// In-process CLI boundary & dev config regression tests for #3568.

import type { BundleReport } from '../src/build/report'
import { describe, expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkJsBudget } from '../src/build/report'
import { runCli } from '../src/cli/index'
import { devServer } from '../src/dev/index'

const PRUNELLE_PKG_DIR = resolve(import.meta.dir, '..')
const CLI = resolve(import.meta.dir, '../src/cli/index.ts')

async function prunelle(args: string[], cwd = process.cwd()): Promise<{ code: number, out: string, err: string }> {
  const proc = Bun.spawn(['bun', CLI, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, out, err }
}

const UI_PLUGIN_MOD = resolve(import.meta.dir, '../../ui/src/plugin.ts')

describe('#3568 CLI argument parsing, plugin commands & dev config fidelity', () => {
  test('--help lists the commands, and a command answers --help with its own options and exit codes', async () => {
    const top = await prunelle(['--help'])
    expect(top.code).toBe(0)
    expect(top.out).toContain('check')
    expect(top.out).toContain('inspect')
    expect(top.out).toContain('--completions')
    const check = await prunelle(['check', '--help'])
    expect(check.code).toBe(0)
    expect(check.out).toContain('--no-typecheck')
    expect(check.out).toContain('Exit codes:')
    expect((await prunelle(['upgrade', '--help'])).out).toContain('Exit codes:')
    const buildHelp = await prunelle(['build', '--help'])
    expect(buildHelp.code).toBe(0)
    expect(buildHelp.out).toContain('--shared-runtime')
    expect(buildHelp.out).toContain('--pgo-record')
    expect(buildHelp.out).toContain('--trim-locales')
    expect(buildHelp.out).toContain('--explain')
  })

  test('prunelle build rejects compile-only flags without --compile and conflicting trim flags', async () => {
    for (const flag of [['--shared-runtime'], ['--pgo-record'], ['--pgo', 'a.order'], ['--trim-locales', 'en'], ['--explain']]) {
      const res = await prunelle(['build', ...flag])
      expect(res.code).toBe(2)
      expect(res.err).toContain('require --compile')
    }
    const conflict = await prunelle(['build', '--compile', '--no-trim', '--trim-locales', 'en'])
    expect(conflict.code).toBe(2)
    expect(conflict.err).toContain('--no-trim and --trim-locales')
  })

  test('prunelle upgrade moved to @prunellejs/upgrade: it exits 1 naming the new command, and takes the old flags (#442)', async () => {
    const res = await prunelle(['upgrade', 'some-app', '--no-install'])
    expect(res.code).toBe(1)
    expect(res.err).toContain('bunx @prunellejs/upgrade')
  })

  test('prunelle check --json prints each diagnostic as data, --strict fails on a warning (#3605)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-check-json-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() {\n  return <input type="text" onChange={() => {}} aria-label="x" />\n}\n')
      writeFileSync(join(dir, 'src/routes/legal.tsx'), 'export default function Legal() { return <p>Legal</p> }\n')
      writeFileSync(join(dir, 'prunelle.config.ts'), "export default { lang: 'en', compliance: { ignore: ['rgaa/page-title'] } }\n")
      expect((await prunelle(['check', '--no-typecheck'], dir)).code).toBe(0)
      expect((await prunelle(['check', '--no-typecheck', '--strict'], dir)).code).toBe(1)

      const res = await prunelle(['check', '--no-typecheck', '--json'], dir)
      expect(res.code).toBe(0)
      const report = JSON.parse(res.out) as { ok: boolean, checkedFiles: number, errors: unknown[], warnings: unknown[] }
      expect(report).toMatchObject({ ok: true, checkedFiles: 3, errors: [] })
      expect(report.warnings).toEqual([{ file: 'src/routes/index.tsx', line: 2, col: 29, severity: 'warning', message: expect.stringContaining('prunelle compiler: onChange on <input>') }])

      // #3630: --json --strict must report ok: false when exiting 1 due to warnings
      const strictRes = await prunelle(['check', '--no-typecheck', '--json', '--strict'], dir)
      expect(strictRes.code).toBe(1)
      const strictReport = JSON.parse(strictRes.out) as { ok: boolean, warnings: unknown[] }
      expect(strictReport.ok).toBe(false)
      expect(strictReport.warnings).toHaveLength(1)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('prunelle check says whether it typechecked, with which tool, or why not (#3657)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-check-typecheck-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>Home</p> }\n')
      writeFileSync(join(dir, 'src/routes/legal.tsx'), 'export default function Legal() { return <p>Legal</p> }\n')
      expect(JSON.parse((await prunelle(['check', '--no-typecheck', '--json'], dir)).out).typecheck).toEqual({ ran: false, reason: 'skipped by --no-typecheck' })
      expect((await prunelle(['check'], dir)).out).toContain('prunelle check passed (2 files, no typecheck: the app has no tsconfig.json) in ')

      writeFileSync(join(dir, 'tsconfig.json'), '{ "files": ["typed.ts"] }\n')
      writeFileSync(join(dir, 'typed.ts'), 'export const n: number = 1\n')
      expect((await prunelle(['check'], dir)).out).toContain('prunelle check passed (2 files, typechecked with bun check) in ')

      writeFileSync(join(dir, 'src/routes/broken.ts'), 'export function GET() { return new Response(\'x\') }\nexport const n = 1 +\n')
      const failed = await prunelle(['check', '--no-typecheck'], dir)
      expect(failed.code).toBe(1)
      expect(failed.err).toContain('prunelle check: no typecheck: skipped by --no-typecheck.')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('prunelle check says how many RGAA criteria its rules partly cover, on a passing run only (#315, #497)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-check-rgaa-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>Home</p> }\n')
      writeFileSync(join(dir, 'src/routes/legal.tsx'), 'export default function Legal() { return <p>Legal</p> }\n')
      const note = 'prunelle check: its RGAA rules partly cover 23 of the 106 RGAA 4.1 criteria, so a clean run does not make the site accessible: `prunelle a11y` audits the rendered pages, and a manual audit covers the rest.'
      expect((await prunelle(['check', '--no-typecheck'], dir)).out).toContain(note)
      writeFileSync(join(dir, 'src/routes/broken.ts'), 'export const n = 1 +\n')
      expect((await prunelle(['check', '--no-typecheck'], dir)).out).not.toContain(note)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('prunelle check names the experimental plugins the config uses, once each, and only those (#501)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-check-tiers-'))
    const config = (names: string[]): void => writeFileSync(join(dir, 'prunelle.config.ts'), `export default { plugins: ${JSON.stringify(names.map(name => ({ name })))} }\n`)
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>Home</p> }\n')
      config(['@prunellejs/seo', '@prunellejs/db:migrations', '@prunellejs/auth', '@prunellejs/db', 'my-plugin'])
      expect((await prunelle(['check', '--no-typecheck'], dir)).out).toContain('prunelle check: @prunellejs/db and @prunellejs/auth are experimental, so they may break in any minor release: read the release notes before upgrading.\n')
      expect(JSON.parse((await prunelle(['check', '--no-typecheck', '--json'], dir)).out).experimental).toEqual(['@prunellejs/db', '@prunellejs/auth'])
      config(['@prunellejs/spa'])
      expect((await prunelle(['check', '--no-typecheck'], dir)).out).toContain('prunelle check: @prunellejs/spa is experimental, so it may break in any minor release: read the release notes before upgrading.\n')
      config(['@prunellejs/seo', 'my-plugin'])
      expect((await prunelle(['check', '--no-typecheck'], dir)).out).not.toContain('experimental')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('prunelle new names the legal pages an app must fill in before publishing, and a plugin gets no such line (#495)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-495-new-'))
    try {
      const app = await prunelle(['new', 'site', '--template', 'fullstack'], dir)
      expect(app.code).toBe(0)
      expect(app.out).toContain('\nBefore you publish, replace the placeholders in src/routes/legal.tsx and src/routes/accessibilite.tsx: French law asks for both, and prunelle check warns until they are filled in.\n')
      expect((await prunelle(['new', 'kit', '--template', 'plugin'], dir)).out).not.toContain('Before you publish')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an unknown option is a usage error that exits 2 and names the option', async () => {
    const res = await prunelle(['check', '--nope'])
    expect(res.code).toBe(2)
    expect(res.err).toContain('--nope')
    expect((await prunelle(['build', '--max-js', 'lots'])).code).toBe(2)
    expect((await prunelle(['dev', '--port', 'notanumber'])).code).toBe(2)
    expect((await prunelle(['new'])).code).toBe(2)
    expect((await prunelle(['new', 'x', '--template', 'nope'])).err).toContain('minimal')
  })

  test('a typo\'d command names the one meant and exits 2', async () => {
    const res = await prunelle(['chekc'])
    expect(res.code).toBe(2)
    expect(res.err).toContain('did you mean check?')
  })

  test('--completions prints a shell script', async () => {
    const res = await prunelle(['--completions', 'fish'])
    expect(res.code).toBe(0)
    expect(res.out).toContain('complete')
  })

  test('a plugin command runs from the CLI process, takes --root, and is listed by --help', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-3593-'))
    try {
      mkdirSync(join(dir, 'app'))
      writeFileSync(join(dir, 'app/prunelle.config.ts'), `export default { plugins: [{ name: 'hello', commands: { hello: (args: string[], root: string) => console.log(JSON.stringify({ args, root })) } }] }\n`)
      const res = await prunelle(['hello', '--root', 'app', 'a', '-x'], dir)
      expect(res.code).toBe(0)
      expect(JSON.parse(res.out)).toEqual({ args: ['a', '-x'], root: join(dir, 'app') })
      expect((await prunelle(['--help'], join(dir, 'app'))).out).toContain('hello')
      expect((await prunelle(['helo'], join(dir, 'app'))).err).toContain('did you mean hello?')
      const help = await prunelle(['hello', '--help'], join(dir, 'app'))
      expect(help.code).toBe(0)
      expect(help.out).toContain('hello plugin')
      expect(help.out).not.toContain('"args"')
      const noRoot = await prunelle(['hello', '--root'], join(dir, 'app'))
      expect(noRoot.code).toBe(2)
      expect(noRoot.err).toContain('--root')
      expect(noRoot.err).not.toContain(' at ')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a command two plugins declare runs each of them, in config order (#518)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-518-'))
    try {
      const plugin = (name: string): string => `{ name: '${name}', commands: { report: () => console.log('${name}') } }`
      writeFileSync(join(dir, 'prunelle.config.ts'), `export default { plugins: [${plugin('first')}, ${plugin('second')}] }\n`)
      const res = await prunelle(['report'], dir)
      expect(res.code).toBe(0)
      expect(res.out.trim().split('\n')).toEqual(['first', 'second'])
      expect((await prunelle(['report', '--help'], dir)).out).toContain('first and second plugins')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a prunelle.config.ts that fails to load leaves --help and the built-ins working, and a plugin command names the error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-3593-'))
    try {
      writeFileSync(join(dir, 'prunelle.config.ts'), 'export default { plugins: [ }\n')
      const help = await prunelle(['--help'], dir)
      expect(help.code).toBe(0)
      expect(help.out).toContain('check')
      const plugin = await prunelle(['ui-eject'], dir)
      expect(plugin.code).toBe(1)
      expect(plugin.err).toContain('prunelle.config.ts')
      expect(plugin.err).not.toMatch(/^\s+at /m)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('runCli runs plugin commands with positional arguments (prunelle ui-eject editorial src/styles/ui.css)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-3568-cli-'))
    try {
      writeFileSync(join(dir, 'prunelle.config.ts'), `
import { ui } from ${JSON.stringify(UI_PLUGIN_MOD)}
export default { plugins: [ui({ grammar: 'editorial' })] }
`)
      const code = await runCli(['ui-eject', 'editorial', 'src/styles/ui.css'], { cwd: dir })
      expect(code).toBe(0)
      expect(existsSync(join(dir, 'src/styles/ui.css'))).toBe(true)
      expect(readFileSync(join(dir, 'src/styles/ui.css'), 'utf8')).toContain('@layer pru-ui')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('runCli runs built-in new, check, and build commands in-process and rejects invalid ports / unknown commands', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-3568-builtin-'))
    try {
      const appDir = join(dir, 'demo-app')
      const newCode = await runCli(['new', 'demo-app', '--template', 'minimal'], { cwd: dir })
      expect(newCode).toBe(0)
      expect(existsSync(join(appDir, 'src/routes/index.tsx'))).toBe(true)
      mkdirSync(join(appDir, 'node_modules/@prunellejs'), { recursive: true })
      symlinkSync(PRUNELLE_PKG_DIR, join(appDir, 'node_modules/prunelle'), 'dir')

      const checkCode = await runCli(['check', 'demo-app', '--no-typecheck'], { cwd: dir })
      expect(checkCode).toBe(0)

      const buildCode = await runCli(['build', 'demo-app'], { cwd: dir })
      expect(buildCode).toBe(0)
      expect(existsSync(join(appDir, 'dist/manifest.json'))).toBe(true)

      const badPortCode = await runCli(['dev', '--port', 'notanumber'], { cwd: appDir })
      expect(badPortCode).toBe(2)

      const unknownCode = await runCli(['nonexistent-cmd'], { cwd: appDir })
      expect(unknownCode).toBe(2)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an app made with prunelle new shows no .prunelle-cache file in git status after tests run (#39)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-39-new-'))
    try {
      const appDir = join(dir, 'demo-app')
      expect(await runCli(['new', 'demo-app', '--template', 'minimal'], { cwd: dir })).toBe(0)
      expect(readFileSync(join(appDir, '.gitignore'), 'utf8')).toContain('.prunelle-cache/')
      mkdirSync(join(appDir, 'node_modules/@prunellejs'), { recursive: true })
      symlinkSync(PRUNELLE_PKG_DIR, join(appDir, 'node_modules/prunelle'), 'dir')
      writeFileSync(join(appDir, 'run.ts'), 'import { testApp } from \'prunelle/test\'\nconst t = await testApp({ root: import.meta.dir, precompress: true })\nif ((await t.get(\'/\')).status !== 200) process.exit(3)\n')

      expect(Bun.spawnSync(['git', 'init'], { cwd: appDir, stdout: 'ignore', stderr: 'ignore' }).exitCode).toBe(0)
      const run = Bun.spawnSync(['bun', 'run.ts'], { cwd: appDir, stdout: 'pipe', stderr: 'pipe' })
      expect(run.exitCode).toBe(0)
      expect(existsSync(join(appDir, '.prunelle-cache/brotli-11'))).toBe(true)

      const status = Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: appDir, stdout: 'pipe', stderr: 'pipe' })
      expect(status.exitCode).toBe(0)
      const untracked = new TextDecoder().decode(status.stdout).split('\n').filter(Boolean)
      expect(untracked.filter(line => line.includes('.prunelle-cache'))).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('prunelle dev honors prunelle.config.ts maxRequestBodySize, routesDir, publicDir, and assetPrefix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-3568-dev-'))
    try {
      mkdirSync(join(dir, 'pages'), { recursive: true })
      mkdirSync(join(dir, 'static'), { recursive: true })
      writeFileSync(join(dir, 'static/hello.txt'), 'from-custom-public')
      writeFileSync(join(dir, 'pages/index.tsx'), 'export default function Home() { return <h1>custom-routes</h1> }\n')
      writeFileSync(join(dir, 'pages/echo.ts'), `
export const csrf = false
export async function POST(ctx: { request: Request }) {
  return new Response(await ctx.request.text())
}
`)
      writeFileSync(join(dir, 'prunelle.config.ts'), `
export default {
  routesDir: 'pages',
  publicDir: 'static',
  assetPrefix: '/_assets',
  maxRequestBodySize: 64,
}
`)

      const dev = await devServer({ root: dir, port: 0 })
      try {
        const home = await fetch(`${dev.url}/`)
        expect(home.status).toBe(200)
        const html = await home.text()
        expect(html).toContain('custom-routes')
        expect(html).toContain('/_assets/dev-events')

        const pub = await fetch(`${dev.url}/hello.txt`)
        expect(pub.status).toBe(200)
        expect(await pub.text()).toBe('from-custom-public')

        // Body exceeding maxRequestBodySize (64 bytes) is rejected by Bun.serve / prunelle server
        const big = await fetch(`${dev.url}/echo`, {
          method: 'POST',
          body: 'x'.repeat(256),
        })
        expect(big.status).toBe(413)
      }
      finally {
        dev.stop()
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('prunelle build names the islands behind each route\'s JS (#3585)', () => {
  const app: Record<string, string> = {
    'src/stores/count.ts': 'import { signal } from \'prunelle\'\nexport const count = signal(0)\n',
    'src/components/Count.tsx': 'import { count } from \'../stores/count\'\nexport function Clicker() { return <button type="button" onClick={() => count.value++}>Add</button> }\nexport function Total() { return <output>{count.value}</output> }\nexport function Label() { return <span>Count</span> }\n',
    'src/components/Later.tsx': 'export const hydrate = \'visible\'\nexport function Later() { return <button type="button" onClick={() => alert(1)}>Later</button> }\n',
    'src/routes/index.tsx': 'import { Clicker, Total } from \'../components/Count\'\nimport { Later } from \'../components/Later\'\nexport default function Home() { return <main><Clicker /><Total /><Later /></main> }\n',
    'src/routes/about.tsx': 'import { Label } from \'../components/Count\'\nexport default function About() { return <p><Label /></p> }\n',
  }

  test('--analyze lists each island with why it is one, and --max-js fails a route over the size, naming its eager islands', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-3585-'))
    const io = { cwd: dir }
    const errs: string[] = []
    const err = spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => { errs.push(String(text)); return true })
    const logs: string[] = []
    const log = spyOn(console, 'log').mockImplementation((line: string) => logs.push(line))
    try {
      for (const [file, text] of Object.entries(app)) {
        mkdirSync(join(dir, file, '..'), { recursive: true })
        writeFileSync(join(dir, file), text)
      }
      mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
      symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')

      expect(await runCli(['build', '--analyze', '--max-js', '1000'], io)).toBe(1)
      expect(Bun.stripANSI(errs.join(''))).toMatch(/prunelle build: eager JS over --max-js 0\.98 KB \(gzip\) on one route:\n {2}\/ ships \d+\.\d\d KB of eager JS: Clicker \(src\/components\/Count\.tsx\) uses onClick; Total \(src\/components\/Count\.tsx\) reads count from '\.\.\/stores\/count'\nDefer an island/)
      const report = logs.join('\n').split('\n')
      expect(report.filter(line => line.startsWith('  island'))).toEqual([
        '  island: Clicker (src/components/Count.tsx) uses onClick',
        '  island: Total (src/components/Count.tsx) reads count from \'../stores/count\'',
        '  island, deferred: Later (src/components/Later.tsx) uses onClick',
      ])

      expect(await runCli(['build', '--max-js', '100KB'], io)).toBe(0)
      errs.length = 0
      expect(await runCli(['build', '--max-js', 'lots'], io)).toBe(2)
      expect(Bun.stripANSI(errs.join(''))).toContain('invalid --max-js "lots"')
    }
    finally {
      log.mockRestore()
      err.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#121 budget in prunelle.config.ts fails a route over budget.js or budget.firstLoad, and --max-js overrides budget.js', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-121-budget-'))
    const io = { cwd: dir }
    const errs: string[] = []
    const err = spyOn(process.stderr, 'write').mockImplementation((text: string | Uint8Array) => { errs.push(String(text)); return true })
    const withBudget = (budget: string) => writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', budget: ${budget} }\n`)
    try {
      for (const [file, text] of Object.entries(app)) {
        mkdirSync(join(dir, file, '..'), { recursive: true })
        writeFileSync(join(dir, file), text)
      }
      mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
      symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')

      withBudget(`{ js: 1000 }`)
      expect(await runCli(['build'], io)).toBe(1)
      expect(Bun.stripANSI(errs.join(''))).toMatch(/prunelle build: eager JS over budget\.js 0\.98 KB \(gzip\) on one route:\n {2}\/ ships \d+\.\d\d KB of eager JS: Clicker .*\nDefer an island .* or raise budget\.js\./)
      errs.length = 0
      expect(await runCli(['build', '--max-js', '100KB'], io)).toBe(0)

      withBudget(`{ js: '100kb', firstLoad: 1000 }`)
      expect(await runCli(['build'], io)).toBe(1)
      expect(Bun.stripANSI(errs.join(''))).toMatch(/prunelle build: first load over budget\.firstLoad 0\.98 KB \(brotli\) on one route:\n {2}\/ downloads \d+\.\d\d KB on a first visit\nResize/)
      errs.length = 0
      withBudget(`{ firstLoad: '500kb' }`)
      expect(await runCli(['build'], io)).toBe(0)

      writeFileSync(join(dir, 'src/routes/photo.tsx'), 'export const prerender = true\nexport default function Photo() { return <img src="/photo.jpg" alt="" width="10" height="10" /> }\n')
      mkdirSync(join(dir, 'public'), { recursive: true })
      writeFileSync(join(dir, 'public/photo.jpg'), randomBytes(300_000))
      withBudget(`{ firstLoad: '100kb' }`)
      expect(await runCli(['build'], io)).toBe(1)
      expect(Bun.stripANSI(errs.join(''))).toMatch(/on one route:\n {2}\/photo downloads 29\d\.\d\d KB on a first visit\n/)
      errs.length = 0
      rmSync(join(dir, 'src/routes/photo.tsx'))

      withBudget(`{ firstLoad: 'lots' }`)
      expect(await runCli(['build'], io)).toBe(1)
      expect(Bun.stripANSI(errs.join(''))).toContain('prunelle build: budget.firstLoad in prunelle.config.ts is "lots", not a size: give bytes or KB, e.g. \'500kb\'.')
    }
    finally {
      err.mockRestore()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('prunelle build --analyze --json outputs pure valid BundleReport JSON on stdout (#3610)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-3610-analyze-json-'))
    try {
      for (const [file, text] of Object.entries(app)) {
        mkdirSync(join(dir, file, '..'), { recursive: true })
        writeFileSync(join(dir, file), text)
      }
      mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
      symlinkSync(PRUNELLE_PKG_DIR, join(dir, 'node_modules/prunelle'), 'dir')

      // `--json` without `--analyze` is a usage error (exit 2).
      const misuse = await prunelle(['build', '--json'], dir)
      expect(misuse.code).toBe(2)
      expect(misuse.err).toContain('--analyze')

      // `--analyze --json` prints pure JSON matching BundleReport with no summary/table lines on stdout.
      const res = await prunelle(['build', '--analyze', '--json'], dir)
      expect(res.code).toBe(0)
      expect(res.out).not.toContain('prunelle build done')
      expect(res.out).not.toContain('PRUNELLE BUNDLE WEIGHT REPORT')

      const report = JSON.parse(res.out) as BundleReport
      expect(typeof report.totalJsGzip).toBe('number')
      expect(report.totalJsGzip).toBeGreaterThan(0)
      expect(typeof report.totalCssGzip).toBe('number')
      expect(Array.isArray(report.topModules)).toBe(true)
      expect(report.routes).toEqual([
        {
          path: '/about',
          jsRaw: 0,
          jsGzip: 0,
          cssRaw: 0,
          cssGzip: 0,
          jsFiles: 0,
          cssFiles: 0,
          fonts: 0,
          firstLoad: 0,
          islands: [],
        },
        {
          path: '/',
          jsRaw: expect.any(Number),
          jsGzip: expect.any(Number),
          cssRaw: 0,
          cssGzip: 0,
          jsFiles: expect.any(Number),
          cssFiles: 0,
          fonts: 0,
          firstLoad: expect.any(Number),
          islands: [
            { name: 'Clicker', file: 'src/components/Count.tsx', reason: 'uses onClick', eager: true },
            { name: 'Total', file: 'src/components/Count.tsx', reason: 'reads count from \'../stores/count\'', eager: true },
            { name: 'Later', file: 'src/components/Later.tsx', reason: 'uses onClick', eager: false },
          ],
        },
      ])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a route at the size passes, one byte over fails, and a route with no eager island names the runtime', () => {
    const route = (path: string, jsGzip: number, islands: BundleReport['routes'][number]['islands']) => ({ path, jsGzip, jsRaw: 0, cssRaw: 0, cssGzip: 0, jsFiles: 1, cssFiles: 0, fonts: 0, firstLoad: 0, islands })
    const report = (jsGzip: number): BundleReport => ({
      routes: [
        route('/', 2048, [{ name: 'Clicker', file: 'src/Clicker.tsx', reason: 'uses onClick', eager: true }]),
        route('/later', jsGzip, [{ name: 'Later', file: 'src/Later.tsx', reason: 'uses onClick', eager: false }]),
      ],
      totalJsGzip: 0,
      totalCssGzip: 0,
      topModules: [],
    })

    expect(() => checkJsBudget(report(1024), 2048)).not.toThrow()
    expect(() => checkJsBudget(report(4096), 2047)).toThrow('prunelle build: eager JS over --max-js 2.00 KB (gzip) on 2 routes:\n  / ships 2.00 KB of eager JS: Clicker (src/Clicker.tsx) uses onClick\n  /later ships 4.00 KB of eager JS: the prunelle runtime alone\nDefer an island with export const hydrate = \'visible\', move its state into fewer components, or raise --max-js.')
  })

  test('prunelle docs, prunelle render, and prunelle mcp work end-to-end from the CLI (#19, #20, #21)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-v04-cli-'))
    try {
      mkdirSync(join(dir, 'src/routes/api'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hello Render</h1> }\n')
      writeFileSync(join(dir, 'src/routes/api/echo.ts'), 'export async function POST(ctx: { request: Request, cookies: { get: (k: string) => string | undefined }, json: (v: unknown) => Response }) { return ctx.json({ body: await ctx.request.text(), cookie: ctx.cookies.get("sid") ?? null, hdr: ctx.request.headers.get("x-test") }) }\n')

      // prunelle --help lists docs, render, mcp
      const help = await prunelle(['--help'])
      expect(help.code).toBe(0)
      expect(help.out).toContain('docs')
      expect(help.out).toContain('render')
      expect(help.out).toContain('mcp')
      expect((await prunelle(['mcp', '--help'])).out).toContain('--allow-write')

      // prunelle docs --json
      const docsRes = await prunelle(['docs', 'action', '--json'], dir)
      expect(docsRes.code).toBe(0)
      const docsJson = JSON.parse(docsRes.out) as { matches: { packageName: string }[] }
      expect(docsJson.matches.length).toBeGreaterThan(0)
      expect(docsJson.matches.some(m => m.packageName === 'prunelle')).toBe(true)

      const noMatch = await prunelle(['docs', 'xyznonexistenttoken98765'], dir)
      expect(noMatch.code).toBe(1)

      // prunelle render <url> (200 -> exit 0, 404 -> exit 1, POST + headers + cookie + -i)
      const okRender = await prunelle(['render', '/', '--root', dir])
      expect(okRender.code).toBe(0)
      expect(okRender.out).toContain('<h1>Hello Render</h1>')

      const notFoundRender = await prunelle(['render', '/missing', '--root', dir])
      expect(notFoundRender.code).toBe(1)

      const postRender = await prunelle(['render', '/api/echo', '-X', 'POST', '-d', 'ping', '-H', 'x-test: ok', '-b', 'sid=42', '-i', '--root', dir])
      expect(postRender.code).toBe(0)
      expect(postRender.out).toContain('HTTP/1.1 200')
      expect(postRender.out).toContain('"body":"ping"')
      expect(postRender.out).toContain('"cookie":"42"')
      expect(postRender.out).toContain('"hdr":"ok"')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
