// Regression and contract tests for Phase 2 (#574, #575, #362, #600):
// hydration cursor invariants, HYDRATED sentinel, show/inserter cleanup, loop/select/style/MathML/spread/Suspense/island fixes.

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import * as domAttrs from '../src/dom/attrs'
import * as domClaim from '../src/dom/claim'
import * as domExtras from '../src/dom/extras'
import * as domIndex from '../src/dom/index'
import { defineIslandElement } from '../src/dom/island'
import * as domLoop from '../src/dom/loop'
import { getOwner, onEffectError, root, signal } from '../src/reactivity/index'
import { store } from '../src/reactivity/store'
import { PRUNELLE_STREAM_SCRIPT } from '../src/ssr/context'
import { writeIslandChunk } from './built-island'

describe('Phase 2: hydration cursor invariants & HYDRATED sentinel', () => {
  const origWarn = console.warn
  beforeEach(() => {
    GlobalRegistrator.register()
    console.warn = () => {}
  })
  afterEach(async () => {
    console.warn = origWarn
    await GlobalRegistrator.unregister()
  })

  test('template() sets hydrating = false when hydrateNode is null before cloning detached node', () => {
    const host = document.createElement('div')
    host.innerHTML = '<span>only</span>'
    const tSpan = domIndex.template('<span>only</span>')
    const tDiv = domIndex.template('<div></div>')
    let hydratingInsideDetached = true

    const dispose = domIndex.hydrate(host, () => {
      const first = tSpan()
      const detached = tDiv() as HTMLElement
      hydratingInsideDetached = domIndex.isHydrating()
      return domClaim.frag(first, detached)
    })

    expect(hydratingInsideDetached).toBe(false)
    dispose()
  })

  test('claimRange() returns null when cursor sits on a closing <!--k]--> marker', () => {
    const host = document.createElement('div')
    host.innerHTML = '<!--k[--><!--k]--><!--after--><span>outside</span>'
    let claimed: Node | null = document.createComment('sentinel')
    let cursorAfter!: Node | null

    const dispose = domIndex.hydrate(host, () => {
      // Advance cursor directly to the closing <!--k]--> marker
      domIndex.moveCursor(true, host.childNodes[1]!)
      claimed = domClaim.claimRange()
      cursorAfter = domIndex.hydrateCursor()
      return null
    })

    expect(claimed).toBeNull()
    expect(cursorAfter).toBe(host.childNodes[1]!)
    dispose()
  })

  test('claimInsert() with marker = null and startMarker = undefined claims from parent.firstChild', () => {
    const host = document.createElement('div')
    host.innerHTML = '<section><span>a</span><b>b</b></section>'
    const section = host.firstElementChild!
    const origSpan = section.firstChild!
    const origB = section.lastChild!
    const tSection = domIndex.template('<section></section>')
    const tSpan = domIndex.template('<span>a</span>')
    const tB = domIndex.template('<b>b</b>')

    const dispose = domIndex.hydrate(host, () => {
      const el = tSection()
      domExtras.show(el, null, () => true, () => domClaim.frag(tSpan(), tB()))
      return el
    })

    expect(section.childNodes.length).toBe(2)
    expect(section.childNodes[0]).toBe(origSpan)
    expect(section.childNodes[1]).toBe(origB)
    dispose()
  })

  test('fragRange() and fragInsert() pause hydration when claimRange() returns null while hydrating (#574)', () => {
    const host = document.createElement('div')
    host.innerHTML = '<p>not-a-comment</p>'
    const items = signal(['x', 'y'])
    const tLi = domIndex.template('<li> </li>')
    let hydratingInFragRange = true
    let hydratingInFragInsert = true

    const dispose = domIndex.hydrate(host, () => {
      const r1 = domExtras.fragRange((p, m) => {
        hydratingInFragRange = domIndex.isHydrating()
        // #574: loop on detached proxy `p` must NOT enter hydration/dropServerRows and crash on p.ownerDocument
        domLoop.loop(p, m, () => items.value, x => x, (item) => {
          const li = tLi() as HTMLElement
          domIndex.setText(li.firstChild as Text, item.value)
          return li
        })
      }, true)
      const r2 = domExtras.fragInsert(() => {
        hydratingInFragInsert = domIndex.isHydrating()
        return 'ok'
      })
      return domClaim.frag(r1, r2)
    })

    expect(hydratingInFragRange).toBe(false)
    expect(hydratingInFragInsert).toBe(false)
    expect([...host.querySelectorAll('li')].map(el => el.textContent)).toEqual(['x', 'y'])
    dispose()
  })

  test('mismatchHook does not call remove() on an already-detached stale node while reporting accurate removed count', async () => {
    const win = new Window()
    const prevDoc = globalThis.document
    const prevNode = globalThis.Node
    try {
      globalThis.document = win.document as unknown as Document
      globalThis.Node = win.Node as unknown as typeof Node

      const host = win.document.createElement('pru-island')
      host.innerHTML = '<ul><p>bad1</p><p>bad2</p></ul>'
      win.document.body.appendChild(host)
      const bad1 = host.querySelector('p')!
      let bad1RemoveCalls = 0
      const origRemove = bad1.remove.bind(bad1)
      bad1.remove = () => {
        bad1RemoveCalls++
        origRemove()
      }
      const events: { removed: number, added: number }[] = []
      host.addEventListener('pru:hydration-mismatch', e => events.push((e as unknown as CustomEvent).detail))

      const tRow = domIndex.template('<li> </li>')
      const dispose = domIndex.hydrate(host as unknown as Element, () => {
        const ul = host.firstChild as unknown as HTMLElement
        domLoop.loop(ul, null, () => ['a', 'b'], x => x, (item) => {
          const li = tRow() as HTMLElement
          domIndex.setText(li.firstChild as Text, item.value)
          return li
        })
        return ul
      })

      expect(bad1RemoveCalls).toBe(0)
      expect(host.innerHTML).toBe('<ul><li>a</li><li>b</li></ul>')
      expect(events).toEqual([{ removed: 2, added: 2 }])
      dispose()
    }
    finally {
      globalThis.document = prevDoc
      globalThis.Node = prevNode
      await win.happyDOM.close()
    }
  })

  test('frag(), fragRange(), and fragInsert() return truthy HYDRATED sentinel when hydrating in place', () => {
    const host = document.createElement('div')
    host.innerHTML = '<span>a</span><b>b</b><!--k[--><i>c</i><!--k]--><!--k[--><u>d</u><!--k]-->'
    const tSpan = domIndex.template('<span>a</span>')
    const tB = domIndex.template('<b>b</b>')
    const tI = domIndex.template('<i>c</i>')
    const tU = domIndex.template('<u>d</u>')
    let fragRes!: Node | null
    let rangeRes!: Node | null
    let insertRes!: Node | null

    const dispose = domIndex.hydrate(host, () => {
      fragRes = domClaim.frag(tSpan(), tB())
      rangeRes = domExtras.fragRange((p, m) => domExtras.show(p, m, () => true, () => tI()))
      insertRes = domExtras.fragInsert(() => tU())
      return null
    })

    const sentinel = (domClaim as Record<string, unknown>).HYDRATED
    expect(sentinel).toBeDefined()
    expect(Boolean(sentinel)).toBe(true)
    expect(fragRes).toBe(sentinel as Node)
    expect(rangeRes).toBe(sentinel as Node)
    expect(insertRes).toBe(sentinel as Node)
    dispose()
  })

  test('fallback() (|| and ??) keeps hydrated fragment children instead of mounting fallback', () => {
    for (const nullish of [false, true]) {
      const host = document.createElement('div')
      host.innerHTML = '<section><!--k[--><span>a</span><b>b</b><!--k]--></section>'
      const section = host.firstElementChild!
      const origSpan = section.querySelector('span')!
      const origB = section.querySelector('b')!
      const showKids = signal(true)
      const tSection = domIndex.template('<section><!--k[--><!--k]--></section>')
      const tSpan = domIndex.template('<span>a</span>')
      const tB = domIndex.template('<b>b</b>')
      const tFallback = domIndex.template('<p class="fb">empty</p>')

      const dispose = domIndex.hydrate(host, () => {
        const el = tSection()
        const start = el.firstChild!
        const end = domClaim.skipRange(start)
        const val = domExtras.fallback(
          () => (showKids.value ? domClaim.frag(tSpan(), tB()) : null),
          () => tFallback(),
          nullish,
        )
        domExtras.insert(el, val, end, start)
        return el
      })

      expect(section.querySelector('.fb')).toBeNull()
      expect(section.querySelector('span')).toBe(origSpan)
      expect(section.querySelector('b')).toBe(origB)

      // Switching to null swaps out the hydrated fragment and mounts fallback
      showKids.value = false
      expect(section.querySelector('span')).toBeNull()
      expect(section.querySelector('b')).toBeNull()
      expect(section.querySelector('.fb')?.textContent).toBe('empty')
      dispose()
    }
  })

  test('insertAll() handles arrays containing HYDRATED fragments without stringifying or deleting them', () => {
    const host = document.createElement('div')
    host.innerHTML = '<div><!--k[--><span>a</span><b>b</b><em>c</em><!--k]--></div>'
    const div = host.firstElementChild!
    const origSpan = div.querySelector('span')!
    const origB = div.querySelector('b')!
    const origEm = div.querySelector('em')!
    const tDiv = domIndex.template('<div><!--k[--><!--k]--></div>')
    const tSpan = domIndex.template('<span>a</span>')
    const tB = domIndex.template('<b>b</b>')
    const tEm = domIndex.template('<em>c</em>')
    const mode = signal<'list' | 'none'>('list')

    const dispose = domIndex.hydrate(host, () => {
      const el = tDiv()
      const start = el.firstChild!
      const end = domClaim.skipRange(start)
      domExtras.insert(el, () => (mode.value === 'list' ? [domClaim.frag(tSpan(), tB()), tEm()] : null), end, start)
      return el
    })

    expect(div.textContent).toBe('abc')
    expect(div.querySelector('span')).toBe(origSpan)
    expect(div.querySelector('b')).toBe(origB)
    expect(div.querySelector('em')).toBe(origEm)

    mode.value = 'none'
    expect(div.textContent).toBe('')
    dispose()
  })

  test('show() pauses hydration cursor while evaluating when() so children getter cannot steal SSR nodes', () => {
    const host = document.createElement('div')
    host.innerHTML = '<section><!--k[--><div class="wrap"><span>a</span><b>b</b></div><!--k]--></section><span id="sibling">keep</span>'
    const section = host.firstElementChild!
    const origWrap = section.querySelector('.wrap')!
    const origSpan = section.querySelector('span')!
    const origB = section.querySelector('b')!
    const origSibling = host.querySelector('#sibling')!
    const tSection = domIndex.template('<section><!--k[--><!--k]--></section>')
    const tWrap = domIndex.template('<div class="wrap"></div>')
    const tSpan = domIndex.template('<span>a</span>')
    const tB = domIndex.template('<b>b</b>')
    const tSibling = domIndex.template('<span id="sibling">keep</span>')
    const props = {
      get children() {
        return domClaim.frag(tSpan(), tB())
      },
    }
    let hydratingInWhen = true

    const dispose = domIndex.hydrate(host, () => {
      const el = tSection()
      const start = el.firstChild!
      domExtras.show(el, start, () => {
        hydratingInWhen = domIndex.isHydrating()
        return props.children
      }, () => {
        const w = tWrap()
        domExtras.insert(w, () => props.children, null, null)
        return w
      })
      const sib = tSibling()
      return domClaim.frag(el, sib)
    })

    expect(hydratingInWhen).toBe(false)
    expect(section.querySelectorAll('.wrap')).toHaveLength(1)
    expect(section.querySelector('.wrap')).toBe(origWrap)
    expect(section.querySelector('span')).toBe(origSpan)
    expect(section.querySelector('b')).toBe(origB)
    expect(host.querySelector('#sibling')).toBe(origSibling)
    dispose()
  })

  test('show() and inserter() clear unclaimed SSR range nodes when isHydrating() turned false (#575)', () => {
    const host = document.createElement('div')
    host.innerHTML = '<div><!--k[--><div class="wrap">ssr-show</div><!--k]--><!--k[--><p class="ins">ssr-ins</p><!--k]--></div>'
    const div = host.firstElementChild!
    const tDiv = domIndex.template('<div><!--k[--><!--k]--><!--k[--><!--k]--></div>')
    const tWrap = domIndex.template('<div class="wrap">fresh-show</div>')
    const tIns = domIndex.template('<p class="ins">fresh-ins</p>')

    const dispose = domIndex.hydrate(host, () => {
      const el = tDiv()
      const s1 = el.childNodes[0]!
      const e1 = domClaim.skipRange(s1)!
      const s2 = e1.nextSibling!
      const e2 = domClaim.skipRange(s2)!
      // Simulate hydration turning off before child show/insert run
      domIndex.moveCursor(false, null)
      domExtras.show(el, s1, () => true, () => tWrap())
      domExtras.insert(el, () => tIns(), e2, s2)
      return el
    })

    expect([...div.querySelectorAll('.wrap')].map(n => n.textContent)).toEqual(['fresh-show'])
    expect([...div.querySelectorAll('.ins')].map(n => n.textContent)).toEqual(['fresh-ins'])
    dispose()
  })

  test('loop() pauses hydration cursor while evaluating each() so JSX items inside the list expression cannot steal outer SSR nodes', () => {
    const host = document.createElement('div')
    host.innerHTML = '<ul><li><span>One</span></li></ul><span id="after">keep</span>'
    const origAfter = host.querySelector('#after')!
    const tUl = domIndex.template('<ul></ul>')
    const tLi = domIndex.template('<li></li>')
    const tSpan = domIndex.template('<span>One</span>')
    const tAfter = domIndex.template('<span id="after">keep</span>')
    let hydratingInEach = true

    const dispose = domIndex.hydrate(host, () => {
      const ul = tUl()
      domLoop.loop(ul, null, () => {
        hydratingInEach = domIndex.isHydrating()
        // Evaluating JSX inside each() must NOT steal #after from the outer hydration cursor
        return [{ id: 1, label: tSpan() }]
      }, x => x.id, (item) => {
        const li = tLi()
        domExtras.insert(li, () => item.value.label, null, null)
        return li
      })
      const after = tAfter()
      return domClaim.frag(ul, after)
    })

    expect(hydratingInEach).toBe(false)
    expect(host.querySelector('#after')).toBe(origAfter)
    expect(host.querySelector('ul li')?.textContent).toBe('One')
    dispose()
  })
})

