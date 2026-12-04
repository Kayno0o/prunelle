// A component of the same file that runs in the browser is an island where it is rendered, and the components around it stay static (#3661).

import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clientNeeds, pruneForClient } from '../src/build/client-prune'
import { analyzeBundleWeights, build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { runCli } from '../src/cli/index'
import { analyzeModule, parseTsx } from '../src/compiler/analyze'
import { testApp, testBrowser } from '../src/test/index'

const tempDirs: string[] = []
const repoRoot = join(import.meta.dir, '../../..')

function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-3661-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
  for (const [file, text] of Object.entries({ 'prunelle.config.ts': 'export default { compliance: { legalNotice: false } }\n', ...files })) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

const counter = [
  'import { signal } from \'prunelle\'',
  'function Counter({ start }: { start: number }) { const n = signal(start); return <button type="button" class="count" onClick={() => n.value++}>{n.value}</button> }',
].join('\n')

// Unit is static and rendered both by the static sections and inside the widget, so its HTML must carry markers for the widget to claim.
const repro = {
  'src/routes/index.tsx': [
    'import { signal } from \'prunelle\'',
    'function Unit({ n }: { n: number }) { return <small>{n} {n === 1 ? \'click\' : \'clicks\'}</small> }',
    'function Counter({ start }: { start: number }) { const n = signal(start); return <button type="button" class="count" aria-label="Count" onClick={() => n.value++}><Unit n={n.value} /></button> }',
    'function Section({ n }: { n: number }) { return <section><h2>Static section heading {n}</h2><p>Plain prose, <Unit n={n} /> so far.</p><Counter start={n} /></section> }',
    'export default function Home() { return <main>{[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(n => <Section n={n} />)}</main> }',
  ].join('\n'),
}

function islandChunkText(dir: string): string {
  const chunks = readdirSync(join(dir, 'dist/client')).filter(f => f.startsWith('index-counter') && f.endsWith('.js'))
  return chunks.map(f => readFileSync(join(dir, 'dist/client', f), 'utf8')).join('\n')
}

describe('the client copy of a module holding islands (#3661)', () => {
  it('keeps the declarations, imports and exports the islands reach, and the module-level code', () => {
    const code = [
      'import { a, type U, b as c } from \'./x\'',
      'import { type V, w } from \'./v\'',
      'import D, * as NS from \'./y\'',
      'import \'./side.css\'',
      'import type { T } from \'./t\'',
      'import data, { unused } from \'./d.json\' with { type: \'json\' }',
      'const kept = a + NS.n',
      'const dropped = c()',
      'function Widget(): T { return kept }',
      'export function Page() { return D }',
      'export { Widget as Shown, dropped }',
      'export { r } from \'./r\'',
      'export * from \'./all\'',
      'export default Page',
      'sideEffect()',
    ].join('\n')
    expect(pruneForClient(code, parseTsx('m.tsx', code), new Set(['a', 'w', 'NS', 'data', 'kept', 'Widget']))).toBe([
      'import { a } from \'./x\'; import { type U } from \'./x\';',
      'import { type V, w } from \'./v\'',
      'import * as NS from \'./y\';',
      'import \'./side.css\'',
      'import type { T } from \'./t\'',
      'import data, { unused } from \'./d.json\' with { type: \'json\' }',
      'const kept = a + NS.n',
      '',
      'function Widget(): T { return kept }',
      '',
      'export { Widget as Shown };',
      '',
      '',
      '',
      'sideEffect()',
    ].join('\n'))
  })

  it('keeps a top-level array or object destructuring an island reads, and drops one it does not (#450)', () => {
    const code = [
      'import { signal } from \'prunelle\'',
      'import { env } from \'./server\'',
      'import { zipOf } from \'./zip\'',
      'const [first, ...rest] = \'Julie Kierzek\'.split(\' \')',
      'const { city, zip: postcode } = { city: \'Lyon\', zip: zipOf(\'69001\') }',
      'const { secret } = env',
      'export function Name() { const open = signal(false); return <button type="button" onClick={() => open.value = !open.value}>{first} {rest.join(\' \')} {postcode}</button> }',
      'export default function Page() { return <main>{secret}<Name /></main> }',
    ].join('\n')
    const analysis = analyzeModule('Page.tsx', code)
    const pruned = pruneForClient(code, analysis.program, clientNeeds(analysis, ['Name']))
    expect(pruned).toContain('const [first, ...rest] = \'Julie Kierzek\'.split(\' \')')
    expect(pruned).toContain('import { zipOf } from \'./zip\'')
    expect(pruned).toContain('const { city, zip: postcode } = { city: \'Lyon\', zip: zipOf(\'69001\') }')
    expect(pruned).not.toContain('secret')
    expect(pruned).not.toContain('./server')
  })

  it('scans a destructuring\'s initialiser once, whatever the names it binds (#450)', () => {
    const lazy = 'const [lazy, label] = [import(\'./x\'), \'x\']\nexport default function Page() { return <main>{label}</main> }'
    expect(analyzeModule('Page.tsx', lazy).dynamicImports).toEqual([{ source: './x', start: 23 }])
    const spread = 'function Btn(props: Record<string, unknown>) { return <button type="button" {...props} /> }\nconst { button, size } = { button: <Btn onClick={() => 1} />, size: 1 }\nexport default function Page() { return <main>{button}{size}</main> }'
    expect(analyzeModule('Page.tsx', spread).warnings.map(w => w.message.slice(0, 42))).toEqual(['prunelle compiler: "onClick" passed to <Bt'])
  })

  it('ships the destructured name an imported island renders in its chunk (#450)', async () => {
    const dir = appWith({
      'src/components/name.tsx': [
        'import { signal } from \'prunelle\'',
        'const [first, ...rest] = \'Julie Kierzek\'.split(\' \')',
        'export function Name() { const open = signal(false); return <button type="button" onClick={() => open.value = !open.value}>{first} {rest.join(\' \')} {open.value ? \'open\' : \'closed\'}</button> }',
      ].join('\n'),
      'src/routes/index.tsx': 'import { Name } from \'../components/name\'\nexport default function Home() { return <main><Name /></main> }\n',
    })
    await build({ root: dir, minify: false })
    const client = readdirSync(join(dir, 'dist/client')).filter(f => f.endsWith('.js')).map(f => readFileSync(join(dir, 'dist/client', f), 'utf8')).join('\n')
    expect(client).toContain('Julie Kierzek')
  })
})

describe('a same-file widget is its own island (#3661)', () => {
  it('hydrates only the widget of a page of static sections, and ships none of their code', async () => {
    const dir = appWith(repro)
    const manifest = await build({ root: dir, minify: false })
    expect(Object.keys(manifest.islands).map(key => key.slice(dir.length))).toEqual(['/src/routes/index.tsx#Counter'])
    expect(manifest.routes.find(r => r.path === '/')!.islandChunks).toHaveLength(1)
    const chunk = islandChunkText(dir)
    expect(chunk).toContain('$$click')
    expect(chunk).not.toContain('Static section heading')

    const t = await testApp({ root: dir, prebuilt: true })
    const html = await (await t.get('/')).text()
    expect(html.match(/<pru-island/g)).toHaveLength(12)
    expect(html).toContain('<h2>Static section heading 1</h2>')
  })

  it('names the widget in prunelle build --analyze', async () => {
    const dir = appWith(repro)
    const logs: string[] = []
    const log = spyOn(console, 'log').mockImplementation((line: string) => logs.push(line))
    try {
      expect(await runCli(['build', '--analyze'], { cwd: dir })).toBe(0)
    }
    finally {
      log.mockRestore()
    }
    expect(logs.join('\n').split('\n').filter(line => line.startsWith('  island'))).toEqual([
      '  island: Counter (src/routes/index.tsx) uses signal',
    ])
  })

  it('lets an async page and a layout render a local widget', async () => {
    const dir = appWith({
      'src/routes/_layout.tsx': [
        'import { signal } from \'prunelle\'',
        'function Menu() { const open = signal(false); return <button type="button" onClick={() => open.value = !open.value}>{open.value ? \'Close\' : \'Menu\'}</button> }',
        'export default function Layout({ children }: { children: unknown }) { return <div><header><Menu /></header>{children}</div> }',
      ].join('\n'),
      'src/routes/index.tsx': [
        counter,
        'export default async function Home() { const title = await Promise.resolve(\'Awaited title\'); return <main><h1>{title}</h1><Counter start={3} /></main> }',
      ].join('\n'),
    })
    expect(await checkProject(dir, { skipTypecheck: true })).toMatchObject({ errors: [] })
    const manifest = await build({ root: dir, minify: false })
    expect(Object.keys(manifest.islands).map(key => key.slice(dir.length)).sort()).toEqual(['/src/routes/_layout.tsx#Menu', '/src/routes/index.tsx#Counter'])
    const t = await testApp({ root: dir, prebuilt: true })
    const html = await (await t.get('/')).text()
    expect(html).toContain('Awaited title')
    expect(html.match(/<pru-island/g)).toHaveLength(2)
  })

  it('keeps the server code of a page out of its local widget, and ships a module whole once other island code imports it', async () => {
    const dir = appWith({
      'src/lib/host.ts': 'import { hostname } from \'node:os\'\nexport const host = (): string => hostname().length > 0 ? \'Read on the server\' : \'\'\n',
      'src/routes/index.tsx': [
        counter,
        'import { host } from \'../lib/host\'',
        'export { host as hostName } from \'../lib/host\'',
        'export default async function Home() { const h = await Promise.resolve(host()); const lazy = await import(\'../lib/host\'); return <main><h1>{h}</h1><p>{typeof lazy.host}</p><Counter start={1} /></main> }',
      ].join('\n'),
    })
    expect(await checkProject(dir, { skipTypecheck: true })).toMatchObject({ errors: [] })
    await build({ root: dir, minify: false })
    expect(islandChunkText(dir)).not.toContain('hostname')
    const t = await testApp({ root: dir, prebuilt: true })
    expect(await (await t.get('/')).text()).toContain('<h1>Read on the server</h1>')

    writeFileSync(join(dir, 'src/routes/live.tsx'), [
      'import { signal } from \'prunelle\'',
      'import Home from \'./index\'',
      'function Live() { const open = signal(false); return <div onClick={() => open.value = true}><Home /></div> }',
      'export default function Page() { return <Live /> }',
    ].join('\n'))
    await expect(build({ root: dir, minify: false })).rejects.toThrow('src/lib/host.ts imports server-only module "node:os"')
  })

  it('refuses a function prop passed from the static component of the file into the widget', async () => {
    const dir = appWith({
      'src/routes/index.tsx': [
        'import { signal } from \'prunelle\'',
        'function Counter({ onDone }: { onDone: () => void }) { const n = signal(0); return <button type="button" onClick={() => { n.value++; onDone() }}>{n.value}</button> }',
        'export default function Home() { return <main><Counter onDone={() => 1} /></main> }',
      ].join('\n'),
    })
    expect((await checkProject(dir, { skipTypecheck: true })).errors).toEqual([
      'src/routes/index.tsx:3:56: error: prunelle check: cannot pass function prop "onDone" from a server component into island <Counter>. Define the handler inside the island or pass serializable data.',
    ])
    await expect(build({ root: dir, minify: false })).rejects.toThrow('cannot pass function prop "onDone" from a server component into island <Counter>')
  })

  it('keeps a widget rendered inside another island of the file part of that island, and shares an exported one with the pages importing it', async () => {
    const dir = appWith({
      'src/ui/widgets.tsx': [
        counter,
        'export function Panel() { const open = signal(false); return <div><button type="button" onClick={() => open.value = !open.value}>Toggle</button><Counter start={1} /></div> }',
        'export function Tally() { const n = signal(0); return <output onClick={() => n.value++}>{n.value}</output> }',
        'export function Board() { return <section><Tally /><Panel /></section> }',
      ].join('\n'),
      'src/routes/index.tsx': 'import { Board, Tally } from \'../ui/widgets\'\nexport default function Home() { return <main><Board /><Tally /></main> }\n',
    })
    const manifest = await build({ root: dir, minify: false })
    expect(Object.keys(manifest.islands).map(key => key.slice(dir.length)).sort()).toEqual(['/src/ui/widgets.tsx#Panel', '/src/ui/widgets.tsx#Tally'])
  })

  it('makes a local component reading an imported store an island of its own', async () => {
    const dir = appWith({
      'src/state.ts': 'import { signal } from \'prunelle\'\nexport const count = signal(0)\n',
      'src/routes/index.tsx': [
        counter,
        'import { count } from \'../state\'',
        'function Total() { return <output>{count.value}</output> }',
        'export default function Home() { return <main><Counter start={1} /><Total /></main> }',
      ].join('\n'),
    })
    const manifest = await build({ root: dir, minify: false })
    expect(Object.keys(manifest.islands).map(key => key.slice(dir.length)).sort()).toEqual(['/src/routes/index.tsx#Counter', '/src/routes/index.tsx#Total'])
  })

  it('defers a local widget given $hydrate', async () => {
    const dir = appWith({
      'src/routes/index.tsx': [
        counter,
        'export default function Home() { return <main><Counter start={1} $hydrate="visible" /></main> }',
      ].join('\n'),
    })
    const manifest = await build({ root: dir, minify: false })
    const home = manifest.routes.find(r => r.path === '/')!
    expect(home.islandChunks).toHaveLength(1)
    expect(home.eagerIslandChunks ?? []).toEqual([])
  })

  it('clicks a same-file widget in the browser, the page calling server code at its top level', async () => {
    const dir = appWith({
      'src/lib/host.ts': 'import { hostname } from \'node:os\'\nexport const host = (): string => hostname()\n',
      'src/routes/index.tsx': `import { host } from '../lib/host'\nconst where = host()\n${repro['src/routes/index.tsx'].replace('<main>', '<main data-host={where}>')}`,
    })
    const browser = await testBrowser({ root: dir })
    try {
      const page = await browser.open('/')
      await page.click('section:nth-of-type(3) .count')
      await page.waitFor(() => document.querySelectorAll('.count')[2]?.textContent === '4 clicks')
      expect(await page.evaluate(() => [...document.querySelectorAll('.count')].slice(0, 4).map(b => b.textContent).join(','))).toBe('1 click,2 clicks,4 clicks,4 clicks')
      expect(page.errors).toEqual([])
    }
    finally {
      await browser.close()
    }
  }, 60_000)
})

describe('an imported island used as a value (#145)', () => {
  it('warns where it is read, as it makes what holds it an island, and stays quiet on a tag, a hook call and a shared signal', async () => {
    const dir = appWith({
      'src/components/Counter.tsx': `${counter}\nexport default Counter\nexport function useCount() { return signal(0) }\nexport const Theme = signal('light')\n`,
      'src/routes/direct.tsx': 'import Counter from \'../components/Counter\'\nexport default function P() { return <main><Counter start={1} /></main> }\n',
      'src/routes/alias.tsx': 'import Counter from \'../components/Counter\'\nconst D = Counter\nexport default function P() { return <main><D start={1} /></main> }\n',
      'src/routes/member.tsx': 'import Counter from \'../components/Counter\'\nconst item = { C: Counter }\nexport default function P() { return <main><item.C start={1} /></main> }\n',
      'src/routes/prop.tsx': [
        'import Counter from \'../components/Counter\'',
        'function Slot(props: { c: (p: { start: number }) => unknown }) { const C = props.c; return <div><C start={1} /></div> }',
        'export default function P() { return <main><Slot c={Counter} /></main> }',
      ].join('\n'),
      'src/routes/hook.tsx': 'import { Theme, useCount } from \'../components/Counter\'\nconst count = useCount\nconst theme = Theme\nexport default function P() { const n = count(); return <main class={theme.value}>{n.value}</main> }\n',
      'src/routes/ignored.tsx': 'import Counter from \'../components/Counter\'\n// prunelle-ignore rgesn/island-by-value\nconst D = Counter\nexport default function P() { return <main><D start={1} /></main> }\n',
    })
    const { warnings } = await checkProject(dir, { skipTypecheck: true })
    const fix = 'render <Counter /> itself where it shows, or // prunelle-ignore rgesn/island-by-value when the whole component should hydrate.'
    expect(warnings.filter(w => w.includes('[rgesn/island-by-value]'))).toEqual([
      `src/routes/alias.tsx:2:11: warning: [rgesn/island-by-value] Counter is an island read as a value, not rendered as <Counter />, so what holds it hydrates as an island and ships its code too: ${fix}`,
      `src/routes/member.tsx:2:19: warning: [rgesn/island-by-value] Counter is an island read as a value, not rendered as <Counter />, so what holds it hydrates as an island and ships its code too: ${fix}`,
      `src/routes/prop.tsx:3:53: warning: [rgesn/island-by-value] Counter is an island read as a value, not rendered as <Counter />, so what holds it hydrates as an island and ships its code too: ${fix}`,
    ])
    writeFileSync(join(dir, 'prunelle.config.ts'), 'export default { compliance: { ignore: [\'rgesn/island-by-value\'] } }\n')
    expect((await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('[rgesn/island-by-value]'))).toEqual([])
  })
})

describe('only islands a page renders count (#162)', () => {
  it('ships 0 KB of JS when importing only a constant from an island file, and never preloads an unused default island', async () => {
    const dir = appWith({
      'src/components/Counter.tsx': [
        'import { signal } from \'prunelle\'',
        'export const LABEL = \'hello-label\'',
        'export default function Counter() { const n = signal(0); return <button type="button" onClick={() => n.value++}>{n.value}</button> }',
        'export function Widget() { const open = signal(false); return <button type="button" onClick={() => open.value = !open.value}>{open.value ? \'open\' : \'closed\'}</button> }',
      ].join('\n'),
      'src/routes/a.tsx': 'import Counter from \'../components/Counter\'\nexport default function A() { return <main><Counter /></main> }\n',
      'src/routes/b.tsx': 'import { LABEL } from \'../components/Counter\'\nexport default function B() { return <main><p>{LABEL}</p></main> }\n',
      'src/routes/c.tsx': 'import { Widget } from \'../components/Counter\'\nexport default function C() { return <main><Widget /></main> }\n',
      'src/routes/page-island.tsx': 'import { signal } from \'prunelle\'\nexport default function PageIsland() { const n = signal(0); return <button type="button" onClick={() => n.value++}>{n.value}</button> }\n',
    })

    const manifest = await build({ root: dir, minify: false, prerender: false })
    const routeA = manifest.routes.find(r => r.path === '/a')!
    const routeB = manifest.routes.find(r => r.path === '/b')!
    const routeC = manifest.routes.find(r => r.path === '/c')!
    const routePage = manifest.routes.find(r => r.path === '/page-island')!

    const defaultChunk = manifest.islands[join(dir, 'src/components/Counter.tsx#default')]!
    const widgetChunk = manifest.islands[join(dir, 'src/components/Counter.tsx#Widget')]!
    const pageChunk = manifest.islands[join(dir, 'src/routes/page-island.tsx#default')]!

    expect(routeA.islandChunks).toEqual([defaultChunk])
    expect(routeB.islandChunks).toEqual([])
    expect(routeB.eagerIslandChunks ?? []).toEqual([])
    expect(routeC.islandChunks).toEqual([widgetChunk])
    expect(routeC.eagerIslandChunks ?? []).toEqual([widgetChunk])
    expect(routePage.islandChunks).toEqual([pageChunk])

    const weights = analyzeBundleWeights(manifest, join(dir, 'dist/client'))
    const weightB = weights.routes.find(r => r.path === '/b')!
    expect(weightB.jsFiles).toBe(0)
    expect(weightB.jsGzip).toBe(0)

    const app = await testApp({ root: dir, prebuilt: true })
    const htmlB = await (await app.get('/b')).text()
    expect(htmlB).toContain('hello-label')
    expect(htmlB).not.toContain('<script type="module"')
    expect(htmlB).not.toContain('modulepreload')

    const htmlC = await (await app.get('/c')).text()
    expect(htmlC).toContain(widgetChunk)
    expect(htmlC).not.toContain(defaultChunk)
  })
})

describe('island chunk names and weight classes (#417)', () => {
  const widget = (name: string) => `import { signal } from 'prunelle'\nexport default function ${name}() { const n = signal(0); return <button type="button" onClick={() => n.value++}>{n.value}</button> }\n`

  it('gives an island file named with %, #, ?, & a chunk URL that needs no escaping', async () => {
    const names = ['a%b', 'c#d', 'q?r', 'x&y']
    const dir = appWith({
      'src/routes/index.tsx': `${names.map((n, i) => `import W${i} from '../c/${n}'`).join('\n')}\nexport const prerender = true\nexport default function P() { return <main>${names.map((_, i) => `<W${i} />`).join('')}</main> }\n`,
      ...Object.fromEntries(names.map((n, i) => [`src/c/${n}.tsx`, widget(`W${i}`)])),
    })
    const manifest = await build({ root: dir })
    const chunks = Object.values(manifest.islands)
    expect(chunks).toHaveLength(4)
    for (const chunk of chunks)
      expect(chunk).toMatch(/^\/_pru\/[\w.-]+$/)
    const t = await testApp({ root: dir, prebuilt: true })
    for (const chunk of chunks)
      expect((await t.get(chunk)).status).toBe(200)
  })

  it('counts a tag used eagerly and with $hydrate="visible" as eager, and $hydrate="load" over a file defaulting to visible', async () => {
    const dir = appWith({
      'src/c/Both.tsx': widget('Both'),
      'src/c/Lazy.tsx': `${widget('Lazy')}export const hydrate = 'visible'\n`,
      'src/routes/both.tsx': 'import Both from \'../c/Both\'\nexport const prerender = true\nexport default function P() { return <main><Both /><Both $hydrate="visible" /></main> }\n',
      'src/routes/lazy.tsx': 'import Lazy from \'../c/Lazy\'\nexport const prerender = true\nexport default function P() { return <main><Lazy $hydrate="load" /></main> }\n',
      'src/routes/onlylazy.tsx': 'import Both from \'../c/Both\'\nexport const prerender = true\nexport default function P() { return <main><Both $hydrate="visible" /></main> }\n',
    })
    const manifest = await build({ root: dir })
    const route = (path: string) => manifest.routes.find(r => r.path === path)!
    expect(route('/both').eagerIslandChunks ?? []).toEqual(route('/both').islandChunks)
    expect(route('/lazy').eagerIslandChunks ?? []).toEqual(route('/lazy').islandChunks)
    expect(route('/lazy').islandChunks).toHaveLength(1)
    expect(route('/onlylazy').eagerIslandChunks ?? []).toEqual([])
  })
})

describe('islands reached through a .js specifier, a namespace re-export or a const alias (#405, #406)', () => {
  const button = (name: string) => `import { signal } from 'prunelle'\nexport function ${name}() { const n = signal(0); return <button type="button" onClick={() => n.value++}>{n.value}</button> }\n`
  const page = (body: string, imports: string) => `${imports}\nexport const prerender = true\nexport default function P() { return <main>${body}</main> }\n`

  it('follows ../c/Counter.js to Counter.tsx, util.js to util.ts and index.js to index.tsx', async () => {
    const counter = 'import { signal } from \'prunelle\'\nimport { start } from \'./util.js\'\nexport default function Counter() { const n = signal(start); return <button type="button" onClick={() => n.value++}>{n.value}</button> }\n'
    const dir = appWith({
      'src/routes/a.tsx': page('<Counter />', 'import Counter from \'../c/Counter.js\''),
      'src/routes/b.tsx': page('<Other />', 'import { Other } from \'../d/index.js\''),
      'src/c/Counter.tsx': counter,
      'src/c/util.ts': 'export const start = 41\n',
      'src/d/index.tsx': button('Other'),
    })
    const manifest = await build({ root: dir })
    expect(manifest.routes.find(r => r.path === '/a')!.islandChunks).toHaveLength(1)
    expect(manifest.routes.find(r => r.path === '/b')!.islandChunks).toHaveLength(1)
    const chunkText = readdirSync(join(dir, 'dist/client')).filter(f => f.endsWith('.js')).map(f => readFileSync(join(dir, 'dist/client', f), 'utf8')).join('\n')
    expect(chunkText).toContain('41')
  })

  const barrel = { 'src/c/barrel.tsx': button('B') }
  const cases: Record<string, Record<string, string>> = {
    'export * as inner from a barrel': { ...barrel, 'src/c/index.ts': 'export * as inner from \'./barrel\'\n', 'src/routes/a.tsx': page('<inner.B />', 'import { inner } from \'../c\'') },
    'import * as X then export { X }': { ...barrel, 'src/c/index.ts': 'import * as X from \'./barrel\'\nexport { X }\n', 'src/routes/a.tsx': page('<X.B />', 'import { X } from \'../c\'') },
    'a nested namespace W.X.B': { ...barrel, 'src/c/mid.ts': 'import * as X from \'./barrel\'\nexport { X }\n', 'src/c/index.ts': 'import * as W from \'./mid\'\nexport { W }\n', 'src/routes/a.tsx': page('<W.X.B />', 'import { W } from \'../c\'') },
    'export const Y = B': { ...barrel, 'src/c/index.ts': 'import { B } from \'./barrel\'\nexport const Y = B\n', 'src/routes/a.tsx': page('<Y />', 'import { Y } from \'../c\'') },
  }
  for (const [name, files] of Object.entries(cases)) {
    it(`ships the island for ${name}`, async () => {
      const dir = appWith(files)
      expect((await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes('island-by-value'))).toEqual([])
      const manifest = await build({ root: dir })
      expect(manifest.routes.find(r => r.path === '/a')!.islandChunks).toHaveLength(1)
      const t = await testApp({ root: dir, prebuilt: true })
      expect(await (await t.get('/a')).text()).toContain('<pru-island')
    })
  }
})
