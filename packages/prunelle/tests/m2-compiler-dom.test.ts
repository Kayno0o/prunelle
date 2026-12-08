// Regression tests for Milestone 2 (v0.7.1 -> v0.7.2) compiler, reactivity, and DOM issues (#153, #154, #155, #156, #157).

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analyzeModule, compileDom, compileSsr } from '../src/compiler/index'
import * as domExtras from '../src/dom/extras'
import { insert, show } from '../src/dom/extras'
import * as domClaim from '../src/dom/claim'
import * as domIndex from '../src/dom/index'
const domCore = { ...domIndex, ...domClaim }
import { hydrate, template } from '../src/dom/index'
import { defineIslandElement } from '../src/dom/island'
import * as domLoop from '../src/dom/loop'
import { computed, effect, root, signal } from '../src/reactivity/index'
import { store } from '../src/reactivity/store'
import { writeIslandChunk } from './built-island'

describe('#153 nested arrays in DOM insert and show', () => {
  beforeEach(() => {
    GlobalRegistrator.register()
  })
  afterEach(async () => {
    await GlobalRegistrator.unregister()
  })

  function li(text: string): HTMLLIElement {
    const el = document.createElement('li')
    el.textContent = text
    return el
  }

  it('flattens two-level and three-level nested arrays in insert()', () => {
    const ul = document.createElement('ul')
    const dispose = root((stop) => {
      insert(ul, () => [[li('a'), li('b')], [li('c')]])
      return stop
    })
    expect(ul.innerHTML).toBe('<li>a</li><li>b</li><li>c</li>')
    dispose()

    const ul3 = document.createElement('ul')
    const dispose3 = root((stop) => {
      insert(ul3, () => [[[li('x')], li('y')], [[[[li('z')]]]]])
      return stop
    })
    expect(ul3.innerHTML).toBe('<li>x</li><li>y</li><li>z</li>')
    dispose3()
  })

  it('handles nested arrays mixed with strings, numbers, null, booleans, and fragments', () => {
    const div = document.createElement('div')
    const dispose = root((stop) => {
      const frag = document.createDocumentFragment()
      const span = document.createElement('span')
      span.textContent = 'frag'
      frag.appendChild(span)
      insert(div, () => ['head-', [null, false, true, '', 0, [li('item'), frag]], '-tail'])
      return stop
    })
    expect(div.innerHTML).toBe('head-0<li>item</li><span>frag</span>-tail')
    dispose()
  })

  it('handles reactive updates that change array nesting depth and shape', () => {
    const ul = document.createElement('ul')
    const mode = signal(0)
    const dispose = root((stop) => {
      insert(ul, () => {
        if (mode.value === 0)
          return [[li('a'), li('b')], [li('c')]]
        if (mode.value === 1)
          return [li('d'), [[li('e'), [li('f')]]]]
        if (mode.value === 2)
          return null
        return [[['plain']]]
      })
      return stop
    })
    expect(ul.innerHTML).toBe('<li>a</li><li>b</li><li>c</li>')
    mode.value = 1
    expect(ul.innerHTML).toBe('<li>d</li><li>e</li><li>f</li>')
    mode.value = 2
    expect(ul.innerHTML).toBe('')
    mode.value = 3
    expect(ul.innerHTML).toBe('plain')
    dispose()
  })

  it('flattens nested arrays inside show() and cleans up on toggle', () => {
    const ul = document.createElement('ul')
    const visible = signal(true)
    const dispose = root((stop) => {
      show(ul, null, () => visible.value, () => [li('a'), [li('b'), [li('c')]]])
      return stop
    })
    expect(ul.innerHTML).toBe('<li>a</li><li>b</li><li>c</li>')
    visible.value = false
    expect(ul.innerHTML).toBe('')
    visible.value = true
    expect(ul.innerHTML).toBe('<li>a</li><li>b</li><li>c</li>')
    dispose()
  })

  it('hydrates SSR markup produced from nested arrays without losing or duplicating elements', () => {
    const host = document.createElement('div')
    host.innerHTML = '<ul><!--k[--><li>a</li><li>b</li><li>c</li><!--k]--></ul>'
    const ul = host.firstElementChild as HTMLUListElement
    const startMarker = ul.firstChild
    const existing = Array.from(ul.querySelectorAll('li'))

    const dispose = hydrate(host, () => {
      insert(ul, () => [[existing[0], existing[1]], [existing[2]]], startMarker)
      return host.firstChild
    })
    expect(ul.innerHTML).toBe('<!--k[--><li>a</li><li>b</li><li>c</li><!--k]-->')
    expect(Array.from(ul.querySelectorAll('li'))).toEqual(existing)
    dispose()
  })
})

