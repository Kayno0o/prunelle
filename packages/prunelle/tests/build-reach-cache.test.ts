import { afterAll, describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as oxc from 'oxc-parser'
import { analyzeModule, compileDom } from '../src/compiler/index'
import { diskCachePath, loadDiskBuildCache } from '../src/build/disk-cache'
import { build, createBuildCache } from '../src/build/index'
import { pruneForClientWithAnalysis } from '../src/build/client-prune'
import { ModuleGraph, reviveAnalysis } from '../src/build/graph'
import { createPromoter } from '../src/build/island-promote'
import { createReachWalker } from '../src/build/reach'
import type { IslandTarget } from '../src/build/islands'
import { islandKey } from '../src/build/islands'

// Counts the parses `directPrunelleImports` makes; every call goes through to the real parser.
const parses = { files: [] as string[], active: true }
const realModule = { ...oxc }
mock.module('oxc-parser', () => ({
  ...realModule,
  parseSync: (...args: Parameters<typeof oxc.parseSync>) => {
    if (parses.active)
      parses.files.push(args[0])
    return realModule.parseSync(...args)
  },
}))
const { directPrunelleImports } = await import('../src/build/client-plugin')
const { PRUNELLE_BARREL_MODULES } = await import('../src/compiler/prunelle-exports')

const tempDirs: string[] = []
afterAll(() => {
  parses.active = false
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const repoRoot = join(import.meta.dir, '../../..')
// Every emitted script of a build, in name order, so a hashed file name does not matter.
async function builtScripts(dir: string): Promise<string> {
  const files = [...new Bun.Glob('out/{server,client}/*.js').scanSync({ cwd: dir })].sort()
  return (await Promise.all(files.map(f => Bun.file(join(dir, f)).text()))).join('\n//--\n')
}

function makeApp(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-reach-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), text)
  }
  return dir
}

describe('#259: the dev cache keeps no AST', () => {
  const counter = `
    import { signal } from 'prunelle'
    export default function Counter() {
      const n = signal(0)
      return <button onClick={() => n.value++}>{n.value}</button>
    }
  `
  const page = `
    import Counter from '../components/Counter'
    export default function Home() { return <main><h1>hi</h1><Counter /></main> }
  `

  it('a cached analysis holds no program, JSX node set or expression context', async () => {
    const dir = makeApp({ 'src/components/Counter.tsx': counter, 'src/routes/index.tsx': page })
    const cache = createBuildCache()
    await build({ root: dir, outDir: 'out', cache, prerender: false, copyPublic: false })
    expect(cache.analyses.size).toBeGreaterThan(1)
    for (const entry of cache.analyses.values()) {
      const held = entry.analysis as unknown as Record<string, unknown>
      expect(held.program).toBeUndefined()
      expect(held.jsxNodes).toBeUndefined()
      expect(held.exprContext).toBeUndefined()
    }
  })

  it('a rebuild from the cache compiles the same output and an edit still shows', async () => {
    const dir = makeApp({ 'src/components/Counter.tsx': counter, 'src/routes/index.tsx': page })
    const cache = createBuildCache()
    await build({ root: dir, outDir: 'out', cache, prerender: false, copyPublic: false })
    const first = await builtScripts(dir)
    expect(first).toContain('hi')
    await build({ root: dir, outDir: 'out', cache, prerender: false, copyPublic: false })
    expect(await builtScripts(dir)).toBe(first)
    writeFileSync(join(dir, 'src/routes/index.tsx'), page.replace('hi', 'bye'))
    await build({ root: dir, outDir: 'out', cache, prerender: false, copyPublic: false })
    expect(await builtScripts(dir)).toContain('bye')
  })

  it('a revived analysis parses its program and JSX node set on first use, together', () => {
    const code = 'export default function A() { return <p>x</p> }'
    const full = analyzeModule('A.tsx', code)
    const { program, jsxNodes, exprContext, ...slim } = full
    const revived = reviveAnalysis(slim, code)
    const root = revived.program
    expect(root).not.toBe(program)
    expect(revived.program).toBe(root)
    expect(revived.jsxNodes.has(root.body[0]!)).toBe(true)
    expect(revived.exportedNames).toEqual(['default'])
    expect(compileDom('A.tsx', code, { analysis: revived }).code).toBe(compileDom('A.tsx', code).code)
  })

  it('the graph hands a cache hit an analysis whose program still parses', () => {
    const dir = makeApp({ 'src/a.tsx': 'export default function A() { return <p>x</p> }' })
    const file = join(dir, 'src/a.tsx')
    const cache = createBuildCache()
    new ModuleGraph(dir, cache).load(file)
    const again = new ModuleGraph(dir, cache).load(file)
    expect(again.program.body.length).toBe(1)
  })

  it('#296 promoteOne keeps revived AST getters lazy without reparsing', () => {
    const dir = makeApp({
      'src/state.ts': `import { store } from 'prunelle'\nexport const state = store({ count: 0 })\n`,
      'src/components/Badge.tsx': `import { state } from '../state'\nexport default function Badge() { return <span>{state.count}</span> }\n`,
    })
    const badge = join(dir, 'src/components/Badge.tsx')
    const cache = createBuildCache()
    new ModuleGraph(dir, cache).load(badge)

    parses.files.length = 0
    const graph = new ModuleGraph(dir, cache)
    graph.load(badge)
    createPromoter(graph, f => graph.load(f), []).promoteAll()

    expect(parses.files).toEqual([])
    const promoted = graph.analyses.get(badge)!
    expect(promoted.isInteractive).toBe(true)
    expect(typeof Object.getOwnPropertyDescriptor(promoted, 'program')?.get).toBe('function')
    expect(typeof Object.getOwnPropertyDescriptor(promoted, 'jsxNodes')?.get).toBe('function')
    expect(promoted.program.body.length).toBeGreaterThan(0)
    expect(parses.files).toEqual([badge])
  })
})

