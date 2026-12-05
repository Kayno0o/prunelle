// Regression tests for Forgejo #67 (v0.5.3): DOM hydration, island interaction replay, actions, reactivity kernel, store, selector, and island prop serialization.

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileDom, compileSsr } from '../src/compiler/index'
import { actionStub, useAction } from '../src/dom/action'
import * as domClaim from '../src/dom/claim'
import * as domExtras from '../src/dom/extras'
import * as domIndex from '../src/dom/index'
const domCore = { ...domIndex, ...domClaim }
import { defineIslandElement } from '../src/dom/island'
import * as domLoop from '../src/dom/loop'
import { parseIslandProps } from '../src/dom/revive'
import { batch, computed, createOwner, disposeOwner, effect, onEffectError, root, runWithOwner, signal } from '../src/reactivity/index'
import { selector } from '../src/reactivity/selector'
import { _storeDepsSize, store } from '../src/reactivity/store'
import * as ssrRt from '../src/ssr/index'
import { writeIslandChunk } from './built-island'

function loadCompiled(code: string): (props: object) => unknown {
  const runtime: Record<string, unknown> = { ...domCore, ...domExtras, ...domLoop, ...ssrRt }
  const names = Object.keys(runtime)
  const body = code.replace(/^\s*import .*\n/gm, '').replace('export default function', 'return function')
  return new Function(...names.map(n => `__${n}`), 'signal', 'effect', body)(...names.map(n => runtime[n]), signal, effect)
}

