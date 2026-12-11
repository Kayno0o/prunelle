import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModuleGraph } from '../src/build/graph'
import { writesModuleState } from '../src/build/seed-writes'
import { testApp } from '../src/test/index'

describe('islands importing the same module signal share it (#349)', () => {
  it('refuses an island that writes a signal made outside a module top level, which the browser cannot be told of', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-shared-signal-loose-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'src/components'), { recursive: true })
      writeFileSync(join(dir, 'src/components/Loose.tsx'), `
        import { signal } from 'prunelle'
        const make = () => signal(0)
        const loose = make()
        export function Loose() {
          loose.value = 1
          return <button type="button" onClick={() => loose.value++}>{loose.value}</button>
        }
      `)
      writeFileSync(join(dir, 'src/routes/loose.tsx'), `
        import { Loose } from '../components/Loose'
        export default function Page() { return <main><Loose /></main> }
      `)
      await using app = await testApp({ root: dir, prebuilt: false })
      expect((await app.get('/loose')).status).toBe(500)
      expect(app.errors).toEqual([expect.stringContaining('prunelle: an island wrote a signal or store made outside its own render')])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('a build names module state only when something could write it during a render (#369)', () => {
  const state = `import { signal, store } from 'prunelle'
    export const items = signal(0)
    export const cart = store({ lines: [] as number[] })
    export function add() { items.value++ }
  `
  const stateOnly = state.replace('export function add() { items.value++ }', '')

  const writes = (files: Record<string, string>): boolean => {
    const root = mkdtempSync(join(tmpdir(), 'prunelle-seed-writes-'))
    try {
      mkdirSync(join(root, 'src'), { recursive: true })
      for (const [name, code] of Object.entries(files))
        writeFileSync(join(root, 'src', name), code)
      const graph = new ModuleGraph(root)
      for (const name of Object.keys(files))
        graph.load(join(root, 'src', name))
      return writesModuleState(graph)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  const view = (body: string) => `import { items, cart } from './cart'\n export function View({ n }: { n: number }) {\n ${body}\n return <output>{items.value}</output>\n}`

  it('says no when islands only read the state or write it in handlers, onMount and effects', () => {
    expect(writes({ 'cart.ts': stateOnly, 'a.tsx': view('') })).toBe(false)
    expect(writes({ 'cart.ts': stateOnly, 'a.tsx': `import { items } from './cart'\nimport { onMount } from 'prunelle'\nexport function A() { onMount(() => { items.value = 1 })\n return <button onClick={() => items.value++}>{items.value}</button> }` })).toBe(false)
    expect(writes({ 'a.tsx': `export function A() { return <p>x</p> }` })).toBe(false)
  })

  it('says yes when a render writes imported state, through an assignment, an update, a mutator, a delete, an alias or a hand-over', () => {
    for (const body of ['items.value = n', 'items.value += n', 'cart.lines.push(n)', 'delete cart.lines[0]', 'const l = cart.lines; l.push(n)', 'cart.lines[0] = n'])
      expect(writes({ 'cart.ts': stateOnly, 'a.tsx': view(body) })).toBe(true)
    expect(writes({ 'cart.ts': stateOnly, 'a.tsx': view('seed(items)'), 'seed.ts': 'export function seed(s: unknown) {}' })).toBe(true)
  })

  it('says yes when a render writes state its module keeps to itself', () => {
    expect(writes({ 'a.tsx': "import { signal } from 'prunelle'\nconst count = signal(0)\nexport function A({ n }: { n: number }) {\n count.value = n\n return <button onClick={() => count.value++}>{count.value}</button>\n}" })).toBe(true)
  })

  it('follows state through a module that re-exports it', () => {
    expect(writes({ 'cart.ts': stateOnly, 'index.ts': "export * from './cart'", 'a.tsx': view('items.value = n').replace('./cart', './index') })).toBe(true)
  })

  it('says yes when a function beside the state writes it, as a render may call it', () => {
    expect(writes({ 'cart.ts': state, 'a.tsx': view('') })).toBe(true)
  })
})

describe('a page importing a module signal that no render writes ships no seeding (#369)', () => {
  const ship = async (seedCode: string) => {
    const root = mkdtempSync(join(tmpdir(), 'prunelle-seed-weight-'))
    try {
      mkdirSync(join(root, 'src/routes'), { recursive: true })
      writeFileSync(join(root, 'src/cart.ts'), "import { signal } from 'prunelle'\nexport const items = signal(0)\n")
      writeFileSync(join(root, 'src/Badge.tsx'), `import { items } from './cart'\nexport function Badge() {\n ${seedCode}\n return <button type="button" onClick={() => items.value++}>{items.value}</button>\n}\n`)
      writeFileSync(join(root, 'src/routes/index.tsx'), "import { Badge } from '../Badge'\nexport default function Page() { return <main><Badge /></main> }\n")
      await using app = await testApp({ root, prebuilt: false })
      const html = await (await app.get('/')).text()
      const chunks = [...html.matchAll(/(?:src|href)="([^"]+\.js)"/g)].map(m => m[1]!)
      const code = await Promise.all(chunks.map(async c => (await (await app.get(c)).text())))
      return code.join('\n')
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('leaves the helper out until an island writes module state while it renders', async () => {
    expect(await ship('')).not.toContain('pru-island[s]')
    expect(await ship('items.value = 2')).toContain('pru-island[s]')
  }, 60_000)
})