describe('#259: compiled DOM output is parsed again only when it imports the prunelle barrel', () => {
  it('skips the parse for code importing only prunelle subpaths', () => {
    const graph = new ModuleGraph('/x')
    const code = `import { template as __template } from 'prunelle/internal/dom';\nexport const a = 1`
    parses.files.length = 0
    expect(directPrunelleImports(code, graph, 'probe.tsx')).toBe(code)
    expect(parses.files).toEqual([])
  })

  it('rewrites clean barrel imports without re-parsing, and falls back to parseSync for commented/complex ones', () => {
    const graph = new ModuleGraph('/x')
    parses.files.length = 0
    const fast = directPrunelleImports(`import { signal } from 'prunelle'\nexport const a = signal(1)`, graph, 'probe.tsx')
    expect(fast).toContain('reactivity/index.ts')
    expect(fast).not.toContain(`from 'prunelle'`)
    expect(parses.files.filter(f => f === 'probe.tsx')).toEqual([])

    const complex = directPrunelleImports(`/* keep */ import { signal } from 'prunelle'\nexport const a = signal(1)`, graph, 'probe.tsx')
    expect(complex).toContain('reactivity/index.ts')
    expect(parses.files.filter(f => f === 'probe.tsx')).toEqual(['probe.tsx'])
  })

  it('keeps PRUNELLE_BARREL_MODULES in exact sync with packages/prunelle/src/index.ts', () => {
    const srcRoot = join(import.meta.dir, '../src')
    const barrelPath = join(srcRoot, 'index.ts')
    const parsed = realModule.parseSync(barrelPath, readFileSync(barrelPath, 'utf8'), { lang: 'ts', sourceType: 'module' })
    const expected: Record<string, string[]> = {}
    for (const stmt of parsed.program.body) {
      if (stmt.type !== 'ExportNamedDeclaration' || stmt.exportKind === 'type' || stmt.source == null)
        continue
      const target = `${stmt.source.value.replace(/^\.\//, '')}.ts`
      const names = stmt.specifiers
        .filter(s => s.exportKind !== 'type' && s.exported.type === 'Identifier')
        .map(s => (s.exported as { name: string }).name)
      if (names.length > 0)
        expected[target] = [...(expected[target] ?? []), ...names].sort()
    }
    const actual: Record<string, string[]> = {}
    for (const [file, names] of Object.entries(PRUNELLE_BARREL_MODULES))
      actual[file] = [...names].sort()
    expect(actual).toEqual(expected)
  })

  it('prunelle/config lazy wrappers preserve helper behavior', async () => {
    const cfg = await import('../src/plugins/public')
    expect(cfg.defineConfig({ lang: 'fr' })).toEqual({ lang: 'fr' })
    expect(cfg.minifyCss('body { color: red; }')).toBe('body{color:red}')
    expect(cfg.firstLoadUrls('<link rel="stylesheet" href="/a.css">')).toEqual(['/a.css'])
    expect(cfg.rgaaCriteriaForAxeRule('image-alt').length).toBeGreaterThan(0)
    expect(await cfg.brotliSize('hello world '.repeat(20))).toBeGreaterThan(0)
  })
})

