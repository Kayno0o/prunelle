// prunelle against kay v1, Solid, SolidStart, Svelte, SvelteKit, Astro, Next.js and Nuxt on one app, `bun run bench:compare`. It builds and measures each one the same way, writes `results.json` and `results.md`, and rewrites the tables of the README, the docs benchmarks page and the docs landing from them. `--only solidstart,sveltekit` measures those apps against prunelle and prints the figures, writing nothing. It drives Chromium: the one BUN_CHROME_PATH names, or the one `bunx playwright-core install chromium` downloads.
import type { Browser } from 'playwright-core'
import type { AppName } from './apps'
import type { AppResult, Results, SsrResult } from './results'
import { existsSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { fail, parse, runMain } from '@kaynooo/cli-kit'
import { APPS, IN_PROCESS_APPS, isApp } from './apps'
import { assertHydrated, launch, measureLoad, measureOperations, serve } from './browser'
import { buildAll } from './build'
import { medianOf } from './format'
import { clientRows, PATHS, serverMarkup } from './markup'
import { publish } from './publish'
import { fullReport } from './report'
import { RESULTS_FILE } from './results'

const DEFAULT_RUNS = 3
const USAGE = 'bun run bench:compare [options]: builds and measures prunelle, kay v1, Solid, SolidStart, Svelte, SvelteKit, Astro, Next.js and Nuxt on the same app, then rewrites the benchmark tables from the figures (about 30 minutes with the default 3 runs)'

// Every app but prunelle lives in its own folder with its own lockfile; install them on first run.
async function installApps(apps: readonly AppName[]) {
  for (const app of apps.filter(name => name !== 'prunelle')) {
    const dir = join(import.meta.dir, 'apps', app)

    if (!existsSync(join(dir, 'node_modules')) && await Bun.spawn([process.execPath, 'install', '--frozen-lockfile'], { cwd: dir, stdout: 'inherit', stderr: 'inherit' }).exited !== 0)
      throw new Error(`bun install failed in ${dir}`)
  }
}

// Measuring only means something when every app renders the same thing, on the server and in the browser.
async function assertSameMarkup(browser: Browser, apps: readonly AppName[]) {
  const renders: { what: string, markup: string[] }[] = []

  for (const path of PATHS)
    renders.push({ what: path, markup: await serverMarkup(path, apps) })

  renders.push({ what: 'the table rows', markup: await clientRows(browser, apps) })

  for (const { what, markup: [reference, ...others] } of renders) {
    for (const [index, markup] of others.entries()) {
      if (markup !== reference)
        throw new Error(`${apps[index + 1]} renders ${what} differently from ${apps[0]}; run \`bun bench-compare/render.ts ${apps[index + 1]} ${what}\` to see its markup`)
    }
  }
}

async function ssr(app: AppName): Promise<SsrResult> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'ssr.ts'), app], { stdout: 'pipe', stderr: 'inherit', env: { ...process.env, KAY_EPHEMERAL_SECRET: '1', NODE_ENV: 'production' } })
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])

  if (code !== 0)
    throw new Error(`server rendering ${app} failed`)

  return JSON.parse(output) as SsrResult
}

async function version(app: AppName): Promise<string> {
  const [dir, name] = {
    prunelle: [join(import.meta.dir, '..', 'node_modules'), 'prunelle'],
    kay: [join(import.meta.dir, 'apps', 'kay', 'node_modules'), 'kay'],
    solid: [join(import.meta.dir, 'apps', 'solid', 'node_modules'), 'solid-js'],
    solidstart: [join(import.meta.dir, 'apps', 'solidstart', 'node_modules'), '@solidjs/start'],
    svelte: [join(import.meta.dir, 'apps', 'svelte', 'node_modules'), 'svelte'],
    sveltekit: [join(import.meta.dir, 'apps', 'sveltekit', 'node_modules'), '@sveltejs/kit'],
    astro: [join(import.meta.dir, 'apps', 'astro', 'node_modules'), 'astro'],
    next: [join(import.meta.dir, 'apps', 'next', 'node_modules'), 'next'],
    nuxt: [join(import.meta.dir, 'apps', 'nuxt', 'node_modules'), 'nuxt'],
  }[app] as [string, string]
  const manifest = await Bun.file(join(dir, name, 'package.json')).json() as { version: string }

  return `${NAME_IN_TEXT[app]} ${manifest.version}`
}

