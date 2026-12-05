import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { compileDom, compileSsr } from '../src/compiler/index'
import * as domAttrs from '../src/dom/attrs'
import * as domClaim from '../src/dom/claim'
import * as domExtras from '../src/dom/extras'
import * as domIndex from '../src/dom/index'
import * as domLoop from '../src/dom/loop'
import { effect, root, selector, signal } from '../src/index'
import * as ssrRt from '../src/ssr/index'

const domCore = { ...domIndex, ...domAttrs, ...domClaim }
const tsTranspiler = new Bun.Transpiler({ loader: 'ts' })

function stripModule(code: string): string {
  const noImports = code.replace(/^\s*import\s+[^\n]+\n/gm, '')
  return tsTranspiler.transformSync(noImports)
    .replace(/^\s*export\s+(default\s+)?/gm, '')
}

function evalSsr(src: string, exportName = 'Comp', bindings: Record<string, unknown> = {}): (...args: unknown[]) => { __html: string } {
  const compiled = compileSsr('Test.tsx', src, { isIsland: true }).code
  const stripped = stripModule(compiled)
  const extraNames = Object.keys(bindings)
  const extraVals = extraNames.map(k => bindings[k])
  const fn = new Function(
    '__ssrChild',
    '__raw',
    '__esc',
    '__ssrAttr',
    '__ssrSafeAttr',
    '__ssrStrAttr',
    '__ssrSpread',
    '__ssrStyle',
    '__ssrRaw',
    '__ssrRawText',
    '__ssrLoop',
    '__ssrIsland',
    '__ssrIslandStatic',
    '__ssrSlot',
    'signal',
    'selector',
    ...extraNames,
    `${stripped}\nreturn ${exportName};`,
  )
  return fn(
    ssrRt.ssrChild,
    ssrRt.raw,
    ssrRt.esc,
    ssrRt.ssrAttr,
    ssrRt.ssrSafeAttr,
    ssrRt.ssrStrAttr,
    ssrRt.ssrSpread,
    ssrRt.ssrStyle,
    ssrRt.ssrRaw,
    ssrRt.ssrRawText,
    ssrRt.ssrLoop,
    ssrRt.ssrIsland,
    ssrRt.ssrIslandStatic,
    ssrRt.ssrSlot,
    signal,
    selector,
    ...extraVals,
  ) as (...args: unknown[]) => { __html: string }
}

function evalDom(src: string, exportName = 'Comp', bindings: Record<string, unknown> = {}): (...args: unknown[]) => Node {
  const compiled = compileDom('Test.tsx', src).code
  const stripped = stripModule(compiled)
  const extraNames = Object.keys(bindings)
  const extraVals = extraNames.map(k => bindings[k])
  const fn = new Function(
    '__template',
    '__firstText',
    '__textAfter',
    '__skipText',
    '__skipRange',
    '__fragText',
    '__frag',
    '__claimRange',
    '__eachStatic',
    '__setText',
    '__setClass',
    '__setAttr',
    '__setProp',
    '__setStyle',
    '__delegate',
    '__on',
    '__effect',
    '__insert',
    '__insertStatic',
    '__show',
    '__spread',
    '__setInnerHtml',
    '__mergeProps',
    '__omit',
    '__propDefault',
    '__loop',
    'signal',
    'selector',
    ...extraNames,
    `${stripped}\nreturn ${exportName};`,
  )
  return fn(
    domCore.template,
    domCore.firstText,
    domCore.textAfter,
    domCore.skipText,
    domCore.skipRange,
    domCore.fragText,
    domCore.frag,
    domCore.claimRange,
    domCore.eachStatic,
    domCore.setText,
    domCore.setClass,
    domCore.setAttr,
    domCore.setProp,
    domCore.setStyle,
    domCore.delegate,
    domCore.on,
    domCore.effect,
    domExtras.insert,
    domExtras.insertStatic,
    domExtras.show,
    domExtras.spread,
    domExtras.setInnerHtml,
    domExtras.mergeProps,
    domExtras.omit,
    domExtras.propDefault,
    domLoop.loop,
    signal,
    selector,
    ...extraVals,
  ) as (...args: unknown[]) => Node
}