// The five separate walks the page reach used to make, kept as the reference the single walk must equal.
function referenceReach(graph: Pick<ModuleGraph, 'analyses' | 'localDeps' | 'resolve'>, pageBindings: Map<string, Map<string, IslandTarget>>, chunks: Map<string, string>, srcCss: Map<string, string>, islandCss: Map<string, string>, root: string) {
  const { analyses } = graph
  const reach = { chunks: new Set<string>(), eager: new Set<string>(), styles: new Set<string>(), files: new Set<string>(), usesRenderContext: false, usesRegion: false }
  const islands = (file: string, seen: Set<string>): void => {
    if (seen.has(file))
      return
    seen.add(file)
    const analysis = analyses.get(file)
    if (analysis === undefined)
      return
    if (analysis.isInteractive) {
      if (file === root) {
        const chunk = chunks.get(`${file}#default`)
        if (chunk !== undefined) {
          reach.chunks.add(chunk)
          if (analysis.defaultHydrate === undefined || analysis.defaultHydrate === 'load')
            reach.eager.add(chunk)
        }
      }
      if (analysis.staticJsxTags.size === 0)
        return
    }
    for (const [localName, target] of pageBindings.get(file) ?? []) {
      const chunk = chunks.get(islandKey(target))
      if (chunk === undefined)
        continue
      reach.chunks.add(chunk)
      if (!(analysis.hydrateUses.has(localName) || (target.defaultHydrate !== undefined && target.defaultHydrate !== 'load')))
        reach.eager.add(chunk)
    }
    for (const dep of graph.localDeps(file))
      islands(dep, seen)
  }
  const styles = (file: string, seen: Set<string>): void => {
    if (seen.has(file))
      return
    seen.add(file)
    const analysis = analyses.get(file)
    if (analysis === undefined)
      return
    const deps = graph.localDeps(file)
    const depSet = new Set(deps)
    const visitedDeps = new Set<string>()
    for (const imp of analysis.imports) {
      const resolved = graph.resolve(file, imp.source)
      if (resolved === undefined)
        continue
      const url = srcCss.get(resolved)
      if (url !== undefined) {
        reach.styles.add(url)
        continue
      }
      if (depSet.has(resolved)) {
        visitedDeps.add(resolved)
        styles(resolved, seen)
      }
    }
    for (const dep of deps) {
      if (!visitedDeps.has(dep))
        styles(dep, seen)
    }
    for (const target of pageBindings.get(file)?.values() ?? []) {
      styles(target.file, seen)
      const css = islandCss.get(islandKey(target))
      if (css !== undefined)
        reach.styles.add(css)
    }
    if (file === root && analysis.isInteractive) {
      const css = islandCss.get(`${file}#default`)
      if (css !== undefined)
        reach.styles.add(css)
    }
  }
  const files = (file: string, seen: Set<string>): void => {
    if (seen.has(file))
      return
    seen.add(file)
    const analysis = analyses.get(file)
    const deps = graph.localDeps(file)
    const depSet = new Set(deps)
    const visitedDeps = new Set<string>()
    for (const imp of analysis?.imports ?? []) {
      const resolved = graph.resolve(file, imp.source)
      if (resolved !== undefined && depSet.has(resolved)) {
        visitedDeps.add(resolved)
        files(resolved, seen)
      }
    }
    for (const dep of deps) {
      if (!visitedDeps.has(dep))
        files(dep, seen)
    }
    for (const target of pageBindings.get(file)?.values() ?? [])
      files(target.file, seen)
  }
  const flag = (file: string, seen: Set<string>, test: (a: NonNullable<ReturnType<typeof analyses.get>>) => boolean): boolean => {
    if (seen.has(file))
      return false
    seen.add(file)
    const analysis = analyses.get(file)
    if (analysis === undefined)
      return false
    return test(analysis) || graph.localDeps(file).some(dep => flag(dep, seen, test))
  }
  islands(root, new Set())
  styles(root, new Set())
  files(root, reach.files)
  reach.usesRenderContext = flag(root, new Set(), a => a.usesRenderContext)
  reach.usesRegion = flag(root, new Set(), a => a.imports.some(i => i.source === 'prunelle' && i.specifiers.some(s => s.imported === 'Region' || s.imported === '*')))
  return reach
}

