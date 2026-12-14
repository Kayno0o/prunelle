// #564: a conditional child whose branch is not JSX (`cond && helper()`) keeps its DOM, and the focus in it, while the condition stays truthy.

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { compileDom, compileSsr } from '../src/compiler/index'
import * as domAttrs from '../src/dom/attrs'
import * as domClaim from '../src/dom/claim'
import * as domExtras from '../src/dom/extras'
import * as domIndex from '../src/dom/index'
import * as domLoop from '../src/dom/loop'
import { signal } from '../src/reactivity/index'
import * as ssrRt from '../src/ssr/index'

interface Form { on: boolean, name: string, count: number }

const HELPERS = `
  function field(form) {
    return <input class="field" value={form.value.name} />
  }
  function pair(form) {
    return <><label>Name</label>{field(form)}</>
  }
  function list(form) {
    return [<label>Name</label>, field(form)]
  }
  function other(form) {
    return <p class="other">{form.value.name}</p>
  }
  function Field(props) {
    return <input class="field" value={props.form.value.name} />
  }
  function Box(props) {
    return <section>{props.children}</section>
  }
  function counted(form) {
    globalThis.__conditionRuns = (globalThis.__conditionRuns ?? 0) + 1
    return form.value.on
  }
  function nested(form) {
    return <fieldset>{form.value.count > 0 && field(form)}</fieldset>
  }
`

function source(child: string, root: boolean): string {
  const body = root ? `<>{${child}}<p>after</p></>` : `<div>{${child}}<p>after</p></div>`
  return `${HELPERS}\nexport default function View({ form }) {\n  return ${body}\n}\n`
}

function load(code: string): (props: object) => unknown {
  const runtime: Record<string, unknown> = { ...domIndex, ...domAttrs, ...domClaim, ...domExtras, ...domLoop, ...ssrRt }
  const names = Object.keys(runtime)
  const body = code.replace(/^\s*import .*\n/gm, '').replace('export default function', 'return function')
  return new Function(...names.map(n => `__${n}`), body)(...names.map(n => runtime[n])) as (props: object) => unknown
}

function render(child: string, root: boolean, start: Partial<Form> = {}, hydrate = false) {
  const form = signal<Form>({ on: true, name: 'a', count: 1, ...start })
  const src = source(child, root)
  const host = document.createElement('pru-island')
  document.body.appendChild(host)
  if (hydrate) {
    host.innerHTML = (load(compileSsr('View.tsx', src, { isIsland: true }).code)({ form }) as { __html: string }).__html
    domIndex.hydrate(host, () => load(compileDom('View.tsx', src).code)({ form }) as Node)
  }
  else {
    domIndex.mount(host, () => load(compileDom('View.tsx', src).code)({ form }) as Node)
  }
  const type = (name: string): void => {
    form.value = { ...form.value, name }
  }
  return { form, host, type }
}

const KEEPS = [
  ['an element', 'form.value.on && field(form)'],
  ['a fragment', 'form.value.on && pair(form)'],
  ['an array', 'form.value.on && list(form)'],
  ['an ||', '!form.value.on || field(form)'],
  ['a ??', 'form.value.missing ?? field(form)'],
  ['a ternary with null', 'form.value.on ? field(form) : null'],
  ['a ternary with text', 'form.value.on ? field(form) : \'off\''],
  ['a ternary of two helpers', 'form.value.on ? field(form) : other(form)'],
  ['a ternary with JSX on the other side', 'form.value.on ? field(form) : <p class="other">off</p>'],
  ['a component called as a function', 'form.value.on && Field({ form })'],
  ['a nested ternary', '!form.value.on ? null : form.value.count > 5 ? other(form) : field(form)'],
  ['a conditional inside a helper', 'form.value.on && nested(form)'],
  ['a conditional passed as a component\'s children', '<Box>{form.value.on && field(form)}</Box>'],
  ['JSX in a conditional passed as a component\'s children', '<Box>{form.value.on && <input class="field" value={form.value.name} />}</Box>'],
] as const

