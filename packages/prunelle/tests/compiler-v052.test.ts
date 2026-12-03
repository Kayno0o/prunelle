// Regression tests for Forgejo issue #61 (v0.5.2 compiler, client-prune, SSR Suspense, and DOM runtime fixes).

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { describe, expect, test } from 'bun:test'
import { clientNeeds, pruneForClient } from '../src/build/client-prune'
import { analyzeModule, parseTsx } from '../src/compiler/analyze'
import { compileDom, compileSsr } from '../src/compiler/index'
import * as domAttrs from '../src/dom/attrs'
import * as domClaim from '../src/dom/claim'
import * as domExtras from '../src/dom/extras'
import * as domIndex from '../src/dom/index'
import * as domLoop from '../src/dom/loop'
import { createContext, signal, useContext, useId } from '../src/index'
import { STREAM_TAIL_MARK, streamDocument } from '../src/server/stream'
import { Catch, createRenderContext, runWithRenderContext, Suspense } from '../src/ssr/context'
import * as ssrRt from '../src/ssr/index'

const domRt = { ...domIndex, ...domAttrs, ...domClaim, ...domExtras, loop: domLoop.loop }

async function withDom<T>(fn: () => T | Promise<T>): Promise<T> {
  GlobalRegistrator.register()
  try {
    return await fn()
  }
  finally {
    await GlobalRegistrator.unregister()
  }
}

// The helpers a compiled module imports under a name other than `__<helper>` (when the app's own source took that one).
function renamedHelpers(compiled: string, rt: Record<string, unknown>): [string[], unknown[]] {
  const pairs = [...compiled.matchAll(/\b(\w+) as (__\w+)/g)].filter(m => m[2] !== `__${m[1]}`)
  return [pairs.map(m => m[2]!), pairs.map(m => rt[m[1]!])]
}

function evalDom(src: string, exportName: string, bindings: Record<string, unknown> = {}): (...args: unknown[]) => Node | null {
  const compiled = compileDom('Test.tsx', src).code
  const stripped = compiled
    .replace(/^\s*import\s+[^\n]+\n/gm, '')
    .replace(/^\s*export\s+(default\s+)?/gm, '')
  const [renamedNames, renamedVals] = renamedHelpers(compiled, domRt)
  const rtNames = [...Object.keys(domRt).map(k => `__${k}`), ...renamedNames]
  const rtVals = [...Object.values(domRt), ...renamedVals]
  const extraNames = Object.keys(bindings)
  const extraVals = Object.values(bindings)
  const fn = new Function(...rtNames, 'signal', 'useId', ...extraNames, `${stripped}\nreturn ${exportName};`)
  return fn(...rtVals, signal, useId, ...extraVals) as (...args: unknown[]) => Node | null
}

function evalSsr(src: string, exportName: string, options?: Parameters<typeof compileSsr>[2], bindings: Record<string, unknown> = {}): (...args: unknown[]) => unknown {
  const compiled = compileSsr('Test.tsx', src, options).code
  const stripped = compiled
    .replace(/^\s*import\s+[^\n]+\n/gm, '')
    .replace(/^\s*export\s+(default\s+)?/gm, '')
  const [renamedNames, renamedVals] = renamedHelpers(compiled, ssrRt)
  const rtNames = [...Object.keys(ssrRt).map(k => `__${k}`), ...renamedNames]
  const rtVals = [...Object.values(ssrRt), ...renamedVals]
  const extraNames = Object.keys(bindings)
  const extraVals = Object.values(bindings)
  const fn = new Function(...rtNames, 'Suspense', 'Catch', 'createContext', 'useContext', 'signal', ...extraNames, `${stripped}\nreturn ${exportName};`)
  return fn(...rtVals, Suspense, Catch, createContext, useContext, signal, ...extraVals) as (...args: unknown[]) => unknown
}

