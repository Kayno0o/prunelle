import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { ModuleGraph } from '../src/build/graph'
import { analyzeIslands } from '../src/build/islands'
import { checkProject } from '../src/cli/check'
import { analyzeModule, compileDom, compileSsr } from '../src/compiler/index'
import * as domAttrs from '../src/dom/attrs'
import * as domExtras from '../src/dom/extras'
import * as domClaim from '../src/dom/claim'
import * as domIndex from '../src/dom/index'
const domCore = { ...domIndex, ...domClaim }
import * as domLoop from '../src/dom/loop'
import { computed, effect, signal } from '../src/reactivity/index'

function countMatches(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length
}

function loadDomModule(src: string, exportNames: string[]): Record<string, (...args: unknown[]) => unknown> {
  const compiled = compileDom('Test.tsx', src).code
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(compiled)
  const runtime: Record<string, unknown> = { ...domCore, ...domAttrs, ...domExtras, ...domLoop }
  const rtNames = Object.keys(runtime)
  const body = `${js
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/\bexport\s+(?=function|const|let|var)/g, '')}\nreturn { ${exportNames.join(', ')} }`
  return new Function(...rtNames.map(n => `__${n}`), 'signal', 'computed', 'effect', body)(
    ...rtNames.map(n => runtime[n]),
    signal,
    computed,
    effect,
  ) as Record<string, (...args: unknown[]) => unknown>
}

