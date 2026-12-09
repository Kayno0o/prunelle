import type { AppName } from './apps'
import type { LoadResult } from './browser'
import type { AppResult, Environment, Results } from './results'
import { IN_PROCESS_APPS } from './apps'
import { BUILDS } from './build'
import { kilobytes, milliseconds, seconds, table } from './format'

const NANOSECONDS_PER_MS = 1e6

export const NAMES: Record<AppName, string> = {
  prunelle: 'prunelle',
  kay: 'kay v1',
  solid: 'Solid',
  solidstart: 'SolidStart',
  svelte: 'Svelte',
  sveltekit: 'SvelteKit',
  astro: 'Astro',
  next: 'Next.js',
  nuxt: 'Nuxt',
}

// A full framework brings its own router, server rendering and build; a bare library is `solid-js` or `svelte` compiled by a few lines of the harness and served by Elysia.
export const KINDS: Record<AppName, 'framework' | 'library'> = {
  prunelle: 'framework',
  kay: 'framework',
  solid: 'library',
  solidstart: 'framework',
  svelte: 'library',
  sveltekit: 'framework',
  astro: 'framework',
  next: 'framework',
  nuxt: 'framework',
}

const KIND_LABELS = { framework: 'full framework', library: 'bare library' }

export function kindOf(app: AppName): string {
  return KIND_LABELS[KINDS[app]]
}

// Said on every page that quotes the figures: the harness is open, and each framework's users are the ones to make their app fair.
export const OPEN_LINE = 'The harness and every app are public in [`bench-compare/`](https://github.com/Kayno0o/prunelle/tree/main/bench-compare) of https://github.com/Kayno0o/prunelle: if you use one of these frameworks and your app could be written better, send the change.'

// Each value next to how far it is from the best of the row, the way the js-framework-benchmark prints it; `factor: false` leaves the factor out.
export function relative(values: number[], format: (value: number) => string, { higherIsBetter = false, factor = true } = {}): string[] {
  const best = higherIsBetter ? Math.max(...values) : Math.min(...values)

  return values.map((value) => {
    if (value === best || best === 0)
      return `**${format(value)}**`

    return factor ? `${format(value)} (${(higherIsBetter ? best / value : value / best).toFixed(2)}x)` : format(value)
  })
}