describe('#61 compiler & runtime fixes for v0.5.2', () => {
  test('1. isDefinitelyPrimitive treats unknown MemberExpressions as node-capable (insert) while keeping known primitives as setText', async () => {
    const src = `
      export function View(props) {
        return (
          <div>
            <span id="icon">{props.icons.arrow}</span>
            <section id="slot">{props.slots.header}</section>
            <ul id="tabs">{props.tabs.map(t => <li key={t.id}>{t.content}</li>)}</ul>
          </div>
        )
      }
    `
    const domCode = compileDom('View.tsx', src).code
    expect(domCode).toContain('__insert(')
    expect(domCode).not.toContain('__setText(')

    await withDom(() => {
      const View = evalDom(src, 'View')
      const host = document.createElement('div')
      const arrow = document.createElement('b')
      arrow.textContent = '->'
      const header = document.createElement('h2')
      header.textContent = 'Top'
      const tab1 = document.createElement('em')
      tab1.textContent = 'Tab 1'
      const dispose = domIndex.mount(host, () => View({
        icons: { arrow },
        slots: { header },
        tabs: [{ id: 1, content: tab1 }],
      }))
      expect(host.querySelector('#icon b')?.textContent).toBe('->')
      expect(host.querySelector('#slot h2')?.textContent).toBe('Top')
      expect(host.querySelector('#tabs li em')?.textContent).toBe('Tab 1')
      expect(host.textContent).not.toContain('[object')
      dispose()
    })

    // Known primitives still use setText (never insert)
    const primSrc = `
      import { signal } from 'prunelle'
      export function Prim({ items, title }: { items: { label: string }[], title: string }) {
        const count = signal(0)
        return (
          <div>
            <span>{items.length}</span>
            <span>{count.value}</span>
            <span>{title}</span>
            <ul>{items.map(item => <li>{item.label}</li>)}</ul>
          </div>
        )
      }
    `
    const primCode = compileDom('Prim.tsx', primSrc).code
    expect(primCode).toContain('__setText(')
    expect(primCode).not.toContain('__insert(')
  })

  test('2. lowercase namespace component tags (<ui.Icon />) record their root binding so clientNeeds/pruneForClient keep namespace imports', () => {
    const code = [
      'import * as ui from \'./ui\'',
      'import { secret } from \'./server\'',
      'import { signal } from \'prunelle\'',
      'function Widget() { const n = signal(0); return <button onClick={() => n.value++}><ui.Icon />{n.value}</button> }',
      'export default function Page() { return <main>{secret()}<Widget /></main> }',
    ].join('\n')
    const analysis = analyzeModule('Page.tsx', code)
    const widgetBinding = analysis.bindings.find(b => b.name === 'Widget')!
    expect(widgetBinding.refs.has('ui')).toBe(true)

    const keep = clientNeeds(analysis, ['Widget'])
    expect(keep.has('ui')).toBe(true)
    expect(keep.has('secret')).toBe(false)

    const pruned = pruneForClient(code, analysis.program, keep)
    expect(pruned).toContain('import * as ui from \'./ui\'')
    expect(pruned).not.toContain('./server')
  })

  test('3. pruneForClient drops unused imports with attributes and top-level statements referencing pruned bindings', () => {
    const code = [
      'import secrets from \'./secrets.json\' with { type: \'json\' }',
      'import keptJson from \'./kept.json\' with { type: \'json\' }',
      'import { db } from \'./db\'',
      'const serverFlag = true',
      'initServer(db)',
      'if (serverFlag) console.log(secrets)',
      'sideEffect()',
      'export function Widget() { return keptJson }',
    ].join('\n')
    const pruned = pruneForClient(code, parseTsx('m.tsx', code), new Set(['keptJson', 'Widget']))
    expect(pruned).not.toContain('secrets.json')
    expect(pruned).not.toContain('./db')
    expect(pruned).not.toContain('initServer')
    expect(pruned).not.toContain('serverFlag')
    expect(pruned).toContain('import keptJson from \'./kept.json\' with { type: \'json\' }')
    expect(pruned).toContain('sideEffect()')
    expect(pruned).toContain('export function Widget()')
  })

  test('4a. single .map() child of a component compiles to keyed __loop and preserves row DOM identity across mount and SSR hydration', async () => {
    const src = `
      function List({ children }) {
        return <ul>{children}</ul>
      }
      export function App({ items }) {
        return <List>{items.value.map(x => <li key={x.id}>{x.name}</li>)}</List>
      }
    `
    const domCode = compileDom('List.tsx', src).code
    expect(domCode).toContain('__loop(')
    expect(domCode).not.toContain('.map(')

    await withDom(() => {
      const AppDom = evalDom(src, 'App')
      const AppSsr = evalSsr(src, 'App', { isIsland: true })

      // Client mount: DOM identity preserved on reorder
      const items1 = signal([{ id: 1, name: 'A' }, { id: 2, name: 'B' }])
      const host1 = document.createElement('div')
      const d1 = domIndex.mount(host1, () => AppDom({ items: items1 }))
      const liA = host1.querySelectorAll('li')[0]!
      const liB = host1.querySelectorAll('li')[1]!
      expect([liA.textContent, liB.textContent]).toEqual(['A', 'B'])

      items1.value = [{ id: 2, name: 'B2' }, { id: 1, name: 'A2' }]
      const after = host1.querySelectorAll('li')
      expect(after[0]).toBe(liB)
      expect(after[1]).toBe(liA)
      expect([after[0]!.textContent, after[1]!.textContent]).toEqual(['B2', 'A2'])
      d1()

      // SSR + hydration: claims existing SSR <li> nodes in place and reconciles by key
      const items2 = signal([{ id: 1, name: 'One' }, { id: 2, name: 'Two' }])
      const host2 = document.createElement('div')
      host2.innerHTML = (AppSsr({ items: items2 }) as { __html: string }).__html
      const ssrLi1 = host2.querySelectorAll('li')[0]!
      const ssrLi2 = host2.querySelectorAll('li')[1]!

      const d2 = domIndex.hydrate(host2, () => AppDom({ items: items2 }))
      expect(host2.querySelectorAll('li').length).toBe(2)
      expect(host2.querySelectorAll('li')[0]).toBe(ssrLi1)
      expect(host2.querySelectorAll('li')[1]).toBe(ssrLi2)

      items2.value = [{ id: 2, name: 'Two*' }, { id: 1, name: 'One*' }]
      expect(host2.querySelectorAll('li')[0]).toBe(ssrLi2)
      expect(host2.querySelectorAll('li')[1]).toBe(ssrLi1)
      expect(ssrLi2.textContent).toBe('Two*')
      expect(ssrLi1.textContent).toBe('One*')
      d2()
    })
  })

  test('4b. .map() callback param defaults rewrite prop identifiers and compile JSX on both DOM and SSR', async () => {
    const domSrc = `
      const ITEMS = [undefined, { name: 'Real' }]
      export function StaticList({ fallback }) {
        return <ul>{ITEMS.map(({ name = fallback, icon = <b>{fallback}</b> } = {}) => <li>{icon}:{name}</li>)}</ul>
      }
    `
    const domCode = compileDom('StaticList.tsx', domSrc).code
    expect(domCode).not.toContain('<b>{')
    expect(domCode).toContain('__p.fallback')

    await withDom(() => {
      const StaticList = evalDom(domSrc, 'StaticList')
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => StaticList({ fallback: 'Def' }))
      const lis = [...host.querySelectorAll('li')]
      expect(lis.map(li => li.querySelector('b')?.textContent)).toEqual(['Def', 'Def'])
      expect(lis.map(li => li.textContent)).toEqual(['Def:Def', 'Def:Real'])
      dispose()
    })

    const ssrSrc = `
      export function SsrList({ items }) {
        return <ul>{items.map(({ name = 'Anon', icon = <i>*</i> } = {}) => <li>{icon}{name}</li>)}</ul>
      }
    `
    const ssrCode = compileSsr('SsrList.tsx', ssrSrc).code
    expect(ssrCode).toContain('__raw("<i>*</i>")')
    const SsrList = evalSsr(ssrSrc, 'SsrList')
    const html = (SsrList({ items: [undefined, { name: 'Ada' }] }) as { __html: string }).__html
    expect(html).toBe('<ul><li><i>*</i>Anon</li><li><i>*</i>Ada</li></ul>')
  })

  test('5. lazy JSX deferral does not double-instantiate JSX vars passed as component props, read twice, or used in test positions', async () => {
    const src = `
      let mounts = 0
      function Counter() {
        mounts++
        return <span class="cnt">{mounts}</span>
      }
      function ReadTwice({ header }) {
        return <div class="twice">{header ? header : null}</div>
      }
      export function PropCase() {
        mounts = 0
        const c = <Counter />
        return <ReadTwice header={c} />
      }
      export function MultiUseCase() {
        mounts = 0
        const c = <Counter />
        return <div>{c}{c}</div>
      }
      export function TestPosCase() {
        mounts = 0
        const c = <Counter />
        return <div>{c ? <b>yes</b> : <b>no</b>}</div>
      }
      export function LogicalLeftCase() {
        mounts = 0
        const c = <Counter />
        return <div>{c && <b>ok</b>}</div>
      }
      export function getMounts() { return mounts }
    `
    const domCode = compileDom('Lazy.tsx', src).code
    // None of those 4 unsafe cases should rewrite `const c = <Counter />` into `const c = () => ...`
    expect(domCode).not.toContain('const c = () =>')

    await withDom(() => {
      const compiled = compileDom('Lazy.tsx', src).code
        .replace(/^\s*import\s+[^\n]+\n/gm, '')
        .replace(/^\s*export\s+/gm, '')
      const fn = new Function(...Object.keys(domRt).map(k => `__${k}`), `${compiled}\nreturn { PropCase, TestPosCase, LogicalLeftCase, getMounts };`)
      const mod = fn(...Object.values(domRt)) as {
        PropCase: () => Node
        TestPosCase: () => Node
        LogicalLeftCase: () => Node
        getMounts: () => number
      }

      const h1 = document.createElement('div')
      const d1 = domIndex.mount(h1, () => mod.PropCase())
      expect(mod.getMounts()).toBe(1)
      expect(h1.querySelector('.cnt')?.textContent).toBe('1')
      d1()

      const h2 = document.createElement('div')
      const d2 = domIndex.mount(h2, () => mod.TestPosCase())
      expect(mod.getMounts()).toBe(1)
      expect(h2.querySelector('b')?.textContent).toBe('yes')
      d2()

      const h3 = document.createElement('div')
      const d3 = domIndex.mount(h3, () => mod.LogicalLeftCase())
      expect(mod.getMounts()).toBe(1)
      expect(h3.querySelector('b')?.textContent).toBe('ok')
      d3()
    })
  })

  test('6. reactive destructured prop defaults stay live while non-reactive defaults remain one-shot via __propDefault', async () => {
    const src = `
      const ext = signal(10)
      export function Badge({
        count,
        label = \`Count: \${count}\`,
        fromSig = \`Ext: \${ext.value}\`,
        items = [],
        id = useId('b'),
      }) {
        return <div id={id} data-same={String(items === items)}><span class="lbl">{label}</span><em class="ext">{fromSig}</em></div>
      }
      export function setExt(v) { ext.value = v }
    `
    const domCode = compileDom('Badge.tsx', src).code
    // Non-reactive defaults still use __propDefault
    expect(domCode).toContain('__propDefault(() => ([]), __p.items === undefined)')
    expect(domCode).toContain('__propDefault(() => (useId(\'b\')), __p.id === undefined)')
    // Reactive defaults do NOT freeze via __propDefault
    expect(domCode).not.toContain('__propDefault(() => (`Count:')
    expect(domCode).not.toContain('__propDefault(() => (`Ext:')

    await withDom(() => {
      const compiled = compileDom('Badge.tsx', src).code
        .replace(/^\s*import\s+[^\n]+\n/gm, '')
        .replace(/^\s*export\s+/gm, '')
      const fn = new Function(...Object.keys(domRt).map(k => `__${k}`), 'signal', 'useId', `${compiled}\nreturn { Badge, setExt };`)
      const { Badge, setExt } = fn(...Object.values(domRt), signal, useId) as {
        Badge: (p: Record<string, unknown>) => Node
        setExt: (v: number) => void
      }

      const countSig = signal(1)
      const labelSig = signal<string | undefined>(undefined)
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => Badge({
        get count() { return countSig.value },
        get label() { return labelSig.value },
      }))

      expect(host.querySelector('.lbl')?.textContent).toBe('Count: 1')
      expect(host.querySelector('.ext')?.textContent).toBe('Ext: 10')
      expect(host.querySelector('div')?.getAttribute('data-same')).toBe('true')

      countSig.value = 5
      setExt(42)
      expect(host.querySelector('.lbl')?.textContent).toBe('Count: 5')
      expect(host.querySelector('.ext')?.textContent).toBe('Ext: 42')

      labelSig.value = 'Custom'
      expect(host.querySelector('.lbl')?.textContent).toBe('Custom')

      labelSig.value = undefined
      countSig.value = 9
      expect(host.querySelector('.lbl')?.textContent).toBe('Count: 9')
      dispose()
    })
  })

  test('7. inline ref + {...spread} runs once without re-firing on prop updates, and innerHTML + {...spread} obeys right-to-left order', async () => {
    const src = `
      export function RefAfter({ rest, onRef }) {
        return <div {...rest} ref={el => onRef(el)} />
      }
      export function RefBefore({ rest, onRef }) {
        return <div ref={el => onRef(el)} {...rest} />
      }
      export function InnerOrder({ rest, a, b }) {
        return <div innerHTML={a.value} {...rest} innerHTML={b.value} />
      }
    `
    await withDom(() => {
      const compiled = compileDom('SpreadRef.tsx', src).code
        .replace(/^\s*import\s+[^\n]+\n/gm, '')
        .replace(/^\s*export\s+/gm, '')
      const fn = new Function(...Object.keys(domRt).map(k => `__${k}`), `${compiled}\nreturn { RefAfter, RefBefore, InnerOrder };`)
      const { RefAfter, RefBefore, InnerOrder } = fn(...Object.values(domRt)) as {
        RefAfter: (p: Record<string, unknown>) => Node
        RefBefore: (p: Record<string, unknown>) => Node
        InnerOrder: (p: Record<string, unknown>) => Node
      }

      // 1. <div {...rest} ref={el => ...} /> runs once even as rest updates, and overrides rest.ref
      let afterCalls = 0
      let spreadRefCalls = 0
      const rest1 = signal<Record<string, unknown>>({ id: 'one', ref: () => { spreadRefCalls++ } })
      const h1 = document.createElement('div')
      const d1 = domIndex.mount(h1, () => RefAfter({
        get rest() { return rest1.value },
        onRef: () => { afterCalls++ },
      }))
      expect(afterCalls).toBe(1)
      expect(spreadRefCalls).toBe(0)
      rest1.value = { id: 'two', ref: () => { spreadRefCalls++ } }
      rest1.value = { id: 'three' }
      expect(afterCalls).toBe(1)
      expect(spreadRefCalls).toBe(0)
      expect(h1.firstElementChild?.id).toBe('three')
      d1()

      // 2. <div ref={el => ...} {...rest} /> runs once when rest has no ref, never re-fires on updates, and yields to rest.ref
      let beforeCalls = 0
      let overrideCalls = 0
      const rest2 = signal<Record<string, unknown>>({ id: 'a' })
      const h2 = document.createElement('div')
      const d2 = domIndex.mount(h2, () => RefBefore({
        get rest() { return rest2.value },
        onRef: () => { beforeCalls++ },
      }))
      expect(beforeCalls).toBe(1)
      rest2.value = { id: 'b' }
      rest2.value = { id: 'c' }
      expect(beforeCalls).toBe(1)
      rest2.value = { id: 'd', ref: () => { overrideCalls++ } }
      expect(beforeCalls).toBe(1)
      expect(overrideCalls).toBe(1)
      d2()

      // 3. <div innerHTML={a.value} {...rest} innerHTML={b.value} /> keeps right-most innerHTML and blocks spread.innerHTML
      const a = signal('<b>first</b>')
      const b = signal('<i>second</i>')
      const rest3 = signal<Record<string, unknown>>({ class: 'box', innerHTML: '<img src=x onerror=1>' })
      const h3 = document.createElement('div')
      const d3 = domIndex.mount(h3, () => InnerOrder({
        get rest() { return rest3.value },
        a,
        b,
      }))
      expect(h3.firstElementChild?.innerHTML).toBe('<i>second</i>')
      expect(h3.firstElementChild?.className).toBe('box')
      a.value = '<b>stale-update</b>'
      expect(h3.firstElementChild?.innerHTML).toBe('<i>second</i>')
      b.value = '<u>updated</u>'
      expect(h3.firstElementChild?.innerHTML).toBe('<u>updated</u>')
      d3()
    })
  })

  test('8. emitSuspense routes single component children through emitComponent (Provider lazy children, nested Catch/Suspense, islands)', async () => {
    const src = `
      import { Catch, createContext, Suspense, useContext } from 'prunelle'
      const Theme = createContext('light')

      async function AsyncThemed() {
        await Promise.resolve()
        return <p class="themed">{useContext(Theme)}</p>
      }

      async function AsyncBoom() {
        await Promise.resolve()
        throw new Error('async-err')
      }

      export function Page({ Island }) {
        return (
          <main>
            <Suspense fallback={<p>wait-theme</p>}>
              <Theme.Provider value="dark">
                <AsyncThemed />
              </Theme.Provider>
            </Suspense>
            <Suspense fallback={<p>wait-catch</p>}>
              <Catch fallback={(e) => <p class="caught">{e.message}</p>}>
                <AsyncBoom />
              </Catch>
            </Suspense>
            <Suspense fallback={<p>wait-island</p>}>
              <Island n={7} />
            </Suspense>
          </main>
        )
      }
    `
    const islands = new Map([['Island', { id: 'island', chunk: '/_pru/island.js' }]])
    const ssrCode = compileSsr('SuspensePage.tsx', src, { islands }).code
    expect(ssrCode).toContain('get children()')
    expect(ssrCode).toMatch(/__ssrIsland(?:Static)?\(/)

    const Page = evalSsr(src, 'Page', { islands })
    const Island = ({ n }: { n: number }) => ssrRt.raw(`<b>${n}</b>`)

    const rctx = createRenderContext(undefined, new Set(), undefined, () => {})
    const body = runWithRenderContext(rctx, () => ssrRt.ssrChild(Page({ Island }) as Parameters<typeof ssrRt.ssrChild>[0]))
    expect(body).toContain('<pru-island c="/_pru/island.js"')
    expect(body).toContain('<b>7</b>')

    const streamed = await new Response(streamDocument(`${body}${STREAM_TAIL_MARK}`, rctx, 2000, () => {})).text()
    expect(streamed).toContain('<p class="themed">dark</p>')
    expect(streamed).toContain('<p class="caught">async-err</p>')
  })

  test('9. dynamic xlink:href uses XLink namespace for set/remove and <math> resets SVG namespace depth', async () => {
    await withDom(() => {
      const useEl = document.createElementNS('http://www.w3.org/2000/svg', 'use')
      const XLINK = 'http://www.w3.org/1999/xlink'

      domAttrs.setAttr(useEl, 'xlink:href', '#icon-check')
      expect(useEl.getAttributeNS(XLINK, 'href')).toBe('#icon-check')

      domAttrs.setAttr(useEl, 'xlink:href', null)
      expect(useEl.getAttributeNS(XLINK, 'href')).toBeNull()

      domAttrs.setAttr(useEl, 'xlink:href', '#icon-2')
      expect(useEl.getAttributeNS(XLINK, 'href')).toBe('#icon-2')

      domAttrs.setAttr(useEl, 'xlink:href', false)
      expect(useEl.getAttributeNS(XLINK, 'href')).toBeNull()

      domAttrs.setAttr(useEl, 'xlink:href', '#icon-3')
      domAttrs.setAttr(useEl, 'xlink:href', 'javascript:alert(1)')
      expect(useEl.getAttributeNS(XLINK, 'href')).toBeNull()

      // Spread also sets and clears xlink:href cleanly
      const props = signal<Record<string, unknown>>({ 'xlink:href': '#s1' })
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => {
        domExtras.spread(useEl, () => props.value)
        return useEl
      })
      expect(useEl.getAttributeNS(XLINK, 'href')).toBe('#s1')
      props.value = {}
      expect(useEl.getAttributeNS(XLINK, 'href')).toBeNull()
      dispose()
    })

    const mathInSvg = compileDom('Math.tsx', `
      export function Formula({ show }: { show: boolean }) {
        return (
          <svg>
            <math>
              {show && <mrow><mi>x</mi></mrow>}
            </math>
          </svg>
        )
      }
    `).code
    expect(mathInSvg).toContain('__template("<mrow><mi>x</mi></mrow>");')
  })
})

