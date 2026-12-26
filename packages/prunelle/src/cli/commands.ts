// The built-in `prunelle` commands, declared for @kaynooo/cli-kit: each parses its own arguments first (so `--help` and shell completion work), then loads what it runs.

import type { Commands, ExitRow } from '@kaynooo/cli-kit'
import type { CompileExplainReport, CompileOptions } from '../build/run'
import type { ScaffoldTemplate } from './new'
import { resolve } from 'node:path'
import { badUsage, Exit, fail, parse } from '@kaynooo/cli-kit'
import { parseByteSize } from '../build/byte-size'
import { parsePort as sharedParsePort } from '../server/listen'

const TEMPLATES = ['minimal', 'fullstack', 'blog', 'app', 'plugin'] as const


const ROOT = { type: 'string', description: 'the app folder, when it is not the current one or the [dir] argument' } as const
const PORT = { type: 'string', description: 'the port to listen on (PORT, then prunelle.config.ts port, then 3000; 0 picks a free one)' } as const
const HOST = { type: 'string', optional: { bare: '0.0.0.0' }, description: 'the address to bind (HOST, then 127.0.0.1); bare, every interface' } as const

const OK: ExitRow = [0, 'it did what was asked']
const USAGE_EXIT: ExitRow = [2, 'a usage error']

// `--max-js 40kb`, `--max-js 40KB` or `--max-js 40960` (bytes).
function parseSize(raw: string): number {
  return parseByteSize(raw) ?? badUsage(`invalid --max-js "${raw}": give the gzipped size of a route's eager JS in bytes or KB, e.g. --max-js 40kb`)
}

// What a shared runtime check throws with a `prunelle: ` prefix is a usage error here.
function asUsage(error: unknown): never {
  return badUsage(error instanceof Error ? error.message.replace(/^prunelle: /, '') : String(error))
}

function parsePort(raw: string | number | undefined, fallback: number): number {
  try {
    return sharedParsePort(raw, fallback)
  }
  catch (error) {
    return asUsage(error)
  }
}

// A prunelle error carries its own `prunelle: ` or `prunelle <command>: ` prefix, which the kit prints already: strip it and exit 1.
async function failing<T>(command: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  }
  catch (error) {
    if (error instanceof Exit || !(error instanceof Error))
      throw error
    const prefix = [`prunelle ${command}: `, 'prunelle: '].find(each => error.message.startsWith(each))
    if (prefix === undefined)
      throw error
    return fail(error.message.slice(prefix.length), 1)
  }
}

// The app folder: `--root`, else the `[dir]` argument, else where prunelle runs.
function rootOf(cwd: string, root: string | undefined, dir: string | undefined): string {
  return resolve(cwd, root ?? dir ?? '.')
}

function newCommand(cwd: string): Commands[string] {
  return {
    summary: 'create an app or a plugin from a template',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle new [options] <dir>: creates an app from a template, or a plugin package with --template plugin', {
        template: { type: 'string', choices: TEMPLATES, description: 'the template (minimal)' },
        force: { type: 'boolean', description: 'write into a folder that is not empty' },
        root: ROOT,
      }, { positionals: ['<dir>'], exits: [OK, [1, 'the folder is not empty'], USAGE_EXIT] })
      const [{ scaffoldProject }, { DEFAULT_DECLARATION_PATH }] = await Promise.all([import('./new'), import('../a11y/declaration')])
      const template = (values.template ?? 'minimal') as ScaffoldTemplate
      const res = await failing('new', async () => scaffoldProject(rootOf(cwd, values.root, dir), { template, force: values.force === true }))

      for (const file of res.overwritten)
        console.log(`prunelle new: overwrote ${file}`)
      console.log(`Created Prunelle (${template}) project in ${res.root} (${res.files.length} files)`)
      console.log(`\nNext steps:\n  cd ${dir}\n  bun install\n  ${template === 'plugin' ? 'bun test' : 'bun run dev'}`)
      if (template !== 'plugin')
        console.log(`\nBefore you publish, replace the placeholders in src/routes/legal.tsx and ${DEFAULT_DECLARATION_PATH}: French law asks for both, and prunelle check warns until they are filled in.`)
      return 0
    },
  }
}

