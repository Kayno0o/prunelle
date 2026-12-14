// Property tests for the build pipeline: each property states an invariant a past fix restored, checked over random inputs (#460).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import type { ModuleAnalysis } from '../src/compiler/analyze'
import { analyzeModule, parseTsx } from '../src/compiler/analyze'
import { ASSET_RECORD, carryPreviousAssets } from '../src/build/carry'
import { clientNeeds, clientView, pruneForClient } from '../src/build/client-prune'
import type { EcoIndexGrade } from '../src/build/ecoindex'
import { computeEcoIndex, countDomElements, measureRouteEcoIndex } from '../src/build/ecoindex'
import { assertSafeOutDir, isHiddenPublicPath, normalizeAssetPrefix } from '../src/build/files'
import { distLocator, firstLoadUrls } from '../src/build/first-load'
import { ModuleGraph, reviveAnalysis, slimAnalysis } from '../src/build/graph'
import { isInside } from '../src/build/is-inside'
import type { IslandIssue } from '../src/build/islands'
import { analyzeIslands, islandKey, planIslands } from '../src/build/islands'
import { createPromoter, MAX_REEXPORT_DEPTH, resolveExportTarget, resolveNamespaceModule } from '../src/build/island-promote'
import { assertOwnOutDir, OUTPUT_MARKER, processSuffix, removeStaleStages, stageDirFor, swapStage } from '../src/build/output'
import { createPluginHost, createPublicFiles } from '../src/build/plugin-host'
import { createReachWalker } from '../src/build/reach'
import { renderProblems, serverNodeEnvReads } from '../src/build/render-rules'
import type { BundleReport, RouteBundleMetrics } from '../src/build/report'
import { analyzeBundleWeights, checkFirstLoadBudget, routeFirstLoad } from '../src/build/report'
import { resolveImportPath } from '../src/build/resolve'
import {
  assertNoRouteConflicts,
  assertPathUrls,
  dirToRoutePatternFromRel,
  fileToRoutePath,
  fileToRoutePattern,
  normalizeRoutePattern,
  routeFileProblem,
  routeGroupsOf,
} from '../src/build/routes'
import type { BuildManifest, RouteManifestEntry } from '../src/build/manifest'
import type { StaticRedirect } from '../src/build/static-headers'
import { caddySnippet, netlifyHeaders, nginxSnippet, parseRedirects } from '../src/build/static-headers'
import type { SecurityHeadersOptions } from '../src/server/security'
import { createAppContext } from '../src/plugins/context'

const JS_SUFFIX_RE = /\.(?:js|jsx|mjs)$/

// In-memory ModuleGraph so graph/island/reach properties run hundreds of random graphs with zero disk I/O.
class MemoryGraph extends ModuleGraph {
  private readonly files = new Map<string, string>()

  constructor(root: string, entries: Record<string, string>) {
    super(root)
    for (const [rel, code] of Object.entries(entries))
      this.files.set(resolve(root, rel), code)
  }

  override source(file: string): string {
    const code = this.files.get(file)
    if (code === undefined)
      throw new Error(`MemoryGraph: missing ${file}`)
    return code
  }