describe('DOM, loop & compiler perf optimizations', () => {
  const origWarn = console.warn
  beforeEach(() => {
    GlobalRegistrator.register()
  })
  afterEach(async () => {
    console.warn = origWarn
    await GlobalRegistrator.unregister()
  })

  describe('1. dom/attrs.ts: hoisted helpers, lazy tagName read, single className read', () => {
    it('skips el.tagName reads on non-URL attributes while still sanitizing URL attributes and blocking unsafe attrs', () => {
      const warnings: string[] = []
      console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '))

      const el = document.createElement('a')
      let tagReads = 0
      const origTag = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')!
      Object.defineProperty(el, 'tagName', {
        configurable: true,
        get() {
          tagReads++
          return origTag.get!.call(this)
        },
      })

      domAttrs.setAttr(el, 'data-id', '42')
      domAttrs.setAttr(el, 'title', 'hello')
      domAttrs.setAttr(el, 'aria-expanded', true)
      domAttrs.setAttr(el, 'aria-expanded', false)
      domAttrs.setAttr(el, 'disabled', true)
      domAttrs.setAttr(el, 'disabled', false)
      domAttrs.setAttr(el, 'onclick', 'alert(1)')
      domAttrs.setAttr(el, 'innerHTML', '<b>x</b>')
      domAttrs.setAttr(el, 'srcdoc', '<p>x</p>')
      expect(tagReads).toBe(0)
      expect(el.getAttribute('data-id')).toBe('42')
      expect(el.getAttribute('title')).toBe('hello')
      expect(el.getAttribute('aria-expanded')).toBe('false')
      expect(el.hasAttribute('disabled')).toBe(false)
      expect(el.hasAttribute('onclick')).toBe(false)

      // URL attribute DOES inspect tagName and drops unsafe javascript: URLs
      domAttrs.setAttr(el, 'href', 'https://example.com')
      expect(el.getAttribute('href')).toBe('https://example.com')
      expect(tagReads).toBeGreaterThan(0)

      domAttrs.setAttr(el, 'href', 'javascript:alert(1)')
      expect(el.hasAttribute('href')).toBe(false)
      expect(warnings.some(w => w.includes('dropped unsafe URL'))).toBe(true)

      // Safe raster data URL allowed on <img>, SVG data URL allowed on <link href>
      const img = document.createElement('img')
      domAttrs.setAttr(img, 'src', 'data:image/png;base64,AAAA')
      expect(img.getAttribute('src')).toBe('data:image/png;base64,AAAA')

      const link = document.createElement('link')
      domAttrs.setAttr(link, 'href', 'data:image/svg+xml,<svg/>')
      expect(link.getAttribute('href')).toBe('data:image/svg+xml,<svg/>')
    })

    it('reads el.className at most once per setClass call', () => {
      const el = document.createElement('div')
      let reads = 0
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'className')!
      Object.defineProperty(el, 'className', {
        configurable: true,
        get() {
          reads++
          return desc.get!.call(this)
        },
        set(v: string) {
          desc.set!.call(this, v)
        },
      })

      domAttrs.setClass(el, 'danger')
      expect(reads).toBe(1)
      expect(el.getAttribute('class')).toBe('danger')

      reads = 0
      domAttrs.setClass(el, 'danger')
      expect(reads).toBe(1)

      reads = 0
      domAttrs.setClass(el, undefined)
      expect(reads).toBe(1)
      expect(el.hasAttribute('class')).toBe(false)
    })
  })

  describe('2. dom/extras.ts: insert() skips claimInsert outside hydration while preserving hydration and ranges', () => {
    it('handles non-hydrating mount, reactive updates, and 3-arg range markers without hydration path', () => {
      const parent = document.createElement('div')
      const open = document.createComment('k[')
      const close = document.createComment('k]')
      parent.append(open, close)
      const val = signal<unknown>('init')

      const dispose = root((stop) => {
        domExtras.insert(parent, () => val.value, open)
        return stop
      })

      expect(parent.textContent).toBe('init')
      expect(open.nextSibling?.nodeType).toBe(3)
      expect(open.nextSibling?.nextSibling).toBe(close)

      val.value = 123
      expect(parent.textContent).toBe('123')

      const span = document.createElement('span')
      span.textContent = 'el'
      val.value = span
      expect(parent.querySelector('span')?.textContent).toBe('el')

      val.value = ['a', document.createElement('em')]
      expect(parent.querySelector('em')).not.toBeNull()

      val.value = null
      expect(parent.textContent).toBe('')
      expect(open.nextSibling).toBe(close)
      dispose()
    })

    it('claims SSR text node during hydration and updates it reactively afterward', () => {
      const host = document.createElement('div')
      host.innerHTML = '<div>hello</div>'
      const origDiv = host.firstElementChild as HTMLElement
      const origText = origDiv.firstChild as Text
      const msg = signal('hello')
      const tDiv = domCore.template('<div></div>')

      const dispose = domCore.hydrate(host, () => {
        const el = tDiv() as HTMLElement
        domExtras.insert(el, () => msg.value, null, null)
        return el
      })

      expect(origDiv.firstChild).toBe(origText)
      msg.value = 'updated'
      expect(origDiv.firstChild).toBe(origText)
      expect(origText.data).toBe('updated')
      dispose()
    })
  })

  describe('3. dom/loop.ts: cross-end swap fast path & multi-node/null/marker edge cases', () => {
    it('swaps 2 adjacent rows in 1 insertBefore call without Map allocation', () => {
      const ul = document.createElement('ul')
      const items = signal([{ id: 1, name: 'A' }, { id: 2, name: 'B' }])
      const tLi = domCore.template('<li> </li>')

      const dispose = root((stop) => {
        domLoop.loop(ul, null, () => items.value, x => x.id, (item, idx) => {
          const li = tLi() as HTMLElement
          effect(() => domCore.setText(li.firstChild as Text, `${idx!.value}:${item.value.name}`))
          return li
        })
        return stop
      })

      const [li1, li2] = [...ul.children]
      expect([...ul.children].map(c => c.textContent)).toEqual(['0:A', '1:B'])

      let inserts = 0
      const origInsert = ul.insertBefore.bind(ul)
      ul.insertBefore = (<T extends Node>(n: T, ref: Node | null): T => {
        inserts++
        return origInsert(n, ref)
      }) as typeof ul.insertBefore

      items.value = [{ id: 2, name: 'B2' }, { id: 1, name: 'A2' }]
      expect(inserts).toBe(1)
      expect([...ul.children]).toEqual([li2!, li1!])
      expect([...ul.children].map(c => c.textContent)).toEqual(['0:B2', '1:A2'])
      dispose()
    })

    it('swaps rows 1 and 998 in a 1,000-row list with 2 DOM moves and zero Map allocations', () => {
      const tbody = document.createElement('tbody')
      const initial = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, label: `r${i + 1}` }))
      const rows = signal(initial)
      const tTr = domCore.template('<tr><td> </td></tr>')

      const dispose = root((stop) => {
        domLoop.loop(tbody, null, () => rows.value, r => r.id, (row) => {
          const tr = tTr() as HTMLElement
          effect(() => domCore.setText(tr.firstChild!.firstChild as Text, row.value.label))
          return tr
        })
        return stop
      })

      const origNodes = [...tbody.children]
      let inserts = 0
      const origInsert = tbody.insertBefore.bind(tbody)
      tbody.insertBefore = (<T extends Node>(n: T, ref: Node | null): T => {
        inserts++
        return origInsert(n, ref)
      }) as typeof tbody.insertBefore

      const OrigMap = globalThis.Map
      let mapConstructs = 0
      const SpyMap = new Proxy(OrigMap, {
        construct(target, args, newTarget) {
          mapConstructs++
          return Reflect.construct(target, args, newTarget)
        },
      })
      globalThis.Map = SpyMap
      try {
        const swapped = initial.slice()
        swapped[1] = initial[998]!
        swapped[998] = initial[1]!
        rows.value = swapped
      }
      finally {
        globalThis.Map = OrigMap
      }

      expect(inserts).toBe(2)
      expect(mapConstructs).toBe(0)
      expect(tbody.children[0]).toBe(origNodes[0])
      expect(tbody.children[1]).toBe(origNodes[998])
      expect(tbody.children[2]).toBe(origNodes[2])
      expect(tbody.children[997]).toBe(origNodes[997])
      expect(tbody.children[998]).toBe(origNodes[1])
      expect(tbody.children[999]).toBe(origNodes[999])
      dispose()
    })

    it('reverses even and odd lists while preserving node identity and updating indices', () => {
      for (const len of [6, 7]) {
        const ul = document.createElement('ul')
        const init = Array.from({ length: len }, (_, i) => ({ id: i + 1, v: `v${i + 1}` }))
        const items = signal(init)
        const tLi = domCore.template('<li> </li>')

        const dispose = root((stop) => {
          domLoop.loop(ul, null, () => items.value, x => x.id, (item, idx) => {
            const li = tLi() as HTMLElement
            effect(() => domCore.setText(li.firstChild as Text, `${idx!.value}:${item.value.v}`))
            return li
          })
          return stop
        })

        const orig = [...ul.children]
        items.value = init.slice().reverse().map(x => ({ ...x, v: `${x.v}!` }))
        expect([...ul.children]).toEqual(orig.slice().reverse())
        expect([...ul.children].map(c => c.textContent)).toEqual(
          init.slice().reverse().map((x, i) => `${i}:${x.v}!`),
        )
        dispose()
      }
    })

    it('swaps multi-node fragment rows, null-node rows, and rows before a trailing marker cleanly', () => {
      // Multi-node fragment rows: adjacent and non-adjacent swaps
      const box = document.createElement('div')
      const marker = document.createComment('end')
      box.appendChild(marker)
      const items = signal([{ id: 'a', v: 'A' }, { id: 'b', v: 'B' }, { id: 'c', v: 'C' }, { id: 'd', v: 'D' }])

      const dispose = root((stop) => {
        domLoop.loop(box, marker, () => items.value, x => x.id, (item) => {
          const f = document.createDocumentFragment()
          const s1 = document.createElement('span')
          const s2 = document.createElement('em')
          effect(() => {
            s1.textContent = item.value.id
            s2.textContent = item.value.v
          })
          f.append(s1, s2)
          return f
        })
        return stop
      })

      const snapshot = () => [...box.children].map(el => `${el.tagName}:${el.textContent}`)
      expect(snapshot()).toEqual(['SPAN:a', 'EM:A', 'SPAN:b', 'EM:B', 'SPAN:c', 'EM:C', 'SPAN:d', 'EM:D'])
      expect(box.lastChild).toBe(marker)

      // Swap ends (a <-> d) with simultaneous update
      items.value = [{ id: 'd', v: 'D2' }, { id: 'b', v: 'B' }, { id: 'c', v: 'C' }, { id: 'a', v: 'A2' }]
      expect(snapshot()).toEqual(['SPAN:d', 'EM:D2', 'SPAN:b', 'EM:B', 'SPAN:c', 'EM:C', 'SPAN:a', 'EM:A2'])
      expect(box.lastChild).toBe(marker)

      // Swap adjacent middle rows (b <-> c)
      items.value = [{ id: 'd', v: 'D2' }, { id: 'c', v: 'C2' }, { id: 'b', v: 'B2' }, { id: 'a', v: 'A2' }]
      expect(snapshot()).toEqual(['SPAN:d', 'EM:D2', 'SPAN:c', 'EM:C2', 'SPAN:b', 'EM:B2', 'SPAN:a', 'EM:A2'])
      expect(box.lastChild).toBe(marker)
      dispose()

      // Null-node rows participating in cross-end swap
      const ul = document.createElement('ul')
      const mixed = signal([{ id: 1, show: false }, { id: 2, show: true }, { id: 3, show: true }])
      const d2 = root((stop) => {
        domLoop.loop(ul, null, () => mixed.value, x => x.id, (item) => {
          if (!item.peek().show)
            return null
          const li = document.createElement('li')
          li.textContent = String(item.peek().id)
          return li
        })
        return stop
      })
      expect([...ul.children].map(c => c.textContent)).toEqual(['2', '3'])
      mixed.value = [{ id: 3, show: true }, { id: 2, show: true }, { id: 1, show: false }]
      expect([...ul.children].map(c => c.textContent)).toEqual(['3', '2'])
      mixed.value = [{ id: 1, show: false }, { id: 2, show: true }, { id: 3, show: true }]
      expect([...ul.children].map(c => c.textContent)).toEqual(['2', '3'])
      d2()
    })
  })

  describe('4. compiler/dom-attrs.ts: coalesceLeafEffects treats static $$event assignments as non-barriers', () => {
    it('coalesces leaf effects across static delegated $$click assignments while preserving order and handlers', () => {
      const src = `
        export function Comp() {
          const count = signal(1)
          const clicked = signal(0)
          return (
            <div data-c={count.value}>
              <a onClick={() => clicked.value++}>{count.value}</a>
              <span>{count.value * 2}</span>
            </div>
          )
        }
      `
      const out = compileDom('CoalesceEvent.tsx', src).code
      const effectMatches = out.match(/__effect\(/g) ?? []
      expect(effectMatches.length).toBe(1)

      const Comp = evalDom(src)
      const rootEl = document.createElement('div')
      document.body.appendChild(rootEl)
      const dispose = domCore.mount(rootEl, () => Comp())
      const div = rootEl.firstElementChild as HTMLElement
      expect(div.getAttribute('data-c')).toBe('1')
      expect(div.querySelector('a')!.textContent).toBe('1')
      expect(div.querySelector('span')!.textContent).toBe('2')
      dispose()
    })

    it('still treats dynamic delegated handler effects as barriers', () => {
      const src = `
        export function Comp() {
          const count = signal(1)
          const fn1 = () => {}
          const fn2 = () => {}
          return (
            <div data-c={count.value}>
              <a onClick={count.value > 1 ? fn1 : fn2}>{count.value}</a>
            </div>
          )
        }
      `
      const out = compileDom('BarrierEvent.tsx', src).code
      const effectMatches = out.match(/__effect\(/g) ?? []
      expect(effectMatches.length).toBe(3)
    })
  })

  describe('5. compiler/expr-context.ts: signal<T[]>([]) element primitive inference', () => {
    it('compiles local-typed signal<Row[]>([]) and signal<readonly Row[]>([]) fields to setText with SSR+DOM hydration parity', () => {
      const src = `
        interface Row {
          id: number
          label: string
          extra?: unknown
        }
        export function Comp({ init }: { init: Row[] }) {
          const rows = signal<Row[]>(init)
          const roRows = signal<readonly Row[]>(init)
          return (
            <div>
              <ul class="a">
                {rows.value.map(row => (
                  <li key={row.id}>
                    <b>{row.id}</b>
                    <span>{row.label}</span>
                    <i>{row.extra}</i>
                  </li>
                ))}
              </ul>
              <ul class="b">
                {roRows.value.map(item => (
                  <li key={item.id}>{item.label}</li>
                ))}
              </ul>
            </div>
          )
        }
      `
      const domCode = compileDom('LocalRows.tsx', src).code
      expect(domCode).toContain('__setText(')
      // Only `row.extra` (typed `unknown`) should emit `__insert`
      expect((domCode.match(/__insert\(/g) ?? []).length).toBe(1)

      const init = [{ id: 1, label: 'Alpha', extra: 'E1' }, { id: 2, label: 'Beta', extra: 'E2' }]
      const ssrHtml = evalSsr(src)({ init }).__html
      const host = document.createElement('div')
      host.innerHTML = ssrHtml
      document.body.appendChild(host)

      const origLis = [...host.querySelectorAll('ul.a li')]
      const Comp = evalDom(src)
      const dispose = domCore.hydrate(host, () => Comp({ init }))
      expect([...host.querySelectorAll('ul.a li')]).toEqual(origLis)
      expect(host.querySelector('ul.a li b')!.textContent).toBe('1')
      expect(host.querySelector('ul.a li span')!.textContent).toBe('Alpha')
      expect(host.querySelector('ul.a li i')!.textContent).toBe('E1')
      expect(host.querySelector('ul.b li')!.textContent).toBe('Alpha')
      dispose()
    })
  })

  describe('6. compiler/props.ts: invariant loop key binding', () => {
    it('hoists const _k0 = _r0.peek().id, eliminates inner IIFE, avoids _r0 subscription in selected.is(row.id), and preserves SSR hydration', () => {
      const src = `
        export function Comp({ rows, selectedId, onClassCheck }) {
          const selected = selector(() => selectedId.value)
          return (
            <table>
              <tbody>
                {rows.value.map(row => (
                  <tr key={row.id} class={(() => { onClassCheck(row.id); return selected.is(row.id) ? 'danger' : undefined })()}>
                    <td class="id">{row.id}</td>
                    <td class="sib">#{row.id}</td>
                    <td class="label"><a onClick={() => selectedId.value = row.id}>{row.label}</a></td>
                    <td class="remove"><a onClick={() => rows.value = rows.value.filter(item => item.id !== row.id)}>x</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        }
      `
      const domCode = compileDom('TableLike.tsx', src).code
      expect(domCode).toContain('const _k0 = _r0.peek().id;')
      expect(domCode).toContain('selected.is(_k0)')
      expect(domCode).toContain('selectedId.value = _k0')
      expect(domCode).toContain('item.id !== _k0')
      expect(domCode).not.toContain('_r0.value.id')
      expect(domCode).not.toContain('(_r0) => (() => {')
      // A child reading only the hoisted key is inserted once, with no effect.
      expect(domCode).toMatch(/__insertStatic\(_e\d+, _k0, null, null\)/)
      expect(domCode).not.toContain('() => _k0')

      // Hydrate SSR output and verify reactivity + zero wasted class re-runs on label update
      const rows = signal([{ id: 1, label: 'One' }, { id: 2, label: 'Two' }])
      const selectedId = signal<number | null>(null)
      const ssrChecks: number[] = []
      const ssrHtml = evalSsr(src)({ rows, selectedId, onClassCheck: (id: number) => ssrChecks.push(id) }).__html

      const host = document.createElement('div')
      host.innerHTML = ssrHtml
      document.body.appendChild(host)
      const origTrs = [...host.querySelectorAll('tr')]

      const classChecks: number[] = []
      const Comp = evalDom(src)
      const dispose = domCore.hydrate(host, () => Comp({ rows, selectedId, onClassCheck: (id: number) => classChecks.push(id) }))

      expect([...host.querySelectorAll('tr')]).toEqual(origTrs)
      expect(host.querySelectorAll('td.id')[0]!.textContent).toBe('1')
      expect(host.querySelectorAll('td.sib')[0]!.textContent).toBe('#1')
      expect(classChecks).toEqual([1, 2])

      // Updating row labels must NOT re-run the class / selected.is(row.id) effect!
      classChecks.length = 0
      rows.value = [{ id: 1, label: 'One !!!' }, { id: 2, label: 'Two' }]
      expect(classChecks).toEqual([])
      expect(host.querySelectorAll('td.label a')[0]!.textContent).toBe('One !!!')

      // Clicking label selects row 2 via _k0 and triggers ONLY row 2's class effect
      ;(host.querySelectorAll('td.label a')[1] as HTMLElement).click()
      expect(selectedId.value).toBe(2)
      expect(classChecks).toEqual([2])
      expect(origTrs[1]!.className).toBe('danger')
      expect(origTrs[0]!.className).toBe('')

      // Clicking remove filters out row 1 via _k0
      ;(host.querySelectorAll('td.remove a')[0] as HTMLElement).click()
      expect(rows.value.map(r => r.id)).toEqual([2])
      expect(host.querySelectorAll('tr').length).toBe(1)

      // A row created after hydration renders its key children too.
      rows.value = [...rows.value, { id: 3, label: 'Three' }]
      expect([...host.querySelectorAll('td.id')].map(td => td.textContent)).toEqual(['2', '3'])
      expect([...host.querySelectorAll('td.sib')].map(td => td.textContent)).toEqual(['#2', '#3'])
      dispose()
    })

    it('inserts a child that reads no signal once, with no effect', () => {
      const src = `
        import { badge } from './badge'
        export function Comp() {
          return <p>{badge}</p>
        }
      `
      expect(compileDom('Badge.tsx', src).code).toMatch(/__insertStatic\(_e\d+, badge, null, null\)/)

      const badge = document.createElement('b')
      badge.textContent = 'new'
      const Comp = evalDom(src, 'Comp', { badge })
      const host = document.createElement('div')
      const dispose = root((stop) => {
        host.appendChild(Comp())
        return stop
      })
      expect(host.innerHTML).toBe('<p><b>new</b></p>')
      dispose()
    })

    it('handles destructured keys, nested loops, and bails out safely on unused/mutated/shadowed/prefix keys', () => {
      // Destructured key + nested loop
      const nestedSrc = `
        export function Comp({ groups }) {
          return (
            <div>
              {groups.value.map(({ id, items }) => (
                <section key={id} data-g={id}>
                  {items.map(item => (
                    <span key={item.id} data-pair={\`\${id}-\${item.id}\`}>{item.identity}</span>
                  ))}
                </section>
              ))}
            </div>
          )
        }
      `
      const nestedOut = compileDom('Nested.tsx', nestedSrc).code
      expect(nestedOut).toContain('const _k0 = _r0.peek().id;')
      expect(nestedOut).toContain('const _k1 = _r1.peek().id;')
      expect(nestedOut).toContain('`${_k0}-${_k1}`')
      // Prefix property `item.identity` must NOT be corrupted
      expect(nestedOut).toContain('_r1.value.identity')

      // Unused key: must NOT hoist an unused _k0 binding
      const unusedOut = compileDom('Unused.tsx', `
        export function Comp({ rows }) {
          return <ul>{rows.value.map(row => <li key={row.id}>{row.label}</li>)}</ul>
        }
      `).code
      expect(unusedOut).not.toContain('.peek().id')

      // Shadowed inner `row` must stay untouched while outer `row.id` rewrites to `_k0`
      const shadowOut = compileDom('Shadow.tsx', `
        export function Comp({ rows, other }) {
          return (
            <ul>
              {rows.value.map(row => (
                <li key={row.id} onClick={() => { const row = other; return row.id }}>{row.id}</li>
              ))}
            </ul>
          )
        }
      `).code
      expect(shadowOut).toContain('const _k0 = _r0.peek().id;')
      expect(shadowOut).toContain('const row = __p.other; return row.id')

      // Mutated `row.id = ...` must bail out cleanly (no invalid `_k0 = ...`)
      const mutatedOut = compileDom('Mutated.tsx', `
        export function Comp({ rows }) {
          return (
            <ul>
              {rows.value.map(row => (
                <li key={row.id} onClick={() => { row.id = 99 }}>{row.id}</li>
              ))}
            </ul>
          )
        }
      `).code
      expect(mutatedOut).not.toContain('const _k0')
      expect(mutatedOut).toContain('_r0.value.id = 99')
    })
  })
})