function checkCommand(cwd: string): Commands[string] {
  return {
    summary: 'report every mistake prunelle can find in the app',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle check [options] [dir]: reports every mistake prunelle can find in the app: the compile, the config, the routes and the types', {
        'no-typecheck': { type: 'boolean', description: 'skip the TypeScript check' },
        'aot': { type: 'boolean', description: 'also run Bun 1.5 AOT checks and report in-loop slow-path warnings' },
        'json': { type: 'boolean', description: 'print { ok, checkedFiles, typecheck, errors, warnings, experimental } as JSON, each diagnostic with file, line, col, severity and message, and experimental the experimental plugins the config uses' },
        'strict': { type: 'boolean', description: 'fail on a warning too' },
        'root': ROOT,
      }, { positionals: ['[dir]'], exits: [[0, 'no error found (warnings count only with --strict)'], [1, 'at least one error found, or a warning with --strict'], USAGE_EXIT] })
      const { checkProject, diagnosticData } = await import('./check')
      const t0 = performance.now()
      const res = await checkProject(rootOf(cwd, values.root, dir), { skipTypecheck: values['no-typecheck'] === true, aot: values.aot === true })
      const ms = (performance.now() - t0).toFixed(1)
      const failed = !res.ok || (values.strict === true && res.warnings.length > 0)
      if (values.json === true) {
        const errors = res.errors.map(e => diagnosticData(e, 'error'))
        const warnings = res.warnings.map(w => diagnosticData(w, 'warning'))
        console.log(JSON.stringify({ ok: !failed, checkedFiles: res.checkedFiles, typecheck: res.typecheck, errors, warnings, experimental: res.experimental }, null, 2))
        return failed ? 1 : 0
      }
      for (const warning of res.warnings)
        console.warn(warning)
      for (const e of res.errors)
        console.error(e)
      const { experimentalNote } = await import('./check-tiers')
      const experimental = experimentalNote(res.experimental)
      if (experimental !== undefined)
        console.log(experimental)
      const typecheck = res.typecheck.ran ? `typechecked with ${res.typecheck.tool}` : `no typecheck: ${res.typecheck.reason}`
      if (failed) {
        if (res.ok)
          console.error(`prunelle check: ${res.warnings.length} warning${res.warnings.length === 1 ? '' : 's'}, which --strict counts as errors.`)
        if (!res.typecheck.ran)
          console.error(`prunelle check: ${typecheck}.`)
        return 1
      }
      const { rgaaCriteriaCovered, RGAA_CRITERIA_TOTAL } = await import('../compiler/compliance-rgaa-criteria')
      console.log(`prunelle check: its RGAA rules partly cover ${rgaaCriteriaCovered()} of the ${RGAA_CRITERIA_TOTAL} RGAA 4.1 criteria, so a clean run does not make the site accessible: \`prunelle a11y\` audits the rendered pages, and a manual audit covers the rest.`)
      console.log(`prunelle check passed (${res.checkedFiles} files, ${typecheck}) in ${ms} ms`)
      return 0
    },
  }
}

// The migration left the core for `@prunellejs/upgrade`: the command stays so a script calling it is told where it went.
function upgradeCommand(): Commands[string] {
  return {
    summary: 'moved to bunx @prunellejs/upgrade',
    run: async (args) => {
      parse(args, 'prunelle upgrade [options] [dir]: moved out of prunelle, run bunx @prunellejs/upgrade [dir] [--no-install] instead', {
        'no-install': { type: 'boolean', description: 'passed on to bunx @prunellejs/upgrade' },
        'root': ROOT,
      }, { positionals: ['[dir]'], exits: [[1, 'always: the command moved'], USAGE_EXIT] })
      return fail('prunelle upgrade moved out of prunelle into its own one-shot tool', 1, 'run bunx @prunellejs/upgrade [dir] [--no-install] in the app\'s folder')
    },
  }
}