describe('#154 island moved out and back in while chunk loads', () => {
  const dirs: string[] = []
  const g = globalThis as Record<string, unknown>

  function makeDeferredChunk(key: string): { chunk: string, release: () => void, hydrated: () => number } {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-154-'))
    dirs.push(dir)
    const chunk = join(dir, `${key}.mjs`)
    let resolveGate!: () => void
    const gate = new Promise<void>((r) => { resolveGate = r })
    let count = 0
    g[key] = {
      gate,
      template,
      onHydrate: () => { count++ },
    }
    writeIslandChunk(chunk, `
      await globalThis[${JSON.stringify(key)}].gate
      export default function Box() {
        const ctx = globalThis[${JSON.stringify(key)}]
        ctx.onHydrate()
        return ctx.template('<button type="button">ok</button>')()
      }
    `)
    return { chunk, release: resolveGate, hydrated: () => count }
  }

  async function flush(ms = 15): Promise<void> {
    await new Promise(r => setTimeout(r, ms))
  }

  async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!check() && Date.now() < deadline)
      await Bun.sleep(5)
  }

  beforeEach(() => {
    GlobalRegistrator.register()
    defineIslandElement()
  })

  afterEach(async () => {
    for (const key of Object.keys(g)) {
      if (key.startsWith('__pru154_'))
        delete g[key]
    }
    await GlobalRegistrator.unregister()
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true })
  })

  it('re-arms interaction strategy when removed and re-appended while first load is in flight', async () => {
    const { chunk, release, hydrated } = makeDeferredChunk('__pru154_inter')
    const el = document.createElement('pru-island')
    el.setAttribute('c', chunk)
    el.setAttribute('h', 'interaction')
    el.innerHTML = '<button type="button">ok</button>'
    document.body.appendChild(el)

    // First click starts chunk load 1.
    el.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    // Remove, let disconnectedCallback microtask bump token, then re-append (installs token 3 strategy).
    el.remove()
    await Promise.resolve()
    document.body.appendChild(el)

    // Load 1 resolves with stale token — must not clear token 3's listeners.
    release()
    await flush()
    expect(hydrated()).toBe(0)

    // Second click triggers token 3 and hydrates.
    el.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    await waitUntil(() => hydrated() === 1)
    expect(hydrated()).toBe(1)
  })

  it('re-arms visible strategy when removed and re-appended while first load is in flight', async () => {
    const callbacks: ((entries: { isIntersecting: boolean }[]) => void)[] = []
    let activeCount = 0
    class FakeIO {
      cb: (entries: { isIntersecting: boolean }[]) => void
      active = false
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        this.cb = cb
        callbacks.push(cb)
      }
      observe(): void {
        if (!this.active) {
          this.active = true
          activeCount++
        }
      }
      disconnect(): void {
        if (this.active) {
          this.active = false
          activeCount--
        }
      }
    }
    const origIO = g.IntersectionObserver
    g.IntersectionObserver = FakeIO
    try {
      const { chunk, release, hydrated } = makeDeferredChunk('__pru154_vis')
      const el = document.createElement('pru-island')
      el.setAttribute('c', chunk)
      el.setAttribute('h', 'visible')
      el.innerHTML = '<button type="button">ok</button>'
      document.body.appendChild(el)

      // First intersection starts load 1.
      callbacks[0]!([{ isIntersecting: true }])
      el.remove()
      await Promise.resolve()
      document.body.appendChild(el)
      expect(callbacks.length).toBe(2)
      expect(activeCount).toBe(1)

      // Stale load 1 resolves — must NOT disconnect the second observer.
      release()
      await flush()
      expect(hydrated()).toBe(0)
      expect(activeCount).toBe(1)

      // Second observer fires -> hydrates.
      callbacks[1]!([{ isIntersecting: true }])
      await waitUntil(() => hydrated() === 1)
      expect(hydrated()).toBe(1)
    }
    finally {
      g.IntersectionObserver = origIO
    }
  })

  it('re-arms media strategy when removed and re-appended while first load is in flight', async () => {
    const listeners = new Set<() => void>()
    let matches = false
    const origMatchMedia = g.matchMedia
    g.matchMedia = () => ({
      get matches() { return matches },
      addEventListener: (_: string, fn: () => void) => { listeners.add(fn) },
      removeEventListener: (_: string, fn: () => void) => { listeners.delete(fn) },
    })
    try {
      const { chunk, release, hydrated } = makeDeferredChunk('__pru154_media')
      const el = document.createElement('pru-island')
      el.setAttribute('c', chunk)
      el.setAttribute('h', 'media(min-width: 600px)')
      el.innerHTML = '<button type="button">ok</button>'
      document.body.appendChild(el)

      // Trigger media match -> starts load 1.
      matches = true
      for (const fn of [...listeners]) fn()
      // Reset matches before re-inserting so new connection attaches a fresh listener.
      matches = false
      el.remove()
      await Promise.resolve()
      document.body.appendChild(el)
      expect(listeners.size).toBe(1)

      // Stale load 1 resolves — must NOT remove the new matchMedia listener.
      release()
      await flush()
      expect(hydrated()).toBe(0)
      expect(listeners.size).toBe(1)

      // Media matches again -> hydrates.
      matches = true
      for (const fn of [...listeners]) fn()
      await waitUntil(() => hydrated() === 1)
      expect(hydrated()).toBe(1)
    }
    finally {
      g.matchMedia = origMatchMedia
    }
  })

  it('re-arms idle strategy when removed and re-appended while first load is in flight', async () => {
    const scheduled = new Map<number, () => void>()
    let seq = 0
    const origReq = g.requestIdleCallback
    const origCancel = g.cancelIdleCallback
    g.requestIdleCallback = (cb: () => void) => {
      const id = ++seq
      scheduled.set(id, cb)
      return id
    }
    g.cancelIdleCallback = (id: number) => {
      scheduled.delete(id)
    }
    try {
      const { chunk, release, hydrated } = makeDeferredChunk('__pru154_idle')
      const el = document.createElement('pru-island')
      el.setAttribute('c', chunk)
      el.setAttribute('h', 'idle')
      el.innerHTML = '<button type="button">ok</button>'
      document.body.appendChild(el)

      // Trigger first idle callback -> starts load 1.
      const cb1 = scheduled.get(1)!
      scheduled.delete(1)
      cb1()

      el.remove()
      await Promise.resolve()
      document.body.appendChild(el)
      expect(scheduled.has(2)).toBe(true)

      // Stale load 1 resolves — must NOT cancel idle callback 2.
      release()
      await flush()
      expect(hydrated()).toBe(0)
      expect(scheduled.has(2)).toBe(true)

      // Fire idle callback 2 -> hydrates.
      scheduled.get(2)!()
      await waitUntil(() => hydrated() === 1)
      expect(hydrated()).toBe(1)
    }
    finally {
      g.requestIdleCallback = origReq
      g.cancelIdleCallback = origCancel
    }
  })

  it('hydrates cleanly on a synchronous DOM move (list reorder) while chunk loads', async () => {
    const { chunk, release, hydrated } = makeDeferredChunk('__pru154_move')
    const list = document.createElement('div')
    const sibling = document.createElement('span')
    const el = document.createElement('pru-island')
    el.setAttribute('c', chunk)
    el.setAttribute('h', 'interaction')
    el.innerHTML = '<button type="button">ok</button>'
    list.append(el, sibling)
    document.body.appendChild(list)

    el.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    // Synchronous reorder moves el without unmounting it across microtasks.
    list.appendChild(el)
    await Promise.resolve()

    release()
    await waitUntil(() => hydrated() === 1)
    expect(hydrated()).toBe(1)
  })
})