// A small seeded generator, so a failing graph can be replayed.
function rng(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296
    return s / 4294967296
  }
}

interface FakeFile {
  isInteractive: boolean
  hasStatic: boolean
  deferred: boolean
  hydrate: string | undefined
  renderCtx: boolean
  region: boolean
  css: string | undefined
  deps: number[]
  bindings: number[]
}

function randomGraph(seed: number, count: number) {
  const next = rng(seed)
  const pick = (n: number): number => Math.floor(next() * n)
  const files: FakeFile[] = []
  for (let i = 0; i < count; i++) {
    files.push({
      isInteractive: next() < 0.3,
      hasStatic: next() < 0.5,
      deferred: next() < 0.3,
      hydrate: [undefined, 'load', 'visible'][pick(3)],
      renderCtx: next() < 0.1,
      region: next() < 0.1,
      css: next() < 0.3 ? `/css-${i}.css` : undefined,
      deps: Array.from({ length: pick(4) }, () => pick(count)),
      bindings: Array.from({ length: pick(3) }, () => pick(count)),
    })
  }
  const name = (i: number): string => `/app/f${i}.tsx`
  const analyses = new Map<string, unknown>()
  const deps = new Map<string, string[]>()
  const pageBindings = new Map<string, Map<string, IslandTarget>>()
  const chunks = new Map<string, string>()
  const islandCss = new Map<string, string>()
  const srcCss = new Map<string, string>()
  files.forEach((f, i) => {
    analyses.set(name(i), {
      isInteractive: f.isInteractive,
      staticJsxTags: new Set(f.hasStatic ? ['X'] : []),
      defaultHydrate: f.hydrate,
      hydrateUses: new Map(f.deferred ? ['L0', 'L1', 'L2'].map(tag => [tag, new Set(['visible'])]) : []),
      usesRenderContext: f.renderCtx,
      imports: [
        ...(f.region ? [{ source: 'prunelle', specifiers: [{ imported: 'Region' }] }] : []),
        ...(f.css !== undefined ? [{ source: `./css-${i}.css`, specifiers: [] }] : []),
      ],
    })
    deps.set(name(i), f.deps.map(name))
    if (f.css !== undefined)
      srcCss.set(`/app/css-${i}.css`, f.css)
    if (next() < 0.6)
      chunks.set(`${name(i)}#default`, `chunk-${i}`)
    if (next() < 0.5)
      islandCss.set(`${name(i)}#default`, `/island-${i}.css`)
    const bindings = new Map<string, IslandTarget>()
    f.bindings.forEach((t, k) => bindings.set(`L${k}`, { id: `t${t}`, file: name(t), exportName: 'default', defaultHydrate: [undefined, 'load', 'idle'][pick(3)] }))
    if (bindings.size > 0)
      pageBindings.set(name(i), bindings)
  })
  const graph = {
    analyses,
    localDeps: (file: string) => deps.get(file) ?? [],
    resolve: (from: string, spec: string) => from.replace(/f\d+\.tsx$/, spec.replace('./', '')),
  }
  return { graph, pageBindings, chunks, islandCss, srcCss, name }
}