function inspectCommand(cwd: string): Commands[string] {
  return {
    summary: 'inspect routes, islands, actions and plugins without bundling',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle inspect [options] [dir]: inspects routes, islands, actions and plugins statically without bundling', {
        json: { type: 'boolean', description: 'print { routes, islands, actions, plugins } as JSON' },
        root: ROOT,
      }, { positionals: ['[dir]'], exits: [OK, [1, 'the config or a source file failed to load'], USAGE_EXIT] })
      const { formatInspectReport, inspectProject } = await import('./inspect')
      const report = await failing('inspect', () => inspectProject(rootOf(cwd, values.root, dir)))
      console.log(values.json === true ? JSON.stringify(report, null, 2) : formatInspectReport(report))
      return 0
    },
  }
}

const EXPLAIN_MODES = ['text', 'json', 'guards', 'guards-json', 'trim', 'allocations', 'forms', 'statistics'] as const

function parseCompileFlags(values: {
  'compile'?: string | undefined
  'no-aot'?: boolean | undefined
  'no-trim'?: boolean | undefined
  'trim-locales'?: string | undefined
  'allow-eval'?: boolean | undefined
  'shared-runtime'?: boolean | undefined
  'pgo-record'?: boolean | undefined
  'pgo'?: string | undefined
  'explain'?: string | undefined
}): string | true | CompileOptions | undefined {
  const hasOption = values['no-aot'] === true
    || values['no-trim'] === true
    || values['trim-locales'] !== undefined
    || values['allow-eval'] === true
    || values['shared-runtime'] === true
    || values['pgo-record'] === true
    || values.pgo !== undefined
    || values.explain !== undefined
  if (values.compile === undefined) {
    if (hasOption)
      return badUsage('--no-aot, --no-trim, --trim-locales, --allow-eval, --shared-runtime, --pgo-record, --pgo and --explain require --compile')
    return undefined
  }
  if (!hasOption)
    return values.compile === '' ? true : values.compile
  const locales = values['trim-locales'] !== undefined
    ? values['trim-locales'].split(',').map(s => s.trim()).filter(Boolean)
    : undefined
  if (values['trim-locales'] !== undefined && (locales === undefined || locales.length === 0))
    return badUsage('--trim-locales requires at least one locale tag, e.g. --trim-locales en,fr')
  if (values['no-trim'] === true && locales !== undefined)
    return badUsage('--no-trim and --trim-locales cannot be combined')
  const orderFiles = values.pgo !== undefined
    ? values.pgo.split(',').map(s => s.trim()).filter(Boolean)
    : undefined
  if (values.pgo !== undefined && (orderFiles === undefined || orderFiles.length === 0))
    return badUsage('--pgo requires an order file recorded with --pgo-record, e.g. --pgo server.order')
  const trim = values['no-trim'] === true
    ? false
    : locales !== undefined
      ? { locales }
      : undefined
  return {
    outfile: values.compile === '' ? undefined : values.compile,
    aot: values['no-aot'] !== true,
    runtime: values['shared-runtime'] === true ? false : undefined,
    trim,
    allowEval: values['allow-eval'] === true ? true : undefined,
    aotRecordOrder: values['pgo-record'] === true ? true : undefined,
    aotOrder: orderFiles === undefined ? undefined : orderFiles.length === 1 ? orderFiles[0] : orderFiles,
    explain: values.explain as CompileExplainReport | undefined,
  }
}

