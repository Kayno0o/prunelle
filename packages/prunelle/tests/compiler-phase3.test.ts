// Red-first unit, SSR, and DOM tests for Phase 3 (#574, #575, #577, #362, XSS scoping, and hunted compiler bugs).

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { describe, expect, test } from 'bun:test'
import { unwrapStaticKeyOps } from '../src/compiler/emit'
import { compileDom } from '../src/compiler/index'
import * as domIndex from '../src/dom/index'
import { store } from '../src/index'
import { Fragment } from '../src/jsx-runtime'
import { evalDom, evalSsr } from './helpers/eval-compiler'

async function withDom<T>(fn: (host: HTMLDivElement) => T | Promise<T>): Promise<T> {
  GlobalRegistrator.register()
  const host = document.createElement('div')
  document.body.appendChild(host)
  try {
    return await fn(host)
  }
  finally {
    host.remove()
    await GlobalRegistrator.unregister()
  }
}

describe('Phase 3: #577 keyed .map() in conditionals, parens, and optional chains', () => {
  test('items.value?.map(...) and (items.value.map(...)) compile to keyed __loop', async () => {
    const src = `
      import { signal } from 'prunelle'
      export function OptList(props: { initial: { id: number, name: string }[] | null }) {
        const items = signal<{ id: number, name: string }[] | null>(props.initial)
        return (
          <div>
            <ul id="opt">{items.value?.map(x => <li key={x.id}>{x.name}</li>)}</ul>
            <ul id="par">{(items.value ?? []).map(x => <li key={x.id}>{x.name}</li>)}</ul>
            <button id="set" onClick={() => { items.value = [{ id: 1, name: 'A' }, { id: 2, name: 'B' }] }}>set</button>
            <button id="upd" onClick={() => { items.value = [{ id: 1, name: 'A1' }, { id: 2, name: 'B' }, { id: 3, name: 'C' }] }}>upd</button>
            <button id="clr" onClick={() => { items.value = null }}>clr</button>
          </div>
        )
      }
    `
    const domCode = compileDom('OptList.tsx', src).code
    expect(domCode.match(/__loop\(/g)?.length ?? 0).toBeGreaterThanOrEqual(2)

    const ssrHtml = evalSsr(src, 'OptList', { compile: { emitMarkers: true } })({ initial: [{ id: 1, name: 'A' }] }).__html
    await withDom((host) => {
      const OptList = evalDom(src, 'OptList')
      host.innerHTML = ssrHtml
      const firstBefore = host.querySelector('#opt li')
      const dispose = domIndex.hydrate(host, () => OptList({ initial: [{ id: 1, name: 'A' }] }))
      expect(host.querySelector('#opt li')).toBe(firstBefore)
      ;(host.querySelector('#upd') as HTMLButtonElement).click()
      expect(host.querySelector('#opt li')).toBe(firstBefore)
      expect(Array.from(host.querySelectorAll('#opt li')).map(n => n.textContent)).toEqual(['A1', 'B', 'C'])
      ;(host.querySelector('#clr') as HTMLButtonElement).click()
      expect(host.querySelectorAll('#opt li').length).toBe(0)
      ;(host.querySelector('#set') as HTMLButtonElement).click()
      expect(Array.from(host.querySelectorAll('#opt li')).map(n => n.textContent)).toEqual(['A', 'B'])
      dispose()
    })
  })

  test('ternary, &&, and ||/?? with .map() compile to keyed __loop and preserve DOM nodes', async () => {
    const src = `
      import { signal } from 'prunelle'
      export function CondLists(props: { initial: { id: number, name: string }[] }) {
        const items = signal(props.initial)
        const open = signal(true)
        const fallback = signal<string | null>(null)
        return (
          <div>
            <section id="tern">
              {items.value.length === 0
                ? <p class="empty">Empty</p>
                : items.value.map(x => <span key={x.id}>{x.name}</span>)}
            </section>
            <section id="and">
              {open.value && items.value.map(x => <em key={x.id}>{x.name}</em>)}
            </section>
            <section id="or">
              {fallback.value || items.value.map(x => <b key={x.id}>{x.name}</b>)}
            </section>
            <button id="add" onClick={() => { items.value = [...items.value, { id: 3, name: 'C' }] }}>add</button>
            <button id="empty" onClick={() => { items.value = [] }}>empty</button>
            <button id="restore" onClick={() => { items.value = [{ id: 1, name: 'A' }] }}>restore</button>
            <button id="toggle" onClick={() => { open.value = !open.value }}>toggle</button>
            <button id="fb" onClick={() => { fallback.value = fallback.value ? null : 'FB' }}>fb</button>
          </div>
        )
      }
    `
    const domCode = compileDom('CondLists.tsx', src).code
    expect(domCode.match(/__loop\(/g)?.length ?? 0).toBe(3)

    const initial = [{ id: 1, name: 'A' }, { id: 2, name: 'B' }]
    const ssrHtml = evalSsr(src, 'CondLists', { compile: { emitMarkers: true } })({ initial }).__html
    await withDom((host) => {
      const CondLists = evalDom(src, 'CondLists')
      host.innerHTML = ssrHtml
      const ternFirst = host.querySelector('#tern span')
      const andFirst = host.querySelector('#and em')
      const orFirst = host.querySelector('#or b')
      const dispose = domIndex.hydrate(host, () => CondLists({ initial }))

      expect(host.querySelector('#tern span')).toBe(ternFirst)
      expect(host.querySelector('#and em')).toBe(andFirst)
      expect(host.querySelector('#or b')).toBe(orFirst)

      ;(host.querySelector('#add') as HTMLButtonElement).click()
      expect(host.querySelector('#tern span')).toBe(ternFirst)
      expect(host.querySelector('#and em')).toBe(andFirst)
      expect(host.querySelector('#or b')).toBe(orFirst)
      expect(Array.from(host.querySelectorAll('#tern span')).map(n => n.textContent)).toEqual(['A', 'B', 'C'])

      ;(host.querySelector('#empty') as HTMLButtonElement).click()
      expect(host.querySelectorAll('#tern span').length).toBe(0)
      expect(host.querySelector('#tern .empty')?.textContent).toBe('Empty')

      ;(host.querySelector('#restore') as HTMLButtonElement).click()
      expect(host.querySelector('#tern .empty')).toBeNull()
      expect(Array.from(host.querySelectorAll('#tern span')).map(n => n.textContent)).toEqual(['A'])

      ;(host.querySelector('#toggle') as HTMLButtonElement).click()
      expect(host.querySelectorAll('#and em').length).toBe(0)
      ;(host.querySelector('#toggle') as HTMLButtonElement).click()
      expect(Array.from(host.querySelectorAll('#and em')).map(n => n.textContent)).toEqual(['A'])

      ;(host.querySelector('#fb') as HTMLButtonElement).click()
      expect(host.querySelectorAll('#or b').length).toBe(0)
      expect(host.querySelector('#or')?.textContent).toBe('FB')
      ;(host.querySelector('#fb') as HTMLButtonElement).click()
      expect(Array.from(host.querySelectorAll('#or b')).map(n => n.textContent)).toEqual(['A'])
      dispose()
    })
  })
})

describe('Phase 3: #574 sibling component conditional/fragment children SSR/DOM marker parity', () => {
  test('Card with conditional fragment and loop children hydrates cleanly without corruption', async () => {
    const src = `
      import { signal } from 'prunelle'
      function Card(props: { children?: unknown }) {
        return <article class="card">{props.children}</article>
      }
      export function CardDemo() {
        const cond = signal(true)
        const items = signal(['a', 'b'])
        return (
          <div>
            <div id="c1">
              <Card>{cond.value ? <>{items.value.map(x => <span key={x}>{x}</span>)}</> : null}</Card>
            </div>
            <div id="c2">
              <Card>{cond.value ? <><b>1</b><b>2</b></> : null}</Card>
            </div>
            <button id="add" onClick={() => { items.value = [...items.value, 'c'] }}>add</button>
            <button id="tog" onClick={() => { cond.value = !cond.value }}>tog</button>
          </div>
        )
      }
    `
    const ssrHtml = evalSsr(src, 'CardDemo', { compile: { emitMarkers: true } })({}).__html
    await withDom((host) => {
      const CardDemo = evalDom(src, 'CardDemo')
      host.innerHTML = ssrHtml
      const spanBefore = host.querySelector('#c1 span')
      const b1Before = host.querySelector('#c2 b')
      const warnings: string[] = []
      const origWarn = console.warn
      console.warn = (...a: unknown[]) => warnings.push(a.join(' '))
      let dispose: (() => void) | undefined
      try {
        dispose = domIndex.hydrate(host, () => CardDemo({}))
      }
      finally {
        console.warn = origWarn
      }
      expect(warnings).toEqual([])
      expect(host.querySelector('#c1 span')).toBe(spanBefore)
      expect(host.querySelector('#c2 b')).toBe(b1Before)
      ;(host.querySelector('#add') as HTMLButtonElement).click()
      expect(host.querySelector('#c1 span')).toBe(spanBefore)
      expect(Array.from(host.querySelectorAll('#c1 span')).map(n => n.textContent)).toEqual(['a', 'b', 'c'])
      ;(host.querySelector('#tog') as HTMLButtonElement).click()
      expect(host.querySelectorAll('#c1 span').length).toBe(0)
      expect(host.querySelectorAll('#c2 b').length).toBe(0)
      ;(host.querySelector('#tog') as HTMLButtonElement).click()
      expect(Array.from(host.querySelectorAll('#c1 span')).map(n => n.textContent)).toEqual(['a', 'b', 'c'])
      expect(Array.from(host.querySelectorAll('#c2 b')).map(n => n.textContent)).toEqual(['1', '2'])
      dispose?.()
    })
  })
})

describe('Phase 3: #575 props.children SSR/DOM truthiness parity & single evaluation', () => {
  test('SSR omits wrapper for falsy/empty conditional children, keeps wrapper for non-empty children', () => {
    const src = `
      function PageHead(props: { children?: unknown }) {
        return <header>{props.children && <div class="wrap">{props.children}</div>}</header>
      }
      export function Cases(props: { show: boolean }) {
        return (
          <div>
            <section id="falsy"><PageHead>{false}</PageHead></section>
            <section id="absent"><PageHead /></section>
            <section id="cond"><PageHead>{props.show && <button>Go</button>}</PageHead></section>
            <section id="present"><PageHead><button>Go</button></PageHead></section>
          </div>
        )
      }
    `
    const htmlOff = evalSsr(src, 'Cases', { compile: { emitMarkers: true } })({ show: false }).__html
    expect(htmlOff).toContain('<section id="falsy"><header></header></section>')
    expect(htmlOff).toContain('<section id="absent"><header></header></section>')
    expect(htmlOff).toContain('<section id="cond"><header></header></section>')
    expect(htmlOff).toContain('<section id="present"><header><div class="wrap"><button>Go</button></div></header></section>')

    const htmlOn = evalSsr(src, 'Cases', { compile: { emitMarkers: true } })({ show: true }).__html
    expect(htmlOn).toContain('<section id="cond"><header><div class="wrap"><button>Go</button></div></header></section>')
  })

  test('DOM child component inside conditional wrapper runs ONCE and hydrates in place', async () => {
    const src = `
      let runs = 0
      export function getRuns() { return runs }
      export function resetRuns() { runs = 0 }
      function Child() {
        runs++
        return <button id="go">Go</button>
      }
      function PageHead(props: { children?: unknown }) {
        return <header>{props.children !== undefined && props.children !== null && props.children !== false && <div class="wrap">{props.children}</div>}</header>
      }
      export function App() {
        return <PageHead><Child /></PageHead>
      }
    `
    const ssrHtml = evalSsr(src, 'App', { compile: { emitMarkers: true } })({}).__html
    await withDom(() => {
      const mod = evalDom<{ App: (p: object) => Node, getRuns: () => number, resetRuns: () => void }>(src, '() => ({ App, getRuns, resetRuns })')()
      mod.resetRuns()
      const host = document.createElement('div')
      host.innerHTML = ssrHtml
      const btnBefore = host.querySelector('#go')
      const dispose = domIndex.hydrate(host, () => mod.App({}))
      expect(host.querySelectorAll('.wrap').length).toBe(1)
      expect(host.querySelector('#go')).toBe(btnBefore)
      expect(mod.getRuns()).toBe(1)
      dispose()
    })
  })
})

describe('Phase 3: CRITICAL XSS & scoped ExprContext / SsrExprKind', () => {
  test('signal(0) in function A never skips SSR HTML escaping for signal("<script>") in function B', () => {
    const src = `
      import { signal } from 'prunelle'
      export function A() {
        const val = signal(0)
        return <span>{val.value}</span>
      }
      export function B() {
        const val = signal('<script>alert(1)</script>')
        return <div>{val.value}</div>
      }
    `
    const ssrB = evalSsr(src, 'B')({}).__html
    expect(ssrB).toBe('<div>&lt;script&gt;alert(1)&lt;/script&gt;</div>')
  })

  test('number var and safe-string fn in function A never leak into function B', () => {
    const src = `
      export function B() {
        const x: string = '<img onerror=alert(1)>'
        function fmt(s: string) { return s }
        return <div>{x}|{fmt('<svg onload=1>')}</div>
      }
      export function A() {
        const x: number = 42
        function fmt(n: number) { return \`item-\${n}\` }
        return <span>{x}{fmt(1)}</span>
      }
    `
    const ssrB = evalSsr(src, 'B')({}).__html
    expect(ssrB).toBe('<div>&lt;img onerror=alert(1)&gt;|&lt;svg onload=1&gt;</div>')
  })

  test('obj.size is not unconditionally treated as primitive (renders JSX-valued .size prop)', async () => {
    const src = `
      export function View(props: { obj: { size: unknown } }) {
        return <div id="sz">{props.obj.size}</div>
      }
    `
    const domCode = compileDom('View.tsx', src).code
    expect(domCode).toContain('__insert(')
    expect(domCode).not.toContain('__setText(')

    await withDom(() => {
      const View = evalDom(src, 'View')
      const host = document.createElement('div')
      const badge = document.createElement('b')
      badge.textContent = 'XL'
      const dispose = domIndex.mount(host, () => View({ obj: { size: badge } }))
      expect(host.querySelector('#sz b')?.textContent).toBe('XL')
      dispose()
    })
  })
})

describe('Phase 3: 10 hunted compiler bugs', () => {
  test('1. RCDATA <title> and <textarea> emit no comment markers and update cleanly', async () => {
    const src = `
      import { signal } from 'prunelle'
      export function RcData() {
        const name = signal('Alice')
        return (
          <div>
            <title>{name.value} - Site</title>
            <textarea id="ta">Hello {name.value}</textarea>
            <button id="upd" onClick={() => { name.value = 'Bob' }}>upd</button>
          </div>
        )
      }
    `
    const ssrHtml = evalSsr(src, 'RcData', { compile: { emitMarkers: true } })({}).__html
    expect(ssrHtml).not.toContain('<!---->')
    expect(ssrHtml).toContain('<title>Alice - Site</title>')
    expect(ssrHtml).toContain('<textarea id="ta">Hello Alice</textarea>')

    const domCode = compileDom('RcData.tsx', src).code
    expect(domCode).not.toContain('<!---->')

    await withDom((host) => {
      const RcData = evalDom(src, 'RcData')
      const dispose = domIndex.mount(host, () => RcData({}))
      expect(host.querySelector('title')?.textContent).toBe('Alice - Site')
      expect((host.querySelector('#ta') as HTMLTextAreaElement).value).toBe('Hello Alice')
      ;(host.querySelector('#upd') as HTMLButtonElement).click()
      expect(host.querySelector('title')?.textContent).toBe('Bob - Site')
      expect((host.querySelector('#ta') as HTMLTextAreaElement).value).toBe('Hello Bob')
      dispose()
    })
  })

  test('2. <textarea value="abc">fallback</textarea> aligns SSR and DOM', async () => {
    const src = `
      export function Ta() {
        return <textarea id="ta" value="abc">fallback</textarea>
      }
    `
    const ssrHtml = evalSsr(src, 'Ta')({}).__html
    expect(ssrHtml).toBe('<textarea id="ta">abc</textarea>')

    await withDom(() => {
      const Ta = evalDom(src, 'Ta')
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => Ta({}))
      expect((host.querySelector('#ta') as HTMLTextAreaElement).value).toBe('abc')
      dispose()
    })
  })

  test('3. <svg><a class={sig.value}> uses setClass instead of setHtmlClass', () => {
    const src = `
      import { signal } from 'prunelle'
      export function SvgLink() {
        const cls = signal('active')
        return <svg><a class={cls.value} href="/x"><circle r="5" /></a></svg>
      }
    `
    const domCode = compileDom('SvgLink.tsx', src).code
    expect(domCode).toContain('__setClass(')
    expect(domCode).not.toContain('__setHtmlClass(')
  })

  test('4. MathML inside <math> passes namespace 2 to template()', () => {
    const src = `
      import { signal } from 'prunelle'
      export function Formula() {
        const show = signal(true)
        return <math>{show.value && <mfrac><mi>a</mi><mi>b</mi></mfrac>}</math>
      }
    `
    const domCode = compileDom('Formula.tsx', src).code
    expect(domCode).toContain(', 2)')
  })

  test('5. Spread + explicit class/className or for/htmlFor works on DOM and SSR without throwing or duplicating', async () => {
    const src = `
      export function SpreadAlias(props: { rest: Record<string, unknown>, labelRest: Record<string, unknown> }) {
        return (
          <div>
            <div id="a" {...props.rest} class="explicit" />
            <div id="b" class="before" {...props.rest} />
            <label id="l" {...props.labelRest} for="target">Lab</label>
          </div>
        )
      }
    `
    const p = { rest: { className: 'from-rest', 'data-x': '1' }, labelRest: { htmlFor: 'old' } }
    const ssrHtml = evalSsr(src, 'SpreadAlias')(p).__html
    expect(ssrHtml).toContain('id="a"')
    expect(ssrHtml).not.toContain('class="from-rest" class="explicit"')
    expect(ssrHtml).toContain('class="explicit"')
    expect(ssrHtml).not.toContain('for="old" for="target"')
    expect(ssrHtml).toContain('for="target"')

    await withDom(() => {
      const SpreadAlias = evalDom(src, 'SpreadAlias')
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => SpreadAlias(p))
      expect(host.querySelector('#a')?.getAttribute('class')).toBe('explicit')
      expect(host.querySelector('#b')?.getAttribute('class')).toBe('from-rest')
      expect(host.querySelector('#l')?.getAttribute('for')).toBe('target')
      dispose()
    })
  })

  test('6. store property read in destructured prop default stays reactive', async () => {
    const src = `
      import { store } from 'prunelle'
      export const theme = store({ label: 'Light' })
      export function Badge({ label = theme.label }: { label?: string }) {
        return <span id="b">{label}</span>
      }
    `
    await withDom(() => {
      const mod = evalDom<{ Badge: (p: object) => Node, theme: { label: string } }>(src, '() => ({ Badge, theme })', { bindings: { store } })()
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => mod.Badge({}))
      expect(host.querySelector('#b')?.textContent).toBe('Light')
      mod.theme.label = 'Dark'
      expect(host.querySelector('#b')?.textContent).toBe('Dark')
      dispose()
    })
  })

  test('7. mutated destructured prop referenced in later param default does not throw ReferenceError', async () => {
    const src = `
      export function Comp({ a }: { a: number }, b = a + 1) {
        a = a + 10
        return <div id="out">{a}:{b}</div>
      }
    `
    await withDom(() => {
      const Comp = evalDom(src, 'Comp')
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => Comp({ a: 5 }))
      expect(host.querySelector('#out')?.textContent).toBe('15:6')
      dispose()
    })
  })

  test('8. nested component defers local const badge = <span/> lazily for SSR hydration order', async () => {
    const src = `
      export function Outer() {
        function Inner({ label }: { label: string }) {
          const badge = <span class="badge">{label}</span>
          return <div class="box">{badge}</div>
        }
        return <Inner label="ok" />
      }
    `
    const domCode = compileDom('Outer.tsx', src).code
    expect(domCode).toContain('const badge = () =>')

    const ssrHtml = evalSsr(src, 'Outer', { compile: { emitMarkers: true } })({}).__html
    await withDom(() => {
      const Outer = evalDom(src, 'Outer')
      const host = document.createElement('div')
      host.innerHTML = ssrHtml
      const boxBefore = host.querySelector('.box')
      const badgeBefore = host.querySelector('.badge')
      const dispose = domIndex.hydrate(host, () => Outer({}))
      expect(host.querySelector('.box')).toBe(boxBefore)
      expect(host.querySelector('.badge')).toBe(badgeBefore)
      dispose()
    })
  })

  test('9. unwrapStaticKeyOps handles coalesced effect with object literal style={{ ... }}', () => {
    const input = '__effect(() => { __setText(_txt0, _k0); __setStyle(_e1, { color: _r0.value.color }); });'
    const out = unwrapStaticKeyOps(input, n => `__${n}`, n => `__${n}`)
    expect(out).toBe('__setText(_txt0, _k0); __effect(() => __setStyle(_e1, { color: _r0.value.color }));')
    // Must parse as valid JS without SyntaxError
    expect(() => new Function('__effect', '__setText', '__setStyle', '_txt0', '_k0', '_e1', '_r0', out)).not.toThrow()
  })

  test('10. <Fragment key={x.id}>{x.name}</Fragment> stays reactive and does not duplicate text on hydration', async () => {
    const src = `
      import { signal } from 'prunelle'
      import { Fragment } from 'prunelle/jsx-runtime'
      export function FragList() {
        const items = signal([{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }])
        return (
          <div>
            <p id="out">{items.value.map(x => <Fragment key={x.id}>{x.name}</Fragment>)}</p>
            <button id="upd" onClick={() => { items.value = [{ id: 1, name: 'A!' }, { id: 2, name: 'B!' }] }}>upd</button>
          </div>
        )
      }
    `
    const ssrHtml = evalSsr(src, 'FragList', { compile: { emitMarkers: true }, bindings: { Fragment } })({}).__html
    await withDom((host) => {
      const FragList = evalDom(src, 'FragList', { bindings: { Fragment } })
      host.innerHTML = ssrHtml
      const dispose = domIndex.hydrate(host, () => FragList({}))
      expect(host.querySelector('#out')?.textContent).toBe('AlphaBeta')
      ;(host.querySelector('#upd') as HTMLButtonElement).click()
      expect(host.querySelector('#out')?.textContent).toBe('A!B!')
      dispose()
    })
  })

  test('11. isEmptySignalSyncSafe invalidates on arr.value[i] = ... and fn(arr.value)', () => {
    const srcIdx = `
      import { signal } from 'prunelle'
      export function MutIdx() {
        const arr = signal<string[]>([])
        arr.value[0] = 'x'
        return <ul>{arr.value.map(x => <li key={x}>{x}</li>)}</ul>
      }
    `
    const srcCall = `
      import { signal } from 'prunelle'
      function fill(a: string[]) { a.push('x') }
      export function MutCall() {
        const arr = signal<string[]>([])
        fill(arr.value)
        return <ul>{arr.value.map(x => <li key={x}>{x}</li>)}</ul>
      }
    `
    expect(compileDom('MutIdx.tsx', srcIdx).code).not.toContain('__loopClient(')
    expect(compileDom('MutCall.tsx', srcCall).code).not.toContain('__loopClient(')
  })

  test('12. hoisted loop event handler with undefined key passes undefined, not Event', async () => {
    const src = `
      import { signal } from 'prunelle'
      export function UndefKey(props: { onPick: (k: unknown) => void }) {
        const items = signal<{ id: string | undefined, label: string }[]>([{ id: undefined, label: 'None' }, { id: 'k1', label: 'One' }])
        return (
          <ul>
            {items.value.map(item => (
              <li key={item.id}>
                <button onClick={() => props.onPick(item.id)}>{item.label}</button>
              </li>
            ))}
          </ul>
        )
      }
    `
    await withDom(() => {
      const picked: unknown[] = []
      const UndefKey = evalDom(src, 'UndefKey')
      const host = document.createElement('div')
      document.body.appendChild(host)
      const dispose = domIndex.mount(host, () => UndefKey({ onPick: (k: unknown) => picked.push(k) }))
      const btns = host.querySelectorAll('button')
      ;(btns[0] as HTMLButtonElement).click()
      ;(btns[1] as HTMLButtonElement).click()
      expect(picked).toEqual([undefined, 'k1'])
      dispose()
      host.remove()
    })
  })

  test('13. nested static .map() inside keyed reactive .map() does not hoist outer handler referencing inner param', async () => {
    const src = `
      import { signal } from 'prunelle'
      const SLOTS = [0, 1] as const
      export function Bracket(props: { onPick: (m: string, slot: number) => void }) {
        const matches = signal(['m1', 'm2'])
        return (
          <div>
            {matches.value.map(match => (
              <div key={match}>
                {SLOTS.map(slot => (
                  <button type="button" onClick={() => props.onPick(match, slot)}>{match}:{slot}</button>
                ))}
              </div>
            ))}
          </div>
        )
      }
    `
    await withDom(() => {
      const picked: Array<[string, number]> = []
      const Bracket = evalDom(src, 'Bracket')
      const host = document.createElement('div')
      document.body.appendChild(host)
      const dispose = domIndex.mount(host, () => Bracket({ onPick: (m: string, slot: number) => picked.push([m, slot]) }))
      const btns = host.querySelectorAll('button')
      expect(btns).toHaveLength(4)
      ;(btns[0] as HTMLButtonElement).click()
      ;(btns[3] as HTMLButtonElement).click()
      expect(picked).toEqual([['m1', 0], ['m2', 1]])
      dispose()
      host.remove()
    })
  })
})

