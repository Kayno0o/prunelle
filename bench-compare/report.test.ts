import type { LoadResult } from './browser'
import type { AppResult, Results } from './results'
import { describe, expect, it } from 'bun:test'
import { APPS } from './apps'
import { comparisonTable, KINDS, landingRows, measuredLine, OPEN_LINE, relative } from './report'

function load(sent: number): LoadResult {
  return { html: { raw: 90_000, sent: 10_000 }, js: { raw: sent * 3, sent, files: 2 }, encodings: { html: 'zstd', js: 'br' }, script: 1, style: 2, layout: 3, heap: 4096 }
}

function app(name: AppResult['app'], sent: number, avgNs: number | undefined, create: number): AppResult {
  const operation = (title: string, median: number) => ({ name: title, median, samples: [median] })

  return {
    app: name,
    ssr: avgNs === undefined ? undefined : { avg: avgNs, p50: avgNs, p99: avgNs },
    products: load(sent),
    table: load(sent * 2),
    operations: [operation('create 10,000 rows', create), operation('replace 1,000 rows', 24), operation('select row', 0.2)],
  }
}

const versions = Object.fromEntries(APPS.map(name => [name, `${name} 1.0.0`])) as Results['environment']['versions']
const results: Results = {
  environment: { date: '2026-12-01', cpu: 'Test CPU', threads: 8, bun: '1.4.5', chromium: '150.0', versions, runs: 3 },
  builds: {
    'prunelle': { wall: 0.0242, raw: 20_480, files: 7 },
    'kay': { wall: 0.58, raw: 40_960, files: 9 },
    'kay --no-check': { wall: 0.46, raw: 40_960, files: 9 },
    'next': { wall: 2.18, raw: 335_872, files: 400 },
  },
  apps: [app('prunelle', 4096, 200_000, 234.6), app('kay', 10_240, 250_000, 262), app('next', 135_000, undefined, 360)],
}

describe('relative', () => {
  it('bolds the best of a row and gives the others as a factor of it', () => {
    expect(relative([2, 1, 4], String)).toEqual(['2 (2.00x)', '**1**', '4 (4.00x)'])
    expect(relative([2, 1], String, { factor: false })).toEqual(['2', '**1**'])
    expect(relative([2, 4], String, { higherIsBetter: true })).toEqual(['2 (2.00x)', '**4**'])
  })
})

describe('comparisonTable', () => {
  const lines = comparisonTable(results).split('\n')

  it('has one column per app and says kay is also timed with its check', () => {
    expect(lines[0]).toBe('| Metric | prunelle | kay v1 | Next.js |')
    expect(lines.find(line => line.startsWith('| Clean build'))).toBe('| Clean build | **24.2 ms** | 460 ms (580 ms with `kay check`) | 2,180 ms |')
  })

  it('reads sent JS in KB of 1,024 B and leaves an unmeasured render out of the ranking', () => {
    expect(lines.find(line => line.startsWith('| Products page JS sent'))).toBe('| Products page JS sent | **4.0 KB** | 10.0 KB | 131.8 KB |')
    expect(lines.find(line => line.startsWith('| Products page renders/s'))).toBe('| Products page renders/s | **5,000** | 4,000 | not measured |')
  })
})

describe('landingRows', () => {
  it('gives one row per app', () => {
    expect(landingRows(results).map(row => row.name)).toEqual(['prunelle', 'kay v1', 'Next.js'])
    expect(landingRows(results)[0]).toMatchObject({ products: '4.0 KB', ssr: '5,000', rows: '234.6 ms', build: '24.2 ms' })
  })
})

describe('measuredLine', () => {
  it('names the date, the machine and every framework version', () => {
    const line = measuredLine(results.environment)

    expect(line).toContain('2026-12-01')
    expect(line).toContain('Test CPU')
    expect(line).toContain('nuxt 1.0.0')
  })
})

describe('what each app is', () => {
  it('labels every app a full framework or a bare library', () => {
    expect(Object.fromEntries(APPS.map(name => [name, KINDS[name]]))).toEqual({
      prunelle: 'framework',
      kay: 'framework',
      solid: 'library',
      solidstart: 'framework',
      svelte: 'library',
      sveltekit: 'framework',
      astro: 'framework',
      next: 'framework',
      nuxt: 'framework',
    })
  })

  it('puts the label in the comparison table and the landing rows', () => {
    expect(comparisonTable(results).split('\n').find(line => line.startsWith('| Kind'))).toBe('| Kind | full framework | full framework | full framework |')
    expect(landingRows(results).map(row => row.kind)).toEqual(['full framework', 'full framework', 'full framework'])
  })

  it('invites each framework\'s users to improve their app in the public harness', () => {
    expect(OPEN_LINE).toContain('https://github.com/Kayno0o/prunelle')
    expect(OPEN_LINE).toContain('bench-compare/')
  })
})