function buildCommand(cwd: string): Commands[string] {
  return {
    summary: 'build the app into dist/',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle build [options] [dir]: builds the app into dist/', {
        'static': { type: 'boolean', description: 'export plain HTML files instead of a server' },
        'auto-prerender': { type: 'boolean', description: 'prerender static pages that read nothing from the request or clock' },
        'compile': { type: 'string', optional: { bare: '' }, description: 'also produce one AOT native binary, at [out] when given' },
        'no-aot': { type: 'boolean', description: 'with --compile, emit a JIT bytecode binary instead of AOT machine code' },
        'no-trim': { type: 'boolean', description: 'with --compile, keep unused Bun and Node.js runtime APIs in the binary' },
        'trim-locales': { type: 'string', description: 'with --compile, keep ICU data only for these comma-separated locales (e.g. en,fr)' },
        'allow-eval': { type: 'boolean', description: 'with --compile, allow eval()/new Function()/node:vm instead of blocking code generation from strings' },
        'shared-runtime': { type: 'boolean', description: 'with --compile, write a small .aot program without the Bun runtime (run with bun --aot-program-file <out>)' },
        'pgo-record': { type: 'boolean', description: 'with --compile, build an executable that records startup order to BUN_AOT_ORDER_OUT=<path>' },
        'pgo': { type: 'string', description: 'with --compile, lay out the AOT binary from recorded order file(s) (comma-separated)' },
        'explain': { type: 'string', optional: { bare: 'text' }, choices: EXPLAIN_MODES, description: 'with --compile, print Bun 1.5 AOT diagnostics (text, json, trim, guards, allocations, forms, statistics)' },
        'analyze': { type: 'boolean', description: 'list each island with why it is one' },
        'json': { type: 'boolean', description: 'with --analyze, print the bundle report as JSON' },
        'max-js': { type: 'string', description: 'fail a route whose eager JS gzips over this size (40kb, or bytes)' },
        'root': ROOT,
      }, { positionals: ['[dir]'], exits: [[0, 'the build succeeded'], [1, 'the build failed, or a route is over --max-js'], USAGE_EXIT] })
      if (values.json === true && values.analyze !== true)
        return badUsage('--json requires --analyze: pass prunelle build --analyze --json')
      const maxJs = values['max-js'] === undefined ? undefined : parseSize(values['max-js'])
      const compile = parseCompileFlags(values)
      const analyzeJson = values.analyze === true && values.json === true
      const { build } = await import('../build/run')
      const t0 = performance.now()
      const autoPrerender = values['auto-prerender'] === true ? true : undefined
      const manifest = await failing('build', async () => build({ root: rootOf(cwd, values.root, dir), static: values.static === true, autoPrerender, compile, analyze: values.analyze === true, analyzeJson, maxJs }))
      const ms = (performance.now() - t0).toFixed(1)
      if (!analyzeJson)
        console.log(`prunelle build done in ${ms} ms (${manifest.routes.length} routes, ${manifest.assets.length} client assets, ${manifest.actions.length} actions)`)
      return 0
    },
  }
}