describe('#416 iterator .map in JSX and generated names that avoid the app\'s own', () => {
  const iterSrc = `export function L({ set }) { return <ul>{set.values().map(v => <li>{v}</li>)}</ul> }`

  test('SSR renders the rows of an iterator\'s .map instead of nothing', () => {
    const L = evalSsr(iterSrc, 'L')
    expect((L({ set: new Set(['a', 'b']) }) as { __html: string }).__html).toBe('<ul><li>a</li><li>b</li></ul>')
    expect((L({ set: new Set() }) as { __html: string }).__html).toBe('<ul></ul>')
  })

  test('the DOM loop renders the rows of an iterator\'s .map', async () => {
    await withDom(() => {
      const L = evalDom(iterSrc, 'L')
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => L({ set: new Set(['a', 'b']) }))
      expect([...host.querySelectorAll('li')].map(li => li.textContent)).toEqual(['a', 'b'])
      dispose()
    })
  })

  test('a component\'s own __p, __esc and __raw do not clash with the generated ones', async () => {
    const src = `
      export function App({ label }) {
        const __p = 'pp'
        const __esc = 2
        const __raw = 3
        return <p>{__p}{__esc}{__raw}{label}</p>
      }
    `
    expect((evalSsr(src, 'App')({ label: 'x' }) as { __html: string }).__html).toBe('<p>pp23x</p>')
    await withDom(() => {
      const App = evalDom(src, 'App')
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => App({ label: 'x' }))
      expect(host.textContent).toBe('pp23x')
      dispose()
    })
  })
})
