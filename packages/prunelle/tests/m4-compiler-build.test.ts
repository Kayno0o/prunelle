import { describe, expect, test } from 'bun:test'
import { compileDom } from '../src/compiler/dom'
import { compileSsr } from '../src/compiler/ssr'
import { effect, onCleanup, root, signal } from '../src/index'
import { esc, raw, ssrAttr, ssrChild } from '../src/ssr/index'
import { styleText } from '../src/style'
import { assertRenderable } from '../src/unrenderable'

describe('#179 onCleanup throwing does not skip effect body', () => {
  test('effect body still runs and updates dependencies when onCleanup throws, then rethrows cleanup error', () => {
    const a = signal(0)
    const b = signal('init')
    const log: string[] = []
    let threw = false

    const dispose = root((d) => {
      effect(() => {
        const av = a.value
        log.push(av === 1 ? `run${av}:${b.value}` : `run${av}`)
        onCleanup(() => {
          if (!threw) {
            threw = true
            throw new Error('cleanup failed')
          }
        })
      })
      return d
    })

    expect(log).toEqual(['run0'])
    expect(() => { a.value = 1 }).toThrow('cleanup failed')
    expect(log).toEqual(['run0', 'run1:init'])

    // Effect subscribed to `b` during the run1 body even though cleanup threw.
    b.value = 'next'
    expect(log).toEqual(['run0', 'run1:init', 'run1:next'])

    a.value = 2
    expect(log).toEqual(['run0', 'run1:init', 'run1:next', 'run2'])
    dispose()
  })

  test('when both onCleanup and effect body throw, both errors reach the caller in an AggregateError', () => {
    const a = signal(0)
    const dispose = root((d) => {
      effect(() => {
        const av = a.value
        onCleanup(() => {
          if (av === 0)
            throw new Error('cleanup err')
        })
        if (av === 1)
          throw new Error('body err')
      })
      return d
    })

    let caught: unknown
    try {
      a.value = 1
    }
    catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(AggregateError)
    expect((caught as AggregateError).errors.map(e => (e as Error).message)).toEqual(['cleanup err', 'body err'])
    dispose()
  })

  test('when onCleanup disposes the effect and throws, body does not run and error still throws', () => {
    const a = signal(0)
    const log: number[] = []
    let stop!: () => void

    const dispose = root((d) => {
      stop = effect(() => {
        const av = a.value
        log.push(av)
        onCleanup(() => {
          stop()
          throw new Error('disposed cleanup')
        })
      })
      return d
    })

    expect(log).toEqual([0])
    expect(() => { a.value = 1 }).toThrow('disposed cleanup')
    expect(log).toEqual([0])
    dispose()
  })
})

describe('#178 compiler generated names, style keys, and unrenderable values', () => {
  test('1. SSR and DOM compilers avoid colliding with user identifiers like _o0, _e0, _t0, _a0, _i0', () => {
    const ssrSrc = `
export function Page() {
  const _o0 = 'SECRET'
  const _a0 = [1]
  const _i0 = 'IDX'
  return <div>{_a0.map(n => <i>{n}</i>)}<p>{_o0}-{_i0}</p></div>
}
`
    const ssr = compileSsr('page.tsx', ssrSrc)
    expect(ssr.code).not.toContain('let _o0 =')
    expect(ssr.code).not.toContain('const _a0 = _a0')
    expect(ssr.code).not.toContain('let _i0 = 0')
    const ssrBody = ssr.code
      .replace(/^export\s+/m, '')
      .replace(/import\s+\{[^}]+\}\s+from\s+'prunelle\/internal\/ssr';?/g, '')
    const runSsr = new Function('__esc', '__raw', `${ssrBody}\nreturn Page()`) as (e: typeof esc, r: typeof raw) => { __html: string }
    expect(runSsr(esc, raw).__html).toBe('<div><i>1</i><p>SECRET-IDX</p></div>')

    const domSrc = `
export function Comp() {
  const _e0 = 'hello'
  const _t0 = 'world'
  const _t = 'frag'
  return <div><span>{_e0}</span><span>{_t0}</span><>{_t}</></div>
}
`
    const dom = compileDom('comp.tsx', domSrc)
    expect(dom.code).not.toMatch(/const _e0 = _t/)
    expect(dom.code).not.toMatch(/const _t0 = \/\* @__PURE__ \*\//)
    expect(dom.code).not.toContain('const _t = __fragText')
  })

  test('2. styleText keeps custom properties with _ or digits and leaves prefixed unitless properties unitless', () => {
    expect(styleText({
      '--_gap': '1px',
      '--1x': 2,
      'WebkitBoxFlex': 1,
      'MozColumnCount': 3,
      'WebkitLineClamp': 2,
      'msFlexPositive': 1,
      'WebkitBorderRadius': 4,
    })).toBe('--_gap:1px;--1x:2;-webkit-box-flex:1;-moz-column-count:3;-webkit-line-clamp:2;-ms-flex-positive:1;-webkit-border-radius:4px;')
    // Invalid / injection custom property keys stay rejected
    expect(styleText({ '--': '1', '--a:b': '1', '--a;color:red': '1' })).toBe('')
  })

  test('3. assertRenderable refuses Set, Map, Date, and class instances without custom toString', () => {
    class User { name = 'Ada' }
    class Custom { toString() { return 'ok' } }

    expect(() => esc(new Set([1, 2]))).toThrow(/cannot render a Set as text/)
    expect(() => ssrChild(new Map([['a', 1]]) as never)).toThrow(/cannot render a Map as text/)
    expect(() => esc(new Date(0))).toThrow(/cannot render a Date as text/)
    expect(() => esc(new User())).toThrow(/cannot render a User instance as text/)
    expect(() => ssrAttr('title', new Set([1]))).toThrow(/cannot render a Set as the title attribute/)

    // Custom toString() and URL remain accepted
    expect(esc(new Custom())).toBe('ok')
    expect(esc(new URL('https://prunelle.dev/'))).toBe('https://prunelle.dev/')
    expect(() => assertRenderable(['a', 'b'], 'text')).not.toThrow()
  })
})