function a11yCommand(cwd: string): Commands[string] {
  return {
    summary: 'audit rendered routes with axe-core + RGAA 4.1 and draft the accessibility declaration',
    run: async (args) => {
      const { values, positionals } = parse(args, 'prunelle a11y [options] [dest]: audits rendered routes with axe-core + RGAA 4.1 and drafts an accessibility declaration', {
        'routes': { type: 'string', description: 'comma-separated routes to audit (e.g. /,/about)' },
        'all-static': { type: 'boolean', description: 'include static non-dynamic HTML routes alongside prerendered routes' },
        'json': { type: 'boolean', description: 'print the audit report as JSON on stdout' },
        'draft': { type: 'string', optional: { bare: '' }, description: 'write an editable RGAA 4.1.2 accessibility declaration page (default: src/routes/accessibilite.tsx)' },
        'force': { type: 'boolean', description: 'overwrite an existing declaration file when used with --draft' },
        'out': { type: 'string', description: 'destination path for --draft (default: src/routes/accessibilite.tsx)' },
        'audit-date': { type: 'string', description: 'day the manual RGAA audit ended (YYYY-MM-DD), written into --draft with --rate' },
        'rate': { type: 'string', description: 'applicable RGAA criteria the manual audit found met, in percent: 100 is totally, 50 or more partially compliant' },
        'status': { type: 'string', description: 'removed: the level now follows --audit-date and --rate' },
        'org': { type: 'string', description: 'organization name written into --draft' },
        'contact': { type: 'string', description: 'contact email written into --draft' },
        'no-fail': { type: 'boolean', description: 'exit 0 even when accessibility violations are found' },
        'root': ROOT,
      }, {
        positionals: ['[dest]'],
        exits: [
          [0, 'no accessibility violations found (or --draft / --no-fail)'],
          [1, 'one or more accessibility violations found, or audit failed'],
          USAGE_EXIT,
        ],
      })
      const rawRoutes = values.routes !== undefined ? values.routes.split(',').map(s => s.trim()).filter(Boolean) : undefined
      if (values.routes !== undefined && (rawRoutes === undefined || rawRoutes.length === 0))
        return badUsage('--routes requires at least one route path, e.g. --routes /,/about')
      if (values.status !== undefined)
        return badUsage('--status is gone: the compliance level follows the manual audit, so pass --audit-date YYYY-MM-DD and --rate <percent> (100 is totally, 50 or more partially compliant)')
      if ((values['audit-date'] === undefined) !== (values.rate === undefined))
        return badUsage('--audit-date and --rate go together: pass the day the manual RGAA audit ended and the percentage of criteria it found met')
      const rawRate = values.rate?.trim()
      const manualAudit = values['audit-date'] !== undefined && rawRate !== undefined
        ? { date: new Date(`${values['audit-date']}T00:00:00Z`), rate: rawRate === '' ? Number.NaN : Number(rawRate) }
        : undefined
      if (manualAudit !== undefined) {
        // A day that does not exist (2026-02-30) rolls over to the next month instead of turning NaN, so it must round-trip.
        if (Number.isNaN(manualAudit.date.getTime()) || manualAudit.date.toISOString().slice(0, 10) !== values['audit-date'])
          return badUsage('--audit-date must be a valid YYYY-MM-DD date, e.g. --audit-date 2026-03-31')
        if (!(manualAudit.rate >= 0 && manualAudit.rate <= 100))
          return badUsage(`--rate must be a percentage from 0 to 100, got "${values.rate}"`)
      }
      const wantDraft = values.draft !== undefined
      const draft = wantDraft
        ? (values.out ?? (values.draft !== '' ? values.draft : undefined) ?? positionals[0] ?? '')
        : undefined
      const { formatA11yReport, runA11y } = await import('../a11y/index')
      const { report, drafted } = await failing('a11y', () => runA11y({
        root: rootOf(cwd, values.root, undefined),
        routes: rawRoutes,
        includeAllStatic: values['all-static'] === true,
        draft,
        force: values.force === true,
        audit: manualAudit,
        organization: values.org,
        contactEmail: values.contact,
      }))
      if (values.json === true) {
        console.log(JSON.stringify(drafted !== undefined ? { ...report, declaration: { path: drafted.relativePath, status: drafted.status } } : report, null, 2))
        return !report.ok && !wantDraft && values['no-fail'] !== true ? 1 : 0
      }
      console.log(formatA11yReport(report))
      if (drafted !== undefined)
        console.log(`prunelle a11y: drafted RGAA 4.1.2 accessibility declaration at ${drafted.relativePath} (${drafted.status})`)
      if (!report.ok && !wantDraft && values['no-fail'] !== true)
        return fail(`found ${report.totalViolations} accessibility violation${report.totalViolations === 1 ? '' : 's'}`, 1)
      return 0
    },
  }
}