describe('Phase 3: #362 compiler wins (endMarker, isStaticPropExpr, static DOM prop folding)', () => {
  test('show() and loop() with range markers pass endVar as endMarker', () => {
    const src = `
      import { signal } from 'prunelle'
      export function Ranges() {
        const open = signal(true)
        const items = signal(['a', 'b'])
        return (
          <div>
            {open.value && <p>Shown</p>}
            {items.value.map(x => <span key={x}>{x}</span>)}
            <footer>End</footer>
          </div>
        )
      }
    `
    const domCode = compileDom('Ranges.tsx', src).code
    // show(parent, start, when, renderTrue, undefined, end)
    expect(domCode).toMatch(/__show\(_e\d+, _e\d+, \(\) => open\.value, \(\) => _t\d+\(\), undefined, _e\d+\)/)
    // loop(parent, start, each, keyFn, renderRow, 0, end)
    expect(domCode).toMatch(/__loop\(_e\d+, _e\d+, \(\) => items\.value, .+, 0, _e\d+\)/)
  })

  test('isStaticPropExpr avoids getters/effects for pure binary, logical, conditional, typeof, and Math.* over static bindings', () => {
    const src = `
      const base = 10
      const flag = true
      export function StaticOps() {
        return (
          <div
            data-sum={base + 5}
            data-log={flag && 'yes'}
            data-cond={flag ? 'a' : 'b'}
            data-type={typeof base}
            data-math={Math.max(base, 20)}
          />
        )
      }
    `
    const domCode = compileDom('StaticOps.tsx', src).code
    expect(domCode).not.toContain('__effect(')
  })

  test('static literal DOM props fold into template HTML without __setProp', () => {
    const src = `
      export function StaticInputs() {
        return (
          <div>
            <input type="text" value={'abc'} />
            <input type="checkbox" checked={true} />
            <input type="checkbox" checked={false} />
          </div>
        )
      }
    `
    const domCode = compileDom('StaticInputs.tsx', src).code
    expect(domCode).not.toContain('__setProp(')
    expect(domCode).toContain('value=\\"abc\\"')
    expect(domCode).toContain(' checked>')
  })
})
