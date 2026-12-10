// Eager JS of the bench and example pages, held against the committed baseline in scripts/bundle-weight.json and, under --check, the figures at the last tag.

import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { analyzeBundleWeights, build } from 'prunelle/build'
import { fail, parse, runMain } from '@kaynooo/cli-kit'
import type { Weights } from './weight-compare'
import { compare, TOLERANCE, tagReference } from './weight-compare'
import { APPS } from './weight-apps'

const ROOT = resolve(import.meta.dir, '..')
const BASELINE = join(import.meta.dir, 'bundle-weight.json')

const USAGE = 'bun run bench:weight [options]: builds the bench and example apps and compares each page\'s eager JS, gzip level 9 as a budget unit rather than what a server sends, with scripts/bundle-weight.json'

// Each app's routes and their gzipped eager JS in bytes, inline scripts of the plugins an app adds included; `report` also prints prunelle's --analyze report per app.
async function measure(report: boolean): Promise<Weights> {
  const weights: Weights = {}
  for (const app of APPS) {
    const dir = join(ROOT, app.dir)
    if (!existsSync(dir))
      throw new Error(`${app.name} is missing at ${app.dir}: restore it, or drop it from APPS in scripts/bundle-weight.ts and record the baseline`)
    const outDir = '.prunelle-weight-tmp'
    if (report)
      console.log(`\n>>> ${app.name}`)
    try {
      const plugins = app.plugins?.()
      const manifest = await build({ root: dir, outDir, minify: true, prerender: false, copyPublic: false, analyze: report, plugins })
      const routes = analyzeBundleWeights(manifest, join(dir, outDir, 'client')).routes
      // A plugin's inline scripts sit outside the client chunks the analysis sums. The i18n link script reaches only a page whose islands render a link, which the manifest marks.
      const gzip = (scripts: readonly string[]): number => scripts.reduce((sum, script) => sum + Bun.gzipSync(script, { level: 9 }).byteLength, 0)
      const everyPage = gzip((plugins ?? []).filter(plugin => plugin.name !== '@prunellejs/i18n').flatMap(plugin => plugin.inlineScripts ?? []))
      const linkPages = gzip((plugins ?? []).filter(plugin => plugin.name === '@prunellejs/i18n').flatMap(plugin => plugin.inlineScripts ?? []))
      const withLinks = new Set(manifest.routes.filter(route => route.islandLinks === true).map(route => route.path))
      weights[app.name] = Object.fromEntries(routes.map(r => [r.path, r.jsGzip + everyPage + (withLinks.has(r.path) ? linkPages : 0)]))
    }
    finally {
      rmSync(join(dir, outDir), { recursive: true, force: true })
    }
  }
  return weights
}

// The figures recorded at the last tag hold the baseline to its release: raising it in the commit that grows a page is not enough.
async function checkAgainstTag(current: Weights): Promise<string | undefined> {
  const reference = await tagReference(ROOT, 'scripts/bundle-weight.json')
  if (reference === undefined) {
    if (process.env.CI === undefined || process.env.CI === '' || process.env.CI === 'false') {
      console.log('no tag with recorded figures here, so the release is not compared')
      return undefined
    }
    return 'CI found no tag carrying scripts/bundle-weight.json to compare with: fetch the tags (actions/checkout fetch-depth: 0)'
  }
  const { grown, gone } = compare(reference.weights, current)
  const failures = [...grown, ...gone]
  if (failures.length === 0)
    return undefined
  if (reference.escaped) {
    console.log(`against ${reference.tag}: ${failures.join(', ')}, accepted by a Weight-change line in a commit since the tag`)
    return undefined
  }
  return `against ${reference.tag}: ${failures.join(', ')}`
}

process.exitCode = await runMain({
  name: 'bundle-weight',
  usage: false,
  run: async (args) => {
    const { values } = parse(args, USAGE, {
      check: { type: 'boolean', description: `fail when a page's eager JS grows more than ${TOLERANCE} B past the baseline, or at all past 0 B (CI runs it)` },
      update: { type: 'boolean', description: 'record the current weights as the baseline, to commit with the change that moved them' },
    }, { exits: [[0, 'no page grew past the baseline'], [1, 'a page grew past it'], [2, 'a usage error']] })

    const current = await measure(values.check !== true && values.update !== true)
    if (values.update === true) {
      await Bun.write(BASELINE, `${JSON.stringify(current, null, 2)}\n`)
      console.log(`wrote ${BASELINE.slice(ROOT.length + 1)}`)
      return 0
    }

    const baseline = (await Bun.file(BASELINE).json()) as Weights
    const { lines, grown, gone } = compare(baseline, current)
    console.log(lines.length === 0 ? 'every page weighs what the baseline says' : lines.join('\n'))
    if (values.check !== true)
      return 0
    if (grown.length > 0 || gone.length > 0)
      return fail(`${[...grown, ...gone].join(', ')}, against scripts/bundle-weight.json (a ${TOLERANCE} B tolerance, 0 B for a page at 0 B)`, 1, 'restore the page or make it lighter, or record the change with `bun run bench:weight --update` and commit scripts/bundle-weight.json with it')
    const sinceTag = await checkAgainstTag(current)
    if (sinceTag !== undefined)
      return fail(sinceTag, 1, 'make the page lighter, or add a `Weight-change: <why>` line to a commit message since the tag when the growth or the removal is intended')
    return 0
  },
})