function ecoCommand(cwd: string): Commands[string] {
  return {
    summary: 'report what prunelle saw of the RGESN eco-design criteria, and draft the declaration',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle eco [options] [dir]: builds the app and reports what it saw of the RGESN 2024 criteria, leaving every verdict to a person', {
        declaration: { type: 'string', optional: { bare: '' }, description: 'write an editable RGESN 2024 eco-design declaration page (default: src/routes/ecoconception.tsx)' },
        force: { type: 'boolean', description: 'overwrite an existing declaration file when used with --declaration' },
        service: { type: 'string', description: 'the service\'s name, written into --declaration' },
        org: { type: 'string', description: 'the entity running the evaluation, written into --declaration' },
        contact: { type: 'string', description: 'the contact email, written into --declaration' },
        root: ROOT,
      }, { positionals: ['[dir]'], exits: [OK, [1, 'the build failed, or the file --declaration would write exists without --force'], USAGE_EXIT] })
      const { formatEcoResult, runEco } = await import('../eco/index')
      const result = await failing('eco', () => runEco({ root: rootOf(cwd, values.root, dir), declaration: values.declaration, force: values.force === true, service: values.service, organization: values.org, contactEmail: values.contact }))
      console.log(formatEcoResult(result))
      return 0
    },
  }
}

function rgpdCommand(cwd: string): Commands[string] {
  return {
    summary: 'list the personal data the app processes, and draft the privacy notice and the record of processing',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle rgpd [options] [dir]: lists the personal data the plugins declare and the app\'s forms collect, and drafts the RGPD privacy notice and record of processing from it', {
        draft: { type: 'string', optional: { bare: '' }, description: 'write the privacy notice page (default: src/routes/confidentialite.tsx) and registre-des-traitements.md' },
        force: { type: 'boolean', description: 'overwrite files --draft finds already there' },
        org: { type: 'string', description: 'the controller\'s name, written into --draft' },
        contact: { type: 'string', description: 'the contact email for personal data, written into --draft' },
        root: ROOT,
      }, { positionals: ['[dir]'], exits: [OK, [1, 'the config failed to load, or a file --draft would write exists without --force'], USAGE_EXIT] })
      const { formatRgpdResult, runRgpd } = await import('../rgpd/index')
      const result = await failing('rgpd', () => runRgpd({ root: rootOf(cwd, values.root, dir), draft: values.draft, force: values.force === true, organization: values.org, contactEmail: values.contact }))
      console.log(formatRgpdResult(result))
      return 0
    },
  }
}

const SERVE_EXITS: ExitRow[] = [[0, 'the server started'], [1, 'the config or the server failed to load'], USAGE_EXIT]