describe('#67.1 root fragment hydration mismatch recovery', () => {
  const origWarn = console.warn
  beforeEach(() => {
    GlobalRegistrator.register()
    console.warn = () => {}
  })
  afterEach(async () => {
    console.warn = origWarn
    await GlobalRegistrator.unregister()
  })

  it('keeps all nodes attached when the first element of a root fragment mismatches', () => {
    const host = document.createElement('pru-island')
    host.innerHTML = '<p>stale</p>'
    document.body.appendChild(host)

    const a = signal('A1')
    const b = signal('B1')
    const tDiv = domCore.template('<div> </div>')
    const tSpan = domCore.template('<span> </span>')

    const dispose = domCore.hydrate(host, () => {
      const el1 = tDiv() as HTMLElement
      const el2 = tSpan() as HTMLElement
      effect(() => domCore.setText(el1.firstChild as Text, a.value))
      effect(() => domCore.setText(el2.firstChild as Text, b.value))
      return domCore.frag(el1, el2)
    })

    expect([...host.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:A1', 'SPAN:B1'])
    a.value = 'A2'
    b.value = 'B2'
    expect([...host.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:A2', 'SPAN:B2'])
    dispose()
  })

  it('keeps the first hydrated element and attaches the replacement when the second element mismatches', () => {
    const host = document.createElement('pru-island')
    host.innerHTML = '<div>first</div><p>wrong</p>'
    document.body.appendChild(host)
    const origDiv = host.querySelector('div')!

    const tDiv = domCore.template('<div>first</div>')
    const tSpan = domCore.template('<span>second</span>')

    const dispose = domCore.hydrate(host, () => domCore.frag(tDiv(), tSpan()))
    expect(host.querySelector('div')).toBe(origDiv)
    expect([...host.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:first', 'SPAN:second'])
    dispose()
  })

  it('mounts missing trailing siblings and empty containers for root fragments', () => {
    const partial = document.createElement('pru-island')
    partial.innerHTML = '<div>only</div>'
    document.body.appendChild(partial)
    const origDiv = partial.querySelector('div')!

    const tDiv = domCore.template('<div>only</div>')
    const tSpan = domCore.template('<span>added</span>')

    const d1 = domCore.hydrate(partial, () => domCore.frag(tDiv(), tSpan()))
    expect(partial.querySelector('div')).toBe(origDiv)
    expect([...partial.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:only', 'SPAN:added'])
    d1()

    const empty = document.createElement('pru-island')
    document.body.appendChild(empty)
    const d2 = domCore.hydrate(empty, () => domCore.frag(tDiv(), tSpan()))
    expect([...empty.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:only', 'SPAN:added'])
    d2()
  })

  it('preserves order when a root fragment has a matched conditional before a mismatched sibling', () => {
    const src = `
      export default function Pair({ open }) {
        return <><div>head</div>{open.value && <p>mid</p>}<span>tail</span></>
      }
    `
    const open = signal(true)
    const ssrHtml = (loadCompiled(compileSsr('Pair.tsx', src, { isIsland: true }).code)({ open }) as { __html: string }).__html
    const host = document.createElement('pru-island')
    host.innerHTML = ssrHtml.replace('<span>tail</span>', '<em>wrong</em>')
    document.body.appendChild(host)

    const Pair = loadCompiled(compileDom('Pair.tsx', src).code)
    const dispose = domCore.hydrate(host, () => Pair({ open }) as Node)

    expect([...host.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:head', 'P:mid', 'SPAN:tail'])
    open.value = false
    expect([...host.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:head', 'SPAN:tail'])
    open.value = true
    expect([...host.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DIV:head', 'P:mid', 'SPAN:tail'])
    dispose()
  })

  it('recovers a mismatched multi-node fragment row inside loop()', () => {
    const host = document.createElement('pru-island')
    host.innerHTML = '<dl><p>bad</p></dl>'
    document.body.appendChild(host)
    const dl = host.querySelector('dl')!

    const items = signal([{ id: 1, k: 'A', v: '1' }, { id: 2, k: 'B', v: '2' }])
    const tDt = domCore.template('<dt> </dt>')
    const tDd = domCore.template('<dd> </dd>')

    const dispose = domCore.hydrate(host, () => {
      const rootDl = domCore.template('<dl></dl>')() as HTMLElement
      domLoop.loop(rootDl, null, () => items.value, x => x.id, (item) => {
        const dt = tDt() as HTMLElement
        const dd = tDd() as HTMLElement
        effect(() => domCore.setText(dt.firstChild as Text, item.value.k))
        effect(() => domCore.setText(dd.firstChild as Text, item.value.v))
        return domCore.frag(dt, dd)
      })
      return rootDl
    })

    expect([...dl.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DT:A', 'DD:1', 'DT:B', 'DD:2'])
    items.value = [{ id: 2, k: 'B', v: '2' }]
    expect([...dl.children].map(el => `${el.tagName}:${el.textContent}`)).toEqual(['DT:B', 'DD:2'])
    dispose()
  })
})

describe('#67.2 runParentFirst error attribution and QUEUED flag clearing', () => {
  it('routes parent effect errors to the parent owner instead of a child <Catch> ahead in the queue', () => {
    const caughtByInner: unknown[] = []
    const caughtByOuter: unknown[] = []

    onEffectError((node, err) => {
      for (let o = node.o; o !== undefined; o = o.o) {
        if (o.eh !== undefined) {
          o.eh(err)
          return true
        }
      }
      return false
    })

    const childTrigger = signal(0)
    const parentTrigger = signal(0)
    const outerOwner = createOwner(undefined)
    outerOwner.eh = err => caughtByOuter.push(err)

    runWithOwner(outerOwner, () => {
      effect(() => {
        if (parentTrigger.value > 0)
          throw new Error('parent boom')
        const innerOwner = createOwner()
        innerOwner.eh = err => caughtByInner.push(err)
        runWithOwner(innerOwner, () => {
          effect(() => {
            void childTrigger.value
          })
        })
      })
    })

    // Enqueue child BEFORE parent in the same flush round!
    batch(() => {
      childTrigger.value = 1
      parentTrigger.value = 1
    })

    expect(caughtByInner).toEqual([])
    expect(caughtByOuter.map(e => (e as Error).message)).toEqual(['parent boom'])
    disposeOwner(outerOwner)
  })

  it('rethrows uncaught parent errors even when child sits inside <Catch> ahead in the queue', () => {
    const caughtByInner: unknown[] = []
    onEffectError((node, err) => {
      for (let o = node.o; o !== undefined; o = o.o) {
        if (o.eh !== undefined) {
          o.eh(err)
          return true
        }
      }
      return false
    })

    const childTrigger = signal(0)
    const parentTrigger = signal(0)

    const dispose = root((stop) => {
      effect(() => {
        if (parentTrigger.value > 0)
          throw new Error('uncaught parent')
        const innerOwner = createOwner()
        innerOwner.eh = err => caughtByInner.push(err)
        runWithOwner(innerOwner, () => {
          effect(() => {
            void childTrigger.value
          })
        })
      })
      return stop
    })

    expect(() => {
      batch(() => {
        childTrigger.value = 1
        parentTrigger.value = 1
      })
    }).toThrow('uncaught parent')
    expect(caughtByInner).toEqual([])
    dispose()
  })

  it('clears F.QUEUED when runParentFirst runs an ancestor queued for the next round', () => {
    const a = signal(0)
    const b = signal(0)
    const c = signal(0)
    let parentRuns = 0

    const dispose = root((stop) => {
      // Earlier sibling writes to `b` (queuing parent for next round with F.QUEUED) while `c` is in current round
      effect(() => {
        if (a.value > 0)
          b.value = a.value
      })
      effect(() => {
        void b.value
        parentRuns++
        effect(() => {
          void c.value
        })
      })
      return stop
    })

    expect(parentRuns).toBe(1)
    batch(() => {
      a.value = 1
      c.value = 1
    })
    expect(parentRuns).toBe(2)

    // Subsequent writes to `b` still enqueue and run parent cleanly
    b.value = 2
    expect(parentRuns).toBe(3)
    dispose()
  })
})

describe('#67.3 $hydrate="interaction" native control click replay', () => {
  it('toggles checkboxes, details/summary, and submits forms once after hydration instead of double-toggling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-v053-inter-'))
    const chunk = join(dir, 'controls.mjs')
    const log: string[] = []
    ;(globalThis as Record<string, unknown>).__pruCtrlV053 = {
      template: domCore.template,
      delegate: domCore.delegate,
      on: domCore.on,
      log,
    }
    writeIslandChunk(chunk, `
      await new Promise(r => setTimeout(r, 15))
      export default function Controls() {
        const { template, delegate, on, log } = globalThis.__pruCtrlV053
        delegate(['click'])
        const wrap = template('<div><input type="checkbox"><details><summary>More</summary><p>body</p></details><form><button type="submit">Send</button></form><button type="button" class="plain">Hit</button></div>')()
        const cb = wrap.querySelector('input')
        const sum = wrap.querySelector('summary')
        const form = wrap.querySelector('form')
        const plain = wrap.querySelector('.plain')
        cb.$$click = () => log.push('cb-click:' + cb.checked)
        on(cb, 'change', () => log.push('cb-change:' + cb.checked))
        sum.$$click = () => log.push('sum-click')
        on(form, 'submit', (e) => { e.preventDefault(); log.push('form-submit') })
        plain.$$click = () => log.push('plain-click')
        return wrap
      }
    `)

    GlobalRegistrator.register()
    try {
      defineIslandElement()

      const makeIsland = () => {
        const island = document.createElement('pru-island')
        island.setAttribute('c', chunk)
        island.setAttribute('h', 'interaction')
        island.innerHTML = '<div><input type="checkbox"><details><summary>More</summary><p>body</p></details><form><button type="submit">Send</button></form><button type="button" class="plain">Hit</button></div>'
        document.body.appendChild(island)
        return island
      }

      // 1. Checkbox toggles once -> ends checked=true and fires hydrated handlers
      const i1 = makeIsland()
      const cb = i1.querySelector('input') as HTMLInputElement
      expect(cb.checked).toBe(false)
      cb.click()
      expect(cb.checked).toBe(false) // prevented until hydration replays
      await new Promise(r => setTimeout(r, 40))
      expect(cb.checked).toBe(true)
      expect(log).toContain('cb-click:true')
      expect(log).toContain('cb-change:true')

      // 2. <details><summary> toggles once -> ends open=true
      const i2 = makeIsland()
      const det = i2.querySelector('details') as HTMLDetailsElement
      const sum = i2.querySelector('summary') as HTMLElement
      expect(det.open).toBe(false)
      sum.click()
      expect(det.open).toBe(false)
      await new Promise(r => setTimeout(r, 40))
      expect(det.open).toBe(true)
      expect(log).toContain('sum-click')

      // 3. Form submit button triggers hydrated onSubmit once
      const i3 = makeIsland()
      const subBtn = i3.querySelector('button[type="submit"]') as HTMLButtonElement
      subBtn.click()
      await new Promise(r => setTimeout(r, 40))
      expect(log.filter(x => x === 'form-submit')).toHaveLength(1)

      // 4. Plain <button type="button"> still replays cleanly once
      const i4 = makeIsland()
      const plainBtn = i4.querySelector('.plain') as HTMLButtonElement
      plainBtn.click()
      await new Promise(r => setTimeout(r, 40))
      expect(log.filter(x => x === 'plain-click')).toHaveLength(1)
    }
    finally {
      delete (globalThis as Record<string, unknown>).__pruCtrlV053
      await GlobalRegistrator.unregister()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('#67.4 useAction callback isolation & same-document hash redirect', () => {
  it('does not set error or call onError when onSuccess throws (sync or async)', async () => {
    const errors: unknown[] = []
    const okAction = Object.assign(
      async () => ({ ok: true as const, data: { saved: true } }),
      { url: '/_pru/action/ok', toString: () => '/_pru/action/ok' },
    )

    const syncForm = useAction(okAction, {
      onSuccess() {
        throw new Error('sync callback boom')
      },
      onError(res) {
        errors.push(res)
      },
    })

    await expect(syncForm.submit(undefined as never)).rejects.toThrow('sync callback boom')
    expect(syncForm.pending.value).toBe(false)
    expect(syncForm.error.value).toBe('')
    expect(syncForm.data.value).toEqual({ saved: true })
    expect(errors).toEqual([])

    const asyncForm = useAction(okAction, {
      async onSuccess() {
        await Promise.resolve()
        throw new Error('async callback boom')
      },
      onError(res) {
        errors.push(res)
      },
    })

    await expect(asyncForm.submit(undefined as never)).rejects.toThrow('async callback boom')
    expect(asyncForm.pending.value).toBe(false)
    expect(asyncForm.error.value).toBe('')
    expect(asyncForm.data.value).toEqual({ saved: true })
    expect(errors).toEqual([])
  })

  it('does not invoke onError a second time or clobber fieldErrors when onError throws', async () => {
    let calls = 0
    const failAction = Object.assign(
      async () => ({ ok: false as const, status: 422, error: 'Bad input', fieldErrors: { email: 'Invalid' } }),
      { url: '/_pru/action/fail', toString: () => '/_pru/action/fail' },
    )

    const form = useAction(failAction, {
      onError() {
        calls++
        throw new Error('onError exploded')
      },
    })

    await expect(form.submit(undefined as never)).rejects.toThrow('onError exploded')
    expect(calls).toBe(1)
    expect(form.pending.value).toBe(false)
    expect(form.error.value).toBe('Bad input')
    expect(form.fieldErrors.value).toEqual({ email: 'Invalid' })
  })

  it('settles actionStub on same-document hash redirects so form.pending does not stay stuck at true', async () => {
    const origFetch = globalThis.fetch
    const origLocation = (globalThis as { location?: unknown }).location
    const assigned: string[] = []
    ;(globalThis as { location?: unknown }).location = {
      href: 'http://localhost/posts/1?tab=info',
      assign: (u: string) => assigned.push(u),
    }

    try {
      // 1. Pure hash redirect `#comments`
      globalThis.fetch = (async () => new Response(null, { status: 204, headers: { 'x-pru-redirect': '#comments' } })) as unknown as typeof fetch
      const form1 = useAction(actionStub('/_pru/action/hash1'))
      const r1 = await form1.submit({})
      expect(r1?.ok).toBe(true)
      expect(form1.pending.value).toBe(false)
      expect(assigned.at(-1)).toBe('#comments')

      // 2. Same pathname + search with hash `/posts/1?tab=info#top`
      globalThis.fetch = (async () => new Response(null, { status: 204, headers: { 'x-pru-redirect': '/posts/1?tab=info#top' } })) as unknown as typeof fetch
      const form2 = useAction(actionStub('/_pru/action/hash2'))
      const r2 = await form2.submit({})
      expect(r2?.ok).toBe(true)
      expect(form2.pending.value).toBe(false)
      expect(assigned.at(-1)).toBe('/posts/1?tab=info#top')

      // 3. Different path with hash `/posts/2#top` still stays pending (unloads page)
      globalThis.fetch = (async () => new Response(null, { status: 204, headers: { 'x-pru-redirect': '/posts/2#top' } })) as unknown as typeof fetch
      const settled = await Promise.race([actionStub('/_pru/action/other')({}), Bun.sleep(20).then(() => 'pending')])
      expect(settled).toBe('pending')
      expect(assigned.at(-1)).toBe('/posts/2#top')
    }
    finally {
      globalThis.fetch = origFetch
      ;(globalThis as { location?: unknown }).location = origLocation
    }
  })
})

describe('#67.5 store unwatched signal cleanup & frozen nested objects', () => {
  it('evicts unwatched key signals from depsCache when their last subscriber detaches', () => {
    const state = store<Record<string, number>>({})
    for (let i = 0; i < 200; i++) {
      const k = `dyn_${i}`
      const stop = effect(() => { void state[k] })
      expect(_storeDepsSize(state)).toBe(1)
      stop()
      expect(_storeDepsSize(state)).toBe(0)
    }

    // Unobserved computed reads do not leak per-key signals either, yet still invalidate on write
    const c = computed(() => state.missing ?? -1)
    expect(c.value).toBe(-1)
    expect(_storeDepsSize(state)).toBe(0)
    state.missing = 99
    expect(c.value).toBe(99)
  })

  it('returns raw values for frozen / non-configurable non-writable nested objects without Proxy TypeError', () => {
    const nested = Object.freeze({ label: 'immutable' })
    const frozen = Object.freeze({ nested })
    const s = store(frozen)
    expect(s.nested).toBe(nested)
    expect(s.nested.label).toBe('immutable')

    const obj: { fixed?: { n: number }, mutable: { n: number } } = { mutable: { n: 1 } }
    const fixedVal = { n: 42 }
    Object.defineProperty(obj, 'fixed', { value: fixedVal, writable: false, configurable: false, enumerable: true })
    const s2 = store(obj)
    expect(s2.fixed).toBe(fixedVal)
    expect(s2.mutable).not.toBe(obj.mutable)
  })
})

describe('#67.6 selector glitch-free reads', () => {
  it('returns fresh values inside batch() immediately after mutating the source signal', () => {
    const selected = signal(1)
    const sel = selector(() => selected.value)
    const results: boolean[] = []

    batch(() => {
      selected.value = 2
      results.push(sel.is(1), sel.is(2))
      selected.value = 3
      results.push(sel.is(2), sel.is(3))
    })

    expect(results).toEqual([false, true, false, true])
  })

  it('reconciles new effects created inside batch() cleanly, including when source reverts before batch end', () => {
    const selected = signal(1)
    const sel = selector(() => selected.value)
    const seenKeep: boolean[] = []
    const seenRevert: boolean[] = []
    let stop1!: () => void
    let stop2!: () => void

    batch(() => {
      selected.value = 2
      stop1 = effect(() => {
        seenKeep.push(sel.is(2))
      })
    })
    expect(seenKeep).toEqual([true])

    batch(() => {
      selected.value = 3
      stop2 = effect(() => {
        seenRevert.push(sel.is(3))
      })
      selected.value = 2
    })
    expect(seenRevert).toEqual([true, false])

    stop1()
    stop2()
  })

  it('returns fresh values to an earlier-registered effect running before selector effect in the same flush', () => {
    const trigger = signal(0)
    const selected = signal(1)
    const sel = selector(() => selected.value)
    const observed: string[] = []

    const label = computed(() => `${trigger.value}:${sel.is(2)}`)
    const stop = effect(() => {
      observed.push(label.value)
    })
    expect(observed).toEqual(['0:false'])

    batch(() => {
      trigger.value = 1
      selected.value = 2
    })
    // Never glitches with '1:false'
    expect(observed).toEqual(['0:false', '1:true'])
    stop()
  })
})

describe('#67.7 island prop serialization rejects unsupported non-plain objects', () => {
  it('throws clear TypeError for Uint8Array, ArrayBuffer, Error, and class instances instead of silently corrupting', () => {
    class CustomToken {
      id = 1
    }

    expect(() => ssrRt.ssrIsland('/_pru/a.js', () => '<div/>', { bytes: new Uint8Array([1, 2, 3]) }))
      .toThrow(/prunelle: island prop "bytes" \(Uint8Array\) cannot be serialized/)
    expect(() => ssrRt.ssrIsland('/_pru/a.js', () => '<div/>', { buf: new ArrayBuffer(8) }))
      .toThrow(/prunelle: island prop "buf" \(ArrayBuffer\) cannot be serialized/)
    expect(() => ssrRt.ssrIsland('/_pru/a.js', () => '<div/>', { err: new Error('oops') }))
      .toThrow(/prunelle: island prop "err" \(Error\) cannot be serialized/)
    expect(() => ssrRt.ssrIsland('/_pru/a.js', () => '<div/>', { token: new CustomToken() }))
      .toThrow(/prunelle: island prop "token" \(CustomToken\) cannot be serialized/)
    expect(() => ssrRt.ssrIsland('/_pru/a.js', () => '<div/>', { nested: { items: [new Int32Array([4])] } }))
      .toThrow(/prunelle: island prop "0" \(Int32Array\) cannot be serialized/)
  })

  it('still serializes and revives null-prototype objects and all supported tagged types', () => {
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { x: 1 })
    const html = ssrRt.ssrIsland('/_pru/ok.js', () => '<div/>', {
      nullProto,
      date: new Date('2026-01-01T00:00:00.000Z'),
      big: 42n,
    }, undefined, true)
    const match = /<script type="application\/json" data-pru-props>([\s\S]*?)<\/script>/.exec(html)
    const parsed = parseIslandProps(match![1]!) as { nullProto: { x: number }, date: Date, big: bigint }
    expect(parsed.nullProto).toEqual({ x: 1 })
    expect(parsed.date.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(parsed.big).toBe(42n)
  })
})

describe('#67.8 minor DOM and reactivity fixes', () => {
  beforeEach(() => GlobalRegistrator.register())
  afterEach(async () => await GlobalRegistrator.unregister())

  it('loop() removeRow tolerates an externally detached row node without throwing NotFoundError', () => {
    const ul = document.createElement('ul')
    document.body.appendChild(ul)
    const items = signal(['a', 'b', 'c'])
    const tLi = domCore.template('<li> </li>')

    const dispose = root((stop) => {
      domLoop.loop(ul, null, () => items.value, x => x, (item) => {
        const li = tLi() as HTMLElement
        effect(() => domCore.setText(li.firstChild as Text, item.value))
        return li
      })
      return stop
    })

    // Externally detach the middle <li> before loop removes it
    ul.children[1]!.remove()
    expect(() => { items.value = ['a', 'c'] }).not.toThrow()
    expect([...ul.children].map(el => el.textContent)).toEqual(['a', 'c'])
    dispose()
  })

  it('spread() preserves static delegated handlers when removing a spread event key or disposing', () => {
    const calls: string[] = []
    const btn1 = document.createElement('button') as HTMLButtonElement & { $$click?: (e: Event) => void }
    const staticBefore = () => calls.push('static-before')
    const spreadHandler = () => calls.push('spread')
    btn1.$$click = staticBefore
    domCore.delegate(['click'])
    document.body.appendChild(btn1)

    const props1 = signal<Record<string, unknown>>({ onClick: spreadHandler })
    const stop1 = root((stop) => {
      domExtras.spread(btn1, () => props1.value)
      return stop
    })

    btn1.click()
    expect(calls).toEqual(['spread'])
    // Removing onClick from spread restores staticBefore instead of deleting $$click
    props1.value = {}
    btn1.click()
    expect(calls).toEqual(['spread', 'static-before'])
    stop1()

    // Static handler assigned AFTER spread must not be overwritten or clobbered on removal/cleanup
    const calls2: string[] = []
    const btn2 = document.createElement('button') as HTMLButtonElement & { $$click?: (e: Event) => void }
    const staticAfter = () => calls2.push('static-after')
    document.body.appendChild(btn2)

    const props2 = signal<Record<string, unknown>>({ onClick: () => calls2.push('spread-1') })
    const stop2 = root((stop) => {
      domExtras.spread(btn2, () => props2.value)
      return stop
    })
    btn2.$$click = staticAfter

    props2.value = { onClick: () => calls2.push('spread-2') }
    btn2.click()
    expect(calls2).toEqual(['static-after'])

    props2.value = {}
    btn2.click()
    expect(calls2).toEqual(['static-after', 'static-after'])

    stop2()
    btn2.click()
    expect(calls2).toEqual(['static-after', 'static-after', 'static-after'])
  })

  it('disposeOwner unlinks a disposed ComputedNode from its external subscribers', () => {
    const src = signal(1)
    let innerComp!: ReturnType<typeof computed<number>>
    const innerOwner = createOwner(undefined)
    runWithOwner(innerOwner, () => {
      innerComp = computed(() => src.value * 2)
    })

    const outer = signal(0)
    const seen: number[] = []
    const stopOuter = effect(() => {
      seen.push(outer.value + innerComp.value)
    })

    expect((innerComp as unknown as { s?: unknown }).s).toBeDefined()
    disposeOwner(innerOwner)

    // Disposed computed has no remaining subscriber links
    expect((innerComp as unknown as { s?: unknown }).s).toBeUndefined()
    expect((innerComp as unknown as { st?: unknown }).st).toBeUndefined()

    // External effect still responds cleanly to its other dependencies
    outer.value = 10
    expect(seen).toEqual([2, 12])
    stopOuter()
  })
})
