// Regression tests for Milestone 2 (v0.7.1 -> v0.7.2) compiler, reactivity, and DOM issues (#153, #154, #155, #156, #157).

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { insert, show } from '../src/dom/extras'
import { hydrate, template } from '../src/dom/index'
import { defineIslandElement } from '../src/dom/island'
import { computed, root, signal } from '../src/reactivity/index'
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
    await flush()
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
      await flush()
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
      await flush()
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
      await flush()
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
    await flush()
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