export function perSecond(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function withUnit(value: number): string {
  return `${value.toFixed(value < 1 ? 2 : 1)} ms`
}

export function duration(secondsValue: number): string {
  const ms = secondsValue * 1000

  return `${ms >= 100 ? Math.round(ms).toLocaleString('en-US') : ms.toFixed(1)} ms`
}

function operation(app: AppResult, name: string): number {
  const found = app.operations.find(candidate => candidate.name === name)

  if (found === undefined)
    throw new Error(`${app.app} has no "${name}" operation`)

  return found.median
}

// The build that stands for an app in the comparison: kay without its check, which the others do not run.
function buildOf(results: Results, app: AppName): number {
  return results.builds[app === 'kay' ? 'kay --no-check' : app]!.wall
}

function renders(app: AppResult): number | undefined {
  return app.ssr === undefined ? undefined : 1e9 / app.ssr.avg
}

// A row whose value an app may lack: the cells of the apps without one read `not measured`.
function optionalRow(values: (number | undefined)[], format: (value: number) => string, higherIsBetter: boolean): string[] {
  const present = values.filter(value => value !== undefined)
  const formatted = relative(present, format, { higherIsBetter, factor: false })
  let next = 0

  return values.map(value => value === undefined ? 'not measured' : formatted[next++]!)
}

export interface Comparison {
  header: string[]
  rows: string[][]
}

// The table the README and the docs page carry, one column per framework.
export function comparison(results: Results): Comparison {
  const apps = results.apps
  const build = apps.map(app => buildOf(results, app.app))
  const builds = relative(build, duration, { factor: false })
  const kayWithCheck = results.builds.kay
  const rows: string[][] = [
    ['Kind', ...apps.map(app => kindOf(app.app))],
    ['Clean build', ...builds.map((cell, index) => apps[index]!.app === 'kay' && kayWithCheck !== undefined ? `${cell} (${duration(kayWithCheck.wall)} with \`kay check\`)` : cell)],
    ['Build output (raw)', ...relative(apps.map(app => results.builds[app.app === 'kay' ? 'kay --no-check' : app.app]!.raw), kilobytes, { factor: false })],
    ['Products page JS sent', ...relative(apps.map(app => app.products.js.sent), kilobytes, { factor: false })],
    ['Table page JS sent', ...relative(apps.map(app => app.table.js.sent), kilobytes, { factor: false })],
    ['Products page renders/s', ...optionalRow(apps.map(renders), perSecond, true)],
    ['Table: create 10,000 rows', ...relative(apps.map(app => operation(app, 'create 10,000 rows')), withUnit, { factor: false })],
    ['Table: replace 1,000 rows', ...relative(apps.map(app => operation(app, 'replace 1,000 rows')), withUnit, { factor: false })],
    ['Table: select row', ...relative(apps.map(app => operation(app, 'select row')), withUnit, { factor: false })],
  ]

  return { header: ['Metric', ...apps.map(app => NAMES[app.app])], rows }
}

export function comparisonTable(results: Results): string {
  const { header, rows } = comparison(results)

  return table(header, rows)
}

export interface LandingRow {
  name: string
  kind: string
  products: string
  table: string
  ssr: string
  rows: string
  build: string
}

// The same figures, one row per framework, for the docs landing.
export function landingRows(results: Results): LandingRow[] {
  return results.apps.map((app) => {
    const rendered = renders(app)

    return {
      name: NAMES[app.app],
      kind: kindOf(app.app),
      products: kilobytes(app.products.js.sent),
      table: kilobytes(app.table.js.sent),
      ssr: rendered === undefined ? 'not measured' : perSecond(rendered),
      rows: withUnit(operation(app, 'create 10,000 rows')),
      build: duration(buildOf(results, app.app)),
    }
  })
}

export function environmentLines(environment: Environment): string[] {
  const versions = Object.values(environment.versions).join(', ')

  return [
    `${environment.cpu}, ${environment.threads} threads`,
    `Bun ${environment.bun}, Chromium ${environment.chromium} headless`,
    versions,
    `run on ${environment.date}${environment.runs > 1 ? `, each value the median of ${environment.runs} runs` : ''}`,
  ]
}

// The sentence that says what a figure is: the same for the README, the docs page and the full report.
export function measuredLine(environment: Environment): string {
  return `Measured on ${environment.date} (${environment.cpu}, Bun ${environment.bun}, headless Chromium ${environment.chromium}, median of ${environment.runs}) by \`bun run bench:compare\`: every app renders the same markup from the same data, built and measured by one harness on one machine. ${Object.values(environment.versions).join(', ')}.`
}

function loadRows(apps: AppResult[], page: 'products' | 'table'): string[][] {
  const pick = (app: AppResult): LoadResult => app[page]

  return [
    ['JS sent', ...relative(apps.map(app => pick(app).js.sent), kilobytes)],
    ['JS sent, encoding', ...apps.map(app => pick(app).encodings.js)],
    ['JS decoded', ...relative(apps.map(app => pick(app).js.raw), kilobytes)],
    ['JS files', ...apps.map(app => String(pick(app).js.files))],
    ['HTML sent', ...relative(apps.map(app => pick(app).html.sent), kilobytes)],
    ['HTML sent, encoding', ...apps.map(app => pick(app).encodings.html)],
    ['HTML decoded', ...relative(apps.map(app => pick(app).html.raw), kilobytes)],
    ['script (ms)', ...relative(apps.map(app => pick(app).script), milliseconds)],
    ['style (ms)', ...relative(apps.map(app => pick(app).style), milliseconds)],
    ['layout (ms)', ...relative(apps.map(app => pick(app).layout), milliseconds)],
    ['JS heap', ...relative(apps.map(app => pick(app).heap), kilobytes)],
  ]
}

// `results.md`: every figure of the run, with the method beside each table.
export function fullReport(results: Results): string {
  const { apps, builds, environment } = results
  const names = apps.map(app => NAMES[app.app])
  const rendered = apps.flatMap(app => app.ssr === undefined ? [] : [app.ssr])
  const inProcess = IN_PROCESS_APPS.map(app => NAMES[app])

  return [
    '# Benchmark: prunelle, kay v1, Solid, SolidStart, Svelte, SvelteKit, Astro, Next.js and Nuxt',
    '',
    ...environmentLines(environment).map(line => `- ${line}`),
    '',
    `Every app renders the same markup from the same data, checked before measuring, table rows included. prunelle is \`bench-app\`, served by its own server. kay, Solid and Svelte run behind Elysia, and Astro, Nuxt, SolidStart and SvelteKit through their own request handlers, Next through its Node request handler on a local port, each behind the harness's compression. Bold is the best of a row, the factor how far a value is from it. Reproduce with \`bun run bench:compare${environment.runs === 3 ? '' : ` --runs ${environment.runs}`}\`.`,
    '',
    `Full frameworks: ${names.filter((_, index) => KINDS[apps[index]!.app] === 'framework').join(', ')}. Bare libraries: ${names.filter((_, index) => KINDS[apps[index]!.app] === 'library').join(', ')}, a compiler and a runtime with no router, no server and no build of their own, so the harness adds the page shell and the server. Read a library's figures against a framework's with that in mind, and SolidStart and SvelteKit are the framework counterparts of Solid and Svelte.`,
    '',
    OPEN_LINE,
    '',
    '## Compression',
    '',
    'Bytes are counted as they cross the network, from the response each page load received, not recompressed afterwards. prunelle sends build files as brotli 11 and a page rendered per request as zstd 3; the harness gives the other apps the same, so no app is judged on a level only another was tuned for. JS sent is the sum of the script responses of the page, and HTML sent its document, both in the encoding of the row below them.',
    '',
    '## Build',
    '',
    `A clean production build of each app, run ${environment.runs} ${environment.runs === 1 ? 'time' : 'times'} before anything else is timed, the wall time the median, each tool's caches removed first. kay is built as \`kay build\` runs it, \`kay check\` included, and with \`--no-check\`; \`prunelle build\` runs no check, \`prunelle check\` being a command of its own; Next's build type-checks the app as it goes. Output is what the build deploys, server and client, without the dependencies it runs on, source maps and the precompressed copies prunelle and kay write beside their files.`,
    '',
    table(['', ...BUILDS.map(build => build.name)], [
      ['build time', ...relative(BUILDS.map(build => builds[build.name]!.wall), seconds)],
      ['output (raw)', ...relative(BUILDS.map(build => builds[build.name]!.raw), kilobytes)],
      ['output files', ...BUILDS.map(build => String(builds[build.name]!.files))],
    ]),
    '',
    'What is counted:',
    '',
    '- prunelle: `bench-app/dist`, its client bundle and its prerendered pages. Its server is not bundled: Bun runs the app\'s sources.',
    '- kay: `.kay/client/dist` and `.kay/client/pages`. Solid and Svelte: `dist`, the browser bundle `Bun.build` writes; their server code is compiled in memory as the server starts.',
    '- SolidStart: `.output`, the Nitro server and its public assets. SvelteKit: `dist`, what its Node adapter writes, client and server.',
    '- Astro: `dist`, its server entry and its client assets. Next: `.next` without `cache`, `diagnostics`, `types` and the build traces and file lists; its server needs `next` from `node_modules` to run. Nuxt: `.output`, the Nitro server with the dependencies it traced, and `public`.',
    '',
    '## Server rendering',
    '',
    `The products page (layout, 500 products, one counter) rendered in-process through the app's request handler, measured by mitata. The request carries no Accept-Encoding and no cache header, so every sample renders the page: no compressed or cached response is reused. Next is left out: it serves only through its own HTTP server, so its renders would carry a socket round trip the others never pay.`,
    '',
    table(['', ...inProcess], [
      ['renders/s', ...relative(rendered.map(ssr => 1e9 / ssr.avg), perSecond, { higherIsBetter: true })],
      ['mean (ms)', ...relative(rendered.map(ssr => ssr.avg / NANOSECONDS_PER_MS), milliseconds)],
      ['p50 (ms)', ...relative(rendered.map(ssr => ssr.p50 / NANOSECONDS_PER_MS), milliseconds)],
      ['p99 (ms)', ...relative(rendered.map(ssr => ssr.p99 / NANOSECONDS_PER_MS), milliseconds)],
    ]),
    '',
    '## Products page in Chromium',
    '',
    'Medians of fresh loads with an empty cache: Chromium\'s main-thread time up to network idle, hydration in script and the first render in style and layout. DOMContentLoaded is left out: it swings between about 25 and 70 ms across identical loads of the same app.',
    '',
    table(['', ...names], loadRows(apps, 'products')),
    '',
    '## Table page in Chromium',
    '',
    table(['', ...names], loadRows(apps, 'table')),
    '',
    '## Table operations',
    '',
    'The js-framework-benchmark keyed operations, median ms over fresh pages: from the click until the DOM holds the result and is laid out, paint excluded. The result is checked after every microtask, then every task, so a frame Chromium renders in between is never counted.',
    '',
    table(['operation', ...names], apps[0]!.operations.map((operationResult, index) => [operationResult.name, ...relative(apps.map(app => app.operations[index]!.median), milliseconds)])),
    '',
  ].join('\n')
}