const NAME_IN_TEXT: Record<AppName, string> = { prunelle: 'prunelle', kay: 'kay', solid: 'solid-js', solidstart: '@solidjs/start', svelte: 'svelte', sveltekit: '@sveltejs/kit', astro: 'astro', next: 'next', nuxt: 'nuxt' }

async function measure(browser: Browser, run: number, runs: number, apps: readonly AppName[]): Promise<AppResult[]> {
  const of = runs > 1 ? ` (run ${run} of ${runs})` : ''
  const ssrResults = new Map<string, SsrResult>()

  for (const app of IN_PROCESS_APPS.filter(name => apps.includes(name))) {
    console.error(`server rendering: ${app}${of}`)
    ssrResults.set(app, await ssr(app))
  }

  const results: AppResult[] = []

  for (const app of apps) {
    const server = await serve(app)

    try {
      console.error(`browser: ${app}${of}`)
      await assertHydrated(browser, server.url)
      results.push({
        app,
        ssr: ssrResults.get(app),
        products: await measureLoad(browser, server.url),
        table: await measureLoad(browser, `${server.url}/table`),
        operations: await measureOperations(browser, server.url),
      })
    }
    finally {
      server.stop()
    }
  }

  return results
}

async function environment(browser: Browser, runs: number, apps: readonly AppName[]): Promise<Results['environment']> {
  const versions = Object.fromEntries(await Promise.all(apps.map(async app => [app, await version(app)]))) as Record<AppName, string>

  return { date: new Date().toISOString().slice(0, 10), cpu: cpus()[0]?.model ?? 'unknown CPU', threads: cpus().length, bun: Bun.version, chromium: browser.version(), versions, runs }
}

// `only` names the apps to measure beside prunelle, which every other is checked against; the figures are printed, not written.
async function run(runs: number, only: readonly AppName[] | undefined): Promise<void> {
  const apps = only === undefined ? APPS : ['prunelle' as const, ...only.filter(app => app !== 'prunelle')]

  await installApps(apps)

  // Before anything is timed, and apart from it: a build uses every core.
  const builds = await buildAll(runs, name => console.error(`building: ${name}`), apps)
  const browser = await launch()

  try {
    console.error('checking markup')
    await assertSameMarkup(browser, apps)

    const all: AppResult[][] = []

    for (let index = 1; index <= runs; index++)
      all.push(await measure(browser, index, runs, apps))

    const results: Results = { environment: await environment(browser, runs, apps), builds, apps: medianOf(all) }

    if (only !== undefined) {
      console.log(JSON.stringify(results, null, 2))

      return
    }

    await Bun.write(RESULTS_FILE, `${JSON.stringify(results, null, 2)}\n`)
    await Bun.write(join(import.meta.dir, 'results.md'), fullReport(results))
    console.log(fullReport(results))
    console.error(`rewrote ${(await publish(results)).join(', ')}`)
  }
  finally {
    await browser.close()
  }
}

process.exitCode = await runMain({
  name: 'bench-compare',
  usage: false,
  run: async (args) => {
    const { values } = parse(args, USAGE, {
      runs: { type: 'string', default: String(DEFAULT_RUNS), description: 'full runs of every measurement, each value the median of them' },
      only: { type: 'string', description: 'measure only these apps, comma-separated, beside prunelle, and print the figures without writing them: --only solidstart,sveltekit' },
    }, { exits: [[0, 'the figures were measured and the tables rewritten'], [1, 'an app failed to build, render the same markup or run'], [2, 'a usage error']] })
    const runs = Number(values.runs)
    const only = values.only === undefined ? undefined : values.only.split(',')

    if (!Number.isInteger(runs) || runs < 1)
      return fail(`--runs takes a whole number of runs, not ${values.runs}`, 2, 'pass --runs 1 for a quick run')

    if (only !== undefined && !only.every(isApp))
      return fail(`--only takes app names separated by commas, not ${values.only}`, 2, `the apps are ${APPS.join(', ')}`)

    await run(runs, only)

    return 0
  },
})