  override resolve(from: string, specifier: string): string | undefined {
    if (!specifier.startsWith('.'))
      return undefined
    const base = resolve(dirname(from), specifier)
    const bare = base.replace(JS_SUFFIX_RE, '')
    const candidates = extname(base) === ''
      ? [`${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts'), base]
      : [base, `${base}.tsx`, `${base}.ts`, join(base, 'index.tsx'), join(base, 'index.ts'), ...(bare === base ? [] : [`${bare}.tsx`, `${bare}.ts`])]
    return candidates.find(c => this.files.has(c))
  }

  override load(file: string): ModuleAnalysis {
    const existing = this.analyses.get(file)
    if (existing !== undefined)
      return existing
    const analysis = analyzeModule(file, this.source(file))
    this.analyses.set(file, analysis)
    for (const dep of this.localDeps(file))
      this.load(dep)
    return analysis
  }
}

function thrown(fn: () => void): unknown {
  try {
    fn()
  }
  catch (err) {
    return err
  }
  return undefined
}

let tempRoot = ''
beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'prunelle-build-props-'))
})
afterAll(() => {
  if (tempRoot !== '')
    rmSync(tempRoot, { recursive: true, force: true })
})

const ident = fc.stringMatching(/^[a-z][a-z0-9]{1,8}$/)
const upperIdent = fc.stringMatching(/^[A-Z][a-zA-Z0-9]{1,8}$/)
const safeSeg = fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/).filter(s => s !== 'index')
const groupName = fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/)

describe('route paths, groups, conflicts and unroutable segments (13e57a2, c073f42, 39f62db)', () => {
  type RouteSeg =
    | { kind: 'static', name: string }
    | { kind: 'param', name: string, matcher?: string | undefined }
    | { kind: 'optional', name: string, matcher?: string | undefined }
    | { kind: 'catchall', name: string, matcher?: string | undefined }

  const matcherOpt = fc.option(fc.constantFrom('integer', 'uuid', 'slug', 'alpha'), { nil: undefined })
  const routeSeg: fc.Arbitrary<RouteSeg> = fc.oneof(
    safeSeg.map(name => ({ kind: 'static' as const, name })),
    fc.record({ kind: fc.constant('param' as const), name: ident, matcher: matcherOpt }),
    fc.record({ kind: fc.constant('optional' as const), name: ident, matcher: matcherOpt }),
  )
  const catchAllSeg: fc.Arbitrary<RouteSeg> = fc.record({
    kind: fc.constant('catchall' as const),
    name: ident,
    matcher: matcherOpt,
  })

  function toFileSeg(seg: RouteSeg): string {
    if (seg.kind === 'static')
      return seg.name
    const body = seg.matcher === undefined ? seg.name : `${seg.name}=${seg.matcher}`
    if (seg.kind === 'param')
      return `[${body}]`
    if (seg.kind === 'optional')
      return `[[${body}]]`
    return `[...${body}]`
  }

  function toUrlSeg(seg: RouteSeg): string {
    if (seg.kind === 'static')
      return seg.name
    const body = seg.matcher === undefined ? seg.name : `${seg.name}=${seg.matcher}`
    if (seg.kind === 'param')
      return `:${body}`
    if (seg.kind === 'optional')
      return `:${body}?`
    return `*${body}`
  }

  test('route groups are invisible to URL paths and patterns, and recovered outermost-first', () => {
    const routesDir = '/app/src/routes'
    fc.assert(fc.property(
      fc.array(routeSeg, { minLength: 1, maxLength: 4 }),
      fc.boolean(),
      fc.array(fc.tuple(fc.nat(5), groupName), { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      (segs, withCatchAll, groups, asIndex) => {
        const full: RouteSeg[] = withCatchAll ? [...segs, { kind: 'catchall', name: 'rest' }] : segs
        const baseParts = full.map(toFileSeg)
        const baseFile = asIndex
          ? join(routesDir, ...baseParts, 'index.tsx')
          : join(routesDir, ...baseParts.slice(0, -1), `${baseParts.at(-1)!}.tsx`)

        const dirParts = asIndex ? [...baseParts] : baseParts.slice(0, -1)
        const fileName = asIndex ? 'index.tsx' : `${baseParts.at(-1)!}.tsx`
        const inserted: string[] = [...dirParts]
        const expectedGroups: string[] = []
        // Insert groups at clamped positions and record their final order.
        for (const [pos, g] of groups)
          inserted.splice(pos % (inserted.length + 1), 0, `(${g})`)
        for (const p of inserted) {
          if (p.startsWith('(') && p.endsWith(')'))
            expectedGroups.push(p.slice(1, -1))
        }
        const groupedFile = join(routesDir, ...inserted, fileName)

        expect(fileToRoutePath(routesDir, groupedFile)).toBe(fileToRoutePath(routesDir, baseFile))
        expect(fileToRoutePath(routesDir, groupedFile)).toBe(`/${full.map(toUrlSeg).join('/')}`)
        expect(fileToRoutePattern(routesDir, groupedFile)).toBe(fileToRoutePattern(routesDir, baseFile))
        expect(routeGroupsOf(routesDir, groupedFile)).toEqual(expectedGroups)
        expect(dirToRoutePatternFromRel(inserted.join('/'))).toBe(dirToRoutePatternFromRel(dirParts.join('/')))
      },
    ), { numRuns: 150 })
  })

  test('conflict normalization ignores param names and groups, distinguishes optionality and matchers', () => {
    const root = '/app'
    const routesDir = '/app/src/routes'
    fc.assert(fc.property(
      fc.array(routeSeg, { minLength: 1, maxLength: 3 }),
      fc.option(catchAllSeg, { nil: undefined }),
      fc.array(ident, { minLength: 4, maxLength: 4 }),
      groupName,
      groupName,
      fc.boolean(),
      (segs, tail, altNames, g1, g2, useIndex) => {
        const all = tail === undefined ? segs : [...segs, tail]
        const renamed = all.map((s, i) => s.kind === 'static' ? s : { ...s, name: `${altNames[i % altNames.length]!}${i}` })
        const partsA = all.map(toFileSeg)
        const partsB = renamed.map(toFileSeg)
        const fileA = join(routesDir, `(${g1})`, ...partsA.slice(0, -1), `${partsA.at(-1)!}.tsx`)
        const fileB = useIndex
          ? join(routesDir, `(${g2})`, ...partsB, 'index.tsx')
          : join(routesDir, `(${g2})`, ...partsB.slice(0, -1), `${partsB.at(-1)!}.tsx`)

        expect(normalizeRoutePattern(fileToRoutePath(routesDir, fileA)))
          .toBe(normalizeRoutePattern(fileToRoutePath(routesDir, fileB)))
        expect(thrown(() => assertNoRouteConflicts(root, routesDir, [fileA, fileB]))).toBeInstanceOf(Error)

        // Changing a dynamic segment's matcher or optionality produces a distinct, non-conflicting route.
        const dynIdx = all.findIndex(s => s.kind === 'param' || s.kind === 'optional')
        if (dynIdx !== -1) {
          const target = all[dynIdx]!
          if (target.kind === 'param' || target.kind === 'optional') {
            const altered = [...all]
            altered[dynIdx] = target.kind === 'param'
              ? { kind: 'optional', name: target.name, matcher: target.matcher }
              : { kind: 'param', name: target.name, matcher: target.matcher }
            const altParts = altered.map(toFileSeg)
            const fileC = join(routesDir, ...altParts.slice(0, -1), `${altParts.at(-1)!}.tsx`)
            expect(normalizeRoutePattern(fileToRoutePath(routesDir, fileA)))
              .not.toBe(normalizeRoutePattern(fileToRoutePath(routesDir, fileC)))
            expect(thrown(() => assertNoRouteConflicts(root, routesDir, [fileA, fileC]))).toBeUndefined()

            const matcherAltered = [...all]
            matcherAltered[dynIdx] = { ...target, matcher: target.matcher === 'integer' ? 'uuid' : 'integer' }
            const mParts = matcherAltered.map(toFileSeg)
            const fileD = join(routesDir, ...mParts.slice(0, -1), `${mParts.at(-1)!}.tsx`)
            expect(normalizeRoutePattern(fileToRoutePath(routesDir, fileA)))
              .not.toBe(normalizeRoutePattern(fileToRoutePath(routesDir, fileD)))
            expect(thrown(() => assertNoRouteConflicts(root, routesDir, [fileA, fileD]))).toBeUndefined()
          }
        }
      },
    ), { numRuns: 150 })
  })

  test('routeFileProblem refuses mixed text-param segments and optional catch-alls, accepts valid route shapes', () => {
    const validPage = analyzeModule('src/routes/page.tsx', 'export default function Page() { return <div /> }')
    const badSegment = fc.oneof(
      fc.tuple(safeSeg, ident).map(([pre, p]) => `${pre}-[${p}]`),
      fc.tuple(ident, safeSeg).map(([p, suf]) => `[${p}]-${suf}`),
      fc.tuple(ident, ident).map(([a, b]) => `[${a}]-[${b}]`),
      ident.map(r => `[[...${r}]]`),
    )
    fc.assert(fc.property(
      fc.array(routeSeg, { maxLength: 3 }),
      badSegment,
      fc.nat(3),
      (segs, bad, pos) => {
        const goodParts = segs.length === 0 ? ['index'] : segs.map(toFileSeg)
        const goodFile = `src/routes/${goodParts.join('/')}.tsx`
        expect(routeFileProblem(validPage, goodFile, 'src/routes')).toBeUndefined()

        const badParts = [...segs.map(toFileSeg)]
        badParts.splice(pos % (badParts.length + 1), 0, bad)
        const badFile = `src/routes/${badParts.join('/')}.tsx`
        const problem = routeFileProblem(validPage, badFile, 'src/routes')
        expect(problem).toBeDefined()
        expect(problem!).toContain(bad)
      },
    ), { numRuns: 120 })
  })

  test('assertPathUrls accepts arrays of slash-prefixed strings and refuses every other value', () => {
    const slashUrl = fc.stringMatching(/^\/[a-z0-9/_-]{0,16}$/)
    const nonSlashStr = fc.string({ maxLength: 12 }).filter(s => !s.startsWith('/'))
    const badElem = fc.oneof(nonSlashStr, fc.integer(), fc.boolean(), fc.constant(null), fc.constant(undefined))

    fc.assert(fc.property(fc.array(slashUrl, { maxLength: 8 }), (urls) => {
      expect(thrown(() => assertPathUrls(urls, 'src/routes/[slug].tsx'))).toBeUndefined()
    }), { numRuns: 100 })

    fc.assert(fc.property(
      fc.oneof(
        fc.string(),
        fc.integer(),
        fc.boolean(),
        fc.constant(null),
        fc.constant(undefined),
        fc.dictionary(ident, fc.string()),
        fc.tuple(fc.array(slashUrl, { maxLength: 4 }), badElem, fc.array(slashUrl, { maxLength: 4 }))
          .map(([a, bad, b]) => [...a, bad, ...b]),
      ),
      (invalid) => {
        expect(thrown(() => assertPathUrls(invalid, 'src/routes/[slug].tsx'))).toBeInstanceOf(Error)
      },
    ), { numRuns: 120 })
  })
})

describe('client pruning strips server code and statements referencing it while keeping island bindings (42e60fd, d905bf9)', () => {
  type TopStmtKind = 'expr' | 'if' | 'try' | 'for' | 'while' | 'switch' | 'block' | 'label'

  function renderServerStmt(kind: TopStmtKind, serverRef: string): string {
    switch (kind) {
      case 'expr': return `${serverRef}();`
      case 'if': return `if (${serverRef}) { console.log(1); }`
      case 'try': return `try { ${serverRef}(); } catch {}`
      case 'for': return `for (let i = 0; i < 1; i++) { ${serverRef}(); }`
      case 'while': return `while (false) { ${serverRef}(); }`
      case 'switch': return `switch (0) { case 0: ${serverRef}(); break; }`
      case 'block': return `{ ${serverRef}(); }`
      case 'label': return `srvLbl: { ${serverRef}(); break srvLbl; }`
    }
  }

  test('pruneForClient drops pruned bindings and every top-level statement referencing them while preserving unrelated statements and line numbers', () => {
    const stmtKind = fc.constantFrom<TopStmtKind>('expr', 'if', 'try', 'for', 'while', 'switch', 'block', 'label')
    fc.assert(fc.property(
      fc.array(stmtKind, { minLength: 1, maxLength: 4 }),
      fc.boolean(),
      fc.boolean(),
      (stmtKinds, withSideEffect, preserveLines) => {
        const lines: string[] = [
          'import { signal } from "prunelle";',
          'import { readFileSync as srvRead } from "node:fs";',
          'import type { ServerOnlyType } from "./types";',
        ]
        if (withSideEffect)
          lines.push('import "./widget.css";')
        lines.push(
          'const srvConfig = "secret-server-value";',
          'function srvHelper() { return srvRead(srvConfig); }',
          'class SrvStore { get() { return srvHelper(); } }',
          'export const load = () => ({ data: new SrvStore().get() });',
        )
        for (const k of stmtKinds)
          lines.push(renderServerStmt(k, 'srvHelper'))
        lines.push('const keptVal = "hello";')
        lines.push('for (const n of [1]) console.log(n);')
        const islandLineIdx = lines.length
        lines.push('export function Widget() { const n = signal(0); return <button onClick={() => { n.value++; }}>{keptVal}{n.value}</button>; }')
        lines.push('export default function Page() { return <main><Widget /></main>; }')

        const code = lines.join('\n')
        const keep = new Set(['Widget', 'signal', 'keptVal'])
        const pruned = pruneForClient(code, parseTsx('Page.tsx', code), keep, { preserveLines })

        const parsed = parseTsx('Page.tsx', pruned)
        expect(parsed.body.length).toBeGreaterThan(0)

        for (const forbidden of ['srvRead', 'srvConfig', 'srvHelper', 'SrvStore', 'node:fs', 'load', 'Page', 'srvLbl'])
          expect(pruned).not.toContain(forbidden)

        expect(pruned).toContain('Widget')
        expect(pruned).toContain('keptVal')
        expect(pruned).toContain('console.log(n)')
        expect(pruned).toContain('ServerOnlyType')
        if (withSideEffect)
          expect(pruned).toContain('./widget.css')
        if (preserveLines) {
          expect(pruned.split('\n').length).toBe(code.split('\n').length)
          expect(pruned.split('\n')[islandLineIdx]).toContain('export function Widget()')
        }
      },
    ), { numRuns: 80 })
  })

  test('clientNeeds keeps top-level array and object destructurings read by an island and drops server-only ones', () => {
    fc.assert(fc.property(
      fc.constantFrom('array' as const, 'object' as const, 'rest' as const),
      fc.boolean(),
      (destructKind, readSecond) => {
        const lines: string[] = [
          'import { signal } from "prunelle";',
          'import { srvData } from "./server";',
          'import { cliData } from "./client";',
          'const { srvSecret } = srvData;',
        ]
        let readExpr: string
        if (destructKind === 'array') {
          lines.push('const [keptFirst, keptSecond] = cliData();')
          readExpr = readSecond ? 'keptSecond' : 'keptFirst'
        }
        else if (destructKind === 'rest') {
          lines.push('const [keptHead, ...keptTail] = cliData();')
          readExpr = readSecond ? 'keptTail.join(",")' : 'keptHead'
        }
        else {
          lines.push('const { keptA, keptB: keptAlias } = cliData();')
          readExpr = readSecond ? 'keptAlias' : 'keptA'
        }
        lines.push(`export function Widget() { const n = signal(0); return <button onClick={() => { n.value++; }}>{${readExpr}}{n.value}</button>; }`)
        lines.push('export default function Page() { return <main>{srvSecret}<Widget /></main>; }')

        const code = lines.join('\n')
        const analysis = analyzeModule('Page.tsx', code)
        const pruned = pruneForClient(code, analysis.program, clientNeeds(analysis, ['Widget']))

        expect(parseTsx('Page.tsx', pruned).body.length).toBeGreaterThan(0)
        expect(pruned).toContain('cliData')
        expect(pruned).toContain('Widget')
        expect(pruned).not.toContain('srvSecret')
        expect(pruned).not.toContain('srvData')
        expect(pruned).not.toContain('./server')
      },
    ), { numRuns: 60 })
  })

  test('clientNeeds -> pruneForClient drops server bindings referenced only by top-level statements while keeping client bindings and client side-effects (#522)', () => {
    const stmtKind = fc.constantFrom<TopStmtKind>('expr', 'if', 'try', 'for', 'while', 'switch', 'block', 'label')
    fc.assert(fc.property(
      fc.array(stmtKind, { minLength: 1, maxLength: 4 }),
      fc.boolean(),
      fc.boolean(),
      (stmtKinds, directImportRef, withMixedClientRef) => {
        const lines: string[] = [
          'import { signal } from "prunelle";',
          'import { db } from "./db";',
          'import { readFileSync as srvRead } from "node:fs";',
          'const srvHelper = () => srvRead("/etc/hostname", "utf8");',
          'export const load = () => ({ host: srvHelper(), rows: db.query() });',
          'const count = signal(0);',
          'count.value = 1;',
          'const sharedTag = "posts";',
          'document.title = "ready";',
        ]
        for (const k of stmtKinds)
          lines.push(renderServerStmt(k, directImportRef ? 'db.warm' : 'srvHelper'))
        if (withMixedClientRef)
          lines.push('if (db.ready) { console.log(sharedTag); }')
        lines.push('export function Widget() { return <button onClick={() => { count.value++; }}>{sharedTag}:{count.value}</button>; }')
        lines.push('export default function Page() { return <main>{srvHelper()}<Widget /></main>; }')

        const code = lines.join('\n')
        const analysis = analyzeModule('Page.tsx', code)
        const keep = clientNeeds(analysis, ['Widget'])

        expect(keep.has('Widget')).toBe(true)
        expect(keep.has('signal')).toBe(true)
        expect(keep.has('count')).toBe(true)
        expect(keep.has('sharedTag')).toBe(true)
        expect(keep.has('db')).toBe(false)
        expect(keep.has('srvRead')).toBe(false)
        expect(keep.has('srvHelper')).toBe(false)
        expect(keep.has('load')).toBe(false)
        expect(keep.has('Page')).toBe(false)

        const pruned = pruneForClient(code, analysis.program, keep)
        expect(parseTsx('Page.tsx', pruned).body.length).toBeGreaterThan(0)

        for (const forbidden of ['./db', 'db.warm', 'db.ready', 'node:fs', 'srvRead', 'srvHelper', 'load', 'Page', 'srvLbl'])
          expect(pruned).not.toContain(forbidden)

        expect(pruned).toContain('export function Widget()')
        expect(pruned).toContain('const count = signal(0);')
        expect(pruned).toContain('count.value = 1;')
        expect(pruned).toContain('const sharedTag = "posts";')
        expect(pruned).toContain('document.title = "ready";')
      },
    ), { numRuns: 80 })
  })

  test('clientNeeds keeps interactive and standalone-import top-level statements while dropping statements touching pruned server bindings (#522)', () => {
    const code = [
      'import { signal, effect } from "prunelle";',
      'import { syncTitle } from "./title";',
      'import { registerPlugin } from "./chart-plugin";',
      'import { db } from "./db";',
      'registerPlugin();',
      'const count = signal(0);',
      'effect(() => syncTitle(count.value));',
      'try { db.warm(); } catch {}',
      'export const load = () => db.list();',
      'export function Widget() { return <button onClick={() => { count.value++; }}>{count.value}</button>; }',
      'export default function Page() { return <main><Widget /></main>; }',
    ].join('\n')
    const analysis = analyzeModule('Page.tsx', code)
    const keep = clientNeeds(analysis, ['Widget'])

    expect(keep.has('effect')).toBe(true)
    expect(keep.has('syncTitle')).toBe(true)
    expect(keep.has('registerPlugin')).toBe(true)
    expect(keep.has('count')).toBe(true)
    expect(keep.has('db')).toBe(false)

    const pruned = pruneForClient(code, analysis.program, keep)
    expect(pruned).toContain('syncTitle')
    expect(pruned).toContain('registerPlugin();')
    expect(pruned).toContain('effect(() => syncTitle(count.value));')
    expect(pruned).not.toContain('./db')
    expect(pruned).not.toContain('db.warm')

    const envCode = [
      'import { db } from "./db";',
      'if (process.env.NODE_ENV === "production") db.warm();',
      'export const load = () => db.list();',
      'export function Widget() { return <button onClick={() => {}}>{process.env.NODE_ENV}</button>; }',
      'export default function Page() { return <main><Widget /></main>; }',
    ].join('\n')
    const envAnalysis = analyzeModule('EnvPage.tsx', envCode)
    const envKeep = clientNeeds(envAnalysis, ['Widget'])
    const reads = serverNodeEnvReads(envAnalysis, { clientFiles: new Set(['EnvPage.tsx']), clientKeep: new Map([['EnvPage.tsx', envKeep]]) }, 'EnvPage.tsx')
    expect(reads).toEqual([envCode.indexOf('process.env.NODE_ENV')])
  })

  test('clientView filters imports and dynamic imports without triggering lazy program parsing', () => {
    fc.assert(fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      (hasSideEffect, hasClientDyn, hasServerTopStmtDyn) => {
        const code = [
          'import { signal } from "prunelle";',
          'import { readFileSync } from "node:fs";',
          'import { db } from "./db";',
          ...(hasSideEffect ? ['import "./base.css";'] : []),
          'export { foo } from "./reexported";',
          'export async function load() { const m = await import("./srv-only"); return [readFileSync(m.p), db.ready]; }',
          ...(hasServerTopStmtDyn ? ['if (db.ready) { void import("./srv-stmt-only"); }'] : []),
          `export function Island() { const c = signal(0); ${hasClientDyn ? 'const run = () => import("./cli-only");' : ''} return <button onClick={() => { c.value++; ${hasClientDyn ? 'void run();' : ''} }}>{c.value}</button>; }`,
        ].join('\n')
        const full = analyzeModule('Page.tsx', code)
        const revived = reviveAnalysis(slimAnalysis(full), code)
        let programReads = 0
        const origDesc = Object.getOwnPropertyDescriptor(revived, 'program')!
        Object.defineProperty(revived, 'program', {
          get() {
            programReads++
            return origDesc.get!.call(revived)
          },
          enumerable: true,
          configurable: true,
        })

        const keep = clientNeeds(revived, ['Island'])
        const view = clientView(revived, code, keep)

        // Creating clientView must NOT trigger the lazy .program getter.
        expect(programReads).toBe(0)
        expect(view.reexports).toEqual([])
        expect(view.imports.some(i => i.source === 'node:fs')).toBe(false)
        expect(view.imports.some(i => i.source === './db')).toBe(false)
        expect(view.imports.some(i => i.source === 'prunelle')).toBe(true)
        expect(view.imports.some(i => i.source === './base.css')).toBe(hasSideEffect)
        expect(view.dynamicImports.map(d => d.source)).toEqual(hasClientDyn ? ['./cli-only'] : [])
      },
    ), { numRuns: 40 })
  })
})

describe('path confinement, assetPrefix, outDir safety and public dotfile rules (7db8f6c, 927e2e9, 1363c8e, c073f42, e82e542, 3f38eb8, 4823432, c0a2970)', () => {
  test('isInside confines paths without false positives on sibling prefixes or ..x names', () => {
    const insideSeg = fc.oneof(safeSeg, safeSeg.map(s => `..${s}`))
    fc.assert(fc.property(
      fc.array(safeSeg, { minLength: 1, maxLength: 3 }),
      fc.array(insideSeg, { minLength: 1, maxLength: 4 }),
      fc.integer({ min: 1, max: 3 }),
      safeSeg,
      (baseParts, innerParts, climbUp, siblingTail) => {
        const dir = `/${baseParts.join('/')}`
        const child = resolve(dir, ...innerParts)
        expect(isInside(dir, child)).toBe(true)
        expect(isInside(dir, child, { orSame: true })).toBe(true)

        expect(isInside(dir, dir)).toBe(false)
        expect(isInside(dir, dir, { orSame: true })).toBe(true)

        const escapedName = baseParts.includes(siblingTail) ? `${siblingTail}-out` : siblingTail
        const escaped = resolve(dir, ...Array.from({ length: climbUp }, () => '..'), escapedName)
        expect(isInside(dir, escaped)).toBe(false)
        expect(isInside(dir, escaped, { orSame: true })).toBe(false)

        // Sibling directory sharing a string prefix (/a/foo2 vs /a/foo) is not inside /a/foo.
        const siblingPrefix = `${dir}${siblingTail}`
        expect(isInside(dir, siblingPrefix)).toBe(false)
        expect(isInside(dir, siblingPrefix, { orSame: true })).toBe(false)
      },
    ), { numRuns: 200 })
  })

  test('normalizeAssetPrefix accepts valid root-relative paths and remote URLs and rejects all invalid prefixes', () => {
    const pathSeg = fc.stringMatching(/^[a-z0-9._-]{1,8}$/).filter(s => s !== '..')
    const hostSeg = fc.stringMatching(/^[a-z][a-z0-9-]{0,6}$/)
    const trailingSlashes = fc.stringMatching(/^\/{0,3}$/)

    const validLocal = fc.tuple(fc.array(pathSeg, { minLength: 1, maxLength: 3 }), trailingSlashes)
      .map(([segs, tail]) => `/${segs.join('/')}${tail}`)
    const validRemote = fc.tuple(
      fc.constantFrom('https://', 'http://', '//'),
      hostSeg,
      fc.constantFrom('.example.com', '.cdn.test'),
      fc.array(pathSeg, { maxLength: 3 }),
      trailingSlashes,
    ).map(([scheme, host, tld, segs, tail]) => `${scheme}${host}${tld}${segs.length > 0 ? `/${segs.join('/')}` : ''}${tail}`)

    fc.assert(fc.property(fc.oneof(validLocal, validRemote), (raw) => {
      const norm = normalizeAssetPrefix(raw)
      expect(norm.endsWith('/')).toBe(false)
      expect(normalizeAssetPrefix(norm)).toBe(norm)
    }), { numRuns: 150 })

    const invalid = fc.oneof(
      fc.constant(''),
      pathSeg, // missing leading slash
      fc.tuple(pathSeg, fc.constantFrom(' ', '\t', '\n', '?', '#', '\\')).map(([a, bad]) => `/${a}${bad}x`),
      fc.tuple(fc.array(pathSeg, { maxLength: 2 }), pathSeg).map(([pre, post]) => `/${[...pre, '..', post].join('/')}`),
      fc.constantFrom('https://', 'http://', '//', 'https://cdn.test/a?x=1', 'https://cdn.test/a#h', 'ftp://cdn.test/a'),
    )
    fc.assert(fc.property(invalid, (raw) => {
      expect(thrown(() => normalizeAssetPrefix(raw))).toBeInstanceOf(Error)
    }), { numRuns: 150 })
  })

  test('isHiddenPublicPath rejects every dot segment except a leading .well-known', () => {
    const dotSeg = safeSeg.map(s => `.${s}`).filter(s => s !== '.well-known')
    const anySeg = fc.oneof(safeSeg, dotSeg, fc.constant('.well-known'))
    fc.assert(fc.property(
      fc.array(anySeg, { minLength: 1, maxLength: 5 }),
      fc.constantFrom('/', '\\'),
      (segs, sep) => {
        const rel = segs.join(sep)
        const expected = segs.some((s, i) => s.startsWith('.') && !(i === 0 && s === '.well-known'))
        expect(isHiddenPublicPath(rel)).toBe(expected)
      },
    ), { numRuns: 200 })
  })

  test('assertSafeOutDir refuses protected paths and publicDir descendants; assertOwnOutDir refuses unmarked folders', () => {
    const proj = mkdtempSync(join(tempRoot, 'outdir-'))
    const routesDir = join(proj, 'src', 'routes')
    const publicDir = join(proj, 'public')
    mkdirSync(routesDir, { recursive: true })
    mkdirSync(publicDir, { recursive: true })

    // Protected targets and any folder nested inside publicDir are always refused.
    fc.assert(fc.property(fc.array(safeSeg, { maxLength: 3 }), (nested) => {
      const insidePublic = nested.length === 0 ? publicDir : join(publicDir, ...nested)
      expect(thrown(() => assertSafeOutDir(proj, insidePublic, routesDir, publicDir))).toBeInstanceOf(Error)
    }), { numRuns: 40 })

    for (const bad of ['/', tmpdir(), proj, dirname(proj), join(proj, 'src'), routesDir, join(proj, 'package.json'), join(proj, 'prunelle.config.ts')])
      expect(thrown(() => assertSafeOutDir(proj, bad, routesDir, publicDir))).toBeInstanceOf(Error)

    // Safe sibling or nested non-protected outDir passes.
    fc.assert(fc.property(safeSeg.filter(s => s !== 'src' && s !== 'public'), (name) => {
      expect(thrown(() => assertSafeOutDir(proj, join(proj, name), routesDir, publicDir))).toBeUndefined()
    }), { numRuns: 20 })

    // assertOwnOutDir refuses arbitrary unmarked directories (even with custom assetPrefix folder names), accepts marked or legacy prunelle outputs.
    let seq = 0
    const nonMarker = safeSeg.filter(s => s !== '_pru' && s !== '_kay' && s !== 'manifest.json' && s !== 'server')
    fc.assert(fc.property(
      fc.array(nonMarker, { minLength: 1, maxLength: 3 }),
      fc.constantFrom('unmarked' as const, 'empty' as const, 'marker' as const, 'server' as const, 'pru' as const, 'kay' as const),
      (entries, mode) => {
        const dir = join(proj, `out-${seq++}`)
        mkdirSync(dir, { recursive: true })
        if (mode === 'unmarked') {
          for (const e of entries)
            writeFileSync(join(dir, e), 'user file')
          expect(thrown(() => assertOwnOutDir(proj, dir))).toBeInstanceOf(Error)
        }
        else {
          if (mode === 'marker')
            writeFileSync(join(dir, OUTPUT_MARKER), 'built')
          else if (mode === 'server') {
            writeFileSync(join(dir, 'manifest.json'), '{}')
            mkdirSync(join(dir, 'server'))
          }
          else if (mode === 'pru')
            mkdirSync(join(dir, '_pru'))
          else if (mode === 'kay')
            mkdirSync(join(dir, '_kay'))
          expect(thrown(() => assertOwnOutDir(proj, dir))).toBeUndefined()
        }
      },
    ), { numRuns: 40 })
  })

  test('plugin emitAsset and emitPublic confine writes, normalize paths and drop stale sidecars on rewrite', async () => {
    const base = mkdtempSync(join(tempRoot, 'plugin-host-'))
    const clientDir = join(base, 'client')
    const outPublicDir = join(base, 'public')
    mkdirSync(clientDir, { recursive: true })
    mkdirSync(outPublicDir, { recursive: true })

    let idx = 0
    await fc.assert(fc.asyncProperty(
      fc.array(safeSeg, { minLength: 1, maxLength: 3 }),
      fc.integer({ min: 0, max: 3 }),
      fc.boolean(),
      fc.constantFrom('asset' as const, 'public' as const),
      async (segs, leadingSlashes, useBackslash, kind) => {
        const uniqueSegs = [...segs.slice(0, -1), `${segs.at(-1)!}-${idx++}.txt`]
        const expectedRel = uniqueSegs.join('/')
        const sep = useBackslash ? '\\' : '/'
        const messyPath = `${'/'.repeat(leadingSlashes)}.${sep}${uniqueSegs.join(sep)}`
        const escapePath = `${'../'.repeat(uniqueSegs.length + 1)}escape-${idx}.txt`

        const targetBase = kind === 'asset' ? clientDir : outPublicDir
        const precompressed = new Set<string>([join(targetBase, expectedRel)])
        const assets: string[] = []
        const publicFiles = createPublicFiles()
        let returnedUrl = ''
        let escapeErr: unknown

        const plugin = {
          name: 'prop-plugin',
          build(ctx: { emitAsset: (p: string, c: string) => string, emitPublic: (p: string, c: string) => string }) {
            const emit = kind === 'asset' ? ctx.emitAsset : ctx.emitPublic
            // Seed stale sidecars before rewriting.
            const abs = join(targetBase, expectedRel)
            mkdirSync(dirname(abs), { recursive: true })
            writeFileSync(abs, 'old')
            writeFileSync(`${abs}.br`, 'stale-br')
            writeFileSync(`${abs}.gz`, 'stale-gz')
            returnedUrl = emit(messyPath, 'fresh')
            escapeErr = thrown(() => emit(escapePath, 'bad'))
          },
        }

        const host = createPluginHost({
          plugins: [plugin],
          appCtx: createAppContext({ root: base, outDir: base, publicDir: outPublicDir, assetPrefix: '/_pru', dev: false }),
          root: base,
          routesDir: join(base, 'routes'),
          outDir: base,
          clientDir,
          outPublicDir,
          publicDir: join(base, 'public'),
          assetPrefix: '/_pru',
          minify: false,
          isStatic: false,
          isDev: false,
          precompressed,
          routes: [],
          publicFiles,
          assets,
          styleUrls: [],
          globalStyles: [],
        })
        await host.runBuild()

        expect(returnedUrl).toBe(kind === 'asset' ? `/_pru/${expectedRel}` : `/${expectedRel}`)
        expect(readFileSync(join(targetBase, expectedRel), 'utf8')).toBe('fresh')
        // Stale sidecars must be removed on rewrite (#403/#404).
        expect(existsSync(join(targetBase, `${expectedRel}.br`))).toBe(false)
        expect(existsSync(join(targetBase, `${expectedRel}.gz`))).toBe(false)
        if (kind === 'asset')
          expect(assets).toContain(expectedRel)
        else
          expect(publicFiles.files).toContain(expectedRel)
        expect(escapeErr).toBeInstanceOf(Error)
        expect((escapeErr as Error).message).toContain('prop-plugin')
      },
    ), { numRuns: 40 })
  })
})

describe('static host headers and redirect snippets stay safe (aaf22f4)', () => {
  const safePath = fc.array(safeSeg, { minLength: 1, maxLength: 3 }).map(s => `/${s.join('/')}`)
  const validStatus = fc.constantFrom(301, 302, 303, 307, 308)
  const invalidStatus = fc.constantFrom(200, 204, 304, 400, 404, 410, 500)
  const unsafeChar = fc.constantFrom(';', '{', '}', '\'', '"', '$', '\\')

  test('parseRedirects, caddySnippet and nginxSnippet allow only exact 3xx redirects free of wildcards and config-breaking tokens', () => {
    const validLine = fc.tuple(safePath, safePath, validStatus, fc.boolean())
      .map(([from, to, status, force]) => ({
        text: `${from} ${to} ${status}${force ? '!' : ''}`,
        expected: { from, to, status },
      }))
    const unsafeLine = fc.oneof(
      fc.tuple(safePath, safePath, invalidStatus).map(([f, t, s]) => `${f} ${t} ${s}`),
      fc.tuple(safePath, safePath).map(([f, t]) => `${f}/* ${t} 301`),
      fc.tuple(safePath, safePath).map(([f, t]) => `${f}/:id ${t} 301`),
      fc.tuple(safePath, safePath, unsafeChar).map(([f, t, ch]) => `${f}${ch}x ${t} 301`),
      fc.tuple(safePath, safePath, unsafeChar).map(([f, t, ch]) => `${f} ${t}${ch}x 302`),
      safePath.map(f => `# ${f} /target 301`),
    ).map(text => ({ text, expected: undefined as StaticRedirect | undefined }))

    fc.assert(fc.property(
      fc.array(fc.oneof(validLine, unsafeLine), { maxLength: 12 }),
      (lines) => {
        const parsed = parseRedirects(lines.map(l => l.text).join('\n'))
        const expected = lines.map(l => l.expected).filter((r): r is StaticRedirect => r !== undefined)
        expect(parsed).toEqual(expected)

        // Direct calls to caddySnippet / nginxSnippet also filter unsafe rules passed programmatically.
        const poisoned: StaticRedirect[] = [
          ...parsed,
          { from: '/a/*', to: '/b', status: 301 },
          { from: '/ok', to: '/b;add_header', status: 302 },
          { from: '/ok', to: '/b', status: 200 },
        ]
        const caddy = caddySnippet(false, poisoned)
        const nginx = nginxSnippet(false, poisoned)
        const caddyRedirs = caddy.split('\n').filter(l => l.startsWith('redir '))
        const nginxRedirs = nginx.split('\n').filter(l => l.startsWith('location = '))
        expect(caddyRedirs.length).toBe(parsed.length)
        expect(nginxRedirs.length).toBe(parsed.length)
        expect(caddy).not.toContain('add_header')
        expect(nginx).not.toContain('/a/*')
      },
    ), { numRuns: 120 })
  })

  test('static header CSP preserves header-level directives including report-uri and sandbox, strips page-level ones', () => {
    const headerDirectives: [string, string][] = [
      ['frame-ancestors', "'none'"],
      ['base-uri', "'self'"],
      ['form-action', "'self'"],
      ['object-src', "'none'"],
      ['report-uri', 'https://csp.example.test/report'],
      ['sandbox', 'allow-scripts allow-forms'],
    ]
    const pageDirectives: [string, string][] = [
      ['default-src', "'self'"],
      ['script-src', "'self'"],
      ['style-src', "'self'"],
      ['img-src', "'self' data:"],
      ['connect-src', "'self'"],
    ]

    fc.assert(fc.property(
      fc.subarray(headerDirectives, { minLength: 1 }),
      fc.subarray(pageDirectives, { minLength: 1 }),
      (kept, dropped) => {
        const csp = [...kept, ...dropped].map(([k, v]) => `${k} ${v}`).join('; ')
        const opts: SecurityHeadersOptions = { csp, contentTypeOptions: false, frameOptions: false, referrerPolicy: false, permissionsPolicy: false, crossOriginOpenerPolicy: false, crossOriginResourcePolicy: false, hsts: false }
        const outputs = [netlifyHeaders(opts), caddySnippet(opts, []), nginxSnippet(opts, [])]
        for (const out of outputs) {
          for (const [k] of kept)
            expect(out).toContain(k)
          for (const [k] of dropped)
            expect(out).not.toContain(k)
        }
      },
    ), { numRuns: 80 })
  })
})

describe('EcoIndex and first-load weight accounting (d12a88c, 7a1c343, f04b09d, 22ff318)', () => {
  const GRADE_ORDER: Record<EcoIndexGrade, number> = { A: 0, B: 1, C: 2, D: 3, E: 4, F: 5, G: 6 }

  test('computeEcoIndex is bounded, monotone, and matches the reference formulas', () => {
    const metric = fc.integer({ min: -50, max: 10_000_000 })
    const delta = fc.nat(500_000)

    fc.assert(fc.property(metric, metric, metric, delta, delta, delta, (dom, req, bytes, dDom, dReq, dBytes) => {
      const a = computeEcoIndex({ dom, requests: req, weightBytes: bytes })
      const b = computeEcoIndex({
        dom: Math.max(0, dom) + dDom,
        requests: Math.max(0, req) + dReq,
        weightBytes: Math.max(0, bytes) + dBytes,
      })

      expect(Number.isInteger(a.score)).toBe(true)
      expect(a.score).toBeGreaterThanOrEqual(0)
      expect(a.score).toBeLessThanOrEqual(100)
      expect(a.ghgGrams).toBe(Math.round((2 + (2 * (50 - a.score)) / 100) * 100) / 100)
      expect(a.waterCl).toBe(Math.round((3 + (3 * (50 - a.score)) / 100) * 100) / 100)

      // Adding DOM nodes, requests, or weight never improves EcoIndex score or grade.
      expect(b.score).toBeLessThanOrEqual(a.score)
      expect(GRADE_ORDER[b.grade]).toBeGreaterThanOrEqual(GRADE_ORDER[a.grade])
      expect(b.ghgGrams).toBeGreaterThanOrEqual(a.ghgGrams)
      expect(b.waterCl).toBeGreaterThanOrEqual(a.waterCl)
    }), { numRuns: 200 })

    // Size quantile uses decimal KB (1000 B), not KiB (1024 B) (#120): 320 000 B crosses the 319.53 KB quantile (score 97, vs 98 under KiB).
    expect(computeEcoIndex({ dom: 0, requests: 0, weightBytes: 320_000 }).score).toBe(97)
  })

  test('countDomElements counts opening tags while ignoring comments, closing tags, quoted > and raw-text bodies', () => {
    const tagName = fc.constantFrom('div', 'span', 'p', 'section', 'article', 'li', 'a', 'img', 'custom-el')
    const rawTag = fc.constantFrom('script', 'style', 'textarea', 'title')
    const decoyHtml = fc.constantFrom('<div><span></span></div>', '<a href="x">', '<img src="y"/>', 'x < y > z')

    type Piece =
      | { kind: 'el', tag: string, quotedGt: boolean }
      | { kind: 'raw', tag: string, decoy: string }
      | { kind: 'comment', decoy: string }

    const piece: fc.Arbitrary<Piece> = fc.oneof(
      fc.record({ kind: fc.constant('el' as const), tag: tagName, quotedGt: fc.boolean() }),
      fc.record({ kind: fc.constant('raw' as const), tag: rawTag, decoy: decoyHtml }),
      fc.record({ kind: fc.constant('comment' as const), decoy: decoyHtml }),
    )

    fc.assert(fc.property(fc.array(piece, { maxLength: 20 }), (pieces) => {
      let expected = 0
      const html = ['<!DOCTYPE html>']
      for (const p of pieces) {
        if (p.kind === 'el') {
          expected++
          const attr = p.quotedGt ? ' data-x="a>b<c"' : ''
          html.push(p.tag === 'img' ? `<img${attr} />` : `<${p.tag}${attr}>ok</${p.tag}>`)
        }
        else if (p.kind === 'raw') {
          expected++
          html.push(`<${p.tag}>${p.decoy}</${p.tag}>`)
        }
        else {
          html.push(`<!-- ${p.decoy} -->`)
        }
      }
      expect(countDomElements(html.join(''))).toBe(expected)
    }), { numRuns: 150 })
  })

  test('firstLoadUrls selects widest srcset candidate, first picture source, fetched media, and SVG icon', () => {
    const widthPair = fc.uniqueArray(fc.integer({ min: 100, max: 3840 }), { minLength: 2, maxLength: 5 })
    fc.assert(fc.property(
      widthPair,
      fc.boolean(),
      fc.constantFrom('autoplay' as const, 'preload-auto' as const, 'preload-none' as const, 'plain' as const),
      fc.boolean(),
      (widths, hasSvgIcon, mediaMode, duplicateImg) => {
        const srcset = widths.map((w, i) => `/img/p${i}.webp ${w}w`).join(', ')
        const maxWidth = Math.max(...widths)
        const widestUrl = `/img/p${widths.indexOf(maxWidth)}.webp`

        const mediaAttr = mediaMode === 'autoplay'
          ? 'autoplay'
          : mediaMode === 'preload-auto'
            ? 'preload="auto"'
            : mediaMode === 'preload-none'
              ? 'preload="none"'
              : ''

        const html = [
          `<link rel="icon" href="/favicon.ico" />`,
          ...(hasSvgIcon ? [`<link rel="icon" type="image/svg+xml" href="/favicon.svg" />`] : []),
          `<img src="/img/fallback.jpg" srcset="${srcset}" />`,
          ...(duplicateImg ? [`<img src="${widestUrl}" />`] : []),
          `<picture><source srcset="/pic/first.avif" /><source srcset="/pic/second.webp" /><img src="/pic/fallback.jpg" /></picture>`,
          `<video ${mediaAttr} poster="/vid/poster.jpg"><source src="/vid/first.mp4" /><source src="/vid/second.webm" /></video>`,
        ].join('')

        const urls = firstLoadUrls(html)
        // Unique URLs only.
        expect(new Set(urls).size).toBe(urls.length)
        // Widest srcset candidate wins over smaller candidates and fallback src.
        expect(urls).toContain(widestUrl)
        expect(urls).not.toContain('/img/fallback.jpg')
        for (let i = 0; i < widths.length; i++) {
          if (widths[i] !== maxWidth)
            expect(urls).not.toContain(`/img/p${i}.webp`)
        }
        // Picture takes only its first source, skipping later sources and fallback <img>.
        expect(urls).toContain('/pic/first.avif')
        expect(urls).not.toContain('/pic/second.webp')
        expect(urls).not.toContain('/pic/fallback.jpg')
        // Poster always fetched; media source fetched only on autoplay or preload="auto".
        expect(urls).toContain('/vid/poster.jpg')
        const shouldFetchMedia = mediaMode === 'autoplay' || mediaMode === 'preload-auto'
        expect(urls.includes('/vid/first.mp4')).toBe(shouldFetchMedia)
        expect(urls).not.toContain('/vid/second.webm')
        // SVG icon supersedes raster icons.
        if (hasSvgIcon) {
          expect(urls).toContain('/favicon.svg')
          expect(urls).not.toContain('/favicon.ico')
        }
        else {
          expect(urls).toContain('/favicon.ico')
        }
      },
    ), { numRuns: 100 })
  })

  test('measureRouteEcoIndex and routeFirstLoad track heaviest page separately from lowest EcoIndex', () => {
    const dir = mkdtempSync(join(tempRoot, 'eco-heaviest-'))
    const pubDir = join(dir, 'public')
    mkdirSync(pubDir, { recursive: true })
    const locate = distLocator({ clientDir: join(dir, 'client'), assetPrefix: '/_pru', publicDirs: [pubDir] })

    let caseId = 0
    fc.assert(fc.property(
      fc.integer({ min: 80, max: 300 }),
      fc.integer({ min: 4000, max: 20000 }),
      (extraDom, imgBytes) => {
        const id = caseId++
        const imgName = `heavy-${id}.png`
        // Random-ish incompressible PNG bytes so servedSize equals byteLength.
        const buf = new Uint8Array(imgBytes)
        for (let i = 0; i < buf.length; i++)
          buf[i] = (i * 37 + id) & 0xFF
        writeFileSync(join(pubDir, imgName), buf)

        // Page A: high DOM count, tiny transfer weight -> lowest EcoIndex score.
        const domHtml = `<!doctype html><html><body>${'<span>x</span>'.repeat(extraDom)}</body></html>`
        // Page B: tiny DOM count, large image -> higher EcoIndex score, heaviest first-load weight.
        const heavyHtml = `<!doctype html><html><body><img src="/${imgName}" /></body></html>`

        const fileA = `case-${id}-dom.html`
        const fileB = `case-${id}-heavy.html`
        writeFileSync(join(dir, fileA), domHtml)
        writeFileSync(join(dir, fileB), heavyHtml)

        const route: RouteManifestEntry = {
          path: '/items/:slug',
          file: 'server/items/[slug].js',
          layouts: [],
          middlewares: [],
          prerender: true,
          islandChunks: [],
          prerendered: { '/items/dom': fileA, '/items/heavy': fileB },
        }
        const eco = measureRouteEcoIndex(route, { prerenderBaseDir: dir, locate })
        expect(eco).toBeDefined()
        expect(eco!.url).toBe('/items/dom')
        expect(eco!.heaviest).toBeDefined()
        expect(eco!.heaviest!.url).toBe('/items/heavy')
        expect(eco!.heaviest!.bytes).toBeGreaterThan(eco!.weightBytes)

        const metrics: RouteBundleMetrics = {
          path: route.path,
          jsRaw: 0,
          jsGzip: 0,
          cssRaw: 0,
          cssGzip: 0,
          jsFiles: 0,
          cssFiles: 0,
          fonts: 0,
          firstLoad: 0,
          islands: [],
          ecoIndex: eco,
        }
        expect(routeFirstLoad(metrics)).toBe(eco!.heaviest!.bytes)
        const report: BundleReport = { routes: [metrics], totalJsGzip: 0, totalCssGzip: 0, topModules: [] }
        // Budget between worst-EcoIndex weight and heaviest weight MUST fail and name the heaviest URL.
        const midBudget = eco!.weightBytes + 1
        if (midBudget < eco!.heaviest!.bytes) {
          const err = thrown(() => checkFirstLoadBudget(report, midBudget))
          expect(err).toBeInstanceOf(Error)
          expect((err as Error).message).toContain('/items/heavy')
        }
        expect(thrown(() => checkFirstLoadBudget(report, eco!.heaviest!.bytes))).toBeUndefined()
      },
    ), { numRuns: 15 })
  })

  test('analyzeBundleWeights without a metafile follows static import and re-export chunks and ignores dynamic imports', () => {
    const dir = mkdtempSync(join(tempRoot, 'weights-'))
    let seq = 0
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 4 }),
      fc.constantFrom<'import' | 'reexport'>('import', 'reexport'),
      fc.boolean(),
      (depth, edgeKind, withLazy) => {
        const clientDir = join(dir, `c-${seq++}`)
        mkdirSync(clientDir, { recursive: true })
        const assets: string[] = []
        let expectedRaw = 0

        // Leaf shared chunk.
        const leafContent = `export const leaf = "${'x'.repeat(30 + depth)}";\n`
        writeFileSync(join(clientDir, 'chunk0.js'), leafContent)
        assets.push('chunk0.js')
        expectedRaw += Buffer.byteLength(leafContent)

        for (let i = 1; i < depth; i++) {
          const line = edgeKind === 'import'
            ? `import { leaf } from "./chunk${i - 1}.js"; export const v${i} = leaf;\n`
            : `export * from "./chunk${i - 1}.js";\n`
          writeFileSync(join(clientDir, `chunk${i}.js`), line)
          assets.push(`chunk${i}.js`)
          expectedRaw += Buffer.byteLength(line)
        }

        // Dynamic lazy chunk must NOT be counted in eager JS.
        const lazyContent = `export const lazy = "${'z'.repeat(200)}";\n`
        if (withLazy) {
          writeFileSync(join(clientDir, 'lazy.js'), lazyContent)
          assets.push('lazy.js')
        }

        const entryLine = `${edgeKind === 'import' ? `import "./chunk${depth - 1}.js";` : `export * from "./chunk${depth - 1}.js";`}${withLazy ? ' export const go = () => import("./lazy.js");' : ''}\n`
        writeFileSync(join(clientDir, 'entry.js'), entryLine)
        assets.push('entry.js')
        expectedRaw += Buffer.byteLength(entryLine)

        const manifest: BuildManifest = {
          assets,
          styles: [],
          islands: {},
          runtimeScript: undefined,
          actions: [],
          publicFiles: [],
          routes: [{ path: '/', file: 'server/index.js', layouts: [], middlewares: [], prerender: false, islandChunks: ['/_pru/entry.js'], eagerIslandChunks: ['/_pru/entry.js'] }],
        }
        const report = analyzeBundleWeights(manifest, clientDir, '/_pru')
        expect(report.routes[0]!.jsFiles).toBe(depth + 1)
        expect(report.routes[0]!.jsRaw).toBe(expectedRaw)
      },
    ), { numRuns: 25 })
  })
})

describe('island discovery, re-export chains, promotion, leak detection and route reach (cdfd9a5, 13e57a2, 87dfa79, 954dfce, 25e7139, 2759692, 806c834, b909825, 6b10d24, 2f87161)', () => {
  test('resolveExportTarget follows named, wildcard and import-then-export chains up to MAX_REEXPORT_DEPTH and fails past it', () => {
    type HopKind = 'named' | 'wildcard' | 'import-export'
    const hopKind = fc.constantFrom<HopKind>('named', 'wildcard', 'import-export')

    fc.assert(fc.property(
      fc.array(hopKind, { minLength: 0, maxLength: MAX_REEXPORT_DEPTH + 3 }),
      upperIdent,
      (hops, leafName) => {
        const root = '/mem'
        const files: Record<string, string> = {
          'leaf.tsx': `export function ${leafName}() { return <button onClick={() => {}} /> }`,
        }
        let nextFile = './leaf'
        let nextExport = leafName
        for (let i = hops.length - 1; i >= 0; i--) {
          const curFile = `hop${i}.ts`
          const kind = hops[i]!
          if (kind === 'named') {
            const exported = `E${i}`
            files[curFile] = `export { ${nextExport} as ${exported} } from "${nextFile}";`
            nextExport = exported
          }
          else if (kind === 'wildcard') {
            files[curFile] = `export * from "${nextFile}";`
          }
          else {
            const local = `L${i}`
            const exported = `W${i}`
            files[curFile] = `import { ${nextExport} as ${local} } from "${nextFile}";\nexport { ${local} as ${exported} };`
            nextExport = exported
          }
          nextFile = `./hop${i}`
        }

        const graph = new MemoryGraph(root, files)
        const entry = hops.length === 0 ? resolve(root, 'leaf.tsx') : resolve(root, 'hop0.ts')
        const load = (f: string) => graph.load(f)

        if (hops.length <= MAX_REEXPORT_DEPTH) {
          const target = resolveExportTarget(graph, load, entry, nextExport)
          expect(target).toEqual({ file: resolve(root, 'leaf.tsx'), exportName: leafName })
        }
        else {
          const err = thrown(() => resolveExportTarget(graph, load, entry, nextExport))
          expect(err).toBeInstanceOf(Error)
          expect((err as Error).message).toContain(`more than ${MAX_REEXPORT_DEPTH} files`)
        }
      },
    ), { numRuns: 80 })

    // Cycles terminate without infinite recursion.
    const cycleGraph = new MemoryGraph('/mem', {
      'a.ts': 'export { X } from "./b";',
      'b.ts': 'export { X } from "./a";',
    })
    expect(resolveExportTarget(cycleGraph, f => cycleGraph.load(f), '/mem/a.ts', 'X')).toBeDefined()
  })

  test('resolveNamespaceModule and analyzeIslands follow namespace re-export chains to island tags', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 3 }),
      fc.constantFrom<'export-star-as' | 'import-star-export'>('export-star-as', 'import-star-export'),
      upperIdent,
      (hops, kind, compName) => {
        const root = '/mem'
        const files: Record<string, string> = {
          'src/leaf.tsx': `export function ${compName}() { return <button onClick={() => {}} />; }`,
        }
        // First barrel re-exports the leaf as namespace `NS`.
        files['src/b0.ts'] = kind === 'export-star-as'
          ? 'export * as NS from "./leaf";'
          : 'import * as NS from "./leaf";\nexport { NS };'
        for (let i = 1; i < hops; i++)
          files[`src/b${i}.ts`] = `export { NS } from "./b${i - 1}";`
        const topBarrel = `src/b${hops - 1}.ts`
        files['src/routes/index.tsx'] = `import { NS } from "../b${hops - 1}";\nexport default function Page() { return <NS.${compName} />; }`

        const graph = new MemoryGraph(root, files)
        const pageAbs = resolve(root, 'src/routes/index.tsx')
        graph.load(pageAbs)
        expect(resolveNamespaceModule(graph, f => graph.load(f), resolve(root, topBarrel), 'NS'))
          .toBe(resolve(root, 'src/leaf.tsx'))

        const plan = analyzeIslands({ graph, root, pageFiles: [pageAbs], specialFiles: [] })
        const binding = plan.pageBindings.get(pageAbs)?.get(`NS.${compName}`)
        expect(binding).toBeDefined()
        expect(binding!.file).toBe(resolve(root, 'src/leaf.tsx'))
        expect(binding!.exportName).toBe(compName)
      },
    ), { numRuns: 40 })
  })

  test('island IDs are unique, URL-safe, and never collide with reserved names runtime or regions', () => {
    const fileStem = fc.constantFrom('Counter', 'Runtime', 'Regions', 'My Widget', 'card%20#1', 'box&2', 'Item')
    const dirName = fc.constantFrom('a', 'b', 'c', 'd')
    const spec = fc.record({ dir: dirName, stem: fileStem, multiExport: fc.boolean() })

    fc.assert(fc.property(
      fc.uniqueArray(spec, { minLength: 1, maxLength: 8, selector: s => `${s.dir}/${s.stem}` }),
      (islands) => {
        const root = '/mem'
        const files: Record<string, string> = {}
        const imports: string[] = []
        const tags: string[] = []

        islands.forEach((isl, i) => {
          const rel = `src/components/${isl.dir}/${isl.stem}.tsx`
          files[rel] = isl.multiExport
            ? 'export function Alpha() { return <button onClick={() => {}} /> }\nexport function Beta() { return <button onClick={() => {}} /> }'
            : 'export default function Comp() { return <button onClick={() => {}} /> }'
          if (isl.multiExport) {
            imports.push(`import { Alpha as A${i}, Beta as B${i} } from "../components/${isl.dir}/${isl.stem}";`)
            tags.push(`<A${i} />`, `<B${i} />`)
          }
          else {
            imports.push(`import C${i} from "../components/${isl.dir}/${isl.stem}";`)
            tags.push(`<C${i} />`)
          }
        })

        const pageRel = 'src/routes/index.tsx'
        files[pageRel] = `${imports.join('\n')}\nexport default function Page() { return <div>${tags.join('')}</div> }`

        const graph = new MemoryGraph(root, files)
        const pageAbs = resolve(root, pageRel)
        graph.load(pageAbs)
        const plan = analyzeIslands({ graph, root, pageFiles: [pageAbs], specialFiles: [] })

        const ids = [...plan.targets.values()].map(t => t.id)
        const expectedCount = islands.reduce((n, isl) => n + (isl.multiExport ? 2 : 1), 0)
        expect(ids.length).toBe(expectedCount)
        expect(new Set(ids).size).toBe(ids.length)
        for (const id of ids) {
          expect(id).toMatch(/^[a-z0-9_.-]+$/)
          expect(id).not.toBe('runtime')
          expect(id).not.toBe('regions')
        }
      },
    ), { numRuns: 50 })
  })

  test('promoteOne promotes cross-file state readers without invoking lazy AST getters on revived analyses', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 4 }), (depth) => {
      const root = '/mem'
      const files: Record<string, string> = {
        'src/state.ts': 'import { signal } from "prunelle";\nexport const count = signal(0);',
        'src/hook0.ts': 'import { count } from "./state";\nexport function useVal() { return count.value; }',
      }
      for (let i = 1; i < depth; i++)
        files[`src/hook${i}.ts`] = `import { useVal as prev } from "./hook${i - 1}";\nexport function useVal() { return prev(); }`
      files['src/View.tsx'] = `import { useVal } from "./hook${depth - 1}";\nexport function View() { return <span>{useVal()}</span>; }`

      const graph = new MemoryGraph(root, files)
      const getterReads = new Map<string, number>()
      // Populate graph.analyses with slimmed+revived analyses whose .program getter counts reads.
      for (const rel of Object.keys(files)) {
        const abs = resolve(root, rel)
        const code = files[rel]!
        const revived = reviveAnalysis(slimAnalysis(analyzeModule(abs, code)), code)
        const origProgram = Object.getOwnPropertyDescriptor(revived, 'program')!
        const origJsx = Object.getOwnPropertyDescriptor(revived, 'jsxNodes')!
        getterReads.set(abs, 0)
        Object.defineProperty(revived, 'program', {
          get() {
            getterReads.set(abs, (getterReads.get(abs) ?? 0) + 1)
            return origProgram.get!.call(revived)
          },
          enumerable: true,
          configurable: true,
        })
        Object.defineProperty(revived, 'jsxNodes', {
          get() {
            getterReads.set(abs, (getterReads.get(abs) ?? 0) + 1)
            return origJsx.get!.call(revived)
          },
          enumerable: true,
          configurable: true,
        })
        graph.analyses.set(abs, revived)
      }

      const issues: IslandIssue[] = []
      const { promoteAll } = createPromoter(graph, f => graph.analyses.get(f), issues)
      promoteAll()

      const viewAnalysis = graph.analyses.get(resolve(root, 'src/View.tsx'))!
      expect(viewAnalysis.exports.get('View')?.interactive).toBe(true)
      // None of the lazy AST getters may have been invoked during promotion (#296).
      for (const count of getterReads.values())
        expect(count).toBe(0)
    }), { numRuns: 30 })
  })

  test('planIslands marks transitive tsx reach and enforces server-only, private env, special-file and action boundaries', () => {
    const serverMod = fc.constantFrom('node:fs', 'node:crypto', 'bun:sqlite', 'node:child_process')
    const leakKind = fc.constantFrom<'none' | 'server-import' | 'private-process-env' | 'private-bun-env' | 'public-env' | 'pruned-server-sibling'>(
      'none', 'server-import', 'private-process-env', 'private-bun-env', 'public-env', 'pruned-server-sibling',
    )

    fc.assert(fc.property(
      fc.integer({ min: 1, max: 3 }),
      leakKind,
      serverMod,
      (chainLen, leak, modName) => {
        const root = '/mem'
        const files: Record<string, string> = {}

        // Leaf .tsx component imported transitively by the island.
        let leafExtraImport = ''
        let leafExpr = '"ok"'
        if (leak === 'server-import') {
          leafExtraImport = `import * as srv from "${modName}";\n`
          leafExpr = 'String(srv)'
        }
        else if (leak === 'private-process-env') {
          leafExpr = 'process.env.SECRET_KEY'
        }
        else if (leak === 'private-bun-env') {
          leafExpr = 'Bun.env.SECRET_KEY'
        }
        else if (leak === 'public-env') {
          leafExpr = 'process.env.PUBLIC_APP_NAME'
        }
        files['src/dep0.tsx'] = `${leafExtraImport}export function Leaf() { return <span>{${leafExpr}}</span>; }`

        for (let i = 1; i < chainLen; i++)
          files[`src/dep${i}.tsx`] = `import { Leaf as Prev } from "./dep${i - 1}";\nexport function Leaf() { return <div><Prev /></div>; }`

        const siblingServer = leak === 'pruned-server-sibling'
          ? `import * as srvOnly from "${modName}";\nexport function serverHelper() { return srvOnly; }\n`
          : ''
        files['src/Island.tsx'] = `${siblingServer}import { Leaf } from "./dep${chainLen - 1}";\nexport function Island() { return <button onClick={() => {}}><Leaf /></button>; }`
        files['src/routes/index.tsx'] = 'import { Island } from "../Island";\nexport default function Page() { return <main><Island /></main>; }'

        const graph = new MemoryGraph(root, files)
        const pageAbs = resolve(root, 'src/routes/index.tsx')
        graph.load(pageAbs)

        const mustFail = leak === 'server-import' || leak === 'private-process-env' || leak === 'private-bun-env'
        if (mustFail) {
          expect(thrown(() => planIslands(graph, root, [pageAbs], []))).toBeInstanceOf(Error)
        }
        else {
          const plan = planIslands(graph, root, [pageAbs], [])
          for (let i = 0; i < chainLen; i++)
            expect(plan.reach.has(resolve(root, `src/dep${i}.tsx`))).toBe(true)
        }
      },
    ), { numRuns: 60 })

    // Special files (_layout, _404, etc.) with interactive default exports and interactive+action co-location are always refused.
    fc.assert(fc.property(
      fc.constantFrom('_layout.tsx', '_404.tsx', '_error.tsx'),
      fc.boolean(),
      (specialName, testActionColoc) => {
        const root = '/mem'
        if (testActionColoc) {
          const files = {
            'src/routes/index.tsx': 'import { action } from "prunelle/server";\nexport const save = action(async () => 1);\nexport default function Page() { return <button onClick={() => {}} />; }',
          }
          const graph = new MemoryGraph(root, files)
          const pageAbs = resolve(root, 'src/routes/index.tsx')
          graph.load(pageAbs)
          expect(thrown(() => planIslands(graph, root, [pageAbs], []))).toBeInstanceOf(Error)
        }
        else {
          const files = {
            [`src/routes/${specialName}`]: 'export default function Special() { return <button onClick={() => {}} />; }',
            'src/routes/index.tsx': 'export default function Page() { return <div />; }',
          }
          const graph = new MemoryGraph(root, files)
          const specialAbs = resolve(root, `src/routes/${specialName}`)
          const pageAbs = resolve(root, 'src/routes/index.tsx')
          graph.load(specialAbs)
          graph.load(pageAbs)
          expect(thrown(() => planIslands(graph, root, [pageAbs], [specialAbs]))).toBeInstanceOf(Error)
        }
      },
    ), { numRuns: 20 })
  })

  test('createReachWalker orders dependency CSS before importer CSS, counts only rendered islands, and classifies eager chunks per use', () => {
    const fileHydrate = fc.constantFrom<string | undefined>(undefined, 'load', 'visible', 'idle', 'interaction')
    const callHydrate = fc.constantFrom<'none' | 'load' | 'visible' | 'idle'>('none', 'load', 'visible', 'idle')

    fc.assert(fc.property(
      fileHydrate,
      fc.array(callHydrate, { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      (defaultHydrate, callModes, importUnusedIsland) => {
        const root = '/mem'
        const hydrateDecl = defaultHydrate === undefined ? '' : `export const hydrate = "${defaultHydrate}";\n`
        const calls = callModes.map(m => m === 'none' ? '<Counter />' : `<Counter $hydrate="${m}" />`).join('')

        const files: Record<string, string> = {
          'src/leaf.css': '.leaf{}',
          'src/mid.css': '.mid{}',
          'src/page.css': '.page{}',
          'src/Leaf.tsx': 'import "./leaf.css";\nexport function Leaf() { return <span />; }',
          'src/Mid.tsx': 'import { Leaf } from "./Leaf";\nimport "./mid.css";\nexport function Mid() { return <Leaf />; }',
          'src/Counter.tsx': `${hydrateDecl}export function Counter() { return <button onClick={() => {}} />; }`,
          'src/Unused.tsx': 'export const LABEL = "static-label";\nexport default function Unused() { return <button onClick={() => {}} />; }',
          'src/routes/index.tsx': [
            'import { Mid } from "../Mid";',
            'import { Counter } from "../Counter";',
            ...(importUnusedIsland ? ['import { LABEL } from "../Unused";'] : []),
            'import "../page.css";',
            `export default function Page() { return <div>${importUnusedIsland ? '{LABEL}' : ''}<Mid />${calls}</div>; }`,
          ].join('\n'),
        }

        const graph = new MemoryGraph(root, files)
        const pageAbs = resolve(root, 'src/routes/index.tsx')
        graph.load(pageAbs)
        const plan = analyzeIslands({ graph, root, pageFiles: [pageAbs], specialFiles: [], includeAllInteractive: true })

        const islandChunks = new Map<string, string>()
        for (const [k, t] of plan.targets)
          islandChunks.set(k, `/_pru/${t.id}.js`)
        const unusedKey = islandKey({ file: resolve(root, 'src/Unused.tsx'), exportName: 'default' })
        // Even if another route caused Unused.tsx#default to have a chunk, importing LABEL from Unused.tsx must not pull it into Page (#162).
        islandChunks.set(unusedKey, '/_pru/unused.js')
        const srcCssToUrl = new Map<string, string>([
          [resolve(root, 'src/leaf.css'), '/_pru/leaf.css'],
          [resolve(root, 'src/mid.css'), '/_pru/mid.css'],
          [resolve(root, 'src/page.css'), '/_pru/page.css'],
        ])

        const walk = createReachWalker(graph, plan, islandChunks, srcCssToUrl, new Map())
        const reach = walk(pageAbs)

        // Dependency CSS always precedes importer CSS (#159).
        const styles = [...reach.styles]
        expect(styles.indexOf('/_pru/leaf.css')).toBeLessThan(styles.indexOf('/_pru/mid.css'))
        expect(styles.indexOf('/_pru/mid.css')).toBeLessThan(styles.indexOf('/_pru/page.css'))

        // Unrendered islands are never added to reach.chunks (#162).
        const counterKey = islandKey({ file: resolve(root, 'src/Counter.tsx'), exportName: 'Counter' })
        const counterChunk = islandChunks.get(counterKey)!
        expect(reach.chunks.has(counterChunk)).toBe(true)
        expect(reach.chunks.has('/_pru/unused.js')).toBe(false)

        // Per-use eager classification (#405/#406/#417): eager iff any call has $hydrate="load" or omits it while file defaults to load.
        const fileLoads = defaultHydrate === undefined || defaultHydrate === 'load'
        const expectedEager = callModes.some(m => m === 'load' || (m === 'none' && fileLoads))
        expect(reach.eager.has(counterChunk)).toBe(expectedEager)
      },
    ), { numRuns: 60 })
  })

  test('resolveImportPath follows .js-to-.ts(x) and directory index imports while leaving virtual and runtime specifiers unresolved', () => {
    const dir = mkdtempSync(join(tempRoot, 'resolve-'))
    const fromFile = join(dir, 'entry.ts')
    writeFileSync(fromFile, '')

    let n = 0
    fc.assert(fc.property(
      safeSeg,
      fc.constantFrom('.ts' as const, '.tsx' as const),
      fc.constantFrom('bare' as const, 'js-ext' as const, 'mjs-ext' as const, 'dir-index' as const),
      (name, realExt, style) => {
        const stem = `${name}-${n++}`
        if (style === 'dir-index') {
          const folder = join(dir, stem)
          mkdirSync(folder, { recursive: true })
          const target = join(folder, `index${realExt}`)
          writeFileSync(target, 'export const x = 1')
          expect(resolveImportPath(fromFile, `./${stem}`)).toBe(target)
        }
        else {
          const target = join(dir, `${stem}${realExt}`)
          writeFileSync(target, 'export const x = 1')
          const spec = style === 'bare' ? `./${stem}` : style === 'js-ext' ? `./${stem}.js` : `./${stem}.mjs`
          expect(resolveImportPath(fromFile, spec)).toBe(target)
        }
      },
    ), { numRuns: 40 })

    const ignored = fc.oneof(
      fc.constantFrom('prunelle', 'bun'),
      safeSeg.map(s => `prunelle/${s}`),
      safeSeg.map(s => `node:${s}`),
      safeSeg.map(s => `bun:${s}`),
      safeSeg.map(s => `~icons/${s}`),
      safeSeg.map(s => `virtual:${s}`),
    )
    fc.assert(fc.property(ignored, (spec) => {
      expect(resolveImportPath(fromFile, spec)).toBeUndefined()
    }), { numRuns: 50 })
  })
})

describe('render rules enforce island prop serialization and static component boundaries (54bf130, 39bd9f2, 4cf0af6, 39f62db)', () => {
  function runRenderRules(files: Record<string, string>, pageRel = 'src/routes/index.tsx') {
    const root = '/mem'
    const graph = new MemoryGraph(root, files)
    const pageAbs = resolve(root, pageRel)
    graph.load(pageAbs)
    const plan = analyzeIslands({ graph, root, pageFiles: [pageAbs], specialFiles: [] })
    return renderProblems(graph.analyses.get(pageAbs)!, plan, pageAbs, pageRel, 'prunelle build')
  }

  test('renderProblems refuses direct or nested functions, JSX props and non-serializable instances passed to islands', () => {
    const badCtor = fc.constantFrom('Foo', 'CustomBox', 'AbortController', 'WeakMap', 'Error')
    const okCtor = fc.constantFrom('Date', 'Map', 'Set', 'URL', 'RegExp')
    const badPropKind = fc.constantFrom<'arrow' | 'localFn' | 'nestedObj' | 'nestedArr' | 'jsx' | 'badNew'>(
      'arrow', 'localFn', 'nestedObj', 'nestedArr', 'jsx', 'badNew',
    )

    fc.assert(fc.property(
      ident,
      badPropKind,
      badCtor,
      okCtor,
      (propName, kind, ctor, safeCtor) => {
        const islandFile = 'export function Counter(p: Record<string, unknown>) { return <button onClick={() => {}}>{String(p.label)}</button>; }'
        const badExpr = kind === 'arrow'
          ? '() => 1'
          : kind === 'localFn'
            ? 'localFn'
            : kind === 'nestedObj'
              ? '{ inner: { run: () => 1 } }'
              : kind === 'nestedArr'
                ? '[{ cb: localFn }]'
                : kind === 'jsx'
                  ? '<span>hi</span>'
                  : `new ${ctor}()`

        const badPage = [
          'import { Counter } from "../Counter";',
          'function localFn() { return 1; }',
          `export default function Page() { return <Counter ${propName}={${badExpr}} />; }`,
        ].join('\n')
        const badProblems = runRenderRules({ 'src/Counter.tsx': islandFile, 'src/routes/index.tsx': badPage })
        expect(badProblems.length).toBeGreaterThanOrEqual(1)

        const okPage = [
          'import { Counter } from "../Counter";',
          `export default function Page() { return <Counter key="k" $hydrate="visible" ${propName}={new ${safeCtor}()} count={42} />; }`,
        ].join('\n')
        expect(runRenderRules({ 'src/Counter.tsx': islandFile, 'src/routes/index.tsx': okPage })).toEqual([])
      },
    ), { numRuns: 60 })
  })

  test('renderProblems refuses handlers, nested handlers, handler/ref spreads and $hydrate on static components, and async outside Suspense', () => {
    const eventName = fc.constantFrom('onClick', 'onInput', 'onSubmit', 'onKeyDown', 'onChange')
    const staticBadKind = fc.constantFrom<'direct' | 'nested' | 'hydrate' | 'inline-spread-event' | 'const-spread-event' | 'const-spread-ref'>(
      'direct', 'nested', 'hydrate', 'inline-spread-event', 'const-spread-event', 'const-spread-ref',
    )

    fc.assert(fc.property(eventName, staticBadKind, fc.boolean(), (ev, kind, shadowedBySafe) => {
      const cardFile = 'export function Card(p: Record<string, unknown>) { return <div>{String(p.title ?? "")}</div>; }'
      let body: string
      let expectProblem = true

      if (kind === 'direct') {
        body = `return <Card ${ev}={() => {}} />;`
      }
      else if (kind === 'nested') {
        body = `return <Card actions={{ ${ev}: () => {} }} />;`
      }
      else if (kind === 'hydrate') {
        body = 'return <Card $hydrate="visible" />;'
      }
      else if (kind === 'inline-spread-event') {
        body = `return <Card {...{ ${ev}: () => {} }} />;`
      }
      else if (kind === 'const-spread-event') {
        // Inner binding shadowing outer handler object with safe data clears the violation (#505).
        body = shadowedBySafe
          ? 'const extra = { title: "ok" }; return <Card {...extra} />;'
          : 'return <Card {...extra} />;'
        expectProblem = !shadowedBySafe
      }
      else {
        body = shadowedBySafe
          ? 'const refBag = { title: "ok" }; return <Card {...refBag} />;'
          : 'return <Card {...refBag} />;'
        expectProblem = !shadowedBySafe
      }

      const page = [
        'import { Card } from "../Card";',
        `const extra = { ${ev}: () => {} };`,
        'const refBag = { ref: (el: unknown) => el };',
        `export default function Page() { ${body} }`,
      ].join('\n')

      const problems = runRenderRules({ 'src/Card.tsx': cardFile, 'src/routes/index.tsx': page })
      expect(problems.length > 0).toBe(expectProblem)
    }), { numRuns: 70 })

    // Async static component: refused outside <Suspense>, accepted as sole child of <Suspense>.
    fc.assert(fc.property(fc.constantFrom<'bare' | 'wrapped-in-div' | 'sole-child'>('bare', 'wrapped-in-div', 'sole-child'), (shape) => {
      const asyncComp = 'export async function Feed() { return <div>feed</div>; }'
      const jsx = shape === 'bare'
        ? '<Feed />'
        : shape === 'wrapped-in-div'
          ? '<div><Feed /></div>'
          : '<Suspense fallback={<p>...</p>}><Feed /></Suspense>'
      const page = `import { Suspense } from "prunelle";\nimport { Feed } from "../Feed";\nexport default function Page() { return ${jsx}; }`
      const problems = runRenderRules({ 'src/Feed.tsx': asyncComp, 'src/routes/index.tsx': page })
      expect(problems.length > 0).toBe(shape !== 'sole-child')
    }), { numRuns: 15 })
  })
})

describe('stage swap, dead process cleanup and previous-asset carry (e803616, df0455d, 696eabc)', () => {
  test('removeStaleStages deletes dead-pid and mismatched-start-time dirs while preserving live and unrelated dirs', () => {
    const parent = mkdtempSync(join(tempRoot, 'stale-stages-'))
    const finalOutDir = join(parent, 'dist')
    const own = processSuffix()
    const hasStartTime = /^\d+\.\d+-/.test(own)

    let run = 0
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 900_000_000, max: 999_999_999 }), { minLength: 1, maxLength: 3 }),
      fc.array(safeSeg, { minLength: 1, maxLength: 3 }),
      fc.constantFrom('.dist.stage-', '.dist.prev-'),
      (deadPids, unrelatedNames, prefix) => {
        const sub = join(parent, `r-${run++}`)
        mkdirSync(sub, { recursive: true })
        const outDir = join(sub, 'dist')

        const deadDirs = deadPids.map((pid, i) => join(sub, `${prefix}${pid}-${i}-dead`))
        // Reused current PID with a different start time must also be cleaned on Linux (#488).
        const reusedPidDir = hasStartTime ? join(sub, `${prefix}${process.pid}.0-reused`) : undefined
        const liveDir = join(sub, `${prefix}${own}`)
        const unrelatedDirs = unrelatedNames.map(n => join(sub, `keep-${n}`))

        for (const d of [...deadDirs, ...(reusedPidDir === undefined ? [] : [reusedPidDir]), liveDir, ...unrelatedDirs])
          mkdirSync(d, { recursive: true })

        removeStaleStages(outDir)

        for (const d of deadDirs)
          expect(existsSync(d)).toBe(false)
        if (reusedPidDir !== undefined)
          expect(existsSync(reusedPidDir)).toBe(false)
        expect(existsSync(liveDir)).toBe(true)
        for (const d of unrelatedDirs)
          expect(existsSync(d)).toBe(true)
      },
    ), { numRuns: 30 })

    // swapStage atomically replaces an existing output, writes OUTPUT_MARKER, and leaves no backup folder behind.
    const swapParent = mkdtempSync(join(tempRoot, 'swap-'))
    const out = join(swapParent, 'dist')
    fc.assert(fc.property(fc.array(safeSeg, { minLength: 1, maxLength: 4 }), (files) => {
      const suf = processSuffix()
      const stage = stageDirFor(out, suf)
      mkdirSync(stage, { recursive: true })
      for (const f of files)
        writeFileSync(join(stage, `${f}.txt`), f)
      swapStage(stage, out, suf)
      expect(existsSync(stage)).toBe(false)
      expect(existsSync(join(out, OUTPUT_MARKER))).toBe(true)
      for (const f of files)
        expect(readFileSync(join(out, `${f}.txt`), 'utf8')).toBe(f)
    }), { numRuns: 15 })
    void finalOutDir
  })

  test('carryPreviousAssets preserves dropped assets for exactly one deploy and skips escaping paths', () => {
    const assetName = safeSeg.map(s => `${s}.js`)
    const assetSet = fc.uniqueArray(assetName, { minLength: 1, maxLength: 5 })

    let seq = 0
    fc.assert(fc.property(assetSet, assetSet, assetSet, fc.boolean(), (a1, a2, a3, withSidecars) => {
      const dir = join(tempRoot, `carry-${seq++}`)
      const b1 = join(dir, 'b1')
      const b2 = join(dir, 'b2')
      const b3 = join(dir, 'b3')

      const seedBuild = (root: string, files: readonly string[], tag: string) => {
        mkdirSync(join(root, 'client'), { recursive: true })
        for (const rel of files) {
          writeFileSync(join(root, 'client', rel), `${tag}:${rel}`)
          if (withSidecars) {
            writeFileSync(join(root, 'client', `${rel}.br`), `br:${tag}:${rel}`)
            writeFileSync(join(root, 'client', `${rel}.gz`), `gz:${tag}:${rel}`)
          }
        }
      }

      // Build 1 (no previous build).
      seedBuild(b1, a1, 'b1')
      expect(carryPreviousAssets(join(dir, 'none'), b1, 'client', a1)).toEqual([])

      // Poison build 1's asset record with a path traversal entry; carry must skip it.
      const recPath = join(b1, ASSET_RECORD)
      const rec = JSON.parse(readFileSync(recPath, 'utf8')) as { dir: string, assets: string[], carried: string[] }
      writeFileSync(join(b1, 'secret.txt'), 'nope')
      rec.assets.push('../secret.txt')
      writeFileSync(recPath, JSON.stringify(rec))

      // Build 2 carries A1 \ A2 (with sidecars), never overwrites A2, and ignores ../secret.txt.
      seedBuild(b2, a2, 'b2')
      const carried2 = carryPreviousAssets(b1, b2, 'client', a2)
      const expected2 = a1.filter(f => !a2.includes(f))
      expect(carried2).toEqual(expected2)
      expect(existsSync(join(b2, 'secret.txt'))).toBe(false)
      for (const f of a2)
        expect(readFileSync(join(b2, 'client', f), 'utf8')).toBe(`b2:${f}`)
      for (const f of expected2) {
        expect(readFileSync(join(b2, 'client', f), 'utf8')).toBe(`b1:${f}`)
        if (withSidecars) {
          expect(existsSync(join(b2, 'client', `${f}.br`))).toBe(true)
          expect(existsSync(join(b2, 'client', `${f}.gz`))).toBe(true)
        }
      }

      // Build 3 carries A2 \ A3 only; anything solely from A1 (already carried once) is gone.
      seedBuild(b3, a3, 'b3')
      const carried3 = carryPreviousAssets(b2, b3, 'client', a3)
      const expected3 = a2.filter(f => !a3.includes(f))
      expect(carried3).toEqual(expected3)
      for (const f of a1) {
        if (!a2.includes(f) && !a3.includes(f))
          expect(existsSync(join(b3, 'client', f))).toBe(false)
      }
    }), { numRuns: 25 })
  })
})