describe('#155 store array search methods find raw objects', () => {
  it('finds raw and proxied objects via indexOf, lastIndexOf, and includes (with and without fromIndex)', () => {
    const a = { id: 1 }
    const b = { id: 2 }
    const c = { id: 3 }
    const missing = { id: 99 }
    const s = store([a, b, c, b])

    expect(s.indexOf(a)).toBe(0)
    expect(s.indexOf(b)).toBe(1)
    expect(s.indexOf(b, 2)).toBe(3)
    expect(s.indexOf(missing)).toBe(-1)

    expect(s.lastIndexOf(b)).toBe(3)
    expect(s.lastIndexOf(b, 2)).toBe(1)
    expect(s.lastIndexOf(a)).toBe(0)
    expect(s.lastIndexOf(missing)).toBe(-1)

    expect(s.includes(b)).toBe(true)
    expect(s.includes(b, 2)).toBe(true)
    expect(s.includes(c, 3)).toBe(false)
    expect(s.includes(missing)).toBe(false)

    // Proxied items still match directly.
    expect(s.indexOf(s[1]!)).toBe(1)
    expect(s.lastIndexOf(s[1]!)).toBe(3)
    expect(s.includes(s[2]!)).toBe(true)

    // Newly pushed raw objects are also found.
    const d = { id: 4 }
    s.push(d)
    expect(s.indexOf(d)).toBe(4)
    expect(s.lastIndexOf(d)).toBe(4)
    expect(s.includes(d)).toBe(true)
  })

  it('removes the right item when splicing by raw object indexOf', () => {
    const a = { id: 1 }
    const b = { id: 2 }
    const c = { id: 3 }
    const s = store([a, b, c])

    const idx = s.indexOf(b)
    expect(idx).toBe(1)
    s.splice(idx, 1)
    expect(JSON.stringify(s)).toBe('[{"id":1},{"id":3}]')
    expect(s.includes(b)).toBe(false)
    expect(s.indexOf(c)).toBe(1)
  })

  it('tracks reactivity when indexOf/includes search for a raw object inside computed', () => {
    const a = { id: 1 }
    const b = { id: 2 }
    const s = store([a, b])
    const idx = computed(() => s.indexOf(b))
    const has = computed(() => s.includes(b))

    expect(idx.value).toBe(1)
    expect(has.value).toBe(true)

    s.splice(0, 1)
    expect(idx.value).toBe(0)
    expect(has.value).toBe(true)

    s.splice(s.indexOf(b), 1)
    expect(idx.value).toBe(-1)
    expect(has.value).toBe(false)

    s.push(b)
    expect(idx.value).toBe(0)
    expect(has.value).toBe(true)
  })

  it('preserves primitive and NaN search semantics on store arrays', () => {
    const s = store<unknown[]>([1, Number.NaN, 'x', null, undefined])
    expect(s.includes(Number.NaN)).toBe(true)
    expect(s.indexOf(Number.NaN)).toBe(-1)
    expect(s.indexOf('x')).toBe(2)
    expect(s.lastIndexOf(undefined)).toBe(4)
    expect(s.includes('missing')).toBe(false)
  })
})

