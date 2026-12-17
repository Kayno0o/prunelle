import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import * as domAttrs from '../src/dom/attrs'
import * as domExtras from '../src/dom/extras'
import * as domCore from '../src/dom/index'
import * as domLoop from '../src/dom/loop'
import { effect, onCleanup, root, signal } from '../src/reactivity/index'
import { store } from '../src/reactivity/store'

describe('Track B: DOM runtime performance & reactivity polish', () => {
  describe('1. delegated dispatch defers Object.defineProperty(event, "currentTarget")', () => {
    beforeEach(() => GlobalRegistrator.register())
    afterEach(async () => await GlobalRegistrator.unregister())

    it('skips Object.defineProperty when no element in composedPath has a delegated handler', () => {
      domCore.delegate(['click'])
      const div = document.createElement('div')
      const span = document.createElement('span')
      div.appendChild(span)
      document.body.appendChild(div)

      const origDefine = Object.defineProperty
      let currentTargetDefs = 0
      Object.defineProperty = ((obj: object, prop: PropertyKey, desc: PropertyDescriptor) => {
        if (prop === 'currentTarget')
          currentTargetDefs++
        return origDefine(obj, prop, desc)
      }) as typeof Object.defineProperty

      try {
        span.click()
        expect(currentTargetDefs).toBe(0)
      }
      finally {
        Object.defineProperty = origDefine
      }
    })

    it('defines currentTarget once when handlers match, preserves bubbling/batching/stopPropagation, and cleans up after throws', () => {
      domCore.delegate(['click'])
      const parent = document.createElement('div') as HTMLDivElement & { $$click?: (e: Event) => void }
      const child = document.createElement('button') as HTMLButtonElement & { $$click?: (e: Event) => void }
      parent.appendChild(child)
      document.body.appendChild(parent)

      const origDefine = Object.defineProperty
      let currentTargetDefs = 0
      Object.defineProperty = ((obj: object, prop: PropertyKey, desc: PropertyDescriptor) => {
        if (prop === 'currentTarget')
          currentTargetDefs++
        return origDefine(obj, prop, desc)
      }) as typeof Object.defineProperty

      try {
        const seenTargets: unknown[] = []
        const a = signal(0)
        const b = signal(0)
        let effectRuns = 0
        const stop = effect(() => {
          void (a.value + b.value)
          effectRuns++
        })
        expect(effectRuns).toBe(1)

        let lastEvent: Event | undefined
        child.$$click = (e: Event) => {
          lastEvent = e
          seenTargets.push(e.currentTarget)
          a.value = 1
          b.value = 2
        }
        parent.$$click = (e: Event) => {
          seenTargets.push(e.currentTarget)
        }

        child.click()
        expect(currentTargetDefs).toBe(1)
        expect(seenTargets).toEqual([child, parent])
        // Batched inside handler: a and b updated in one effect run
        expect(effectRuns).toBe(2)
        expect(Object.getOwnPropertyDescriptor(lastEvent!, 'currentTarget')).toBeUndefined()

        // stopPropagation stops parent from running
        seenTargets.length = 0
        child.$$click = (e: Event) => {
          seenTargets.push(e.currentTarget)
          e.stopPropagation()
        }
        child.click()
        expect(seenTargets).toEqual([child])

        // Throwing handler still cleans up currentTarget and propagates first error
        let thrownEvent: Event | undefined
        const windowErrors: unknown[] = []
        const onWinErr = (ev: Event) => {
          windowErrors.push((ev as ErrorEvent).error)
          ev.preventDefault()
        }
        window.addEventListener('error', onWinErr)
        child.$$click = (e: Event) => {
          thrownEvent = e
          throw new Error('child-fail')
        }
        parent.$$click = () => {
          seenTargets.push('parent-after-throw')
        }
        child.click()
        window.removeEventListener('error', onWinErr)
        expect((windowErrors[0] as Error | undefined)?.message).toBe('child-fail')
        expect(seenTargets).toEqual([child, 'parent-after-throw'])
        expect(Object.getOwnPropertyDescriptor(thrownEvent!, 'currentTarget')).toBeUndefined()
        stop()
      }
      finally {
        Object.defineProperty = origDefine
      }
    })
  })

  describe('2. fine-grained setAttr and setStyle', () => {
    beforeEach(() => GlobalRegistrator.register())
    afterEach(async () => await GlobalRegistrator.unregister())

    it('setAttr skips redundant setAttribute/removeAttribute and xlink:href writes', () => {
      const el = document.createElement('button')
      let setCalls = 0
      let removeCalls = 0
      const origSet = el.setAttribute.bind(el)
      const origRemove = el.removeAttribute.bind(el)
      el.setAttribute = (name: string, val: string) => {
        setCalls++
        origSet(name, val)
      }
      el.removeAttribute = (name: string) => {
        removeCalls++
        origRemove(name)
      }

      // Removing absent attr does nothing
      domAttrs.setAttr(el, 'title', null)
      domAttrs.setAttr(el, 'disabled', false)
      expect(removeCalls).toBe(0)

      // First write sets once; identical second write is skipped
      domAttrs.setAttr(el, 'title', 'hello')
      domAttrs.setAttr(el, 'title', 'hello')
      expect(setCalls).toBe(1)
      expect(el.getAttribute('title')).toBe('hello')

      // Boolean attr and string-bool attr skip redundant writes
      domAttrs.setAttr(el, 'disabled', true)
      domAttrs.setAttr(el, 'disabled', true)
      domAttrs.setAttr(el, 'aria-expanded', false)
      domAttrs.setAttr(el, 'aria-expanded', false)
      expect(setCalls).toBe(3)

      // Removing present attr calls once; second remove is skipped
      domAttrs.setAttr(el, 'disabled', false)
      domAttrs.setAttr(el, 'disabled', false)
      expect(removeCalls).toBe(1)

      // xlink:href guards NS writes & removals
      const useEl = document.createElementNS('http://www.w3.org/2000/svg', 'use')
      let nsSetCalls = 0
      let nsRemoveCalls = 0
      const origSetNS = useEl.setAttributeNS.bind(useEl)
      const origRemoveNS = useEl.removeAttributeNS.bind(useEl)
      useEl.setAttributeNS = (ns: string | null, name: string, val: string) => {
        nsSetCalls++
        origSetNS(ns, name, val)
      }
      useEl.removeAttributeNS = (ns: string | null, name: string) => {
        nsRemoveCalls++
        origRemoveNS(ns, name)
      }

      domAttrs.setAttr(useEl, 'xlink:href', null)
      expect(nsRemoveCalls).toBe(0)
      domAttrs.setAttr(useEl, 'xlink:href', '#icon')
      domAttrs.setAttr(useEl, 'xlink:href', '#icon')
      expect(nsSetCalls).toBe(1)
      domAttrs.setAttr(useEl, 'xlink:href', null)
      domAttrs.setAttr(useEl, 'xlink:href', null)
      expect(nsRemoveCalls).toBe(1)
    })

    it('setStyle diffs per property, skips unchanged properties, preserves imperative ref styles, and handles !important', () => {
      const el = document.createElement('div')
      // Imperative style set via ref before reactive style updates
      el.style.transform = 'translateX(10px)'

      const setProps: [string, string, string | undefined][] = []
      const removedProps: string[] = []
      const origSetProp = el.style.setProperty.bind(el.style)
      const origRemoveProp = el.style.removeProperty.bind(el.style)
      el.style.setProperty = (prop: string, val: string | null, priority?: string) => {
        setProps.push([prop, val ?? '', priority])
        origSetProp(prop, val, priority)
      }
      el.style.removeProperty = (prop: string) => {
        removedProps.push(prop)
        return origRemoveProp(prop)
      }

      domAttrs.setStyle(el, { color: 'red', gap: 8, '--accent': 'gold' })
      expect(setProps).toEqual([
        ['color', 'red', ''],
        ['gap', '8px', ''],
        ['--accent', 'gold', ''],
      ])
      expect(el.style.transform).toBe('translateX(10px)')

      // Changing only `gap` must NOT rewrite `color` or `--accent`, and must preserve `transform`
      setProps.length = 0
      domAttrs.setStyle(el, { color: 'red', gap: 16, '--accent': 'gold' })
      expect(setProps).toEqual([['gap', '16px', '']])
      expect(removedProps).toEqual([])
      expect(el.style.transform).toBe('translateX(10px)')

      // Removing `gap` removes ONLY `gap`; adding !important passes priority
      setProps.length = 0
      domAttrs.setStyle(el, { color: 'red !important', '--accent': 'gold' })
      expect(removedProps).toEqual(['gap'])
      expect(setProps).toEqual([['color', 'red', 'important']])
      expect(el.style.getPropertyPriority('color')).toBe('important')
      expect(el.style.transform).toBe('translateX(10px)')

      // Clearing reactive style to null removes only tracked keys, preserving imperative `transform`
      removedProps.length = 0
      domAttrs.setStyle(el, null)
      expect(removedProps.sort()).toEqual(['--accent', 'color'])
      expect(el.style.color).toBe('')
      expect(el.style.transform).toBe('translateX(10px)')

      // Without imperative styles, clearing to false removes the style attribute cleanly
      const clean = document.createElement('div')
      domAttrs.setStyle(clean, { color: 'blue' })
      expect(clean.style.color).toBe('blue')
      domAttrs.setStyle(clean, false)
      expect(clean.getAttribute('style')).toBeNull()
    })

    it('setStyle string mode skips redundant cssText writes and transitions cleanly with object mode', () => {
      const el = document.createElement('div')
      domAttrs.setStyle(el, 'color: red;')
      expect(el.style.color).toBe('red')

      // Transition from string to object replaces string style
      domAttrs.setStyle(el, { opacity: 0.5 })
      expect(el.style.color).toBe('')
      expect(el.style.opacity).toBe('0.5')

      // Transition from object to string applies string style
      domAttrs.setStyle(el, 'margin: 4px;')
      expect(el.style.opacity).toBe('')
      expect(el.style.margin).toBe('4px')

      // Null clears string style attribute
      domAttrs.setStyle(el, null)
      expect(el.getAttribute('style')).toBeNull()
    })

    it('setStyle skips CSSOM reads/writes during initial hydration while recording prev for diffs and preserving imperative ref styles outside hydration', () => {
      // 1. During hydration, setStyle trusts SSR inline styles without CSSOM writes, then diffs subsequent updates cleanly
      const container = document.createElement('div')
      container.innerHTML = '<div style="color: red; gap: 8px"></div>'
      const tpl = domCore.template('<div></div>')
      let hydratedEl!: HTMLElement

      const dispose = domCore.hydrate(container, () => {
        hydratedEl = tpl() as HTMLElement
        domAttrs.setStyle(hydratedEl, { color: 'red', gap: 8 })
        return hydratedEl
      })

      expect(hydratedEl.style.color).toBe('red')
      expect(hydratedEl.style.gap).toBe('8px')
      domAttrs.setStyle(hydratedEl, { color: 'blue' })
      expect(hydratedEl.style.color).toBe('blue')
      expect(hydratedEl.style.gap).toBe('')
      dispose()

      // 2. Outside hydration (!isHydrating()), imperative styles set via ref remain preserved
      const refEl = document.createElement('div')
      refEl.style.transform = 'translateX(10px)'
      domAttrs.setStyle(refEl, { color: 'green' })
      expect(refEl.style.color).toBe('green')
      expect(refEl.style.transform).toBe('translateX(10px)')
    })
  })

  describe('3. per-key diffing in spread()', () => {
    beforeEach(() => GlobalRegistrator.register())
    afterEach(async () => await GlobalRegistrator.unregister())

    it('skips re-applying unchanged attributes when one prop changes in a spread', () => {
      const el = document.createElement('div')
      document.body.appendChild(el)

      const writtenAttrs: [string, string][] = []
      const origSetAttr = el.setAttribute.bind(el)
      el.setAttribute = (name: string, val: string) => {
        writtenAttrs.push([name, val])
        origSetAttr(name, val)
      }

      const count = signal(1)
      const dispose = root((stop) => {
        domExtras.spread(el, () => ({
          'id': 'card',
          'title': 'static-title',
          'data-count': String(count.value),
        }))
        return stop
      })

      expect(writtenAttrs).toEqual([
        ['id', 'card'],
        ['title', 'static-title'],
        ['data-count', '1'],
      ])

      writtenAttrs.length = 0
      count.value = 2
      expect(writtenAttrs).toEqual([['data-count', '2']])
      expect(el.getAttribute('id')).toBe('card')
      expect(el.getAttribute('data-count')).toBe('2')
      dispose()
    })

    it('still updates DOM when a reactive store() style object mutates in place inside a spread', () => {
      const el = document.createElement('div')
      document.body.appendChild(el)
      const boxStyle = store({ color: 'red', gap: 4 })

      const dispose = root((stop) => {
        domExtras.spread(el, () => ({ id: 'styled', style: boxStyle }))
        return stop
      })

      expect(el.style.color).toBe('red')
      expect(el.style.gap).toBe('4px')

      boxStyle.color = 'green'
      expect(el.style.color).toBe('green')
      expect(el.style.gap).toBe('4px')
      dispose()
    })

    it('clears removed spread props using Object.hasOwn instead of matching inherited prototype keys', () => {
      const el = document.createElement('div')
      document.body.appendChild(el)
      const proto = { title: 'inherited-title' }
      const useOwn = signal(true)

      const dispose = root((stop) => {
        domExtras.spread(el, () => (useOwn.value ? { title: 'own-title' } : Object.create(proto) as Record<string, unknown>))
        return stop
      })

      expect(el.getAttribute('title')).toBe('own-title')
      useOwn.value = false
      expect(el.getAttribute('title')).toBeNull()
      dispose()
    })
  })

  describe('4. loop() dev duplicate-key warning, error clearing, and Set leftover lookup', () => {
    const origWarn = console.warn
    beforeEach(() => GlobalRegistrator.register())
    afterEach(async () => {
      console.warn = origWarn
      await GlobalRegistrator.unregister()
    })

    it('warns in dev when a list mounts with duplicate keys or appends a key it already holds', () => {
      const warnings: string[] = []
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
      const ul = document.createElement('ul')
      const items = signal([{ id: 'a' }, { id: 'a' }])
      const dispose = root((stop) => {
        domLoop.loop(ul, null, () => items.value, x => x.id, () => document.createElement('li'))
        return stop
      })
      expect(warnings.filter(w => w.includes('duplicate key "a"'))).toHaveLength(1)

      warnings.length = 0
      items.value = [{ id: 'b' }]
      items.value = [{ id: 'b' }, { id: 'b' }]
      expect(warnings.filter(w => w.includes('duplicate key "b"'))).toHaveLength(1)
      dispose()
    })

    it('warns in dev when duplicate keys appear in reconcile oldMap or newKeys, and drops warning in production build', async () => {
      const warnings: string[] = []
      console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }

      const ul = document.createElement('ul')
      document.body.appendChild(ul)
      const items = signal([{ id: 'a', label: 'A1' }, { id: 'b', label: 'B1' }])
      const tLi = domCore.template('<li> </li>')

      const dispose = root((stop) => {
        domLoop.loop(ul, null, () => items.value, x => x.id, (item) => {
          const li = tLi() as HTMLElement
          effect(() => domCore.setText(li.firstChild as Text, item.value.label))
          return li
        })
        return stop
      })

      expect(warnings).toEqual([])

      // Duplicate key in newKeys during middle reconcile
      items.value = [{ id: 'b', label: 'B2' }, { id: 'a', label: 'A2' }, { id: 'a', label: 'A-dup' }]
      expect(warnings.some(w => w.includes('duplicate key') && w.includes('"a"'))).toBe(true)

      // Duplicate key now also present in oldMap on next middle reconcile
      warnings.length = 0
      items.value = [{ id: 'c', label: 'C1' }, { id: 'b', label: 'B3' }]
      expect(warnings.some(w => w.includes('duplicate key') && w.includes('"a"'))).toBe(true)
      dispose()

      // Production build drops the duplicate-key warning
      const built = await Bun.build({
        entrypoints: [resolve(import.meta.dir, '../src/dom/loop.ts')],
        target: 'browser',
        minify: true,
        define: { 'process.env.NODE_ENV': '"production"' },
      })
      expect(built.success).toBe(true)
      const js = await built.outputs[0]!.text()
      expect(js).not.toContain('duplicate key')
    })

    it('clears retained error after rethrowing so subsequent healthy updates succeed cleanly', () => {
      const ul = document.createElement('ul')
      document.body.appendChild(ul)
      const items = signal(['ok'])
      const tLi = domCore.template('<li> </li>')

      const dispose = root((stop) => {
        domLoop.loop(ul, null, () => items.value, x => x, (item) => {
          if (item.value === 'boom')
            throw new Error('row-boom')
          const li = tLi() as HTMLElement
          effect(() => domCore.setText(li.firstChild as Text, item.value))
          return li
        })
        return stop
      })

      expect(() => { items.value = ['ok', 'boom'] }).toThrow('row-boom')
      expect(() => { items.value = ['ok', 'recovered'] }).not.toThrow()
      expect([...ul.children].map(c => c.textContent)).toEqual(['ok', 'recovered'])
      dispose()
    })
  })

  describe('#504 a removed row whose cleanup throws does not stop the list update half way', () => {
    beforeEach(() => GlobalRegistrator.register())
    afterEach(() => GlobalRegistrator.unregister())

    // Each item is keyed by its first letter and shows itself in capitals: 'b2' is item b showing B2.
    function mountList(initial: string[], throwsOn: string) {
      const ul = document.createElement('ul')
      const items = signal(initial)
      const tLi = domCore.template('<li> </li>')
      root(() => {
        domLoop.loop(ul, null, () => items.value, x => x[0], (item) => {
          const li = tLi() as HTMLElement
          effect(() => domCore.setText(li.firstChild as Text, item.value.toUpperCase()))
          onCleanup(() => {
            if (item.value === throwsOn)
              throw new Error(`cleanup ${throwsOn}`)
          })
          return li
        })
      })
      return {
        set: (next: string[]) => { items.value = next },
        shown: () => [...ul.children].map(c => c.textContent).join(','),
      }
    }

    it('removing rows from the middle', () => {
      const list = mountList(['a', 'b', 'c', 'd'], 'c')
      expect(() => list.set(['a', 'd'])).toThrow('cleanup c')
      expect(list.shown()).toBe('A,D')
      list.set(['a', 'b2', 'd'])
      expect(list.shown()).toBe('A,B2,D')
    })

    it('removing and reordering rows', () => {
      const list = mountList(['a', 'b', 'c', 'd'], 'c')
      expect(() => list.set(['d', 'a'])).toThrow('cleanup c')
      expect(list.shown()).toBe('D,A')
      list.set(['d', 'b2', 'a'])
      expect(list.shown()).toBe('D,B2,A')
    })

    it('replacing every row', () => {
      const list = mountList(['a', 'b', 'c'], 'a')
      expect(() => list.set(['x', 'y'])).toThrow('cleanup a')
      expect(list.shown()).toBe('X,Y')
    })

    it('clearing the list', () => {
      const list = mountList(['a', 'b', 'c'], 'a')
      expect(() => list.set([])).toThrow('cleanup a')
      expect(list.shown()).toBe('')
    })

    it('a new row holding a list of its own, created in the same update', () => {
      const ul = document.createElement('ul')
      const items = signal(['a', 'b'])
      root(() => {
        domLoop.loop(ul, null, () => items.value, x => x, (item) => {
          onCleanup(() => {
            if (item.value === 'a')
              throw new Error('cleanup a')
          })
          const li = document.createElement('li')
          domLoop.loop(li, null, () => [item.value], x => x, inner => document.createTextNode(inner.value))
          return li
        })
      })
      expect(() => { items.value = ['c', 'b'] }).toThrow('cleanup a')
      expect([...ul.children].map(c => c.textContent).join(',')).toBe('c,b')
    })

    it('a row whose render throws and whose cleanup throws too', () => {
      const ul = document.createElement('ul')
      const items = signal(['a'])
      root(() => {
        domLoop.loop(ul, null, () => items.value, x => x, (item) => {
          onCleanup(() => {
            throw new Error('cleanup')
          })
          if (item.value === 'boom')
            throw new Error('render')
          return document.createElement('li')
        })
      })
      let thrown: unknown
      try {
        items.value = ['boom', 'a']
      }
      catch (err) {
        thrown = err
      }
      expect((thrown as AggregateError).errors.map(e => (e as Error).message)).toEqual(['render', 'cleanup'])
      expect(ul.children).toHaveLength(1)
    })
  })

  describe('5. <Region> swaps invoke Symbol.for("pru.reseed")', () => {
    it('calls the reseed hook with the region container on replace and append swaps before pru:region fires', async () => {
      GlobalRegistrator.register({ url: 'http://localhost/list', settings: { handleDisabledFileLoadingAsSuccess: true } })
      const origFetch = globalThis.fetch
      const sym = Symbol.for('pru.reseed')
      const globals = globalThis as unknown as Record<symbol, ((root?: ParentNode) => void) | undefined>
      const origReseed = globals[sym]
      const events: string[] = []
      const reseededTargets: (ParentNode | undefined)[] = []

      try {
        globals[sym] = (target?: ParentNode) => {
          reseededTargets.push(target)
          events.push(`reseed:${(target as HTMLElement | undefined)?.innerHTML ?? ''}`)
        }
        window.addEventListener('pru:region', () => {
          events.push('pru:region')
        })

        document.head.innerHTML = '<title>List</title>'
        document.body.innerHTML = `
          <main>
            <a id="swap-link" href="/list?p=2" data-pru-target="feed">Page 2</a>
            <div data-pru-region="feed" id="feed">
              <p>Item 1</p>
              <a id="more-link" href="/list?p=3" data-pru-target="feed" data-pru-append>More</a>
            </div>
          </main>
        `

        let replyHtml = '<p>Item 2</p><a id="more-link" href="/list?p=3" data-pru-target="feed" data-pru-append>More</a>'
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          const res = new Response(replyHtml, {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'x-pru-region': 'feed',
            },
          })
          Object.defineProperty(res, 'url', { value: new URL(url, 'http://localhost').href })
          return res
        }) as unknown as typeof fetch

        const { initRegions } = await import(`../src/dom/regions.ts?reseed=${Date.now()}`)
        initRegions()

        const feed = document.getElementById('feed')!
        // 1. Replace swap
        document.getElementById('swap-link')!.click()
        await Bun.sleep(20)
        expect(reseededTargets.length).toBe(1)
        expect(reseededTargets[0]).toBe(feed)
        expect(events[0]).toContain('reseed:<p>Item 2</p>')
        expect(events[1]).toBe('pru:region')

        // 2. Append swap
        events.length = 0
        replyHtml = '<p>Item 3</p>'
        document.getElementById('more-link')!.click()
        await Bun.sleep(20)
        expect(reseededTargets.length).toBe(2)
        expect(reseededTargets[1]).toBe(feed)
        expect(events[0]).toBe('reseed:<p>Item 2</p><p>Item 3</p>')
        expect(events[1]).toBe('pru:region')
      }
      finally {
        globalThis.fetch = origFetch
        if (origReseed === undefined)
          delete globals[sym]
        else
          globals[sym] = origReseed
        await GlobalRegistrator.unregister()
      }
    })
  })
})