describe('Phase 2: loop, select, setStyle, MathML/SVG, spread, Suspense reseed, island, endMarker', () => {
  const origWarn = console.warn
  beforeEach(() => {
    GlobalRegistrator.register()
  })
  afterEach(async () => {
    console.warn = origWarn
    await GlobalRegistrator.unregister()
  })

  test('makeRow() restores currentOwner to undefined so keyFn for row i + 1 never leaks into row i owner', () => {
    const ul = document.createElement('ul')
    const keyOwners: unknown[] = []
    const dispose = root((stop) => {
      domLoop.loop(
        ul,
        null,
        () => ['a', 'b', 'c'],
        (item) => {
          keyOwners.push(getOwner())
          return item
        },
        item => document.createTextNode(item.value),
      )
      return stop
    })

    expect(keyOwners).toEqual([undefined, undefined, undefined])
    dispose()
  })

  test('loop() warns in dev on duplicate keys during full-replace and hydrated initial mount', () => {
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }

    // 1. Full replacement fast path
    const ul = document.createElement('ul')
    const items = signal(['a', 'b'])
    const d1 = root((stop) => {
      domLoop.loop(ul, null, () => items.value, x => x, () => document.createElement('li'))
      return stop
    })
    expect(warnings).toEqual([])
    items.value = ['x', 'x']
    expect(warnings.filter(w => w.includes('duplicate key "x"'))).toHaveLength(1)
    d1()

    // 2. Hydrated initial mount with duplicate keys
    warnings.length = 0
    const host = document.createElement('div')
    host.innerHTML = '<ul><li>a</li><li>a</li></ul>'
    const tUl = domIndex.template('<ul></ul>')
    const tLi = domIndex.template('<li>a</li>')
    const d2 = domIndex.hydrate(host, () => {
      const el = tUl()
      domLoop.loop(el, null, () => ['a', 'a'], x => x, () => tLi())
      return el
    })
    expect(warnings.filter(w => w.includes('duplicate key "a"'))).toHaveLength(1)
    d2()
  })

  test('setProp delegates <select multiple> array values to setSelectValues, and loop re-syncs select value when options update', () => {
    // 1. setProp on <select multiple> with array value
    const multi = document.createElement('select')
    multi.multiple = true
    const mOpts = signal<string[]>(['a', 'b', 'c'])
    const d1 = root((stop) => {
      domLoop.loop(multi, null, () => mOpts.value, x => x, (item) => {
        const opt = document.createElement('option')
        opt.value = item.value
        opt.textContent = item.value
        return opt
      })
      domAttrs.setProp(multi, 'value', ['a', 'c'])
      return stop
    })
    expect([...multi.options].map(o => o.selected)).toEqual([true, false, true])

    // Dynamic option update preserves bound multiple selection
    mOpts.value = ['b', 'c', 'd', 'a']
    expect([...multi.options].map(o => `${o.value}:${o.selected}`)).toEqual(['b:false', 'c:true', 'd:false', 'a:true'])
    d1()

    // 2. Single <select> with dynamic options arriving after value is bound
    const single = document.createElement('select')
    const sOpts = signal<string[]>([])
    const selected = signal('b')
    const d2 = root((stop) => {
      domLoop.loop(single, null, () => sOpts.value, x => x, (item) => {
        const opt = document.createElement('option')
        opt.value = item.value
        opt.textContent = item.value
        return opt
      })
      domIndex.effect(() => domAttrs.setProp(single, 'value', selected.value))
      return stop
    })
    sOpts.value = ['a', 'b', 'c']
    expect(single.value).toBe('b')
    d2()
  })

  test('setStyle removes style attribute on {} and "" and skips CSSOM reads/writes during initial hydration', () => {
    // 1. {} and "" remove empty style attribute
    const el = document.createElement('div')
    domAttrs.setStyle(el, { color: 'red' })
    expect(el.getAttribute('style')).not.toBeNull()
    domAttrs.setStyle(el, {})
    expect(el.hasAttribute('style')).toBe(false)

    domAttrs.setStyle(el, 'color: blue;')
    expect(el.getAttribute('style')).not.toBeNull()
    domAttrs.setStyle(el, '')
    expect(el.hasAttribute('style')).toBe(false)

    // 2. Initial hydration skips CSSOM setProperty/item calls, but records prev for reactive diffs
    const host = document.createElement('div')
    host.innerHTML = '<div style="color: red; gap: 8px"></div>'
    const ssrDiv = host.firstElementChild as HTMLElement
    let setPropCalls = 0
    let itemCalls = 0
    const origSet = ssrDiv.style.setProperty.bind(ssrDiv.style)
    const origItem = ssrDiv.style.item.bind(ssrDiv.style)
    ssrDiv.style.setProperty = (p: string, v: string | null, prio?: string) => {
      setPropCalls++
      origSet(p, v, prio)
    }
    ssrDiv.style.item = (idx: number) => {
      itemCalls++
      return origItem(idx)
    }

    const styleSig = signal<Record<string, string | number>>({ color: 'red', gap: 8 })
    const tDiv = domIndex.template('<div></div>')
    const dispose = domIndex.hydrate(host, () => {
      const node = tDiv() as HTMLElement
      domIndex.effect(() => domAttrs.setStyle(node, styleSig.value))
      return node
    })

    expect(setPropCalls).toBe(0)
    expect(itemCalls).toBe(0)

    // Subsequent update diffs cleanly against recorded prev
    styleSig.value = { color: 'green' }
    expect(ssrDiv.style.color).toBe('green')
    expect(ssrDiv.style.gap).toBe('')
    dispose()

    // 3. When client state at hydration differs from SSR (e.g. module signal surviving a <Region> swap), setStyle applies it
    const mismatchStrHost = document.createElement('div')
    mismatchStrHost.innerHTML = '<div></div>'
    const strDiv = mismatchStrHost.firstElementChild as HTMLElement
    const strSig = signal('transform: rotate(90deg);')
    const disposeStr = domIndex.hydrate(mismatchStrHost, () => {
      const node = tDiv() as HTMLElement
      domIndex.effect(() => domAttrs.setStyle(node, strSig.value))
      return node
    })
    expect(strDiv.style.transform).toBe('rotate(90deg)')
    disposeStr()

    const mismatchObjHost = document.createElement('div')
    mismatchObjHost.innerHTML = '<div style="color: red"></div>'
    const objDiv = mismatchObjHost.firstElementChild as HTMLElement
    const objSig = signal<Record<string, string>>({ color: 'blue', opacity: '0.5' })
    const disposeObj = domIndex.hydrate(mismatchObjHost, () => {
      const node = tDiv() as HTMLElement
      domIndex.effect(() => domAttrs.setStyle(node, objSig.value))
      return node
    })
    expect(objDiv.style.color).toBe('blue')
    expect(objDiv.style.opacity).toBe('0.5')
    disposeObj()
  })

  test('template() supports namespace mode (0 HTML, 1/true SVG, 2 MathML) and hydrates mixed-case SVG tags via localName', () => {
    // Mixed-case SVG tag hydration via localName
    const host = document.createElement('div')
    host.innerHTML = '<svg><linearGradient id="g1"><stop offset="0%"></stop></linearGradient></svg>'
    const origGrad = host.querySelector('svg')!.firstElementChild!
    const tSvg = domIndex.template('<svg></svg>')
    const tGrad = domIndex.template('<linearGradient id="g1"><stop offset="0%"></stop></linearGradient>', 1)
    let hydratedGrad!: Element
    const warnings: string[] = []
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }

    const dispose = domIndex.hydrate(host, () => {
      const svg = tSvg()
      domIndex.moveCursor(true, svg.firstChild)
      hydratedGrad = tGrad() as Element
      return svg
    })

    expect(hydratedGrad).toBe(origGrad)
    expect(warnings).toEqual([])
    dispose()

    // MathML mode (ns = 2) parses inside <math> wrapper
    const origCreate = document.createElement.bind(document)
    const seenTemplates: string[] = []
    document.createElement = ((tag: string) => {
      const el = origCreate(tag)
      if (tag === 'template') {
        const desc = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML')!
        Object.defineProperty(el, 'innerHTML', {
          set(v: string) {
            seenTemplates.push(v)
            desc.set!.call(this, v)
          },
          get() { return desc.get!.call(this) },
        })
      }
      return el
    }) as typeof document.createElement
    try {
      const tMath = domIndex.template('<mi>x</mi>', 2)
      const mi = tMath() as Element
      expect(mi.localName).toBe('mi')
      expect(seenTemplates).toContain('<math><mi>x</mi></math>')
    }
    finally {
      document.createElement = origCreate
    }
  })

  test('spreadApplier clears lastRef when ref is removed so re-adding the same ref invokes it again', () => {
    const el = document.createElement('div')
    const calls: Element[] = []
    const myRef = (node: Element) => { calls.push(node) }
    const includeRef = signal(true)

    const dispose = root((stop) => {
      domExtras.spread(el, () => (includeRef.value ? { id: 'a', ref: myRef } : { id: 'a' }))
      return stop
    })

    expect(calls).toEqual([el])
    includeRef.value = false
    expect(calls).toEqual([el])
    includeRef.value = true
    expect(calls).toEqual([el, el])
    dispose()
  })

  test('PRUNELLE_STREAM_SCRIPT calls Symbol.for("pru.reseed") on template content before replacing placeholder', async () => {
    const sym = Symbol.for('pru.reseed')
    const globals = globalThis as unknown as Record<symbol, ((root?: ParentNode) => void) | undefined>
    const orig = globals[sym]
    const seenIslands: string[] = []
    try {
      globals[sym] = (target?: ParentNode) => {
        for (const el of target?.querySelectorAll('pru-island[s]') ?? [])
          seenIslands.push(el.getAttribute('s') ?? '')
      }
      document.body.innerHTML = '<pru-s id="k-s-0">loading</pru-s>'
      new Function(PRUNELLE_STREAM_SCRIPT)()
      const tpl = document.createElement('template')
      tpl.dataset.ks = '0'
      tpl.innerHTML = '<pru-island s="[[&quot;id1&quot;,[],42]]"><p>ready</p></pru-island>'
      document.body.appendChild(tpl)
      await Bun.sleep(10)
      expect(seenIslands).toEqual(['[["id1",[],42]]'])
      expect(document.getElementById('k-s-0')).toBeNull()
      expect(document.querySelector('pru-island p')?.textContent).toBe('ready')
    }
    finally {
      if (orig === undefined) delete globals[sym]
      else globals[sym] = orig
    }
  })

  test('client:visible shares one IntersectionObserver per rootMargin and avoids getComputedStyle on regular children', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-vis-shared-'))
    const mounts: string[] = []
    ;(globalThis as Record<string, unknown>).__visShared = mounts
    const chunk = join(dir, 'vis.mjs')
    writeIslandChunk(chunk, `export default function Vis(p) { globalThis.__visShared.push(p.id); return null }`)
    const origGetComputedStyle = globalThis.getComputedStyle
    try {
      let ioCount = 0
      const callbacks = new Map<Element, (entries: { isIntersecting: boolean, target: Element }[]) => void>()
      ;(globalThis as Record<string, unknown>).IntersectionObserver = class {
        _cb: (entries: { isIntersecting: boolean, target: Element }[]) => void
        constructor(cb: (entries: { isIntersecting: boolean, target: Element }[]) => void) {
          ioCount++
          this._cb = cb
        }
        observe(target: Element) { callbacks.set(target, this._cb) }
        unobserve(target: Element) { callbacks.delete(target) }
        disconnect() { callbacks.clear() }
      }
      let styleCalls = 0
      globalThis.getComputedStyle = ((el: Element) => {
        styleCalls++
        return origGetComputedStyle(el)
      }) as typeof getComputedStyle

      defineIslandElement()

      const i1 = document.createElement('pru-island')
      i1.setAttribute('c', chunk)
      i1.setAttribute('h', 'visible')
      i1.setAttribute('p', '{"id":"one"}')
      i1.innerHTML = '<section id="s1">One</section>'

      const i2 = document.createElement('pru-island')
      i2.setAttribute('c', chunk)
      i2.setAttribute('h', 'visible')
      i2.setAttribute('p', '{"id":"two"}')
      i2.innerHTML = '<section id="s2">Two</section>'

      document.body.append(i1, i2)
      expect(ioCount).toBe(1)
      expect(styleCalls).toBe(0)

      const s2 = document.getElementById('s2')!
      callbacks.get(s2)!([{ isIntersecting: true, target: s2 }])
      await Bun.sleep(20)
      expect(mounts).toEqual(['two'])
      expect(callbacks.has(s2)).toBe(false)
      expect(callbacks.has(document.getElementById('s1')!)).toBe(true)
    }
    finally {
      globalThis.getComputedStyle = origGetComputedStyle
      delete (globalThis as Record<string, unknown>).__visShared
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('watchInteraction skips global window keydown listener when no [aria-keyshortcuts] exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-inter-key-'))
    const chunk = join(dir, 'noop.mjs')
    writeIslandChunk(chunk, `export default function Noop() { return null }`)
    const origAdd = globalThis.addEventListener
    let windowKeydownAdds = 0
    globalThis.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'keydown') windowKeydownAdds++
      return origAdd.call(globalThis, type, fn, opts)
    }) as typeof addEventListener
    try {
      defineIslandElement()

      const plain = document.createElement('pru-island')
      plain.setAttribute('c', chunk)
      plain.setAttribute('h', 'interaction')
      plain.innerHTML = '<button>click</button>'
      document.body.appendChild(plain)
      expect(windowKeydownAdds).toBe(0)

      const withShortcut = document.createElement('pru-island')
      withShortcut.setAttribute('c', chunk)
      withShortcut.setAttribute('h', 'interaction')
      withShortcut.innerHTML = '<button aria-keyshortcuts="Control+K">search</button>'
      document.body.appendChild(withShortcut)
      expect(windowKeydownAdds).toBe(1)
    }
    finally {
      globalThis.addEventListener = origAdd
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('show() and loop() accept optional endMarker trailing parameter and hydrate/update without skipRange()', () => {
    const host = document.createElement('div')
    host.innerHTML = '<div><!--k[--><span>shown</span><!--k]--><!--k[--><b>x</b><b>y</b><!--k]--></div>'
    const div = host.firstElementChild!
    const origSpan = div.querySelector('span')!
    const origBs = [...div.querySelectorAll('b')]
    const open = signal(true)
    const items = signal(['x', 'y'])
    const tDiv = domIndex.template('<div><!--k[--><!--k]--><!--k[--><!--k]--></div>')
    const tSpan = domIndex.template('<span>shown</span>')
    const tB = domIndex.template('<b> </b>')

    const dispose = domIndex.hydrate(host, () => {
      const el = tDiv()
      const showStart = el.childNodes[0]!
      const showEnd = el.childNodes[2]!
      const loopStart = el.childNodes[3]!
      const loopEnd = el.childNodes[6]!
      let showStartReads = 0
      let loopStartReads = 0
      const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'nextSibling')!
      Object.defineProperty(showStart, 'nextSibling', {
        configurable: true,
        get() { showStartReads++; return desc.get!.call(this) },
      })
      Object.defineProperty(loopStart, 'nextSibling', {
        configurable: true,
        get() { loopStartReads++; return desc.get!.call(this) },
      })
      domExtras.show(el, showStart, () => open.value, () => tSpan(), undefined, showEnd)
      domLoop.loop(el, loopStart, () => items.value, x => x, (item) => {
        const b = tB() as HTMLElement
        domIndex.effect(() => domIndex.setText(b.firstChild as Text, item.value))
        return b
      }, 0, loopEnd)
      // Without endMarker, skipRange() would read start.nextSibling an extra time before claimInsert/claimLoop.
      expect(showStartReads).toBe(2)
      expect(loopStartReads).toBe(1)
      return el
    })

    expect(div.querySelector('span')).toBe(origSpan)
    expect([...div.querySelectorAll('b')]).toEqual(origBs)
    open.value = false
    expect(div.querySelector('span')).toBeNull()
    items.value = ['y', 'z']
    expect([...div.querySelectorAll('b')].map(n => n.textContent)).toEqual(['y', 'z'])
    expect(div.querySelectorAll('b')[0]).toBe(origBs[1])
    dispose()
  })

  test('Row._b() chains plain row updaters, routes throwing updates to onEffectError, and falls back to domEffect on reactive store proxies', () => {
    const ul = document.createElement('ul')
    const items = signal([{ id: 1, a: 'alpha', b: 'one' }])
    const caught: { node: unknown, err: unknown }[] = []
    let failOn = ''
    let firstRow: unknown

    const dispose = root((stop) => {
      domLoop.loopClient(ul, () => items.value, r => r.id, (row) => {
        firstRow = row
        const li = document.createElement('li')
        const s1 = document.createTextNode('')
        const s2 = document.createTextNode('')
        li.append(s1, document.createTextNode(':'), s2)
        const r = row as typeof row & { _b: (fn: (v: { id: number, a: string, b: string }) => void) => void }
        r._b((v) => {
          if (v.a === failOn) throw new Error('boom')
          domIndex.setText(s1, v.a)
        })
        r._b(v => domIndex.setText(s2, v.b))
        return li
      })
      return stop
    })

    expect(ul.textContent).toBe('alpha:one')
    items.value = [{ id: 1, a: 'beta', b: 'two' }]
    expect(ul.textContent).toBe('beta:two')

    failOn = 'bad'
    onEffectError((node, err) => { caught.push({ node, err }); return true })
    try {
      items.value = [{ id: 1, a: 'bad', b: 'three' }]
      expect(caught).toHaveLength(1)
      expect(caught[0]!.node).toBe(firstRow)
      expect((caught[0]!.err as Error).message).toBe('boom')
    }
    finally {
      onEffectError(() => false)
    }

    expect(() => {
      items.value = [{ id: 1, a: 'bad', b: 'four' }]
    }).toThrow('boom')
    dispose()

    // Reactive store proxy rows must fall back to domEffect so in-place property mutations still update the DOM.
    const storeUl = document.createElement('ul')
    const state = store({ list: [{ id: 1, label: 'init' }] })
    const disposeStore = root((stop) => {
      domLoop.loopClient(storeUl, () => state.list, r => r.id, (row) => {
        const li = document.createElement('li')
        const txt = document.createTextNode('')
        li.appendChild(txt)
        ;(row as typeof row & { _b: (fn: (v: { id: number, label: string }) => void) => void })._b(v => domIndex.setText(txt, v.label))
        return li
      })
      return stop
    })
    expect(storeUl.textContent).toBe('init')
    state.list[0]!.label = 'mutated'
    expect(storeUl.textContent).toBe('mutated')
    disposeStore()
  })
})