function startCommand(cwd: string): Commands[string] {
  return {
    summary: 'serve the built app',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle start [options] [dir]: serves the built app', {
        port: PORT,
        host: HOST,
        workers: { type: 'string', description: 'how many processes serve the app on its port, a whole number or auto for one per CPU core (1, Linux only)' },
        root: ROOT,
      }, { positionals: ['[dir]'], exits: SERVE_EXITS })
      const root = rootOf(cwd, values.root, dir)
      process.env.NODE_ENV ??= 'production'
      const { assertPortFree, followPrimary, isRolledWorker, mustFindPortFree, parseWorkers, reportListening, superviseWorkers, workerOf } = await import('../server/workers')
      const worker = workerOf()
      if (worker !== undefined)
        followPrimary()
      const count = worker === undefined && values.workers !== undefined ? parseWorkers(values.workers) ?? badUsage(`invalid --workers "${values.workers}": give how many processes serve the app, a whole number from 1 or auto`) : 1
      if (count > 1 && process.platform !== 'linux')
        return fail(`--workers shares one port between processes, and only Linux spreads connections across them`, 1, `on ${process.platform}, run one process per port behind a proxy`)
      // A new build is served by new worker processes started beside the old ones, which needs a port they share: Linux, and a fixed one.
      const rolling = worker === undefined && process.platform === 'linux' && (count > 1 || (values.port ?? process.env.PORT) !== '0')
      // The primary serves nothing, so it loads neither the config nor the app: each worker does.
      if (rolling)
        return await superviseWorkers({ count, command: [process.execPath, ...process.execArgv, ...process.argv.slice(1)] }).exited
      const { loadConfig } = await import('../plugins/index')
      const config = await failing('start', async () => loadConfig(root))
      const { listenSettings } = await import('../server/listen')
      let listen: Awaited<ReturnType<typeof listenSettings>>
      try {
        listen = await listenSettings({ port: values.port, host: values.host }, process.env, config.port, '127.0.0.1')
      }
      catch (error) {
        return asUsage(error)
      }
      const { port, hostname = '127.0.0.1', notice } = listen
      if (worker !== undefined && port === 0)
        return fail('--workers needs a fixed port, and port 0 gives each process its own', 1, 'set --port or PORT')
      if (mustFindPortFree())
        await failing('start', async () => assertPortFree(port, hostname))
      const { startServer } = await import('../server/start')
      const { handleSignals } = await import('../server/lifecycle')
      const { app, server } = await failing('start', async () => startServer({ root, port, hostname, reusePort: worker !== undefined }))
      handleSignals(app, server)
      if (worker !== undefined)
        reportListening()
      // The first worker of the first generation speaks for the others, and for the ones a new build starts.
      if (worker !== undefined && (worker.index > 1 || isRolledWorker()))
        return 0
      console.log(`prunelle server listening on http://${hostname}:${server.port}${worker === undefined || worker.count === 1 ? '' : ` with ${worker.count} workers`}`)
      if (notice !== undefined)
        console.warn(notice)
      const perProcess = worker === undefined || worker.count === 1 ? [] : app.perProcessState?.() ?? []
      if (worker !== undefined && perProcess.length > 0)
        console.warn(`prunelle start: ${worker.count} processes serve this app${config.store === undefined ? ' with no `store`' : ''}, so ${perProcess.join('; ')}${config.store === undefined ? ': set `store: \'data/app.db\'` in prunelle.config.ts to share them.' : '.'}`)
      return 0
    },
  }
}

function devCommand(cwd: string): Commands[string] {
  return {
    summary: 'serve the app with rebuild on change',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle dev [options] [dir]: serves the app and rebuilds it when a file changes', { port: PORT, host: HOST, root: ROOT }, { positionals: ['[dir]'], exits: SERVE_EXITS })
      const root = rootOf(cwd, values.root, dir)
      const { loadConfig } = await import('../plugins/index')
      const config = await failing('dev', async () => loadConfig(root, { dev: true }))
      const port = parsePort(values.port ?? (process.env.PORT || config.port), 3000)
      const hostname = values.host ?? (process.env.HOST || '127.0.0.1')
      const { devSupervisor } = await import('../dev/supervisor')
      const dev = await failing('dev', async () => devSupervisor({ root, port, hostname }))
      for (const signal of ['SIGINT', 'SIGTERM'] as const)
        process.once(signal, () => void dev.stop().finally(() => process.exit(0)))
      return 0
    },
  }
}

function docsCommand(cwd: string): Commands[string] {
  return {
    summary: 'search llms.txt across prunelle and installed plugins',
    run: async (args) => {
      const { values, positionals } = parse(args, 'prunelle docs [options] <words...>: searches llms.txt of prunelle, every installed @prunellejs/* package and every dependency of the app that ships one', {
        json: { type: 'boolean', description: 'print { query, words, packages, matches } as JSON' },
        limit: { type: 'string', description: 'maximum matching sections to print (default: 20)' },
        root: ROOT,
      }, { positionals: ['<words...>'], exits: [OK, [1, 'no matching section found'], USAGE_EXIT] })
      const limit = values.limit === undefined ? undefined : Number(values.limit)
      if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0))
        return badUsage(`invalid --limit "${values.limit}": give a positive integer`)
      const query = positionals.join(' ').trim()
      if (query === '')
        return badUsage('give at least one search word, e.g. prunelle docs action')
      const { formatDocsSearchResult, searchLlmsDocs } = await import('./docs')
      const result = searchLlmsDocs(rootOf(cwd, values.root, undefined), query, { limit })
      if (values.json === true) {
        console.log(JSON.stringify(result, null, 2))
        return result.matches.length > 0 ? 0 : 1
      }
      console.log(formatDocsSearchResult(result))
      return result.matches.length > 0 ? 0 : 1
    },
  }
}

function renderCommand(cwd: string): Commands[string] {
  return {
    summary: 'render a URL in-process without binding a port',
    run: async (args) => {
      const { values, positionals: [url] } = parse(args, 'prunelle render [options] <url>: builds or reuses a test build and prints the response with no port bound', {
        method: { type: 'string', short: 'X', description: 'HTTP method (default: GET, or POST when --body is passed)' },
        body: { type: 'string', short: 'd', description: 'request body string' },
        header: { type: 'string', short: 'H', multiple: true, description: 'request header as "Name: Value" (repeatable)' },
        cookie: { type: 'string', short: 'b', multiple: true, description: 'request cookie as "name=value" (repeatable)' },
        include: { type: 'boolean', short: 'i', description: 'include HTTP status line and response headers before the body' },
        fresh: { type: 'boolean', description: 'force a fresh build instead of reusing the cached render build' },
        root: ROOT,
      }, { positionals: ['<url>'], exits: [[0, 'response status is 2xx or 3xx'], [1, 'response status is 4xx/5xx or the render failed'], USAGE_EXIT] })
      const { renderUrl, writeRenderResult } = await import('./render')
      const result = await failing('render', () => renderUrl({
        root: rootOf(cwd, values.root, undefined),
        url: url!,
        method: values.method,
        body: values.body,
        headers: values.header,
        cookies: values.cookie,
        includeHeaders: values.include === true,
        fresh: values.fresh === true,
      }))
      writeRenderResult(result, values.include === true)
      return result.ok ? 0 : 1
    },
  }
}

function mcpCommand(cwd: string): Commands[string] {
  return {
    summary: 'run the Prunelle stdio MCP server for coding agents',
    run: async (args) => {
      const { values, positionals: [dir] } = parse(args, 'prunelle mcp [options] [dir]: runs a stdio MCP server exposing check, inspect, build analysis, render, docs, dev errors, and llms.txt resources', {
        'allow-write': { type: 'boolean', description: 'allow MCP tools that write build output to disk' },
        'root': ROOT,
      }, { positionals: ['[dir]'], exits: [OK, [1, 'the MCP server exited with an error'], USAGE_EXIT] })
      const { runPrunelleMcpStdio } = await import('./mcp')
      return await failing('mcp', () => runPrunelleMcpStdio({
        root: rootOf(cwd, values.root, dir),
        allowWrite: values['allow-write'] === true,
      }))
    },
  }
}

export function builtinCommands(cwd: string): Commands {
  return {
    new: newCommand(cwd),
    check: checkCommand(cwd),
    inspect: inspectCommand(cwd),
    docs: docsCommand(cwd),
    render: renderCommand(cwd),
    mcp: mcpCommand(cwd),
    dev: devCommand(cwd),
    build: buildCommand(cwd),
    a11y: a11yCommand(cwd),
    eco: ecoCommand(cwd),
    rgpd: rgpdCommand(cwd),
    start: startCommand(cwd),
    upgrade: upgradeCommand(),
  }
}

// The `--root <dir>` (or `--root=<dir>`) of a plugin command's arguments, and the arguments without it.
export function takeRoot(args: readonly string[], cwd: string): { root: string, rest: string[] } {
  const rest: string[] = []
  let root: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--root') {
      const next = args[i + 1]
      if (next === undefined || next.startsWith('-'))
        return badUsage('--root requires a directory path')
      root = next
      i++
    }
    else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length)
    }
    else {
      rest.push(arg)
    }
  }
  return { root: resolve(cwd, root ?? '.'), rest }
}