describe('#156 prop primitive analysis does not leak across components in one file', () => {
  it('uses insert() instead of setText() when a second component is untyped, interface-typed, or type-alias-typed', () => {
    const cases: [string, string][] = [
      ['untyped second component', `
        export function A(props: { title: string }) { return <p>{props.title}</p> }
        export function C(props) { return <p onClick={() => 1}>{props.title}</p> }
      `],
      ['untyped component before typed component', `
        export function C(props) { return <p onClick={() => 1}>{props.title}</p> }
        export function A(props: { title: string }) { return <p>{props.title}</p> }
      `],
      ['interface-typed second component', `
        interface CProps { title: unknown }
        export function A(props: { title: string }) { return <p>{props.title}</p> }
        export function C(props: CProps) { return <p onClick={() => 1}>{props.title}</p> }
      `],
      ['type-alias-typed second component', `
        type CProps = { title: unknown }
        export function A(props: { title: string }) { return <p>{props.title}</p> }
        export function C(props: CProps) { return <p onClick={() => 1}>{props.title}</p> }
      `],
      ['destructured { title }', `
        export function A({ title }: { title: string }) { return <p>{title}</p> }
        export function C({ title }) { return <p onClick={() => 1}>{title}</p> }
      `],
      ['destructured nested object { meta }', `
        export function A({ meta }: { meta: { title: string } }) { return <p>{meta.title}</p> }
        export function C({ meta }) { return <p onClick={() => 1}>{meta.title}</p> }
      `],
      ['local const variable shadowing props', `
        export function A(props: { title: string }) { return <p>{props.title}</p> }
        export function C() {
          const props = { title: <b>bold</b> }
          return <p onClick={() => 1}>{props.title}</p>
        }
      `],
      ['second untyped .map(item => ...) in same file as typed array', `
        export function A({ items }: { items: { label: string }[] }) { return <ul>{items.map(item => <li>{item.label}</li>)}</ul> }
        export function C({ other }) { return <ul onClick={() => 1}>{other.map(item => <li>{item.label}</li>)}</ul> }
      `],
    ]

    for (const [label, src] of cases) {
      const dom = compileDom('P.tsx', src).code
      const fnC = dom.match(/export function C\b[\s\S]*?(?=\n\s*export function |\s*$)/)![0]
      expect(fnC, label).not.toContain('__setText(')
      expect(fnC, label).toContain('__insert(')
    }

    // With a sibling text node, SSR and DOM both emit range markers matching insert() on untyped C.
    const withSibling = `
      export function A(props: { title: string }) { return <p>Hi {props.title}</p> }
      export function C(props) { return <p onClick={() => 1}>Hi {props.title}</p> }
    `
    const domSib = compileDom('S.tsx', withSibling).code
    expect(domSib.slice(domSib.indexOf('export function C'))).not.toContain('__setText(')
    expect(domSib.slice(domSib.indexOf('export function C'))).toContain('__insert(')
    expect(compileSsr('S.tsx', withSibling).code).toContain('<!--k[-->')
  })

  it('keeps setText() when a prop is primitive in every component, and keeps separate files independent', () => {
    const bothPrimitive = `
      export function A(props: { title: string }) { return <p>{props.title}</p> }
      export function B(props: { title: string, extra: unknown }) { return <p>{props.title}{props.extra}</p> }
    `
    const domBoth = compileDom('Both.tsx', bothPrimitive).code
    expect(domBoth).toContain('__setText(')
    expect(domBoth).toContain('__insert(')

    const fileA = `export function A(props: { title: string }) { return <p>{props.title}</p> }`
    const fileC = `export function C(props) { return <p onClick={() => 1}>{props.title}</p> }`
    expect(compileDom('A.tsx', fileA).code).toContain('__setText(')
    expect(compileDom('C.tsx', fileC).code).not.toContain('__setText(')
    expect(compileDom('C.tsx', fileC).code).toContain('__insert(')
  })

  it('renders a JSX prop passed to an untyped component as a DOM element rather than escaped text', async () => {
    GlobalRegistrator.register()
    try {
      const src = `
        export function A(props: { title: string }) { return <p>{props.title}</p> }
        export function C(props) { return <p onClick={() => 1}>{props.title}</p> }
      `
      const compiled = compileDom('P.tsx', src).code
      const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(compiled)
      const runtime: Record<string, unknown> = { ...domCore, ...domExtras, ...domLoop }
      const names = Object.keys(runtime)
      const body = `${js.replace(/^\s*import .*\n/gm, '').replace(/export function /g, 'function ')}\nreturn { A, C }`
      const { C } = new Function(...names.map(n => `__${n}`), 'signal', 'effect', body)(...names.map(n => runtime[n]), signal, effect) as {
        C: (props: Record<string, unknown>) => Node
      }
      const host = document.createElement('div')
      const bold = document.createElement('b')
      bold.textContent = 'bold'
      const dispose = domCore.mount(host, () => C({ title: bold }))
      expect(host.innerHTML).toBe('<p><b>bold</b></p>')
      dispose()
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})

describe('#510 a rest prop is one object for the whole call', () => {
  it('reads the same rest object each time, whose keys still follow the props', async () => {
    GlobalRegistrator.register()
    try {
      const src = `
        export function Badge({ count, ...rest }: { count: number, title: string }) {
          seen.push(rest, rest)
          return <p onClick={() => 1}>{count} {rest.title}</p>
        }
      `
      const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(compileDom('Badge.tsx', src).code)
      const runtime: Record<string, unknown> = { ...domCore, ...domExtras }
      const names = Object.keys(runtime)
      const seen: unknown[] = []
      const body = `${js.replace(/^\s*import .*\n/gm, '').replace(/export function /g, 'function ')}\nreturn { Badge }`
      const { Badge } = new Function(...names.map(n => `__${n}`), 'seen', body)(...names.map(n => runtime[n]), seen) as {
        Badge: (props: Record<string, unknown>) => Node
      }
      const title = signal('a')
      const host = document.createElement('div')
      const dispose = domCore.mount(host, () => Badge({ count: 1, get title() { return title.value } }))
      expect(seen[0]).toBe(seen[1])
      title.value = 'b'
      expect(host.textContent).toBe('1 b')
      dispose()
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })

  it('hides the destructured keys from every way of reading the rest, and refuses nothing to destructure', () => {
    const rest = domExtras.omit({ count: 1, title: 't' }, ['count'])
    expect([rest.count, 'count' in rest, 'title' in rest, Reflect.ownKeys(rest), Object.getOwnPropertyDescriptor(rest, 'count'), { ...rest }])
      .toEqual([undefined, false, true, ['title'], undefined, { title: 't' }])
    expect(() => domExtras.omit(undefined, [])).toThrow(TypeError)
  })
})

describe('#157 handlers passed through prop spreads', () => {
  it('marks a DOM element spreading an object with on* or ref as interactive', () => {
    const inlineObj = `export default function Page() { return <button {...{ onClick: () => 1 }}>x</button> }`
    const a1 = analyzeModule('Inline.tsx', inlineObj)
    expect(a1.isInteractive).toBe(true)
    expect(a1.interactiveReason).toBe('uses onClick')
    expect(a1.warnings).toEqual([])

    const shorthand = `export default function Page() { const onClick = () => 1; return <button {...{ onClick }}>x</button> }`
    const a2 = analyzeModule('Short.tsx', shorthand)
    expect(a2.isInteractive).toBe(true)
    expect(a2.interactiveReason).toBe('uses onClick')

    const localVar = `export default function Page() { const attrs = { ref: (el: Element) => el }; return <div {...attrs} /> }`
    const a3 = analyzeModule('Local.tsx', localVar)
    expect(a3.isInteractive).toBe(true)
    expect(a3.interactiveReason).toBe('uses ref')

    const conditional = `export default function Page({ ok }: { ok: boolean }) { return <button {...(ok ? { onClick: () => 1 } : {})}>x</button> }`
    expect(analyzeModule('Cond.tsx', conditional).isInteractive).toBe(true)

    // Plain static spread without handlers stays static (0 KB JS).
    const plain = `export default function Page() { return <button {...{ type: 'button', class: 'btn' }}>x</button> }`
    const aPlain = analyzeModule('Plain.tsx', plain)
    expect(aPlain.isInteractive).toBe(false)
    expect(aPlain.warnings).toEqual([])
  })

  it('warns when a static component spreading {...props} or {...rest} receives a handler or ref from non-interactive code', () => {
    const directProps = `
      function Btn(props: Record<string, unknown>) { return <button {...props}>x</button> }
      export default function Page() { return <Btn onClick={() => 1} /> }
    `
    const a1 = analyzeModule('X.tsx', directProps)
    expect(a1.warnings.length).toBe(1)
    expect(a1.warnings[0]!.message).toContain('"onClick"')
    expect(a1.warnings[0]!.message).toContain('<Btn>')

    const restAfterDestructure = `
      function Btn({ label, ...rest }: { label: string, [k: string]: unknown }) { return <button {...rest}>{label}</button> }
      export default function Page() { return <Btn label="Go" onClick={() => 1} /> }
    `
    const a2 = analyzeModule('Rest.tsx', restAfterDestructure)
    expect(a2.warnings.length).toBe(1)
    expect(a2.warnings[0]!.message).toContain('"onClick"')
    expect(a2.warnings[0]!.message).toContain('<Btn>')

    const spreadHandler = `
      function Btn(props: Record<string, unknown>) { return <button {...props}>x</button> }
      export default function Page() { return <Btn {...{ onClick: () => 1 }} /> }
    `
    const a3 = analyzeModule('Spread.tsx', spreadHandler)
    expect(a3.warnings.length).toBe(1)
    expect(a3.warnings[0]!.message).toContain('"onClick"')
    expect(a3.warnings[0]!.message).toContain('<Btn>')

    const refProp = `
      function Btn(props: Record<string, unknown>) { return <button {...props}>x</button> }
      export default function Page() { return <Btn ref={(el: Element) => el} /> }
    `
    const a4 = analyzeModule('Ref.tsx', refProp)
    expect(a4.warnings.length).toBe(1)
    expect(a4.warnings[0]!.message).toContain('"ref"')
    expect(a4.warnings[0]!.message).toContain('<Btn>')
  })

  it('tracks prop spreads transitively across two levels of components', () => {
    const twoLevels = `
      function RawBtn(props: Record<string, unknown>) { return <button {...props}>x</button> }
      function Btn({ label, ...rest }: { label: string, [k: string]: unknown }) { return <RawBtn {...rest}>{label}</RawBtn> }
      export default function Page() { return <Btn label="Go" onClick={() => 1} /> }
    `
    const a = analyzeModule('Two.tsx', twoLevels)
    expect(a.warnings.length).toBe(1)
    expect(a.warnings[0]!.message).toContain('"onClick"')
    expect(a.warnings[0]!.message).toContain('<Btn>')
  })

  it('emits no warning when a spreading component is rendered statically without handlers or inside an island', () => {
    const staticOnly = `
      function Btn(props: Record<string, unknown>) { return <button {...props}>x</button> }
      export default function Page() { return <Btn type="submit" /> }
    `
    const a1 = analyzeModule('Static.tsx', staticOnly)
    expect(a1.isInteractive).toBe(false)
    expect(a1.warnings).toEqual([])

    const inIsland = `
      import { signal } from 'prunelle'
      function Btn(props: Record<string, unknown>) { return <button {...props}>x</button> }
      export default function Counter() {
        const n = signal(0)
        return <Btn onClick={() => n.value++}>{n.value}</Btn>
      }
    `
    const a2 = analyzeModule('Island.tsx', inIsland)
    expect(a2.isInteractive).toBe(true)
    expect(a2.warnings).toEqual([])
  })
})