describe('#259: a page reach is one walk', () => {
  it('gives the reach the five separate walks gave, on 300 random graphs with cycles, pruned islands and bindings', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const g = randomGraph(seed, 12)
      const walk = createReachWalker(g.graph as never, { pageBindings: g.pageBindings } as never, g.chunks, g.srcCss, g.islandCss)
      for (const root of [0, 5, 11]) {
        const got = walk(g.name(root))
        const want = referenceReach(g.graph as never, g.pageBindings, g.chunks, g.srcCss, g.islandCss, g.name(root))
        expect({ seed, root, chunks: [...got.chunks], eager: [...got.eager], styles: [...got.styles], files: [...got.files], ctx: got.usesRenderContext, region: got.usesRegion })
          .toEqual({ seed, root, chunks: [...want.chunks], eager: [...want.eager], styles: [...want.styles], files: [...want.files], ctx: want.usesRenderContext, region: want.usesRegion })
      }
    }
  })

  it('reads each file dependencies once for a page, not once per walk', () => {
    const g = randomGraph(1, 12)
    const calls = new Map<string, number>()
    const counting = { ...g.graph, localDeps: (file: string) => { calls.set(file, (calls.get(file) ?? 0) + 1); return g.graph.localDeps(file) } }
    const walk = createReachWalker(counting as never, { pageBindings: g.pageBindings } as never, g.chunks, g.srcCss, g.islandCss)
    const reach = walk(g.name(1))
    expect(reach.files.size).toBeGreaterThan(3)
    expect(Math.max(...calls.values())).toBe(1)
  })
})

describe('Phase 4: zero-reparse client pruning & persistent disk BuildCache', () => {
  it('prunes same-file islands without re-parsing or re-analyzing in compileDom', () => {
    const src = [
      'import { Head, signal } from \'prunelle\'',
      'export function load() { return { title: \'Hello\' } }',
      'export function Counter({ start }: { start: number }) {',
      '  const n = signal(start)',
      '  return <button type="button" onClick={() => { n.value++ }}>{n.value}</button>',
      '}',
      'export default function Page({ data }: { data: { title: string } }) {',
      '  return <main><Head><title>{data.title}</title></Head><Counter start={1} /></main>',
      '}',
      '',
    ].join('\n')
    const analysis = analyzeModule('/tmp/same-file-prune.tsx', src)
    parses.files.length = 0
    const pruned = pruneForClientWithAnalysis(src, analysis, new Set(['Counter', 'signal']))
    const compiled = compileDom('/tmp/same-file-prune.tsx', pruned.code, { analysis: pruned.analysis })
    expect(parses.files).toEqual([])
    expect(pruned.analysis.jsxNodes).toBe(analysis.jsxNodes)
    expect(compiled.code).toContain('Counter')
    expect(compiled.code).not.toContain('Hello')
  })

  it('persists BuildCache to .prunelle-cache across CLI builds, survives mtime touch via content hash, and invalidates edits', async () => {
    const dir = makeApp({
      'src/routes/index.tsx': 'export default function Home() { return <main><h1>v1</h1></main> }\n',
    })
    const pageFile = join(dir, 'src/routes/index.tsx')

    await build({ root: dir, minify: false, prerender: false, warnings: false })
    expect(existsSync(diskCachePath(dir))).toBe(true)

    // Touch mtime without changing content: persistent disk cache still hits via content hash with zero re-parses
    const later = new Date(Date.now() + 60_000)
    utimesSync(pageFile, later, later)
    const reloaded = loadDiskBuildCache(dir)
    const graph = new ModuleGraph(dir, reloaded)
    parses.files.length = 0
    const analysis = graph.load(pageFile)
    expect(analysis.hasJsx).toBe(true)
    expect(parses.files).toEqual([])

    // Editing file content invalidates the persisted cache and rebuilds fresh output
    writeFileSync(pageFile, 'export default function Home() { return <main><h1>v2-updated</h1></main> }\n')
    await build({ root: dir, minify: false, prerender: false, warnings: false })
    const built = readFileSync(join(dir, 'dist/server/_entry.js'), 'utf8')
    expect(built).toContain('v2-updated')
  })
})
