// Regression tests for Milestone 2 (v0.7.1 -> v0.7.2) compiler, reactivity, and DOM issues (#153, #154, #155, #156, #157).

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { insert, show } from '../src/dom/extras'
import { hydrate } from '../src/dom/index'
import { root, signal } from '../src/reactivity/index'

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