describe('#564 conditional children keep their DOM while the condition holds', () => {
  beforeEach(() => {
    GlobalRegistrator.register()
  })
  afterEach(async () => {
    await GlobalRegistrator.unregister()
  })

  for (const root of [false, true]) {
    for (const [what, child] of KEEPS) {
      test(`${what} as ${root ? 'a root fragment' : 'an element'} child keeps the focused input while typing`, () => {
        const { host, type } = render(child, root)
        const input = host.querySelector<HTMLInputElement>('input.field')!
        input.focus()
        type('ab')
        type('abc')
        expect(host.querySelector('input.field')).toBe(input)
        expect(document.activeElement).toBe(input)
        expect(input.value).toBe('abc')
      })
    }
  }

  test('a hydrated conditional keeps the server\'s input while typing', () => {
    const { host, type } = render('form.value.on && field(form)', false, {}, true)
    const input = host.querySelector<HTMLInputElement>('input.field')!
    input.focus()
    type('ab')
    expect(host.querySelector('input.field')).toBe(input)
    expect(document.activeElement).toBe(input)
    expect(host.querySelectorAll('input')).toHaveLength(1)
  })

  test('a hydrated conditional shown after a falsy start keeps its input while typing', () => {
    const { form, host, type } = render('form.value.on && field(form)', false, { on: false }, true)
    expect(host.querySelector('input')).toBeNull()
    form.value = { ...form.value, on: true }
    const input = host.querySelector<HTMLInputElement>('input.field')!
    input.focus()
    type('ab')
    expect(host.querySelector('input.field')).toBe(input)
    expect(document.activeElement).toBe(input)
  })

  test('a hydrated ternary keeps the server\'s input while typing, and swaps on a flip', () => {
    const { form, host, type } = render('form.value.on ? field(form) : other(form)', true, {}, true)
    const input = host.querySelector<HTMLInputElement>('input.field')!
    input.focus()
    type('ab')
    expect(host.querySelector('input.field')).toBe(input)
    expect(host.querySelectorAll('input')).toHaveLength(1)
    form.value = { ...form.value, on: false }
    expect(host.querySelector('input')).toBeNull()
    expect(host.querySelector('.other')!.textContent).toBe('ab')
  })

  test('the condition runs once when it turns falsy', () => {
    const { form, host } = render('counted(form) && field(form)', false)
    const g = globalThis as { __conditionRuns?: number }
    g.__conditionRuns = 0
    form.value = { ...form.value, on: false }
    expect(host.querySelector('input')).toBeNull()
    expect(g.__conditionRuns).toBe(1)
  })

  for (const operator of ['||', '??']) {
    test(`the left side of ${operator} runs once per change of what it reads (#568)`, () => {
      const g = globalThis as { __conditionRuns?: number }
      const { form, host } = render(`counted(form) ${operator} field(form)`, false, { on: operator === '||' ? 1 : 0 } as unknown as Partial<Form>)
      g.__conditionRuns = 0
      form.value = { ...form.value, name: 'b' }
      expect(g.__conditionRuns).toBe(1)
      expect(host.textContent).toBe(`${operator === '||' ? 1 : 0}after`)
      form.value = { ...form.value, on: (operator === '||' ? 0 : null) as unknown as boolean }
      expect(host.querySelector<HTMLInputElement>('input.field')!.value).toBe('b')
    })
  }

  test('?? renders a falsy left side that is not nullish, as JavaScript does', () => {
    const { host } = render('form.value.count ?? field(form)', false, { count: 0 })
    expect(host.textContent).toBe('0after')
    expect(host.querySelector('input')).toBeNull()
  })

  test('a flip of the condition swaps the branch, and back', () => {
    const { form, host } = render('form.value.on ? field(form) : other(form)', false)
    form.value = { ...form.value, on: false, name: 'x' }
    expect(host.querySelector('input')).toBeNull()
    expect(host.querySelector('.other')!.textContent).toBe('x')
    form.value = { ...form.value, on: true }
    expect(host.querySelector<HTMLInputElement>('input.field')!.value).toBe('x')
    expect(host.textContent).toBe('after')
  })

  test('a falsy condition of && renders as it does without the branch, 0 included', () => {
    const { form, host } = render('form.value.count && field(form)', false, { count: 0 })
    expect(host.textContent).toBe('0after')
    form.value = { ...form.value, count: 2 }
    expect(host.querySelector('input.field')).not.toBeNull()
    form.value = { ...form.value, count: 0 }
    expect(host.querySelector('input')).toBeNull()
    expect(host.textContent).toBe('0after')
  })

  test('a conditional of text alone passed as children needs no branch(), so it ships no computed', () => {
    const view = (child: string): string => compileDom('View.tsx', `export default function View({ form, field, Button }) { return <Button>{${child}}</Button> }`).code
    expect(view('form.value.on ? \'on\' : `off ${form.value.count + 1}`')).not.toContain('__branch')
    expect(view('form.value.on && \'on\'')).not.toContain('__branch')
    expect(view('form.value.on ? \'on\' : field(form)')).toContain('__branch')
    expect(view('form.value.on && field(form)')).toContain('__branch')
  })

  test('a branch reading a signal itself stays reactive', () => {
    const { host, type } = render('form.value.on && form.value.name', false)
    type('ab')
    expect(host.textContent).toBe('abafter')
    const tpl = render('form.value.on && `${form.value.name}!`', true)
    tpl.type('cd')
    expect(tpl.host.textContent).toBe('cd!after')
  })
})