describe('Track C.1: local interface and type alias resolution in expr-context', () => {
  test('resolves local interface and type alias props to setText instead of insert', () => {
    const ifaceSrc = `
      interface CardProps { title: string; count: number }
      export function Card(props: CardProps) {
        return <p>{props.title}: {props.count}</p>
      }
    `
    const domIface = compileDom('Card.tsx', ifaceSrc).code
    const ssrIface = compileSsr('Card.tsx', ifaceSrc).code
    expect(domIface).toContain('__setText(')
    expect(domIface).not.toContain('__insert(')
    expect(ssrIface).not.toContain('<!--k[-->')

    const aliasSrc = `
      type BadgeProps = { label: string; active: boolean }
      export function Badge(props: BadgeProps) {
        return <span>{props.label} {props.active}</span>
      }
    `
    const domAlias = compileDom('Badge.tsx', aliasSrc).code
    expect(domAlias).toContain('__setText(')
    expect(domAlias).not.toContain('__insert(')
  })

  test('resolves interface extends, intersections, primitive aliases, wrappers, and nested interfaces', () => {
    const src = `
      type Status = 'open' | 'closed'
      interface Base { id: number }
      interface Meta { author: string }
      interface Extended extends Base { status: Status; meta: Meta }
      type Intersected = Base & { tag: string }

      export function A(a: Readonly<Extended>) {
        return <p>{a.id} {a.status}</p>
      }
      export function B({ meta, status }: Extended) {
        return <p>{meta.author} {status}</p>
      }
      export function C(c: Partial<Intersected>) {
        return <p>{c.id} {c.tag}</p>
      }
    `
    const dom = compileDom('Complex.tsx', src).code
    expect(dom).toContain('__setText(')
    expect(dom).not.toContain('__insert(')
  })

  test('resolves interface and type alias array element types in .map()', () => {
    const src = `
      interface Row { id: number; label: string }
      type RowList = ReadonlyArray<Row>
      export function List({ rows }: { rows: RowList }) {
        return <ul>{rows.map(row => <li key={row.id}>{row.label}</li>)}</ul>
      }
    `
    const dom = compileDom('List.tsx', src).code
    const ssr = compileSsr('List.tsx', src).code
    expect(dom).toContain('__setText(')
    expect(dom).not.toContain('__insert(')
    expect(ssr).not.toContain('<!--k[-->')
  })

  test('keeps insert() for non-primitive fields and handles cyclic types safely', () => {
    const src = `
      interface NodeItem { label: string; next?: NodeItem; body: unknown }
      type Cyclic = Cyclic & { title: string }
      export function A(node: NodeItem) {
        return <div><span>{node.label}</span><div>{node.body}</div></div>
      }
      export function B(cyclic: Cyclic) {
        return <p>{cyclic.title}</p>
      }
    `
    const dom = compileDom('Cyclic.tsx', src).code
    expect(dom).toContain('__setText(')
    expect(dom).toContain('__insert(')
  })

  test('respects explicit non-primitive signal<T>() / computed<T>() type args over primitive initial values', () => {
    const nonPrimSrc = `
      import { computed, signal } from 'prunelle'
      export function Panel() {
        const content = signal<string | JSX.Element>('loading')
        const el = signal<HTMLElement | null>(null)
        const view = computed<string | JSX.Element>(() => 'loading')
        const typed: Signal<string | JSX.Element> = signal('loading')
        return <div><p>a: {content.value}</p><p>b: {el.value}</p><p>c: {view.value}</p><p>d: {typed.value}</p></div>
      }
    `
    const domNonPrim = compileDom('Panel.tsx', nonPrimSrc).code
    const ssrNonPrim = compileSsr('Panel.tsx', nonPrimSrc).code
    expect(domNonPrim).not.toContain('__setText(')
    expect(countMatches(domNonPrim, /__insert\(/g)).toBe(4)
    expect(countMatches(ssrNonPrim, /<!--k\[-->/g)).toBe(4)

    const primSrc = `
      import { computed, signal } from 'prunelle'
      export function Prim() {
        const label = signal<string>('loading')
        const count = computed<number>(() => 1)
        return <p>{label.value}: {count.value}</p>
      }
    `
    const domPrim = compileDom('Prim.tsx', primSrc).code
    expect(domPrim).toContain('__setText(')
    expect(domPrim).not.toContain('__insert(')
  })

  test('does not unwrap keyof T as T, while keeping readonly T[] support', () => {
    const src = `
      interface Row { label: string }
      export function KeyOfParam(k: keyof Row) {
        return <p>{k.label}</p>
      }
      export function ReadonlyRows({ rows }: { rows: readonly Row[] }) {
        return <ul>{rows.map(r => <li>{r.label}</li>)}</ul>
      }
    `
    const dom = compileDom('TypeOp.tsx', src).code
    const keyOfFn = dom.slice(dom.indexOf('function KeyOfParam'), dom.indexOf('function ReadonlyRows'))
    const readonlyFn = dom.slice(dom.indexOf('function ReadonlyRows'))
    expect(keyOfFn).toContain('__insert(')
    expect(keyOfFn).not.toContain('__setText(')
    expect(readonlyFn).toContain('__setText(')
    expect(readonlyFn).not.toContain('__insert(')
  })

  test('clears stale primitive classification when an overriding or merged member retypes a key', () => {
    const src = `
      interface Base { title: string; content: string }
      interface Child extends Base { content: any }
      interface Merged { body: string }
      interface Merged { body: unknown }
      export function Card(card: Child) {
        return <div><h1>{card.title}</h1><section>{card.content}</section></div>
      }
      export function Box(box: Merged) {
        return <div>{box.body}</div>
      }
    `
    const dom = compileDom('Override.tsx', src).code
    const cardFn = dom.slice(dom.indexOf('function Card'), dom.indexOf('function Box'))
    const boxFn = dom.slice(dom.indexOf('function Box'))
    expect(cardFn).toContain('__setText(')
    expect(cardFn).toContain('__insert(')
    expect(boxFn).toContain('__insert(')
    expect(boxFn).not.toContain('__setText(')
  })
})

describe('Track C.2a & C.2b: resource() and signal-valued hook fields', () => {
  test('tracks exported resource() in stateExports and signalExports and refuses bare reads', () => {
    const src = `
      import { resource } from 'prunelle'
      export const posts = resource(async () => ['a', 'b'])
      export default function Page() { return <p>{posts.value?.length}</p> }
    `
    const analysis = analyzeModule('Posts.tsx', src)
    expect(analysis.stateExports).toContain('posts')
    expect(analysis.signalExports).toContain('posts')

    const bad = (body: string): string => `import { resource } from 'prunelle'\nexport default function Page() { const posts = resource(async () => [1]); ${body} }`
    expect(() => compileSsr('P.tsx', bad('return <p>{posts}</p>'))).toThrow(/posts without \.value in P\.tsx: write posts\.value/)
    expect(() => compileDom('P.tsx', bad('if (posts) return <p>ok</p>; return null'))).toThrow(/posts without \.value/)
    expect(() => compileSsr('P.tsx', bad('const { value } = posts; return <p>{value}</p>'))).toThrow(/\{ value \} = posts/)
    expect(() => compileSsr('P.tsx', bad('return <p>{posts.value}</p>'))).not.toThrow()
  })

  test('refuses bare reads of signal-valued fields on resource(), useAction(), and useLive()', () => {
    const res = (body: string): string => `import { resource } from 'prunelle'\nexport default function P() { const posts = resource(async () => []); ${body} }`
    expect(() => compileSsr('P.tsx', res('return <p>{posts.loading}</p>'))).toThrow(/posts\.loading without \.value in P\.tsx: write posts\.loading\.value/)
    expect(() => compileDom('P.tsx', res('if (posts.error) return <p>err</p>; return <p>ok</p>'))).toThrow(/posts\.error without \.value/)
    expect(() => compileSsr('P.tsx', res('const { value } = posts.loading; return <p>{value}</p>'))).toThrow(/\{ value \} = posts\.loading/)
    expect(() => compileSsr('P.tsx', res('const Spinner = (p: any) => <i />;\nreturn <><Spinner active={posts.loading} />{posts.loading.value ? "…" : posts.error.value?.message}</>'))).not.toThrow()

    const act = (body: string): string => `import { useAction } from 'prunelle'\nconst save = (() => {}) as any\nexport default function P() { const form = useAction(save); ${body} }`
    expect(() => compileSsr('P.tsx', act('if (form.pending) return <p>…</p>; return null'))).toThrow(/form\.pending without \.value in P\.tsx: write form\.pending\.value/)
    expect(() => compileDom('P.tsx', act('return <button disabled={form.pending}>Save</button>'))).toThrow(/form\.pending without \.value/)
    expect(() => compileSsr('P.tsx', act('return <p>{form.error}</p>'))).toThrow(/form\.error without \.value/)
    expect(() => compileSsr('P.tsx', act('return <p>{form.fieldErrors}</p>'))).toThrow(/form\.fieldErrors without \.value/)
    expect(() => compileSsr('P.tsx', act('return <p>{form.data}</p>'))).toThrow(/form\.data without \.value/)
    expect(() => compileSsr('P.tsx', act('return <p>{form.progress}</p>'))).toThrow(/form\.progress without \.value/)
    expect(() => compileSsr('P.tsx', `import { useAction } from 'prunelle'\nconst save = (() => {}) as any\nexport default function P() { const { pending } = useAction(save); if (pending) return <p>…</p>; return null }`)).toThrow(/pending without \.value/)
    expect(() => compileSsr('P.tsx', act('const Badge = (p: any) => <span />;\nreturn <form action={form.action} onSubmit={form.onSubmit}><Badge p={form.pending} /><button disabled={form.pending.value}>{form.error.value || form.fieldErrors.value.email}</button></form>'))).not.toThrow()

    const live = (body: string): string => `import { useLive } from '@prunellejs/live/client'\nexport default function P() { const conn = useLive('/sse'); ${body} }`
    expect(() => compileSsr('P.tsx', live('if (!conn.error) return <p>ok</p>; return null'))).toThrow(/conn\.error without \.value in P\.tsx: write conn\.error\.value/)
    expect(() => compileDom('P.tsx', live('return <p>{conn.status}</p>'))).toThrow(/conn\.status without \.value/)
    expect(() => compileSsr('P.tsx', live('return <p>{conn.last}</p>'))).toThrow(/conn\.last without \.value/)
    expect(() => compileSsr('P.tsx', live('const Status = (p: any) => <span />;\nreturn <><Status s={conn.status} /><span>{conn.status.value} {conn.last.value}</span><button onClick={() => conn.close()}>x</button></>'))).not.toThrow()

    // Shadowed binding inside an inner scope must not false-positive.
    expect(() => compileSsr('P.tsx', act('const helper = (form: { pending: boolean }) => form.pending ? "yes" : "no"; return <p>{helper({ pending: true })}</p>'))).not.toThrow()
  })

  test('refuses bare reads of signal-valued fields on useNavigation() from @prunellejs/spa/client', () => {
    const nav = (body: string): string => `import { useNavigation } from '@prunellejs/spa/client'\nexport default function P() { const nav = useNavigation(); ${body} }`
    expect(() => compileSsr('P.tsx', nav('if (nav.navigating) return <p>…</p>; return null'))).toThrow(/nav\.navigating without \.value in P\.tsx: write nav\.navigating\.value/)
    expect(() => compileDom('P.tsx', nav('return <p>{nav.pathname}</p>'))).toThrow(/nav\.pathname without \.value in P\.tsx: write nav\.pathname\.value/)
    expect(() => compileSsr('P.tsx', nav('return <p>{nav.url}</p>'))).toThrow(/nav\.url without \.value in P\.tsx: write nav\.url\.value/)
    expect(() => compileSsr('P.tsx', nav('return <p>{nav.search}</p>'))).toThrow(/nav\.search without \.value in P\.tsx: write nav\.search\.value/)
    expect(() => compileDom('P.tsx', nav('return <p>{nav.hash}</p>'))).toThrow(/nav\.hash without \.value in P\.tsx: write nav\.hash\.value/)
    expect(() => compileSsr('P.tsx', nav('return <p>{nav.params}</p>'))).toThrow(/nav\.params without \.value in P\.tsx: write nav\.params\.value/)
    expect(() => compileDom('P.tsx', nav('if (nav.to) return <p>…</p>; return null'))).toThrow(/nav\.to without \.value in P\.tsx: write nav\.to\.value/)
    expect(() => compileSsr('P.tsx', nav('const { value } = nav.url; return <p>{value}</p>'))).toThrow(/\{ value \} = nav\.url/)
    expect(() => compileSsr('P.tsx', `import { useNavigation } from '@prunellejs/spa/client'\nexport default function P() { const { pathname, navigating } = useNavigation(); if (navigating) return <p>{pathname.value}</p>; return null }`)).toThrow(/navigating without \.value/)
    expect(() => compileDom('P.tsx', `import { useNavigation } from '@prunellejs/spa/client'\nexport default function P() { const { pathname } = useNavigation(); return <p>{pathname}</p> }`)).toThrow(/pathname without \.value/)
    expect(() => compileDom('P.tsx', `import { useNavigation } from '@prunellejs/spa/client'\nexport default function P() { const { search, params, to } = useNavigation(); return <p>{search.value}{params}{to.value}</p> }`)).toThrow(/params without \.value/)
    expect(() => compileSsr('P.tsx', `import * as spa from '@prunellejs/spa/client'\nexport default function P() { const nav = spa.useNavigation(); return <p>{nav.pathname}</p> }`)).toThrow(/nav\.pathname without \.value/)
    expect(() => compileSsr('P.tsx', nav('const Badge = (p: any) => <span />;\nreturn <><Badge busy={nav.navigating} /><span>{nav.pathname.value} {nav.url.value} {nav.search.value} {nav.hash.value} {nav.params.value.id} {nav.to.value ?? ""} {nav.navigating.value ? "…" : ""}</span></>'))).not.toThrow()
  })

  test('catches cross-file bare read of an exported resource()', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-res-cross-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/feed.ts'), `import { resource } from 'prunelle'\nexport const feed = resource(async () => 'hi')\n`)
      writeFileSync(join(dir, 'src/routes/index.tsx'), `import { feed } from '../feed'\nexport default function Page() { return <p>{feed}</p> }\n`)
      const graph = new ModuleGraph(dir)
      const pageFile = join(dir, 'src/routes/index.tsx')
      graph.load(pageFile)
      const plan = analyzeIslands({ graph, root: dir, pageFiles: [pageFile], specialFiles: [] })
      expect(plan.issues.some(i => i.kind === 'compiler-mistake' && i.message.includes('feed without .value'))).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Track C.2c, C.2d, C.2f: store destructuring, .value snapshots, and mutated destructured props', () => {
  const warned = (src: string): string[] => analyzeModule('Comp.tsx', src).warnings.map(w => w.message)

  test('warns on store() destructuring in component body, skipping event handlers, effects, and snapshot()', () => {
    const badLocal = `
      import { store } from 'prunelle'
      export default function Counter() {
        const state = store({ count: 0 })
        const { count } = state
        return <button onClick={() => state.count++}>{count}</button>
      }
    `
    expect(warned(badLocal)).toEqual([expect.stringMatching(/`const \{ count \} = state` in Comp\.tsx reads store properties once at mount.*snapshot\(state\)/)])

    const badModule = `
      import { store } from 'prunelle'
      const state = store({ count: 0 })
      export default function Counter() {
        const { count } = state
        return <p>{count}</p>
      }
    `
    expect(warned(badModule)).toEqual([expect.stringMatching(/reads store properties once at mount/)])

    const safeCases = `
      import { effect, onMount, snapshot, store } from 'prunelle'
      export default function Counter() {
        const state = store({ count: 0 })
        const { count: snap } = snapshot(state)
        effect(() => { const { count } = state; void count })
        onMount(() => { const { count } = state; void count })
        return <button type="button" onClick={() => { const { count } = state; void count }}>{state.count} {snap}</button>
      }
    `
    expect(warned(safeCases)).toEqual([])
  })

  test('warns on a value derived from a .value read at the top of the body and rendered in JSX (#530)', () => {
    const derived = (init: string): string => `
      import { signal } from 'prunelle'
      export default function Counter() {
        const count = signal(0)
        const shown = ${init}
        return <button type="button" onClick={() => count.value++}>{shown}</button>
      }
    `
    expect(warned(derived('count.value * 2'))).toEqual([expect.stringMatching(/`const shown = count\.value \* 2` in Comp\.tsx snapshots `count\.value` once at mount.*computed\(\(\) => \.\.\.\)/)])
    expect(warned(derived('`${count.value} clicks`'))).toEqual([expect.stringMatching(/snapshots `count\.value` once at mount/)])
    expect(warned(derived('count.value > 0 ? \'some\' : \'none\''))).toEqual([expect.stringMatching(/snapshots `count\.value` once at mount/)])
    expect(warned(derived('() => count.value * 2'))).toEqual([])
    expect(warned(derived('<b>{count.value}</b>'))).toEqual([])
  })

  test('warns on a child calling a component or JSX helper that a signal change runs again, rebuilding its DOM (#564)', () => {
    const page = (child: string): string => `
      import { signal } from 'prunelle'
      function Field(p) { return <input aria-label="Name" value={p.value} /> }
      export default function Page() {
        const name = signal('')
        const on = signal(true)
        const opt = { value: 'x' }
        const field = (v) => <input aria-label="Name" value={v} />
        const snap = () => { const v = name.value; return <input aria-label="Name" value={v} /> }
        const live = () => <input aria-label="Name" value={name.value} />
        return <div>{${child}}</div>
      }
    `
    const component = 'prunelle compiler: Field(...) in Comp.tsx runs again each time `name.value` changes, rebuilding the DOM it returns and losing the focus in it: write <Field ... />, whose props update in place.'
    expect(warned(page('Field({ value: name.value })'))).toEqual([component])
    expect(warned(page('on.value && Field({ value: name.value })'))).toEqual([component])
    expect(warned(page('on.value ? null : Field({ value: name.value })'))).toEqual([component])
    expect(warned(page('Field({ value: name.value }) ?? \'none\''))).toEqual([component])
    expect(warned(page('on.value && field(name.value)'))).toEqual(['prunelle compiler: field(...) in Comp.tsx runs again each time `name.value` changes, rebuilding the DOM it returns and losing the focus in it: read `name.value` inside the JSX field() returns.'])
    expect(warned(page('on.value && snap()'))).toEqual([expect.stringMatching(/^prunelle compiler: snap\(\.\.\.\) in Comp\.tsx runs again each time `name\.value` changes/)])
    expect(warned(page('on.value && live()'))).toEqual([])
    expect(warned(page('Field({ value: opt.value })'))).toEqual([])
    expect(warned(page('Field({ value: () => name.value })'))).toEqual([])
    expect(warned(page('String(name.value)'))).toEqual([])
    expect(warned(page('on.value && Boolean(name.value)'))).toEqual([])
    expect(warned(`export default function Page({ name }) { return <div>{Field({ value: name.value })}</div> }\nfunction Field(p) { return <input aria-label="Name" value={p.value} /> }`)).toEqual([])
  })

  test('warns on top-level .value snapshot rendered in JSX, skipping callbacks/effects/refs/shadowed names', () => {
    const badSig = `
      import { signal } from 'prunelle'
      export default function Counter() {
        const count = signal(0)
        const n = count.value
        return <button type="button" onClick={() => count.value++}>{n}</button>
      }
    `
    expect(warned(badSig)).toEqual([expect.stringMatching(/`const n = count\.value` in Comp\.tsx snapshots `count\.value` once at mount.*computed\(\(\) => \.\.\.\)/)])

    const badActionField = `
      import { useAction } from 'prunelle'
      const save = (() => {}) as any
      export default function Form() {
        const form = useAction(save)
        const busy = form.pending.value
        return <button type="button" disabled={busy}>Go</button>
      }
    `
    expect(warned(badActionField)).toEqual([expect.stringMatching(/`const busy = form\.pending\.value`.*snapshots `form\.pending\.value` once at mount/)])

    const badNavField = `
      import { useNavigation } from '@prunellejs/spa/client'
      export default function Nav() {
        const nav = useNavigation()
        const p = nav.pathname.value
        return <p>{p}</p>
      }
    `
    expect(warned(badNavField)).toEqual([expect.stringMatching(/`const p = nav\.pathname\.value`.*snapshots `nav\.pathname\.value` once at mount/)])

    const badNavDestructured = `
      import { useNavigation } from '@prunellejs/spa/client'
      export default function Nav() {
        const { pathname } = useNavigation()
        const p = pathname.value
        return <p>{p}</p>
      }
    `
    expect(warned(badNavDestructured)).toEqual([expect.stringMatching(/`const p = pathname\.value`.*snapshots `pathname\.value` once at mount/)])

    const safeNavCallback = `
      import { useNavigation } from '@prunellejs/spa/client'
      export default function Nav() {
        const nav = useNavigation()
        const initial = nav.pathname.value
        return <button type="button" onClick={() => console.log(initial)}>{nav.pathname.value}</button>
      }
    `
    expect(warned(safeNavCallback)).toEqual([])

    const safeCases = `
      import { computed, effect, signal } from 'prunelle'
      export default function Counter() {
        const count = signal(0)
        const initial = count.value
        const doubled = computed(() => count.value * 2)
        effect(() => { if (count.value !== initial) void initial })
        return (
          <div>
            <button type="button" onClick={() => console.log(initial)}>{doubled.value}</button>
            <input aria-label="x" ref={el => { el.dataset.init = String(initial) }} />
            <ul>{[1].map(initial => <li>{initial}</li>)}</ul>
          </div>
        )
      }
    `
    expect(warned(safeCases)).toEqual([])
  })

  test('warns when a browser component reassigns a destructured prop, skipping read-only props and server components', () => {
    const mutated = `
      export default function Counter({ count }: { count: number }) {
        return <button type="button" onClick={() => { count = count + 1 }}>{count}</button>
      }
    `
    expect(warned(mutated)).toEqual([expect.stringMatching(/reassigning destructured prop `count` in Comp\.tsx copies it once at mount and breaks reactivity/)])

    const okBrowser = `
      export default function Counter({ count }: { count: number }) {
        let local = count
        return <button type="button" onClick={() => { local++ }}>{count} {local}</button>
      }
    `
    expect(warned(okBrowser)).toEqual([])

    const serverOnly = `
      export default function Static({ count }: { count: number }) {
        count = count + 1
        return <p>{count}</p>
      }
    `
    expect(warned(serverOnly)).toEqual([])
  })
})

describe('Track C.2e: cross-file body props destructuring in build/islands', () => {
  test('warns on child display component imported by an island and on state-promoted component', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-cross-props-'))
    try {
      mkdirSync(join(dir, 'src/components'), { recursive: true })
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }\n`)
      writeFileSync(join(dir, 'src/state.ts'), `import { signal } from 'prunelle'\nexport const count = signal(0)\n`)
      writeFileSync(join(dir, 'src/components/Badge.tsx'), `export function Badge(props: { count: number }) {\n  const { count } = props\n  return <span>{count}</span>\n}\n`)
      writeFileSync(join(dir, 'src/components/StaticOnly.tsx'), `export function StaticOnly(props: { label: string }) {\n  const { label } = props\n  return <span>{label}</span>\n}\n`)
      writeFileSync(join(dir, 'src/components/Promoted.tsx'), `import { count } from '../state'\nexport function Promoted(props: { label: string }) {\n  const { label } = props\n  return <p>{label}: {count.value}</p>\n}\n`)
      writeFileSync(join(dir, 'src/components/Counter.tsx'), `import { signal } from 'prunelle'\nimport { Badge } from './Badge'\nexport function Counter() {\n  const n = signal(0)\n  return <button type="button" onClick={() => n.value++}><Badge count={n.value} /></button>\n}\n`)
      writeFileSync(join(dir, 'src/routes/index.tsx'), `import { Head } from 'prunelle'\nimport { Counter } from '../components/Counter'\nimport { Promoted } from '../components/Promoted'\nimport { StaticOnly } from '../components/StaticOnly'\nexport default function Home() {\n  return <main><Head><title>Home</title></Head><Counter /><Promoted label="x" /><StaticOnly label="y" /></main>\n}\n`)

      const checked = await checkProject(dir, { skipTypecheck: true })
      expect(checked.errors).toEqual([])
      const propWarnings = checked.warnings.filter(w => w.includes('reads the props once'))
      expect(propWarnings).toHaveLength(2)
      expect(propWarnings.some(w => w.includes('Badge.tsx'))).toBe(true)
      expect(propWarnings.some(w => w.includes('Promoted.tsx'))).toBe(true)
      expect(propWarnings.some(w => w.includes('StaticOnly.tsx'))).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Track C.3: safe same-dependency DOM effect coalescing', () => {
  test('coalesces leaf DOM ops sharing the same signal or prop without merging distinct dependencies', () => {
    const sameSigSrc = `
      import { signal } from 'prunelle'
      export function Meter() {
        const n = signal(0)
        return (
          <div class={n.value > 0 ? 'pos' : 'zero'} data-n={n.value} style={{ opacity: n.value > 0 ? 1 : 0.5 }}>
            <span>{n.value}</span>
          </div>
        )
      }
    `
    const sameSigCode = compileDom('Meter.tsx', sameSigSrc).code
    expect(countMatches(sameSigCode, /__effect\(/g)).toBe(1)

    // Matches bench-app/effects-bench.ts Row: `id` is read twice (data-id + aria-selected), reducing 5 effects -> 4.
    const rowSrc = `
      export function Row({ cls, id, title, label }: { cls: string, id: number, title: string, label: string }) {
        return <button class={cls} data-id={id} title={title} aria-selected={id > 1}>{String(label)}</button>
      }
    `
    const rowCode = compileDom('Row.tsx', rowSrc).code
    expect(countMatches(rowCode, /__effect\(/g)).toBe(4)

    // Loop row: all `_r0.value` leaf ops coalesce into 1 direct `__rowBind` while mixed-dep `selected.value` stays in its own `__effect`.
    const loopSrc = `
      import { signal } from 'prunelle'
      interface Item { id: number; name: string; price: number; active: boolean }
      export function List({ items }: { items: Item[] }) {
        const selected = signal(0)
        return (
          <ul>
            {items.map(item => (
              <li key={item.id} class={item.active ? 'on' : ''} data-id={item.id} data-sel={item.id === selected.value}>
                <span>{item.name}</span>
                <b>{item.price}</b>
              </li>
            ))}
          </ul>
        )
      }
    `
    const loopCode = compileDom('List.tsx', loopSrc).code
    expect(countMatches(loopCode, /__effect\(/g)).toBe(1)
    expect(countMatches(loopCode, /\._b\(/g)).toBe(1)

    // Nested signal reads (`item.label.value`) and conditional branch children inside a loop stay in `__effect`, never `._b`.
    const nestedSigLoopSrc = `
      import type { Signal } from 'prunelle'
      import { signal } from 'prunelle'
      interface Row { id: number; label: Signal<string>; note: string }
      export function Nested({ rows }: { rows: Row[] }) {
        const show = signal(true)
        return (
          <ul>
            {rows.map(row => (
              <li key={row.id} data-v={row.label.value}>
                {show.value && <em>{row.note}</em>}
              </li>
            ))}
          </ul>
        )
      }
    `
    const nestedSigCode = compileDom('Nested.tsx', nestedSigLoopSrc).code
    expect(countMatches(nestedSigCode, /\._b\(/g)).toBe(0)
    expect(countMatches(nestedSigCode, /__effect\(/g)).toBe(2)

    // Never merges different signals, arbitrary calls, or ops across a ref barrier.
    const diffSrc = `
      import { signal } from 'prunelle'
      const fmt = (x: number) => String(x)
      export function Split() {
        const a = signal(1)
        const b = signal(2)
        return <div data-a={a.value} data-b={b.value} data-c={fmt(a.value)} />
      }
    `
    expect(countMatches(compileDom('Split.tsx', diffSrc).code, /__effect\(/g)).toBe(3)

    const refBarrierSrc = `
      import { signal } from 'prunelle'
      export function RefBarrier() {
        const n = signal(1)
        return <div data-a={n.value} ref={el => { el.dataset.seen = el.getAttribute('data-a') ?? '' }} data-b={n.value + 1} />
      }
    `
    expect(countMatches(compileDom('RefBarrier.tsx', refBarrierSrc).code, /__effect\(/g)).toBe(2)

    // setProp / setSelectValues act as barriers so setAttr("min"|"type") never moves after setProp("value").
    const rangeSrc = `
      import { signal } from 'prunelle'
      export function Range() {
        const a = signal(0)
        const b = signal(5)
        return <input type="range" min={a.value} value={b.value} max={a.value} />
      }
    `
    const rangeCode = compileDom('Range.tsx', rangeSrc).code
    const minIdx = rangeCode.indexOf('__setSafeAttr(')
    const valIdx = rangeCode.indexOf('__setProp(')
    const maxIdx = rangeCode.indexOf('"max"')
    expect(minIdx).toBeGreaterThan(-1)
    expect(valIdx).toBeGreaterThan(minIdx)
    expect(maxIdx).toBeGreaterThan(valIdx)
    expect(countMatches(rangeCode, /__effect\(/g)).toBe(3)

    const typeInputSrc = `
      import { signal } from 'prunelle'
      export function TypedInput() {
        const a = signal('text')
        const b = signal('hi')
        return <input type={a.value} value={b.value} title={a.value} />
      }
    `
    const typeCode = compileDom('TypedInput.tsx', typeInputSrc).code
    expect(typeCode.indexOf('"type"')).toBeLessThan(typeCode.indexOf('__setProp('))
    expect(typeCode.indexOf('__setProp(')).toBeLessThan(typeCode.indexOf('"title"'))
    expect(countMatches(typeCode, /__effect\(/g)).toBe(3)

    // Pre-barrier attrs sharing a dependency still coalesce before setProp while post-barrier attrs stay after.
    const preBarrierSrc = `
      import { signal } from 'prunelle'
      export function PreBarrier() {
        const a = signal(0)
        const b = signal(5)
        return <input type="range" min={a.value} max={a.value} value={b.value} title={a.value} />
      }
    `
    const preCode = compileDom('PreBarrier.tsx', preBarrierSrc).code
    expect(countMatches(preCode, /__effect\(/g)).toBe(3)
    expect(preCode.indexOf('"max"')).toBeLessThan(preCode.indexOf('__setProp('))
    expect(preCode.indexOf('__setProp(')).toBeLessThan(preCode.indexOf('"title"'))
  })

  test('coalesced effects update DOM accurately and keep distinct signals fine-grained at runtime', async () => {
    GlobalRegistrator.register()
    try {
      const src = `
        export function Widget({ a, b, onCount }: { a: { value: number }, b: { value: string }, onCount: (k: string) => void }) {
          return (
            <div class={a.value > 0 ? 'pos' : 'zero'} data-n={a.value} style={{ opacity: a.value > 0 ? 1 : 0.5 }}>
              <span>{a.value}</span>
              <em>{(() => { onCount('b'); return b.value })()}</em>
            </div>
          )
        }
      `
      const { Widget } = loadDomModule(src, ['Widget'])
      const a = signal(0)
      const b = signal('init')
      let bRuns = 0
      const host = document.createElement('div')
      const dispose = domCore.mount(host, () => Widget!({ a, b, onCount: () => { bRuns++ } }) as Node)
      const div = host.firstElementChild as HTMLElement
      expect(div.className).toBe('zero')
      expect(div.getAttribute('data-n')).toBe('0')
      expect(div.style.opacity).toBe('0.5')
      expect(div.querySelector('span')!.textContent).toBe('0')
      expect(div.querySelector('em')!.textContent).toBe('init')
      expect(bRuns).toBe(1)

      a.value = 5
      expect(div.className).toBe('pos')
      expect(div.getAttribute('data-n')).toBe('5')
      expect(div.style.opacity).toBe('1')
      expect(div.querySelector('span')!.textContent).toBe('5')
      // Updating `a` must NEVER re-run `b`'s effect.
      expect(bRuns).toBe(1)

      b.value = 'next'
      expect(div.querySelector('em')!.textContent).toBe('next')
      expect(bRuns).toBe(2)
      dispose()
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})

describe('#576 compiler warns on snapshotting reactive state inside .map() JSX callbacks', () => {
  const warned = (src: string): string[] => analyzeModule('Board.tsx', src).warnings.map(w => w.message)

  test('warns on const and let snapshots of signal .value inside static and keyed reactive .map() callbacks', () => {
    const staticMap = `
      import { signal } from 'prunelle'
      const TYPES = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
      export default function Picker() {
        const selected = signal('a')
        return (
          <div>
            {TYPES.map((item) => {
              const active = selected.value === item.id
              return <button type="button" class={active ? 'on' : ''} onClick={() => { selected.value = item.id }}>{item.label}</button>
            })}
          </div>
        )
      }
    `
    expect(warned(staticMap)).toEqual([expect.stringMatching(/`const active = selected\.value === item\.id` in Board\.tsx snapshots `selected\.value`/)])

    const keyedReactiveMap = `
      import { signal } from 'prunelle'
      function cellClass(on: boolean) { return on ? 'luma' : 'plain' }
      export default function Grid() {
        const items = signal([1, 2, 3])
        const marks = signal(new Set<number>())
        return (
          <div>
            {items.value.map((n) => {
              const isLuma = marks.value.has(n)
              const cls = cellClass(isLuma)
              return <div key={n} class={cls}>{n}</div>
            })}
          </div>
        )
      }
    `
    expect(warned(keyedReactiveMap)).toEqual([expect.stringMatching(/`const cls = cellClass\(isLuma\)` in Board\.tsx snapshots `marks\.value`/)])

    const letMap = `
      import { signal } from 'prunelle'
      const TYPES = [{ id: 'a', label: 'A' }]
      export default function Picker() {
        const selected = signal('a')
        return (
          <div>
            {TYPES.map((item) => {
              let cls = 'off'
              if (selected.value === item.id) cls = 'on'
              return <button type="button" class={cls} onClick={() => { selected.value = item.id }}>{item.label}</button>
            })}
          </div>
        )
      }
    `
    expect(warned(letMap)).toEqual([expect.stringMatching(/snapshots `selected\.value`/)])
  })

  test('warns on store property and reactive prop snapshots inside .map() callbacks', () => {
    const storeMap = `
      import { store } from 'prunelle'
      const TYPES = [{ id: 'a', label: 'A' }]
      export default function Picker() {
        const state = store({ selected: 'a' })
        return (
          <div>
            {TYPES.map((item) => {
              const active = state.selected === item.id
              return <button type="button" class={active ? 'on' : ''} onClick={() => { state.selected = item.id }}>{item.label}</button>
            })}
          </div>
        )
      }
    `
    expect(warned(storeMap)).toEqual([expect.stringMatching(/snapshots `state\.selected`/)])

    const propMap = `
      const TYPES = [{ id: 'a', label: 'A' }]
      export default function Picker({ selected, onPick }: { selected: string, onPick: (id: string) => void }) {
        return (
          <div>
            {TYPES.map((item) => {
              const active = selected === item.id
              return <button type="button" class={active ? 'on' : ''} onClick={() => onPick(item.id)}>{item.label}</button>
            })}
          </div>
        )
      }
    `
    expect(warned(propMap)).toEqual([expect.stringMatching(/snapshots `selected`/)])
  })

  test('does not warn on pure row-item locals, handlers, computed/effect/onMount, or static SSR components', () => {
    const safeMap = `
      import { computed, effect, onMount, signal } from 'prunelle'
      const areaKey = (a: { id: string }) => a.id
      const TYPES = [{ id: 'a', label: 'A' }]
      export default function Picker({ selected }: { selected: string }) {
        const current = signal(selected)
        return (
          <div>
            {TYPES.map((area) => {
              const key = areaKey(area)
              const init = current.value
              const live = computed(() => current.value === area.id)
              effect(() => { void current.value })
              onMount(() => { void current.value })
              return (
                <button
                  key={key}
                  type="button"
                  class={live.value ? 'on' : ''}
                  onClick={() => console.log(init, current.value)}
                >
                  {area.label}
                </button>
              )
            })}
          </div>
        )
      }
    `
    // Note: computed/effect inside .map() have their own warning; check pure item local + handler snapshot separately.
    const pureItemAndHandler = `
      import { signal } from 'prunelle'
      const areaKey = (a: { id: string }) => a.id
      const TYPES = [{ id: 'a', label: 'A' }]
      export default function Picker() {
        const current = signal('a')
        return (
          <div>
            {TYPES.map((area) => {
              const key = areaKey(area)
              const init = current.value
              return (
                <button
                  key={key}
                  type="button"
                  class={current.value === area.id ? 'on' : ''}
                  onClick={() => console.log(init, current.value)}
                >
                  {area.label}
                </button>
              )
            })}
          </div>
        )
      }
    `
    expect(warned(pureItemAndHandler)).toEqual([])
    expect(warned(safeMap).filter(w => w.includes('snapshots'))).toEqual([])

    const staticSsrMap = `
      const TYPES = [{ id: 'a', label: 'A' }]
      export default function StaticPicker({ selected }: { selected: string }) {
        return (
          <ul>
            {TYPES.map((item) => {
              const active = selected === item.id
              return <li class={active ? 'on' : ''}>{item.label}</li>
            })}
          </ul>
        )
      }
    `
    expect(warned(staticSsrMap)).toEqual([])
  })
})

describe('#586 lexical-scope stale reads in component bodies (let, if, switch, destructuring, chains, stores, props)', () => {
  const warned = (src: string): string[] => analyzeModule('Panel.tsx', src).warnings.map(w => w.message)

  test('warns on top-level if/early-return and switch branching on .value, store property, or browser prop', () => {
    const ifEarly = `
      import { signal } from 'prunelle'
      export default function Panel() {
        const open = signal(false)
        if (!open.value) return null
        return <button type="button" onClick={() => { open.value = false }}>Close</button>
      }
    `
    expect(warned(ifEarly)).toEqual([expect.stringMatching(/`if \(!open\.value\)` in Panel\.tsx evaluates `open\.value` once at mount/)])

    const switchVal = `
      import { signal } from 'prunelle'
      export default function Tabs() {
        const tab = signal('a')
        switch (tab.value) {
          case 'a': return <p>A</p>
          default: return <p>B</p>
        }
      }
    `
    expect(warned(switchVal)).toEqual([expect.stringMatching(/`switch \(tab\.value\)` in Panel\.tsx evaluates `tab\.value` once at mount/)])

    const propEarlyBrowser = `
      export default function Panel({ open, onClose }: { open: boolean, onClose: () => void }) {
        if (!open) return null
        return <button type="button" onClick={onClose}>Close</button>
      }
    `
    expect(warned(propEarlyBrowser)).toEqual([expect.stringMatching(/`if \(!open\)` in Panel\.tsx evaluates `open` once at mount/)])

    const staticSsrEarly = `
      export default function StaticPanel({ open }: { open: boolean }) {
        if (!open) return null
        return <p>Static</p>
      }
    `
    expect(warned(staticSsrEarly)).toEqual([])

    const typeofGuard = `
      import { signal } from 'prunelle'
      export default function Guarded() {
        const n = signal(0)
        if (typeof window === 'undefined') return <p>SSR</p>
        return <button type="button" onClick={() => n.value++}>{n.value}</button>
      }
    `
    expect(warned(typeofGuard)).toEqual([])
  })

  test('warns on let snapshots, conditional let assignment, chained const/let, destructuring .value, and store property snapshots', () => {
    const letDirect = `
      import { signal } from 'prunelle'
      export default function Counter() {
        const count = signal(0)
        let doubled = count.value * 2
        return <button type="button" onClick={() => count.value++}>{doubled}</button>
      }
    `
    expect(warned(letDirect)).toEqual([expect.stringMatching(/`let doubled = count\.value \* 2` in Panel\.tsx snapshots `count\.value` once at mount/)])

    const letIfAssign = `
      import { signal } from 'prunelle'
      export default function Drawer() {
        const open = signal(false)
        let panel = null
        if (open.value) panel = <p>Open</p>
        return <div><button type="button" onClick={() => { open.value = !open.value }}>Toggle</button>{panel}</div>
      }
    `
    expect(warned(letIfAssign)).toEqual([expect.stringMatching(/snapshots `open\.value` once at mount/)])

    const chained = `
      import { signal } from 'prunelle'
      export default function List() {
        const items = signal<string[]>([])
        const raw = items.value
        const empty = raw.length === 0
        return <>{empty && <p>Empty</p>}</>
      }
    `
    expect(warned(chained)).toEqual([expect.stringMatching(/`const empty = raw\.length === 0` in Panel\.tsx snapshots `items\.value` once at mount/)])

    const destructureArrObj = `
      import { signal } from 'prunelle'
      export default function Profile() {
        const pair = signal([1, 2])
        const user = signal({ name: 'Ada' })
        const [a, b] = pair.value
        const { name } = user.value
        return <p>{a} {b} {name}</p>
      }
    `
    const msgs = warned(destructureArrObj)
    expect(msgs).toHaveLength(2)
    expect(msgs[0]).toMatch(/`const \[a, b\] = pair\.value` in Panel\.tsx snapshots `pair\.value` once at mount/)
    expect(msgs[1]).toMatch(/`const \{ name \} = user\.value` in Panel\.tsx snapshots `user\.value` once at mount/)

    const storePropSnap = `
      import { store } from 'prunelle'
      export default function Counter() {
        const state = store({ count: 0, user: { name: 'Ada' } })
        const c = state.count
        const { name } = state.user
        return <button type="button" onClick={() => state.count++}>{c} {name}</button>
      }
    `
    const storeMsgs = warned(storePropSnap)
    expect(storeMsgs).toHaveLength(2)
    expect(storeMsgs[0]).toMatch(/`const c = state\.count` in Panel\.tsx snapshots `state\.count` once at mount/)
    expect(storeMsgs[1]).toMatch(/`const \{ name \} = state\.user` in Panel\.tsx snapshots `state\.user` once at mount/)
  })

  test('warns on derived reactive prop snapshots in browser components without false positives on static SSR or setup defaults', () => {
    const derivedPropsObj = `
      export default function Counter(props: { count: number }) {
        const doubled = props.count * 2
        return <button type="button" onClick={() => {}}>{doubled}</button>
      }
    `
    expect(warned(derivedPropsObj)).toEqual([expect.stringMatching(/`const doubled = props\.count \* 2` in Panel\.tsx snapshots `props\.count` once at mount/)])

    const derivedDestructuredProp = `
      export default function Counter({ count }: { count: number }) {
        const doubled = count * 2
        return <button type="button" onClick={() => {}}>{doubled}</button>
      }
    `
    expect(warned(derivedDestructuredProp)).toEqual([expect.stringMatching(/`const doubled = count \* 2` in Panel\.tsx snapshots `count` once at mount/)])

    const staticSsrDerived = `
      export default function StaticCounter({ count }: { count: number }) {
        const doubled = count * 2
        return <p>{doubled}</p>
      }
    `
    expect(warned(staticSsrDerived)).toEqual([])

    const safeSetup = `
      import { signal, useId } from 'prunelle'
      export default function Widget(props: { id?: string, initial: number }) {
        const id = props.id ?? useId('w')
        const count = signal(props.initial)
        return <button id={id} type="button" onClick={() => count.value++}>{count.value}</button>
      }
    `
    expect(warned(safeSetup)).toEqual([])
  })

  test('checks rebuilding calls inside expression-body arrow components', () => {
    const exprArrow = `
      import { signal } from 'prunelle'
      const count = signal(0)
      function Other(v: number) { return <span>{v}</span> }
      export const B = () => <div>{Other(count.value)}</div>
    `
    expect(warned(exprArrow)).toEqual([expect.stringMatching(/Other\(\.\.\.\) in Panel\.tsx runs again each time `count\.value` changes/)])
  })
})

describe('reactive callback mistakes and index keys in reactive .map()', () => {
  const warned = (src: string): string[] => analyzeModule('App.tsx', src).warnings.map(w => w.message)

  test('warns on creating signal/computed/effect inside computed() or JSX .map() callbacks and mutating .value inside computed()', () => {
    const insideComputed = `
      import { computed, effect, signal } from 'prunelle'
      export function store() {
        const a = signal(1)
        const b = signal(0)
        const c = computed(() => {
          const inner = signal(a.value)
          effect(() => { void inner.value })
          b.value = a.value * 2
          return inner.value
        })
        return c
      }
    `
    const msgs = warned(insideComputed)
    expect(msgs.some(m => m.includes('signal() inside computed()'))).toBe(true)
    expect(msgs.some(m => m.includes('effect() inside computed()'))).toBe(true)
    expect(msgs.some(m => m.includes('mutating `b.value` inside computed()'))).toBe(true)

    const insideMap = `
      import { signal } from 'prunelle'
      export default function List() {
        const items = signal([{ id: 1, name: 'A' }])
        return (
          <ul>
            {items.value.map((item) => {
              const open = signal(false)
              return <li key={item.id}><button type="button" onClick={() => { open.value = !open.value }}>{item.name}</button></li>
            })}
          </ul>
        )
      }
    `
    expect(warned(insideMap)).toEqual([expect.stringMatching(/signal\(\) inside \.map\(\) in App\.tsx/)])

    // Local plain object accumulator inside computed() and non-JSX .map(x => signal(x)) must NOT warn.
    const safeLocalAcc = `
      import { computed, signal } from 'prunelle'
      export function ok() {
        const list = signal([1, 2])
        const sigs = [1, 2].map(n => signal(n))
        const sum = computed(() => {
          const acc = { value: 0 }
          for (const n of list.value) acc.value += n
          return acc.value
        })
        return { sigs, sum }
      }
    `
    expect(warned(safeLocalAcc)).toEqual([])
  })

  test('warns on reactive .map((item, idx) => <li key={idx}>) and stays quiet on static lists or stable keys', () => {
    const reactiveIdx = `
      import { signal } from 'prunelle'
      export default function List() {
        const items = signal([{ id: 'a', name: 'A' }])
        return <ul>{items.value.map((item, idx) => <li key={idx}>{item.name}</li>)}</ul>
      }
    `
    expect(warned(reactiveIdx)).toEqual([expect.stringMatching(/key=\{idx\} in App\.tsx keys a reactive list on the array index `idx`.*stable item ID/)])

    const staticListIdx = `
      const ITEMS = ['a', 'b']
      export default function List() {
        return <ul>{ITEMS.map((item, idx) => <li key={idx}>{item}</li>)}</ul>
      }
    `
    expect(warned(staticListIdx)).toEqual([])

    const stableKeyWithIdx = `
      import { signal } from 'prunelle'
      export default function List() {
        const items = signal([{ id: 'a', name: 'A' }])
        return <ul>{items.value.map((item, idx) => <li key={\`\${item.id}-\${idx}\`}>{item.name}</li>)}</ul>
      }
    `
    expect(warned(stableKeyWithIdx)).toEqual([])
  })
})
