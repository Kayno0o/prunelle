// Property tests for the compiler: each property states an invariant a past fix restored, checked over random inputs against an oracle that is not the compiler (#453).
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { readFileSync } from 'node:fs'
import { isBlockedAttr, isUnsafeUrlAttr } from '../src/attrs'
import { analyzeModule, parseTsx } from '../src/compiler/analyze'
import { compileDom, compileSsr } from '../src/compiler/index'
import { shouldEmitWarning } from '../src/compiler/compliance'
import { collectMistakes } from '../src/compiler/mistakes'
import { readsPrivateEnv } from '../src/compiler/server-only'
import { decodeHtmlEntities, escapeRawText, escapeStaticAttr, escapeStaticText, formatLoc } from '../src/compiler/shared'
import * as domAttrs from '../src/dom/attrs'
import * as domClaim from '../src/dom/claim'
import * as domExtras from '../src/dom/extras'
import * as domIndex from '../src/dom/index'
import * as domLoop from '../src/dom/loop'
import { signal } from '../src/index'
import { Suspense } from '../src/ssr/context'
import * as ssrRt from '../src/ssr/index'

const domRt: Record<string, unknown> = { ...domIndex, ...domAttrs, ...domClaim, ...domExtras, loop: domLoop.loop }
const ssrRtAll: Record<string, unknown> = { ...ssrRt }

const warn = console.warn
beforeAll(() => {
  GlobalRegistrator.register()
  console.warn = () => {}
})
afterAll(async () => {
  console.warn = warn
  await GlobalRegistrator.unregister()
})

// The helpers a compiled module imports under a name other than `__<helper>` (when the app's own source took that one).
function renamedHelpers(compiled: string, rt: Record<string, unknown>): [string[], unknown[]] {
  const pairs = [...compiled.matchAll(/\b(\w+) as (__\w+)/g)].filter(m => m[2] !== `__${m[1]}`)
  return [pairs.map(m => m[2]!), pairs.map(m => rt[m[1]!])]
}

// Runs a compiled module with its `prunelle/internal/*` imports bound to the runtime, and returns what it exports under `names`.
function runModule(compiled: string, rt: Record<string, unknown>, names: string[], bindings: Record<string, unknown> = {}): Record<string, unknown> {
  const body = compiled.replace(/^\s*import\s+[^\n]+\n/gm, '').replace(/^\s*export\s+(default\s+)?/gm, '')
  const [renamedNames, renamedVals] = renamedHelpers(compiled, rt)
  const rtNames = [...Object.keys(rt).map(k => `__${k}`), ...renamedNames]
  const rtVals = [...Object.values(rt), ...renamedVals]
  const extra = { signal, ...bindings }
  // The module sits in its own scope, so a binding of the app's named like a parameter shadows it as it would in a module.
  const fn = new Function(...rtNames, ...Object.keys(extra), `return (() => {\n${body}\nreturn { ${names.join(', ')} };\n})()`)
  return fn(...rtVals, ...Object.values(extra)) as Record<string, unknown>
}

const htmlOf = (v: unknown): string => typeof v === 'string' ? v : (v as { __html: string }).__html

// An SSR component of `src`, called with props, answering its HTML.
function ssrOf(src: string, name = 'A', options?: Parameters<typeof compileSsr>[2], bindings: Record<string, unknown> = {}): (props?: unknown) => string {
  const fn = runModule(compileSsr('Test.tsx', src, options).code, ssrRtAll, [name], bindings)[name] as (props?: unknown) => unknown
  return props => htmlOf(fn(props))
}

// A DOM component of `src`, called with props, answering its node.
function domOf(src: string, name = 'A'): (props?: unknown) => Node {
  return runModule(compileDom('Test.tsx', src).code, domRt, [name])[name] as (props?: unknown) => Node
}

// What a browser's parser makes of `html`: the body's children. happy-dom keeps the line break a browser drops right after <textarea> and <pre> (a CR or CRLF counts as one), so it is dropped here.
function parse(html: string): HTMLElement {
  document.body.innerHTML = html.replace(/(<(?:textarea|pre)(?:\s[^>]*)?>)(?:\r\n|\r|\n)/g, '$1')
  return document.body
}

// Pieces that break out of a context, spliced between random characters.
const TOKENS = [
  '<', '>', '&', '"', '\'', '/', '\\', '</script', '<script', '<!--', '-->', '</style', '</STYLE', '</Script', '<SCRIPT', '<img src=x onerror=1>', '"><b>', 'javascript:',
  '&amp;', '&lt;', '&#x3c;', '&#60;', '\n', '\r', '\t', ' ', '\0', 'ab', 'é', ' ', '😀', '--!>', '<![CDATA[',
]
const nasty = fc.array(fc.oneof(fc.constantFrom(...TOKENS), fc.string({ maxLength: 3 })), { maxLength: 8 }).map(parts => parts.join(''))

describe('untrusted strings stay inert in text, attribute and raw-text positions (0f79d9f, 48d6926, 39ea18a)', () => {
  const textSinks: Array<[string, (s: string) => string]> = [
    ['esc', s => ssrRt.esc(s)],
    ['escapeStaticText', s => escapeStaticText(s)],
    ['a dynamic child', (() => { const A = ssrOf('export function A(props) { return <b>{props.s}</b> }'); return (s: string) => A({ s }).slice(3, -4) })()],
  ]

  test('a string in text position parses to exactly that one text node and no element', () => {
    fc.assert(fc.property(nasty, (s) => {
      for (const [, sink] of textSinks) {
        const div = parse(`<div>${sink(s)}</div>`).firstElementChild!
        expect(div.children.length).toBe(0)
        expect(div.textContent).toBe(s)
        expect(div.childNodes.length).toBe(s === '' ? 0 : 1)
      }
    }), { numRuns: 200 })
  })

  test('a compiled constant child and a spread-free literal text parse to the same single text node', () => {
    fc.assert(fc.property(nasty, (s) => {
      const A = ssrOf(`export function A() { return <p>{${JSON.stringify(s)}}</p> }`)
      const p = parse(A()).firstElementChild!
      expect(p.children.length).toBe(0)
      expect(p.textContent).toBe(s)
    }), { numRuns: 60 })
  })
})

describe('untrusted attribute names and values stay inert (0f79d9f, 48d6926)', () => {
  // Each sink writes one attribute named `name` holding the string.
  const dynamic = (attr: string): ((s: string) => string) => {
    const A = ssrOf(`export function A(props) { return <i ${attr}={props.s} /> }`)
    return s => A({ s }).slice(2, -4)
  }
  const spread = (key: string): ((s: string) => string) => {
    const A = ssrOf('export function A(props) { return <i {...props} /> }')
    return s => A({ [key]: s }).slice(2, -4)
  }
  const attrSinks: Array<[name: string, sink: (s: string) => string]> = [
    ['title', s => ` title="${ssrRt.escAttr(s)}"`],
    ['title', s => ssrRt.ssrAttr('title', s, 'div')],
    ['aria-label', s => ssrRt.ssrAttr('aria-label', s, 'div')],
    ['title', s => ssrRt.ssrSpread({ title: s }, 'div')],
    ['class', s => ssrRt.ssrSpread({ className: s }, 'div')],
    ['style', s => ssrRt.ssrSpread({ style: s }, 'div')],
    ['style', s => ssrRt.ssrStyle(s)],
    ['title', s => ` title="${escapeStaticAttr(s)}"`],
    ['title', dynamic('title')],
    ['class', dynamic('class')],
    ['style', dynamic('style')],
    ['title', spread('title')],
    ['style', spread('style')],
  ]

  test('a string in a quoted attribute parses to exactly that one attribute value and adds no element', () => {
    fc.assert(fc.property(nasty, (s) => {
      for (const [name, sink] of attrSinks) {
        const body = parse(`<div${sink(s)}>x</div>`)
        expect(body.children.length).toBe(1)
        const div = body.firstElementChild!
        expect(div.children.length).toBe(0)
        expect([...div.attributes].map(a => [a.name, a.value])).toEqual([[name, s]])
      }
    }), { numRuns: 200 })
  })

  test('a style object with hostile keys and values makes one style attribute and no element', () => {
    const A = ssrOf('export function A(props) { return <i style={{ color: props.s, [props.s]: props.s }} /> }')
    fc.assert(fc.property(nasty, (s) => {
      for (const html of [ssrRt.ssrStyle({ color: s, '--x': s, [s]: s }), ssrRt.ssrSpread({ style: { color: s, [s]: s } }, 'div'), A({ s }).slice(2, -4)]) {
        const body = parse(`<div${html}>x</div>`)
        expect(body.children.length).toBe(1)
        expect(body.firstElementChild!.children.length).toBe(0)
        expect([...body.firstElementChild!.attributes].map(a => a.name).filter(n => n !== 'style')).toEqual([])
      }
    }), { numRuns: 200 })
  })

  test('a spread key that could run code or break the tag never reaches the markup, whatever its case', () => {
    const key = fc.oneof(
      fc.constantFrom('onclick', 'ONCLICK', 'onClick', 'onerror', 'OnLoad', 'innerHTML', 'INNERHTML', 'srcdoc', 'SrcDoc', 'a b', 'x"y', 'x>y', 'x=y', 'x/y', '', '1a', 'dangerouslysetinnerhtml', 'a\nonclick', 'title\nonerror', 'a\n"b'),
      fc.string({ maxLength: 6 }),
    )
    fc.assert(fc.property(fc.array(fc.tuple(key, nasty), { maxLength: 5 }), (entries) => {
      const props = Object.fromEntries(entries.filter(([k]) => k !== 'dangerouslySetInnerHTML' && k !== '__proto__'))
      const direct = Object.entries(props).map(([k, v]) => ssrRt.ssrAttr(k, v, 'div')).join('')
      for (const html of [ssrRt.ssrSpread(props, 'div'), direct]) {
        const body = parse(`<div${html}></div>`)
        expect(body.children.length).toBe(1)
        for (const a of body.firstElementChild!.attributes) {
          expect(/^on|^(?:innerhtml|srcdoc)$/i.test(a.name)).toBe(false)
          expect(isBlockedAttr(a.name)).toBe(false)
        }
      }
      const div = parse(`<div${ssrRt.ssrSpread(props, 'div')}></div>`).firstElementChild!
      for (const k of Object.keys(props)) {
        if (!isBlockedAttr(k) && k !== 'key' && k !== 'ref' && k !== 'children' && k !== 'className' && k !== 'htmlFor' && k !== '$hydrate')
          expect(div.getAttribute(k)).toBe(props[k]!)
      }
    }), { numRuns: 200 })
  })

  test('a blocked attribute written as a literal is refused at compile time or left out of both outputs', () => {
    const name = fc.constantFrom('onclick', 'onerror', 'ONLOAD', 'OnClick', 'srcdoc', 'SrcDoc', 'innerhtml', 'InnerHtml')
    fc.assert(fc.property(name, fc.constantFrom('"x"', '{"x"}', '{props.x}', '{1}', '{true}'), (attr, value) => {
      const src = `export function A(props) { return <div ${attr}=${value} data-ok="1" /> }`
      const outputs: Array<() => Element> = [
        () => parse(ssrOf(src)({ x: 'y' })).firstElementChild!,
        () => domOf(src)({ x: 'y' }) as Element,
      ]
      for (const out of outputs) {
        let el: Element
        try {
          el = out()
        }
        catch (err) {
          expect((err as Error).message).toStartWith('prunelle compiler: ')
          continue
        }
        expect(el.getAttribute('data-ok')).toBe('1')
        expect([...el.attributes].map(a => a.name.toLowerCase()).filter(n => n.startsWith('on') || n === 'srcdoc' || n === 'innerhtml')).toEqual([])
      }
    }), { numRuns: 60 })
  })

  // The URL parser drops leading and trailing C0 controls and spaces, then every tab and newline, and compares the scheme case-insensitively.
  const browserUrl = (v: string): string => v.replace(/^[\0-\x20]+|[\0-\x20]+$/g, '').replace(/[\t\n\r]/g, '').toLowerCase()
  const urlPiece = fc.constantFrom('java', 'script', ':', 'vb', 'JaVa', 'SCRIPT', '\t', '\n', '\r', ' ', '\x01', '\0', '\x1f', 'alert(1)', 'x', '/', 'data:text/html,', 'data:image/png;base64,', 'data:image/svg+xml,', 'http://a.test/', '"', '&amp;', '&Tab;')
  // A dangerous scheme in mixed case with tabs and newlines inside it and controls or spaces before it, a data: URL, or a mix of pieces.
  const scheme = fc.tuple(
    fc.constantFrom('javascript', 'vbscript'),
    fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }),
    fc.array(fc.constantFrom('', '', '', '\t', '\n', '\r'), { minLength: 10, maxLength: 10 }),
    fc.array(fc.constantFrom('\0', '\x01', '\x1f', ' ', '\t', '\n'), { maxLength: 3 }),
    fc.constantFrom('alert(1)', '', '//x'),
  ).map(([name, upper, junk, lead, payload]) => lead.join('') + [...name].map((c, i) => (upper[i] ? c.toUpperCase() : c) + junk[i]).join('') + `:${payload}`)
  const dataUrl = fc.tuple(fc.constantFrom('data:text/html,', 'DATA:text/html;base64,', 'data:application/x,', 'data:image/png;base64,', 'data:image/svg+xml,', ' data:text/html,'), fc.constantFrom('', '<b>'))
    .map(([head, tail]) => head + tail)
  const url = fc.oneof(scheme, dataUrl, fc.array(urlPiece, { maxLength: 7 }).map(p => p.join('')))
  const urlAttr = fc.constantFrom('href', 'src', 'action', 'formaction', 'xlink:href', 'data', 'HREF', 'Src')

  test('no URL attribute value starts with a javascript:, vbscript: or non-image data: scheme after the browser cleans it', () => {
    fc.assert(fc.property(urlAttr, url, fc.constantFrom('a', 'img', 'link', 'form', 'div'), (name, value, tag) => {
      const html = ssrRt.ssrAttr(name, value, tag) + ssrRt.ssrSpread({ [name]: value }, tag)
      const el = parse(`<${tag}${html}></${tag}>`).firstElementChild!
      for (const a of el.attributes) {
        const cleaned = browserUrl(a.value)
        expect(/^(?:javascript|vbscript):/.test(cleaned)).toBe(false)
        expect(/^data:(?!image\/)/.test(cleaned)).toBe(false)
      }
      if (isUnsafeUrlAttr(name, value, tag))
        expect(el.attributes.length).toBe(0)
    }), { numRuns: 300 })
  })

  test('a script scheme written as a literal is dropped at compile time on both targets', () => {
    fc.assert(fc.property(url.filter(u => !u.includes('"')), fc.constantFrom('href', 'src', 'action'), (value, attr) => {
      const tag = attr === 'action' ? 'form' : 'a'
      for (const lit of [`"${value}"`, `{${JSON.stringify(value)}}`]) {
        const src = `export function A() { return <${tag} ${attr}=${lit} /> }`
        for (const el of [parse(ssrOf(src)()).firstElementChild!, domOf(src)() as Element]) {
          for (const a of el.attributes)
            expect(/^(?:javascript|vbscript):/.test(browserUrl(a.value))).toBe(false)
        }
      }
    }), { numRuns: 80 })
  }, 30_000)

  test('a dynamic or spread href holding a script scheme is dropped on both targets', () => {
    const sources = ['export function A(props) { return <a href={props.u}>x</a> }', 'export function A(props) { return <a {...{ href: props.u }}>x</a> }']
    const renders = sources.flatMap(src => [(u: string) => parse(ssrOf(src)({ u })).firstElementChild!, (u: string) => domOf(src)({ u }) as Element])
    fc.assert(fc.property(url, (value) => {
      for (const render of renders) {
        for (const attr of render(value).attributes)
          expect(/^(?:javascript|vbscript):/.test(browserUrl(attr.value))).toBe(false)
      }
    }), { numRuns: 100 })
  })
})

describe('raw text in <script> and <style> cannot close or reopen its element (39ea18a, 48d6926)', () => {
  const UNSAFE = /<\/script|<script|<!--/i
  const compiled = {
    script: ssrOf('export function A(props) { return <script>{props.s}</script> }'),
    style: ssrOf('export function A(props) { return <style>{props.s}</style> }'),
  }

  test('a script body holds no </script, <script or <!-- in any case, and the element stays alone', () => {
    fc.assert(fc.property(nasty, (s) => {
      for (const out of [ssrRt.ssrRawText('script', s), escapeRawText(s, 'script'), compiled.script({ s }).slice(8, -9)]) {
        expect(UNSAFE.test(out)).toBe(false)
        const body = parse(`<script>${out}</script>`)
        expect(body.children.length).toBe(1)
        expect(body.firstElementChild!.tagName).toBe('SCRIPT')
        if (!UNSAFE.test(s))
          expect(out).toBe(s)
      }
    }), { numRuns: 300 })
  })

  test('a closing tag is escaped with a backslash and an opening tag or comment with \\u003c, so a JS string keeps its value', () => {
    for (const out of [ssrRt.ssrRawText('script', '</script><SCRIPT><!--'), escapeRawText('</script><SCRIPT><!--', 'script')])
      expect(out).toBe('<\\/script>\\u003cSCRIPT>\\u003c!--')
    for (const out of [ssrRt.ssrRawText('style', 'a</STYLE>'), escapeRawText('a</STYLE>', 'style')])
      expect(out).toBe('a<\\/STYLE>')
  })

  test('a style body holds no </style in any case, and the element stays alone', () => {
    fc.assert(fc.property(nasty, (s) => {
      for (const out of [ssrRt.ssrRawText('style', s), escapeRawText(s, 'style')])
        expect(/<\/style/i.test(out)).toBe(false)
      // happy-dom swallows the end tag after a trailing `<`; the newline keeps the oracle out of that bug.
      const body = parse(`<style>${ssrRt.ssrRawText('style', s)}\n</style><p>after</p>`)
      expect(body.children.length).toBe(2)
      expect(compiled.style({ s })).not.toMatch(/<\/style.*<\/style/is)
    }), { numRuns: 300 })
  })
})

// What a node shows once the DOM and the SSR markup are read alike: elements, namespaces, attributes, the properties that mirror them, and text with comments dropped.
type Shape = string | { tag: string, ns: string | null, attrs: Array<[string, string]>, props: Record<string, unknown>, kids: Shape[] }

// The properties read for each tag: the DOM sets them and the server writes the attribute that makes the browser start with them.
const PROP_TAGS: Record<string, string[]> = {
  input: ['checked', 'value'],
  textarea: ['value'],
  option: ['selected', 'value'],
  video: ['muted'],
  audio: ['muted'],
}

// Whether an option of parsed markup is selected: the last one with the attribute, else the first of its select, as the HTML parser does (happy-dom gets it wrong when the last option carries the attribute).
function parsedSelected(option: Element): boolean {
  const options = [...(option.closest('select')?.querySelectorAll('option') ?? [option])]
  const chosen = options.findLast(o => o.hasAttribute('selected')) ?? options[0]
  return option === chosen
}

// `parsed` marks nodes the HTML parser made.
function shapeOf(node: Node, parsed = false): Shape[] {
  const out: Shape[] = []
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      const text = child.textContent ?? ''
      if (typeof out.at(-1) === 'string')
        out[out.length - 1] += text
      else if (text !== '')
        out.push(text)
    }
    else if (child.nodeType === 1) {
      const el = child as Element
      const props: Record<string, unknown> = {}
      for (const p of PROP_TAGS[el.localName] ?? [])
        props[p] = parsed && p === 'selected' ? parsedSelected(el) :(el as unknown as Record<string, unknown>)[p]
      const attrs = [...el.attributes].map((a): [string, string] => [a.name, a.value]).filter(([n, v]) => !(n in props) && !(n === 'class' && v === '')).sort(([a], [b]) => (a < b ? -1 : 1))
      const kids = el.localName === 'textarea' ? [] : shapeOf(el, parsed)
      out.push({ tag: el.localName, ns: el.namespaceURI, attrs, props, kids })
    }
  }
  return out
}

describe('SSR and DOM output show the same page for the same props (d296fd7, 48d6926, 0f79d9f, 4deba15, 39ea18a, b84216b)', () => {
  const text = fc.oneof(nasty, fc.constantFrom('', 'a', '\nlead', '\n\nlead', '\r\nlead', '\rlead', 'x\n'))
  const value = fc.oneof(text, fc.integer({ min: -3, max: 3 }), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, ''))
  // A text field drops line breaks from its value in a browser and not in the oracle.
  const fieldValue = fc.oneof(nasty.map(s => s.replace(/[\r\n]/g, '')), fc.integer({ min: -3, max: 3 }), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, ''))
  const areaValue = fc.oneof(text,fc.integer({ min: -3, max: 3 }), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, ''))
  const flag = fc.oneof(fc.boolean(), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, 1, '', 'yes'))

  const parity = (src: string, props: fc.Arbitrary<unknown>, numRuns = 100): void => {
    const renderSsr = ssrOf(src)
    const renderDom = domOf(src)
    fc.assert(fc.property(props, (p) => {
      const server = shapeOf(parse(renderSsr(p)), true)
      const host = document.createElement('div')
      host.appendChild(renderDom(p))
      expect(shapeOf(host)).toEqual(server)
    }), { numRuns })
  }

  // The same attributes written as literals, which the compiler folds into the template, and passed as props, which the runtime writes.
  test('a literal folded at compile time renders the same as the value passed as a prop, on both targets', () => {
    const names = ['class', 'title', 'data-n', 'aria-expanded', 'hidden', 'draggable', 'tabindex'] as const
    const literal = fc.oneof(text, fc.integer({ min: -3, max: 3 }), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, ''))
    const code = (v: unknown): string => v === undefined ? 'undefined' : JSON.stringify(v)
    const props = names.map(n => `${n}={p[${JSON.stringify(n)}]}`).join(' ')
    const viaProps = `export function A(p) { return <div ${props}><input type="checkbox" checked={p.checked} indeterminate={p.indeterminate} /><input type="text" value={p.value} /><select><option>first</option><option selected={p.selected}>{p.text}</option></select><video muted={p.muted} /></div> }`
    const viaPropsSsr = ssrOf(viaProps)
    const viaPropsDom = domOf(viaProps)
    fc.assert(fc.property(fc.record({ class: literal, title: literal, 'data-n': literal, 'aria-expanded': literal, hidden: literal, draggable: literal, tabindex: literal, checked: flag, indeterminate: flag, value: fieldValue, selected: flag, muted: flag, text: literal }), (p) => {
      const folded = `export function A() { return <div ${names.map(n => `${n}={${code(p[n])}}`).join(' ')}><input type="checkbox" checked={${code(p.checked)}} indeterminate={${code(p.indeterminate)}} /><input type="text" value={${code(p.value)}} /><select><option>first</option><option selected={${code(p.selected)}}>{${code(p.text)}}</option></select><video muted={${code(p.muted)}} /></div> }`
      const foldedParsed = parse(ssrOf(folded)())
      const server = shapeOf(foldedParsed, true)
      const foldedHost = document.createElement('div')
      foldedHost.appendChild(domOf(folded)())
      const dom = shapeOf(foldedHost)
      expect(dom).toEqual(server)
      const viaPropsParsed = parse(viaPropsSsr(p))
      expect(shapeOf(viaPropsParsed, true)).toEqual(server)
      expect(viaPropsParsed.innerHTML).toBe(foldedParsed.innerHTML)
      const viaPropsHost = document.createElement('div')
      viaPropsHost.appendChild(viaPropsDom(p))
      expect(shapeOf(viaPropsHost)).toEqual(dom)
    }), { numRuns: 40 })
  })

  test('plain, boolean and aria attributes of any value, and text children', () => {
    parity(
      'export function A(p) { return <div class={p.c} title={p.t} id="x" data-n={p.n} hidden={p.h} aria-expanded={p.b} draggable={p.d} tabindex={p.i}>{p.text}<b>{p.t}</b></div> }',
      fc.record({ c: fc.oneof(value, fc.boolean()), t: value, n: value, h: flag, b: flag, d: flag, i: value, text: value }),
    )
  })

  test('form controls keep their checked, selected, muted, value and indeterminate state', () => {
    parity(
      'export function A(p) { return <form><input type="checkbox" checked={p.a} indeterminate={p.i} /><input type="text" value={p.v} disabled={p.d} /><input type="text" value={p.n} /><select value={p.n}><option value="a" selected={p.s}>a</option><option value="b">b</option></select><video muted={p.m} /><textarea value={p.t} /><textarea>{p.t}</textarea><pre>{p.t}</pre></form> }',
      fc.record({ a: flag, i: flag, v: fieldValue, d: flag, n: fieldValue, t: areaValue, s: flag, m: flag }),
    )
  })

  test('a spread carries the same attributes and state as the written ones', () => {
    parity(
      'export function A(p) { return <div><input {...p.r} {...p.f} /><div {...p.r}>{p.r.children}</div><textarea {...p.r} {...p.a} /><select {...p.r}><option {...p.o}>a</option><option>b</option></select></div> }',
      fc.record({
        r: fc.record({ hidden: flag, 'aria-hidden': flag, title: value, class: fc.oneof(value, fc.boolean()), htmlFor: value, 'data-x': value, onclick: value, key: value, ref: value, children: value }, { requiredKeys: [] }),
        f: fc.record({ checked: flag, disabled: flag, indeterminate: flag, value: fieldValue, type: fc.constantFrom('text', undefined) }, { requiredKeys: [] }),
        a: fc.record({ value: areaValue, disabled: flag }, { requiredKeys: [] }),
        // A falsy `selected` leaves a single-option select with nothing chosen in happy-dom; a browser picks the first option again.
        o: fc.record({ selected: fc.constantFrom(true, 1, 'yes', undefined) }, { requiredKeys: [] }),
      }),
    )
  })

  test('a select picks the option whose text, entities decoded, equals its value, on both targets', () => {
    parity(
      'export function A(p) { return <select value={p.v}><option>x &amp; y</option><option>caf&eacute;</option><option>plain</option></select> }',
      fc.record({ v: fc.constantFrom('x & y', 'café', 'plain', 'x &amp; y', 'caf&eacute;', 'none', undefined) }),
    )
  })

  test('a spread writes value as an attribute on an input only: a textarea and a select take it as content', () => {
    expect(ssrRt.ssrSpread({ value: 'x' }, 'input')).toBe(' value="x"')
    expect(ssrRt.ssrSpread({ value: 'x' }, 'textarea')).toBe('')
    expect(ssrRt.ssrSpread({ value: 'x' }, 'select')).toBe('')
    expect(ssrRt.ssrSpread({ value: 'x', title: 't' }, 'select')).toBe(' title="t"')
  })

  test('a spread muted state reaches a media element the way the written one does', () => {
    parity('export function A(p) { return <div><video {...p.r} /><audio {...p.r} /></div> }', fc.record({ r: fc.record({ muted: flag, title: value }, { requiredKeys: [] }) }))
  })

  test('an SVG child keeps the SVG namespace under the nearest svg, and HTML returns under foreignObject', () => {
    parity(
      'export function A(p) { return <div><svg viewBox={p.v} class={p.v}><circle r={p.r} />{p.show && <rect width={p.r} />}<g>{p.items.map(i => <path d={i} />)}</g><foreignObject><div>{p.v}</div></foreignObject></svg><span>{p.v}</span></div> }',
      fc.record({ v: value, r: value, show: fc.boolean(), items: fc.array(nasty, { maxLength: 3 }) }),
    )
  })
})

describe('the names the compiler invents never collide with the app\'s own (b84216b, 410363d, 9f9c9d3)', () => {
  // What the compiler names its own temporaries and helpers, and shapes close to them.
  const ours = ['_o0', '_a0', '_i0', '_e0', '_t0', '_t', '_s', '_f', '_m', '_p', '__p', '__esc', '__raw', '__template', '_ov0', '_txt0', '_e10', '_o1x', '_$a1', '__effect', '__insert', '__ssrAttr']
  const random = fc.oneof(fc.stringMatching(/^_{1,2}[a-z]{1,3}\d{0,2}$/), fc.stringMatching(/^[_$]{1,2}[a-z]{1,3}\d{0,2}[a-z_$]{0,2}$/))
  const names = fc.uniqueArray(random, { minLength: 8, maxLength: 8 })

  const template = (n: string[]): string => `
const ${n[4]} = 2
function Top({ ${n[6]} = ${n[4]}, q: ${n[7]} = [] }) { return <i>{${n[6]}}{${n[7]}.length}</i> }
export function A(props) {
  const ${n[0]} = 'a<b'
  const ${n[1]} = ['x', 'y']
  const ${n[2]} = props.hit
  const ${n[3]} = props.on
  function Inner({ ${n[6]} = ${n[4]}, q: ${n[7]} = [] }) { return <i>{${n[6]}}{${n[7]}.length}</i> }
  return (
    <>
      <p title={${n[0]}} onClick={${n[2]}}>{${n[0]}}</p>
      <ul>{${n[1]}.map(${n[5]} => <li key={${n[5]}}>{${n[5]}}{${n[4]}}</li>)}</ul>
      {${n[3]} && <b>{${n[0]}}</b>}
      {${n[3]} ? <u>{${n[4]}}</u> : <s>{${n[1]}.length}</s>}
      <Inner />
      <Inner ${n[6]}={7} q={[1]} />
      <Top />
      <Top ${n[6]}={7} q={[1]} />
    </>
  )
}`
  const canonical = template(['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'])

  // The identifiers both compilers write into that template, so a name drawn from them is one the app can truly collide with.
  const emitted = [...new Set([...compileSsr('T.tsx', canonical).code.matchAll(/\b_\w+/g), ...compileDom('T.tsx', canonical).code.matchAll(/\b_\w+/g)].map(m => m[0]))]
  const colliding = fc.uniqueArray(fc.oneof({ weight: 4, arbitrary: fc.constantFrom(...emitted, ...ours) }, { weight: 1, arbitrary: random }), { minLength: 8, maxLength: 8 })

  test('the compilers write names of the shapes this test draws from', () => {
    expect(emitted.filter(n => /^_[aeiot]\d+$/.test(n)).length).toBeGreaterThan(5)
    expect(emitted).toEqual(expect.arrayContaining(['__esc', '__template']))
  })

  test('each name the compilers write, taken by each of the app\'s own bindings in turn, changes nothing', () => {
    const taken = [...new Set([...emitted, ...ours])]
    const props = { on: true, hit: () => {} }
    const expectedSsr = ssrOf(canonical)(props)
    const reference = document.createElement('div')
    reference.appendChild(domOf(canonical)(props))
    const expectedShape = shapeOf(reference)
    for (const name of taken) {
      for (let slot = 0; slot < 8; slot++) {
        const n = ['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7']
        n[slot] = name
        const src = template(n)
        expect(ssrOf(src)(props)).toBe(expectedSsr)
        const host = document.createElement('div')
        host.appendChild(domOf(src)(props))
        expect(shapeOf(host)).toEqual(expectedShape)
      }
    }
  }, 30_000)

  test('a name with a number of two digits is not taken by the compiler\'s thirteenth loop either', () => {
    const page = (name: string): string => `export function A(props) {\n  const ${name} = ['q']\n  return <div>${'{props.xs.map((x, k) => <b>{x}{k}{NAME.length}</b>)}'.repeat(14)}</div>\n}`.replaceAll('NAME', name)
    const props = { xs: ['a', 'b', 'c'] }
    const wanted = ssrOf(page('plain'))(props)
    for (const base of ['_a', '_i', '_o', '_ov', '_e'])
      for (let k = 9; k <= 14; k++)
        expect(ssrOf(page(`${base}${k}`))(props)).toBe(wanted)
  })

  test('the page renders the same whatever the app calls its constants, parameters and destructured props', () => {
    const canonicalSsr = ssrOf(canonical)
    const canonicalDom = domOf(canonical)
    const expectedFor = (on: boolean) => {
      const props = { on, hit: () => {} }
      const reference = document.createElement('div')
      reference.appendChild(canonicalDom(props))
      return { ssr: canonicalSsr(props), shape: shapeOf(reference) }
    }
    const expected = { true: expectedFor(true), false: expectedFor(false) }
    fc.assert(fc.property(fc.oneof(names, colliding), fc.boolean(), (n, on) => {
      const src = template(n)
      let hits = 0
      const props = { on, hit: () => { hits++ } }
      const want = expected[on ? 'true' : 'false']
      expect(ssrOf(src)(props)).toBe(want.ssr)
      const host = document.createElement('div')
      host.appendChild(domOf(src)(props))
      expect(shapeOf(host)).toEqual(want.shape)
      document.body.replaceChildren(host)
      host.querySelector('p')!.dispatchEvent(new Event('click', { bubbles: true }))
      expect(hits).toBe(1)
    }), { numRuns: 80 })
  }, 30_000)
})

describe('a .map in JSX loops over any iterable, or nothing for null, undefined and false (9f9c9d3)', () => {
  const rows = fc.uniqueArray(fc.string({ maxLength: 4 }), { maxLength: 6 })
  const shapes: Array<(items: unknown[]) => unknown> = [
    items => items,
    items => new Set(items),
    items => new Set(items).values(),
    items => new Map(items.map(i => [i, 1])).keys(),
    (items) => { function* gen(): Generator<unknown> { yield* items }; return gen() },
  ]
  const input = fc.tuple(rows, fc.nat(shapes.length - 1))
  const empty = fc.constantFrom(null, undefined, false).map(given => ({ items: [] as string[], k: 0, none: true, given: given as unknown }))
  // A destructured parameter takes the runtime loop instead of the inlined one.
  const sources: Record<string, { src: string, wrap: (row: string) => unknown }> = {
    unkeyed: { src: 'export function A(props) { return <ul>{props.rows.map((row, i) => <li>{i}:{row}</li>)}</ul> }', wrap: row => row },
    keyed: { src: 'export function A(props) { return <ul>{props.rows.map((row, i) => <li key={row}>{i}:{row}</li>)}</ul> }', wrap: row => row },
    destructured: { src: 'export function A(props) { return <ul>{props.rows.map(([row], i) => <li>{i}:{row}</li>)}</ul> }', wrap: row => [row] },
    nested: { src: 'export function A(props) { return <ul>{props.rows.map(row => <li><b>{row}</b>{props.rows.map(r => <i>{r}</i>)}</li>)}</ul> }', wrap: row => row },
  }

  for (const [kind, { src, wrap }] of Object.entries(sources)) {
    test(`${kind}: server and browser rows equal Array.from of the input`, () => {
      const ssr = ssrOf(src)
      const dom = domOf(src)
      // The nested loop reads the input once per row, which only an array or a Set survives, and an iterator is spent by one pass: each target builds its own input.
      const arb = fc.oneof(input.map(([items, k]) => ({ items, k, none: false, given: undefined as unknown })), empty).filter(({ k }) => kind !== 'nested' || k < 2)
      fc.assert(fc.property(arb, ({ items, k, none, given }) => {
        const make = (): unknown => none ? given : shapes[k]!(items.map(wrap))
        const wanted = kind === 'nested' ? items.map(row => `${row}${items.join('')}`) : items.map((row, i) => `${i}:${row}`)
        const textOf = (li: Element): string => li.textContent!
        const server = [...parse(ssr({ rows: make() })).querySelectorAll(':scope > ul > li')].map(textOf)
        const host = document.createElement('div')
        host.appendChild(dom({ rows: make() }))
        const browser = [...host.querySelectorAll(':scope > ul > li')].map(textOf)
        expect(server).toEqual(wanted)
        expect(browser).toEqual(wanted)
      }), { numRuns: 80 })
    })
  }
})

describe('server-only load and clientData code never reaches the client build, in any export form (87a32fd)', () => {
  const SENTINEL = 'sentinel-secret-9f2c'
  const body = `{ return process.env.DATABASE_URL + '${SENTINEL}' }`
  const kind = fc.constantFrom('function', 'arrow', 'function expression')
  const form = fc.record({
    shape: fc.constantFrom('export decl', 'export const', 'export const beside others', 'export const after others', 'local then export list', 'renamed export list', 'string-named export list', 'declared in export list'),
    kind,
    isAsync: fc.boolean(),
    exported: fc.constantFrom('load', 'clientData'),
    local: fc.constantFrom('fetchData', 'x', '_load', 'getIt'),
  })
  // The same function in each of the ways a module can export it.
  const moduleOf = ({ shape, kind, isAsync, exported, local }: { shape: string, kind: string, isAsync: boolean, exported: string, local: string }): string => {
    const a = isAsync ? 'async ' : ''
    const fn = (name: string): string => kind === 'function' ? `${a}function ${name}() ${body}` : kind === 'arrow' ? `${a}() => ${body}` : `${a}function () ${body}`
    const value = (): string => kind === 'function' ? `${a}function () ${body}` : fn('')
    const declared = (name: string): string => kind === 'function' ? fn(name) : `const ${name} = ${value()}`
    const lines: string[] = ['export default function Page() { return <p>hi</p> }', 'export const other = () => \'kept\'', 'const helper = () => \'kept-too\'', 'export { helper }']
    switch (shape) {
      case 'export decl': lines.push(kind === 'function' ? `export ${fn(exported)}` : `export const ${exported} = ${value()}`); break
      case 'export const': lines.push(`export const ${exported} = ${value()}`); break
      case 'export const beside others': lines.push(`export const ${exported} = ${value()}, beside = 1`); break
      case 'export const after others': lines.push(`export const first = 1, ${exported} = ${value()}`); break
      case 'local then export list': lines.push(declared(exported), `export { ${exported} }`); break
      case 'renamed export list': lines.push(declared(local), `export { ${local} as ${exported} }`); break
      case 'string-named export list': lines.push(declared(local), `export { ${local} as "${exported}" }`); break
      default: lines.push(declared(local), `export { ${local} as ${exported}, other as renamed }`)
    }
    return lines.join('\n')
  }

  test('the sentinel is gone from the client output, the server flags stay right, and what else the module exports stays', () => {
    fc.assert(fc.property(form, (f) => {
      const src = moduleOf(f)
      const program = parseTsx('Page.tsx', src)
      const out = compileDom('Page.tsx', src).code
      expect(out).not.toContain(SENTINEL)
      expect(out).not.toContain('DATABASE_URL')
      expect(out).toContain('kept')
      expect(out).toContain('kept-too')
      expect(() => parseTsx('Page.tsx', out)).not.toThrow()
      // Both names count as a load export: each marks the module as server-run data code.
      expect(analyzeModule('Page.tsx', src, program).hasLoadExport).toBe(true)
      expect(readsPrivateEnv(program)).toBe(false)
      // The binding survives, so the export form still names something.
      expect(out.match(/\bexport\b[^\n]*/g)!.join('\n')).toMatch(f.shape === 'export decl' || f.shape.startsWith('export const') ? new RegExp(`\\b${f.exported}\\b`) : /export \{/)
    }), { numRuns: 120 })
  })

  test('a re-export of load from another module strips nothing of this one', () => {
    const src = `export default function Page() { return <p>hi</p> }\nconst load = () => '${SENTINEL}'\nexport { load } from './elsewhere'\nexport const used = load`
    expect(compileDom('Page.tsx', src).code).toContain(SENTINEL)
  })

  test('a non-load export holding the same code is kept', () => {
    const src = `export default function Page() { return <p>hi</p> }\nexport async function helper() ${body}`
    expect(compileDom('Page.tsx', src).code).toContain(SENTINEL)
  })

  test('a private env read beside a load export is still reported, and one inside it is not', () => {
    const outside = parseTsx('Page.tsx', `export const load = () => process.env.A\nexport default function Page() { return <p>{process.env.DATABASE_URL}</p> }`)
    expect(readsPrivateEnv(outside)).toBe(true)
    const inside = parseTsx('Page.tsx', `export const load = () => process.env.DATABASE_URL\nexport default function Page() { return <p>hi</p> }`)
    expect(readsPrivateEnv(inside)).toBe(false)
  })
})

describe('a compiler mistake points at the code it names, wherever it sits in the file (30b4d8b)', () => {
  const filler = fc.array(fc.constantFrom('\n', '\r\n', '\r', ' ', '\t', '\n\n', '/* é😀 日本 */', '// ñ😀\n', 'const s = \'😀é\'\n', '\n  '), { maxLength: 12 }).map(p => p.join(''))
  const gap = fc.constantFrom(' ', '\n', '\r\n  ', '\r', '\t', '\n\t\t')

  // The 1-based line and column of an offset, every LF, CRLF and lone CR ending a line, as an editor and TypeScript count them.
  const place = (code: string, offset: number): string => {
    const before = code.slice(0, offset)
    const breaks = [...before.matchAll(/\r\n|\r|\n/g)]
    const last = breaks.at(-1)
    return `${breaks.length + 1}:${offset - (last === undefined ? 0 : last.index + last[0].length) + 1}`
  }

  test('the offset of a known mistake, and its line and column, follow the code before it', () => {
    fc.assert(fc.property(filler, gap, gap, (before, a, b) => {
      const src = `${before}export function A(fn) {${a}return <div>${b}<button${a}onclick={fn}>x</button></div>${a}}`
      const at = src.indexOf('onclick')
      for (const compile of [compileDom, compileSsr]) {
        let thrown: (Error & { start?: number }) | undefined
        try {
          compile('A.tsx', src)
        }
        catch (err) {
          thrown = err as Error & { start?: number }
        }
        expect(thrown?.message).toStartWith('prunelle compiler: onclick in A.tsx')
        expect(thrown?.start).toBe(at)
        expect(formatLoc('A.tsx', src, thrown?.start)).toBe(`A.tsx:${place(src, at)}`)
      }
      const collected = collectMistakes(() => compileDom('A.tsx', src))
      expect(collected.mistakes.map(m => m.start)).toEqual([at])
    }), { numRuns: 80 })
  }, 30_000)
})

describe('HTML entities in JSX literals decode as a browser does (39ea18a, 0f79d9f)', () => {
  const tableSource = readFileSync(new URL('../src/compiler/shared.ts', import.meta.url), 'utf8')
  const table = tableSource.slice(tableSource.indexOf('HTML_ENTITIES: Record'), tableSource.indexOf('const ENTITY_RE'))
  const names = [...table.matchAll(/\b([A-Za-z][A-Za-z0-9]*): '/g)].map(m => m[1]!)
  // Numeric references outside 0x80-0x9F, where HTML remaps to windows-1252 and JSX does not.
  const codePoint = fc.oneof(fc.integer({ min: 1, max: 0x7F }), fc.integer({ min: 0xA0, max: 0x10FFFF }), fc.constantFrom(0, 0xD800, 0xDBFF, 0xDFFF, 0x110000, 0x7FFFFFFF))
  const entity = fc.oneof(
    fc.constantFrom(...names).map(n => `&${n};`),
    codePoint.map(c => `&#${c};`),
    codePoint.map(c => `&#x${c.toString(16)};`),
    codePoint.map(c => `&#x${c.toString(16).toUpperCase()};`),
    fc.constantFrom('& ', '&;', '&#;', '&#x;', '&&', '&zzq;', '&#xZZ;', '&1;', '&constructor;', '&toString;', '&__proto__;', 'ab', 'é', '😀'),
  )
  const withEntities = fc.array(entity, { maxLength: 6 }).map(p => p.join(''))
  const attrOf = (lit: string): string => {
    document.body.innerHTML = `<i title="${lit}"></i>`
    return document.body.firstElementChild!.getAttribute('title')!
  }

  test('the table has the entities the compiler knows', () => {
    expect(names).toContain('amp')
    expect(names).toContain('Omega')
    expect(names.length).toBeGreaterThan(200)
  })

  test('decodeHtmlEntities gives what an HTML parser gives for a string of references the compiler knows', () => {
    fc.assert(fc.property(withEntities, (s) => {
      expect(decodeHtmlEntities(s)).toBe(attrOf(s))
    }), { numRuns: 300 })
  })

  test('numeric references 0x80-0x9F decode to that code point, as TypeScript and Babel do for JSX, not to windows-1252', () => {
    expect(decodeHtmlEntities('&#x80;&#150;')).toBe('\u0080\u0096')
  })

  test('a file whose only entity has a digit in its name still decodes it in an attribute', () => {
    for (const name of names.filter(n => /\d/.test(n))) {
      const lit = `&${name};`
      expect(parse(ssrOf(`export function A() { return <i title="${lit}" /> }`)()).firstElementChild!.getAttribute('title')).toBe(attrOf(lit))
    }
  })

  test('escaping a string for a static attribute or text and decoding it again gives the string back', () => {
    fc.assert(fc.property(nasty, withEntities, (a, b) => {
      for (const s of [a, b, a + b]) {
        expect(decodeHtmlEntities(escapeStaticAttr(s))).toBe(s)
        expect(decodeHtmlEntities(escapeStaticText(s))).toBe(s)
      }
    }), { numRuns: 300 })
  })

  test('a JSX attribute literal is decoded once and renders as the browser reads the same attribute, on both targets', () => {
    fc.assert(fc.property(withEntities, (lit) => {
      const src = `export function A() { return <i title="${lit}" /> }`
      const expected = attrOf(lit)
      expect(parse(ssrOf(src)()).firstElementChild!.getAttribute('title')).toBe(expected)
      expect((domOf(src)() as Element).getAttribute('title')).toBe(expected)
    }), { numRuns: 60 })
  })

  test('a JSX text literal is decoded once and renders as the browser reads the same text, on both targets', () => {
    fc.assert(fc.property(withEntities, (lit) => {
      const src = `export function A() { return <p>${lit}</p> }`
      document.body.innerHTML = `<p>${lit}</p>`
      const expected = document.body.firstElementChild!.textContent
      expect(parse(ssrOf(src)()).firstElementChild!.textContent).toBe(expected)
      expect((domOf(src)() as Element).textContent).toBe(expected)
    }), { numRuns: 60 })
  })

  test('JSX text passed to a component as children is decoded once, and a string literal in braces is not decoded', () => {
    const wrapper = 'function B(p) { return <p>{p.children}</p> }'
    fc.assert(fc.property(withEntities, (lit) => {
      document.body.innerHTML = `<p>${lit}</p>`
      const expected = document.body.firstElementChild!.textContent
      const asChild = `${wrapper}\nexport function A() { return <B>${lit}</B> }`
      expect(parse(ssrOf(asChild)()).firstElementChild!.textContent).toBe(expected)
      expect((domOf(asChild)() as Element).textContent).toBe(expected)
      const inBraces = `${wrapper}\nexport function A() { return <div><B>{${JSON.stringify(lit)}}</B><i>{${JSON.stringify(lit)}}</i></div> }`
      expect(parse(ssrOf(inBraces)()).firstElementChild!.textContent).toBe(lit + lit)
      expect((domOf(inBraces)() as Element).textContent).toBe(lit + lit)
    }), { numRuns: 60 })
  })

  test('JSX text beside elements in a fragment, a conditional and a Suspense is decoded once on both targets', () => {
    const sources = [
      (lit: string) => `export function A() { return <>${lit}<b>x</b></> }`,
      (lit: string) => `export function A(p) { return <div>{p.on && <>${lit}<b>x</b></>}</div> }`,
      (lit: string) => `export function A(p) { return <div>{p.on ? <>${lit}<b>x</b></> : null}</div> }`,
    ]
    // A string in braces is not JSX text, so its entities stay as written.
    fc.assert(fc.property(withEntities, (lit) => {
      const src = `export function A() { return <>{${JSON.stringify(lit)}}<b>x</b></> }`
      expect(parse(ssrOf(src)()).textContent).toBe(`${lit}x`)
      const host = document.createElement('div')
      host.appendChild(domOf(src)())
      expect(host.textContent).toBe(`${lit}x`)
    }), { numRuns: 60 })
    fc.assert(fc.property(withEntities, fc.nat(sources.length - 1), (lit, k) => {
      document.body.innerHTML = `<p>${lit}</p>`
      const expected = `${document.body.firstElementChild!.textContent}x`
      const src = sources[k]!(lit)
      expect(parse(ssrOf(src)({ on: true })).textContent).toBe(expected)
      const host = document.createElement('div')
      host.appendChild(domOf(src)({ on: true }))
      expect(host.textContent).toBe(expected)
    }), { numRuns: 60 })
    fc.assert(fc.property(withEntities, (lit) => {
      document.body.innerHTML = `<p>${lit}</p>`
      const src = `import { Suspense } from 'prunelle'\nexport function A() { return <Suspense fallback={<i>wait</i>}>${lit}</Suspense> }`
      const want = document.body.firstElementChild!.textContent
      expect(parse(ssrOf(src, 'A', undefined, { Suspense })()).textContent).toBe(want)
    }), { numRuns: 60 })
  })

  test('an innerHTML literal keeps its entities as markup', () => {
    const markup = fc.array(fc.constantFrom('&lt;b&gt;', '&amp;', '<b>x</b>', '&#60;i&#62;', 'txt', '<br>', '&nbsp;'), { maxLength: 5 }).map(p => p.join(''))
    fc.assert(fc.property(markup, (lit) => {
      document.body.innerHTML = `<div>${lit}</div>`
      const expected = document.body.firstElementChild!.innerHTML
      const src = `export function A() { return <div innerHTML="${lit}" /> }`
      expect(parse(ssrOf(src)()).firstElementChild!.innerHTML).toBe(expected)
      expect((domOf(src)() as Element).innerHTML).toBe(expected)
    }), { numRuns: 60 })
  })
})

describe('one rgpd/third-party-url warning per distinct third-party origin, in the order they appear (0eee291, 943f64f)', () => {
  const SITE = 'https://mysite.com'
  // Same-site, relative, non-web, local and third-party URLs, several of them on one origin or differing from another only by scheme, port, host case or a suffix.
  const urls = fc.constantFrom(
    'https://mysite.com/a.png', 'https://MYSITE.com/b.png', '/rel/c.png', 'rel/d.png', 'data:image/png;base64,AAAA', 'http://localhost:3000/e.png', 'https://app.localhost/f.png',
    'https://cdn1.example/x.png', 'https://cdn1.example/y.png', 'HTTPS://CDN1.EXAMPLE/z.png', 'http://cdn1.example/x.png', 'https://cdn1.example:8443/x.png',
    'https://cdn2.example/x.png', '//cdn3.example/q.png', '//cdn2.example/other.png', 'https://sub.cdn2.example/x.png', 'https://mysite.com.evil.example/x.png',
  )
  const list = fc.array(urls, { minLength: 1, maxLength: 7 })

  // The distinct origins of the URLs that leave this site and this machine, first appearance first.
  const origins = (all: string[]): string[] => {
    const out: string[] = []
    for (const u of all) {
      if (!/^(?:https?:)?\/\//i.test(u))
        continue
      const parsed = new URL(u, 'https://site.invalid')
      if (parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost') || parsed.origin === SITE || out.includes(parsed.origin))
        continue
      out.push(parsed.origin)
    }
    return out
  }

  const emitted = (jsx: string): string[] => analyzeModule('Page.tsx', `export default function Page(props) { const c = props.c\n return ${jsx} }`).warnings
    .filter(w => w.rule === 'rgpd/third-party-url' && shouldEmitWarning(w, undefined, SITE))
    .map(w => w.urlOrigin!)

  // Each way a list of URLs reaches one attribute of one element: the markup, and the URLs it holds.
  const q = (u: string): string => JSON.stringify(u)
  const placements: Array<[name: string, build: (all: string[]) => [jsx: string, shown: string[]]]> = [
    ['a srcset', all => [`<img alt="" width="1" height="1" srcset="${all.map((u, i) => `${u} ${i + 1}x`).join(', ')}" />`, all]],
    ['a style with a url() list', all => [`<div style="background-image: ${all.map(u => `url(${u})`).join(', ')}" />`, all]],
    ['a quoted url() list in a style expression', all => [`<div style={"background-image: ${all.map(u => `url('${u}')`).join(', ')}"} />`, all]],
    ['a conditional chain in src', all => [`<img alt="" width="1" height="1" src={${all.map(q).reduceRight((rest, lit) => `c ? ${lit} : ${rest}`)}} />`, all]],
    ['a logical chain in src', all => [`<iframe title="t" src={${all.map(q).join(' || ')}} />`, all]],
    ['a poster that is conditional', all => [`<video poster={c ? ${q(all[0]!)} : ${q(all.at(-1)!)}} />`, [all[0]!, all.at(-1)!]]],
    ['an svg image href', all => [`<svg><image href={c ? ${q(all[0]!)} : ${q(all.at(-1)!)}} /></svg>`, [all[0]!, all.at(-1)!]]],
    ['an svg use xlink:href', all => [`<svg><use xlink:href={${q(all[0]!)}} /></svg>`, [all[0]!]]],
  ]

  for (const [name, build] of placements) {
    test(`${name} names each third-party origin once, in order, and a same-site URL before it hides nothing`, () => {
      fc.assert(fc.property(list, (all) => {
        const [jsx, shown] = build(all)
        expect(emitted(jsx)).toEqual(origins(shown))
      }), { numRuns: 100 })
    })
  }
})

describe('a dynamic child template takes the namespace of its nearest svg, foreignObject or math ancestor (48d6926)', () => {
  type Ns = 'html' | 'svg' | 'math'
  interface Tree { tag: string, wrap: 'none' | 'cond' | 'map', kids: Tree[] }
  // happy-dom has no MathML: the HTML parser gives a math element the HTML namespace.
  const NS_URI: Record<Ns, string> = { html: 'http://www.w3.org/1999/xhtml', svg: 'http://www.w3.org/2000/svg', math: 'http://www.w3.org/1999/xhtml' }
  // `a`, `title` and `style`-like names exist in both HTML and SVG: they must follow the ancestor, never flip it.
  const TAGS: Record<Ns, string[]> = {
    html: ['div', 'a', 'title', 'svg', 'math'],
    svg: ['g', 'a', 'title', 'feOffset', 'foreignObject', 'text', 'svg'],
    math: ['mrow'],
  }
  // The namespace the children of `tag` live in, and so the one their own tag is made in.
  const within = (ns: Ns, tag: string): Ns => tag === 'svg' ? 'svg' : tag === 'math' ? 'math' : tag === 'foreignObject' && ns === 'svg' ? 'html' : ns
  const own = (ns: Ns, tag: string): Ns => tag === 'svg' ? 'svg' : tag === 'math' ? 'math' : ns

  // An HTML parser closes an <a> that opens inside another <a>, and happy-dom does the same in SVG, so no <a> sits under one.
  const tree = (ns: Ns, depth: number, inA = false, only?: string[]): fc.Arbitrary<Tree> => fc.constantFrom(...(only ?? TAGS[ns]).filter(t => !(inA && t === 'a'))).chain(tag => fc.record({
    tag: fc.constant(tag),
    wrap: fc.constantFrom('none', 'cond', 'map'),
    // A <title> holds text only in HTML and happy-dom, so it stays a leaf.
    kids: depth >= 3 || tag === 'title' ? fc.constant([]) : fc.array(tree(within(ns, tag), depth + 1, inA || tag === 'a'), { maxLength: 2 }),
  }))

  const markup = (t: Tree): string => {
    const kids = t.kids.map(k => k.wrap === 'cond' ? `{c.value && ${markup(k)}}` : k.wrap === 'map' ? `{items.value.map(() => ${markup(k)})}` : markup(k)).join('')
    return `<${t.tag}>${kids}</${t.tag}>`
  }
  // Each element's `tag namespace` in document order, `null` where happy-dom's own parser gets it wrong: it keeps the SVG namespace for the HTML inside a foreignObject of the same template.
  const expected = (t: Tree, ns: Ns, quirk: boolean): Array<string | null> => {
    const mine = own(ns, t.tag)
    const inside = within(ns, t.tag)
    const next = t.tag === 'foreignObject' && ns === 'svg' ? true : inside === 'svg' ? false : quirk
    return [
      mine !== 'svg' && quirk ? null : `${t.tag.toLowerCase()} ${NS_URI[mine]}`,
      ...t.kids.flatMap(k => expected(k, inside, k.wrap === 'none' ? next : false)),
    ]
  }

  test('every element, in a template of its own or not, is made in the namespace its ancestors give it', () => {
    // A component may return an SVG-only tag as its root, to be used under an svg of its parent: that root is SVG without an svg around it.
    const roots = fc.oneof(
      tree('html', 0).map(t => [t, 'html'] as const),
      tree('svg', 0, false, ['g', 'feOffset', 'text', 'foreignObject']).map(t => [t, 'svg'] as const),
    )
    fc.assert(fc.property(roots, ([root, ns]) => {
      const A = domOf(`import { signal } from 'prunelle'\nexport function A() { const c = signal(true); const items = signal([1]); return ${markup(root)} }`)
      const host = document.createElement('div')
      host.appendChild(A())
      const got = [...host.querySelectorAll('*')].map(el => `${el.localName.toLowerCase()} ${el.namespaceURI}`)
      const wanted = expected(root, ns, false)
      expect(got.map((g, i) => wanted[i] === null ? null : g)).toEqual(wanted)
    }), { numRuns: 150 })
  })

  test('a dynamic <a> under a component rooted in <g> is an SVG element', () => {
    const A = domOf('import { signal } from \'prunelle\'\nexport function A() { const c = signal(true); return <g>{c.value && <a />}</g> }')
    const host = document.createElement('div')
    host.appendChild(A())
    expect(host.querySelector('a')!.namespaceURI).toBe('http://www.w3.org/2000/svg')
  })
})

describe('a fragment hydrates against its server markup and hides and shows like a fresh mount (f28e73c, 4f3ff38, 4deba15, 78d3bbd)', () => {
  type Item =
    | { k: 'el' | 'text' | 'sig' | 'and' | 'tern' | 'map' | 'sub', n: number }
    | { k: 'frag' | 'andFrag', n: number, kids: Item[] }
  interface State { a: boolean, sig: string | number, list: string[], show: boolean }

  const leaf = fc.constantFrom('el', 'text', 'text', 'sig', 'sig', 'and', 'tern', 'map').map(k => ({ k, n: 0 }) as Item)
  const items = (depth: number, allowSub: boolean): fc.Arbitrary<Item[]> => {
    const kinds: Array<fc.Arbitrary<Item>> = [leaf, leaf, leaf]
    if (allowSub)
      kinds.push(fc.constant<Item>({ k: 'sub', n: 0 }))
    if (depth < 3)
      kinds.push(fc.record({ k: fc.constantFrom('frag', 'andFrag'), n: fc.constant(0), kids: items(depth + 1, allowSub) }) as fc.Arbitrary<Item>)
    // A component that is the only child of its fragment is called once, with no effect around it: it re-renders on a signal only beside a sibling.
    return fc.array(fc.oneof(...kinds), { minLength: 1, maxLength: 3 }).filter(list => list.length > 1 || list[0]!.k !== 'sub')
  }
  // Numbers every item so each element and text of a case is told apart.
  const label = (list: Item[], c: { n: number }): Item[] => list.map(item => 'kids' in item ? { ...item, n: c.n++, kids: label(item.kids, c) } : { ...item, n: c.n++ })

  // A local component may take the name of one of prunelle's own tags: it is still the app's own.
  const subName = fc.constantFrom('Sub', 'Catch', 'Head', 'Region', 'Suspense', 'ConsentGate')
  const SIGS: Array<string | number> = ['x', '', 0, 5, 'y']
  const LISTS = [[], ['p'], ['p', 'q'], ['q', 'p', 'r']]
  const ops = fc.array(fc.constantFrom('a', 'sig', 'list', 'show'), { maxLength: 8 })
  const cases = fc.record({
    main: items(0, true),
    sub: items(1, false),
    name: subName,
    branching: fc.boolean(),
    a: fc.boolean(),
    sig: fc.nat(SIGS.length - 1),
    list: fc.nat(LISTS.length - 1),
    ops,
  })

  const jsxOf = (list: Item[], name: string): string => list.map((item): string => {
    switch (item.k) {
      case 'el': return `<span>e${item.n}</span>`
      case 'text': return `t${item.n}`
      case 'sig': return '{sig.value}'
      case 'and': return `{a.value && <u>u${item.n}</u>}`
      case 'tern': return `{a.value ? <p>p${item.n}</p> : "x${item.n}"}`
      case 'map': return '{list.value.map(i => <li>{i}</li>)}'
      case 'sub': return `<${name} a={a} sig={sig} list={list} />`
      case 'frag': return `<>${jsxOf(item.kids, name)}</>`
      case 'andFrag': return `{a.value && <>${jsxOf(item.kids, name)}</>}`
    }
  }).join('')

  // What the page should hold, written as the HTML the markup gives, from the grammar and the state alone.
  const modelOf = (list: Item[], sub: Item[], s: State, branching: boolean): string => list.map((item): string => {
    switch (item.k) {
      case 'el': return `<span>e${item.n}</span>`
      case 'text': return `t${item.n}`
      case 'sig': return String(s.sig)
      case 'and': return s.a ? `<u>u${item.n}</u>` : ''
      case 'tern': return s.a ? `<p>p${item.n}</p>` : `x${item.n}`
      case 'map': return s.list.map(i => `<li>${i}</li>`).join('')
      case 'sub': return branching && !s.a ? '<i>alt</i>alt' : modelOf(sub, sub, s, branching)
      case 'frag': return modelOf(item.kids, sub, s, branching)
      case 'andFrag': return s.a ? modelOf(item.kids, sub, s, branching) : ''
    }
  }).join('')

  const serialize = (shape: Shape[]): string => shape.map(s => typeof s === 'string' ? s : `<${s.tag}>${serialize(s.kids)}</${s.tag}>`).join('')

  // A branching component reads `a` in its own body, so the parent re-renders it whole when `a` changes.
  const sourceOf = (c: { main: Item[], sub: Item[], name: string, wrapped: boolean, branching: boolean }): string => {
    const main = jsxOf(c.main, c.name)
    const body = c.wrapped ? `<div>{show.value ? <>${main}</> : null}</div>` : `<>${main}</>`
    const shown = `<>${jsxOf(c.sub, c.name)}</>`
    const sub = c.branching ? `if (a.value) return ${shown}; return <><i>alt</i>alt</>` : `return ${shown}`
    return `function ${c.name}({ a, sig, list }) { ${sub} }\nexport function A({ a, sig, list, show }) { return ${body} }`
  }


  const signalsOf = (s: State): Record<string, { value: unknown }> => ({ a: signal(s.a), sig: signal(s.sig), list: signal(s.list), show: signal(s.show) })
  const stateOf = (raw: { a: boolean, sig: number, list: number }): State => ({ a: raw.a, sig: SIGS[raw.sig]!, list: LISTS[raw.list]!, show: true })

  // Moves the state one step and writes it to each set of signals.
  const apply = (state: State, op: string, targets: Array<Record<string, { value: unknown }>>): void => {
    if (op === 'a')
      state.a = !state.a
    else if (op === 'sig')
      state.sig = SIGS[(SIGS.indexOf(state.sig) + 1) % SIGS.length]!
    else if (op === 'list')
      state.list = LISTS[(LISTS.indexOf(state.list) + 1) % LISTS.length]!
    else
      state.show = !state.show
    for (const target of targets) {
      target.a!.value = state.a
      target.sig!.value = state.sig
      target.list!.value = state.list
      target.show!.value = state.show
    }
  }

  test('a root fragment hydrates every server element in place with no warning, and then follows a fresh mount through any changes', () => {
    fc.assert(fc.property(cases, (raw) => {
      const counter = { n: 0 }
      const main = label(raw.main, counter)
      const sub = label(raw.sub, counter)
      const src = sourceOf({ ...raw, main, sub, wrapped: false })
      const state = stateOf(raw)
      const want = (): string => modelOf(main, sub, state, raw.branching)

      const server = ssrOf(src, 'A', { isIsland: true })(signalsOf(state))
      expect(serialize(shapeOf(parse(server), true))).toBe(want())

      const A = domOf(src)
      const mounted = document.createElement('div')
      const fresh = signalsOf(state)
      const dispose = domIndex.mount(mounted, () => A(fresh) as Node)
      expect(serialize(shapeOf(mounted))).toBe(want())

      const host = document.createElement('pru-island')
      host.innerHTML = server
      document.body.replaceChildren(host)
      const before = [...host.querySelectorAll('*')]
      const hydrated = signalsOf(state)
      const warnings: string[] = []
      const quiet = console.warn
      const env = process.env.NODE_ENV ?? 'test'
      console.warn = (...args: unknown[]) => { warnings.push(args.join(' ')) }
      process.env.NODE_ENV = 'production'
      try {
        domIndex.hydrate(host, () => A(hydrated) as Node)
      }
      finally {
        console.warn = quiet
        process.env.NODE_ENV = env
      }
      expect(before.filter(el => !host.contains(el)).map(el => el.outerHTML)).toEqual([])
      expect(warnings).toEqual([])
      expect(serialize(shapeOf(host))).toBe(want())

      for (const op of raw.ops.filter(o => o !== 'show')) {
        apply(state, op, [fresh, hydrated])
        expect(serialize(shapeOf(mounted))).toBe(want())
        expect(serialize(shapeOf(host))).toBe(want())
      }
      dispose()
    }), { numRuns: 250 })
  })

  test('hiding a fragment removes every node it rendered, and showing it again renders the children the state calls for', () => {
    fc.assert(fc.property(cases, (raw) => {
      const counter = { n: 0 }
      const main = label(raw.main, counter)
      const sub = label(raw.sub, counter)
      const src = sourceOf({ ...raw, main, sub, wrapped: true })
      const state = stateOf(raw)
      const want = (): string => `<div>${state.show ? modelOf(main, sub, state, raw.branching) : ''}</div>`
      expect(serialize(shapeOf(parse(ssrOf(src, 'A', { isIsland: true })(signalsOf(state))), true))).toBe(want())

      const props = signalsOf(state)
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => domOf(src)(props) as Node)
      expect(serialize(shapeOf(host))).toBe(want())
      for (const op of raw.ops) {
        const rendered = [...host.querySelector('div')!.querySelectorAll('*')]
        const hiding = op === 'show' && state.show
        apply(state, op, [props])
        expect(serialize(shapeOf(host))).toBe(want())
        if (hiding)
          expect(rendered.filter(el => host.contains(el)).map(el => el.outerHTML)).toEqual([])
      }
      dispose()
    }), { numRuns: 250 })
  })

  test('a fragment shown by a conditional inside an element hydrates in place', () => {
    const src = 'export function A({ show }) { return <div>{show.value && <><b>1</b><i>2</i></>}</div> }'
    const host = document.createElement('pru-island')
    host.innerHTML = ssrOf(src, 'A', { isIsland: true })({ show: signal(true) })
    document.body.replaceChildren(host)
    const env = process.env.NODE_ENV ?? 'test'
    process.env.NODE_ENV = 'production'
    try {
      domIndex.hydrate(host, () => domOf(src)({ show: signal(true) }) as Node)
    }
    finally {
      process.env.NODE_ENV = env
    }
    expect(serialize(shapeOf(host))).toBe('<div><b>1</b><i>2</i></div>')
  })

  test('a fragment held in a variable that two returns use hydrates in place (#527)', () => {
    const src = `function G({ label, href }) {
      const inner = <><b>1</b><i>{label}</i></>
      if (href)
        return <a href={href}>{inner}</a>
      return <div>{inner}</div>
    }
    export function A() { return <section><G label="L" /><G label="M" href="/x" /></section> }`
    const host = document.createElement('pru-island')
    host.innerHTML = ssrOf(src, 'A', { isIsland: true })()
    document.body.replaceChildren(host)
    const env = process.env.NODE_ENV ?? 'test'
    process.env.NODE_ENV = 'production'
    try {
      domIndex.hydrate(host, () => domOf(src)() as Node)
    }
    finally {
      process.env.NODE_ENV = env
    }
    expect(serialize(shapeOf(host))).toBe('<section><div><b>1</b><i>L</i></div><a><b>1</b><i>M</i></a></section>')
  })
})

describe('destructured props and loop rows with defaults behave like native destructuring, each default running at most once (912a465, 249d269, bf44910, d541e5e, 4deba15)', () => {
  type Def = 'none' | 'lit' | 'make' | 'emptyArr' | 'emptyObj' | 'ident' | 'prev'
  type Shape =
    | { t: 'leaf' }
    | { t: 'obj', entries: Array<{ key: string, def: Def, sub: Shape }>, rest: boolean }
    | { t: 'arr', entries: Array<{ def: Def, sub: Shape }>, rest: boolean }

  // A computed key: a call the pattern must run once, and that answers `kk`.
  const COMPUTED = '[kfn()]'
  const defFor = (sub: Shape): fc.Arbitrary<Def> => sub.t === 'leaf'
    ? fc.constantFrom('none', 'none', 'lit', 'make', 'emptyArr', 'emptyObj', 'ident', 'prev')
    : sub.t === 'obj' ? fc.constantFrom('none', 'none', 'make', 'emptyArr', 'emptyObj') : fc.constantFrom('none', 'none', 'make', 'emptyArr')

  const shape = (depth: number): fc.Arbitrary<Shape> => depth >= 3
    ? fc.constant<Shape>({ t: 'leaf' })
    : fc.oneof({ weight: 3, arbitrary: fc.constant<Shape>({ t: 'leaf' }) }, { weight: 1, arbitrary: objShape(depth) }, { weight: 1, arbitrary: arrShape(depth) })
  const entry = (depth: number): fc.Arbitrary<{ def: Def, sub: Shape }> => shape(depth + 1).chain(sub => defFor(sub).map(def => ({ def, sub })))
  const objShape = (depth: number): fc.Arbitrary<Shape> => fc.uniqueArray(fc.constantFrom('a', 'b', 'c', 'x-y', COMPUTED), { minLength: 1, maxLength: 3 }).chain(keys => fc.tuple(
    fc.tuple(...keys.map(() => entry(depth))),
    fc.boolean(),
  ).map(([entries, rest]) => ({ t: 'obj', entries: entries.map((e, i) => ({ key: keys[i]!, ...e })), rest }) as Shape))
  const arrShape = (depth: number): fc.Arbitrary<Shape> => fc.tuple(fc.array(entry(depth), { minLength: 1, maxLength: 3 }), fc.boolean()).map(([entries, rest]) => ({ t: 'arr', entries, rest }) as Shape)

  // The pattern's source and the names it binds, in the order JS binds them; a default may read only the names bound before it.
  const render = (s: Shape, st: { n: number, scope: string[], makes: number, rests: string[] }): string => {
    const defSrc = (def: Def): string => {
      switch (def) {
        case 'none': return ''
        case 'lit': return ' = 7'
        case 'make': st.makes++; return ' = make()'
        case 'emptyArr': return ' = []'
        case 'emptyObj': return ' = {}'
        case 'ident': return ' = DEF'
        // A rest binding is rebuilt on each read, so what copies it would differ from read to read.
        case 'prev': return ` = ${st.scope.filter(n => !st.rests.includes(n)).at(-1) ?? 'DEF'}`
      }
    }
    if (s.t === 'leaf') {
      const name = `n${st.n++}`
      st.scope.push(name)
      return name
    }
    const rest = (): string => {
      const name = `n${st.n++}`
      st.scope.push(name)
      st.rests.push(name)
      return `, ...${name}`
    }
    if (s.t === 'obj') {
      const parts = s.entries.map((e) => {
        const def = defSrc(e.def)
        return `${e.key === 'x-y' ? '\'x-y\'' : e.key}: ${render(e.sub, st)}${def}`
      })
      return `{ ${parts.join(', ')}${s.rest ? rest() : ''} }`
    }
    const parts = s.entries.map((e) => {
      const def = defSrc(e.def)
      return `${render(e.sub, st)}${def}`
    })
    return `[${parts.join(', ')}${s.rest ? rest() : ''}]`
  }

  const leafValue = fc.oneof(fc.constant(undefined), fc.constant(undefined), fc.constant(null), fc.constantFrom(0, 5, 'v', '', false), fc.constant([1]), fc.constant({ k: 1 }))
  // A value the pattern can destructure without throwing, with `undefined` wherever a default or a plain leaf allows it.
  const inputOf = (s: Shape): fc.Arbitrary<unknown> => {
    const optional = (e: { def: Def, sub: Shape }): fc.Arbitrary<unknown> => e.def !== 'none' || e.sub.t === 'leaf' ? fc.oneof(fc.constant(undefined), inputOf(e.sub)) : inputOf(e.sub)
    if (s.t === 'leaf')
      return leafValue
    if (s.t === 'obj') {
      return fc.tuple(fc.tuple(...s.entries.map(optional)), fc.array(fc.constantFrom(1, 'q', undefined), { maxLength: 2 })).map(([values, extra]) => {
        const out: Record<string, unknown> = {}
        s.entries.forEach((e, i) => { out[e.key === COMPUTED ? 'kk' : e.key] = values[i] })
        if (s.rest)
          extra.forEach((v, i) => { out[`z${i}`] = v })
        return out
      })
    }
    return fc.tuple(fc.tuple(...s.entries.map(optional)), fc.array(fc.constantFrom(1, 'q', undefined), { maxLength: 2 })).map(([values, extra]) => [...values, ...(s.rest ? extra : [])])
  }

  const fmt = (v: unknown): string => v === undefined ? 'undefined' : JSON.stringify(v)
  const topShape = fc.oneof(objShape(0), arrShape(0))

  interface Case { shape: Shape, pattern: string, names: string[], makes: number, reads: number[], rests: string[] }
  const caseOf = (s: Shape, reads: number[]): Case => {
    const st = { n: 0, scope: [] as string[], makes: 0, rests: [] as string[] }
    const pattern = render(s, st)
    return { shape: s, pattern, names: Array.from({ length: st.n }, (_, i) => `n${i}`), makes: st.makes, reads: Array.from({ length: st.n }, (_, i) => reads[i % reads.length]!), rests: st.rests }
  }
  const readsOf = (c: Case): string => c.names.map((n, i) => `{r('${n}', ${n})}`.repeat(c.reads[i]!)).join('')
  const reads = fc.array(fc.constantFrom(2, 3), { minLength: 1, maxLength: 4 })

  // A default that is too short for the pattern beside it makes native destructuring throw: such an input is discarded.
  const native = (c: Case, input: unknown): { values: unknown[], makes: number, keys: number } => {
    let makes = 0
    let keys = 0
    const run = new Function('make', 'kfn', 'DEF', 'input', `const ${c.pattern} = input; return [${c.names.join(', ')}]`)
    let values: unknown[] = []
    try {
      values = run(() => { makes++; return [7] }, () => { keys++; return 'kk' }, 'dflt', input) as unknown[]
    }
    catch {
      fc.pre(false)
    }
    return { values, makes, keys }
  }
  // What the page should read: every binding's value, once per read.
  const textOf = (c: Case, values: unknown[]): string => c.names.map((_, i) => fmt(values[i]).repeat(c.reads[i]!)).join('')

  // One component call or row's reads, in the log: each binding read as often as written, to the same value (the same object, for an object) every time.
  const checkReads = (c: Case, log: Array<[string, unknown]>, values: unknown[]): void => {
    const expected = c.names.flatMap((n, i) => Array.from({ length: c.reads[i]! }, () => [n, fmt(values[i])]))
    expect(log.map(([n, v]) => [n, fmt(v)])).toEqual(expected)
    // A rest element is rebuilt on each read, so it is the one binding left out.
    for (const n of c.names.filter(m => !c.rests.includes(m))) {
      const mine = log.filter(([m]) => m === n).map(([, v]) => v)
      expect(mine.every(v => Object.is(v, mine[0]))).toBe(true)
    }
  }

  // The bindings a compiled pattern's module calls: what it reads, the defaults it runs and the computed keys it evaluates, in the order they happen.
  const harness = (flag: boolean): { log: Array<[string, unknown]>, events: string[], counter: { makes: number, keys: number }, bindings: Record<string, unknown> } => {
    const log: Array<[string, unknown]> = []
    const events: string[] = []
    const counter = { makes: 0, keys: 0 }
    return {
      log,
      events,
      counter,
      bindings: {
        r: (name: string, v: unknown) => { log.push([name, v]); events.push('r'); return fmt(v) },
        make: () => { counter.makes++; events.push('m'); return [7] },
        kfn: () => { counter.keys++; return 'kk' },
        DEF: 'dflt',
        FLAG: flag,
      },
    }
  }

  const domWith = (src: string, bindings: Record<string, unknown>): ((props: unknown) => Node) => runModule(compileDom('Test.tsx', src).code, domRt, ['A'], bindings).A as (props: unknown) => Node

  // Props that follow a signal: reading a key reads the signal, and the keys are the signal's own.
  const reactiveProps = (first: Record<string, unknown>): { props: object, set: (next: Record<string, unknown>) => void } => {
    const current = signal<Record<string, unknown>>(first)
    const props = new Proxy({}, {
      get: (_t, key) => current.value[key as string],
      ownKeys: () => Reflect.ownKeys(current.value),
      getOwnPropertyDescriptor: (_t, key) => key in current.value ? { enumerable: true, configurable: true, get: () => current.value[key as string] } : undefined,
      has: (_t, key) => key in current.value,
    })
    return { props, set: (next) => { current.value = next } }
  }

  type Wrap = 'function body' | 'arrow expression body' | 'early return' | 'first binding assigned'
  const wrapSrc = (wrap: Wrap, c: Case): string => {
    const body = readsOf(c)
    switch (wrap) {
      case 'function body': return `export function A(${c.pattern}) { return <p>${body}</p> }`
      case 'arrow expression body': return `export const A = (${c.pattern}) => <p>${body}</p>`
      case 'early return': return `export function A(${c.pattern}) { if (FLAG) return <b>${body}</b>; return <p>${body}</p> }`
      case 'first binding assigned': return `export function A(${c.pattern}) { ${c.names[0]} = 'M'; return <p>${body}</p> }`
    }
  }

  const objCase = fc.tuple(objShape(0), reads).map(([s, r]) => caseOf(s, r))
  const wraps = fc.constantFrom<Wrap>('function body', 'arrow expression body', 'early return', 'first binding assigned')

  test('a destructured prop pattern reads what native destructuring gives, runs each default once, and follows its props', () => {
    fc.assert(fc.property(objCase.chain(c => fc.tuple(fc.constant(c), inputOf(c.shape), inputOf(c.shape), wraps, fc.boolean())), ([c, input, next, wrap, flag]) => {
      const src = wrapSrc(wrap, c)
      const wanted = native(c, input)
      const wantedNext = native(c, next)
      // An assigned binding becomes a local set once, so it stays what the body made it.
      if (wrap === 'first binding assigned') {
        wanted.values[0] = 'M'
        wantedNext.values[0] = 'M'
      }
      const per = c.reads.reduce((a, b) => a + b, 0)

      // The server
      const server = harness(flag)
      const html = ssrOf(src, 'A', undefined, server.bindings)(input)
      expect(parse(html).textContent).toBe(textOf(c, wanted.values))
      checkReads(c, server.log, wanted.values)
      expect(server.counter).toEqual({ makes: wanted.makes, keys: wanted.keys })
      expect(server.events.join('')).toMatch(new RegExp(`^m*r{${per}}$`))

      // The browser, on props that change afterwards
      const browser = harness(flag)
      const { props, set } = reactiveProps(input as Record<string, unknown>)
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => domWith(src, browser.bindings)(props))
      expect(host.textContent).toBe(textOf(c, wanted.values))
      checkReads(c, browser.log, wanted.values)
      expect(browser.counter).toEqual({ makes: wanted.makes, keys: wanted.keys })
      expect(browser.events.join('')).toMatch(new RegExp(`^m*r{${per}}$`))

      set(next as Record<string, unknown>)
      expect(host.textContent).toBe(textOf(c, wantedNext.values))
      expect(browser.counter.makes).toBeLessThanOrEqual(c.makes)
      expect(browser.counter.keys).toBe(wanted.keys)
      dispose()
    }), { numRuns: 150 })
  })

  test('a destructured .map row reads what native destructuring gives for each row, runs each default once per row, and follows its rows', () => {
    const rowsCase = fc.tuple(topShape, reads).map(([s, r]) => caseOf(s, r)).chain(c => fc.tuple(
      fc.constant(c),
      fc.array(inputOf(c.shape), { minLength: 1, maxLength: 3 }),
      fc.array(inputOf(c.shape), { minLength: 1, maxLength: 3 }),
    ))
    fc.assert(fc.property(rowsCase, ([c, rows, next]) => {
      const src = `export function A({ rows }) { return <ul>{rows.value.map((${c.pattern}) => <li>${readsOf(c)}</li>)}</ul> }`
      const per = c.reads.reduce((a, b) => a + b, 0)
      const wanted = rows.map(row => native(c, row))
      const wantedNext = next.map(row => native(c, row))
      const rowTexts = (all: Array<{ values: unknown[] }>): string[] => all.map(w => textOf(c, w.values))
      // Each row's defaults run before its reads, and once.
      const checkRows = (run: ReturnType<typeof harness>): void => {
        expect(run.log.length).toBe(per * rows.length)
        wanted.forEach((w, i) => checkReads(c, run.log.slice(i * per, (i + 1) * per), w.values))
        expect(run.counter).toEqual({ makes: wanted.reduce((n, w) => n + w.makes, 0), keys: wanted.reduce((n, w) => n + w.keys, 0) })
        expect(run.events.join('')).toMatch(new RegExp(`^(?:m*r{${per}})+$`))
      }

      const server = harness(false)
      const html = ssrOf(src, 'A', undefined, server.bindings)({ rows: signal(rows) })
      expect([...parse(html).querySelectorAll('li')].map(li => li.textContent)).toEqual(rowTexts(wanted))
      checkRows(server)

      const browser = harness(false)
      const rowsSignal = signal(rows)
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => domWith(src, browser.bindings)({ rows: rowsSignal }))
      expect([...host.querySelectorAll('li')].map(li => li.textContent)).toEqual(rowTexts(wanted))
      checkRows(browser)

      rowsSignal.value = next
      expect([...host.querySelectorAll('li')].map(li => li.textContent)).toEqual(rowTexts(wantedNext))
      dispose()
    }), { numRuns: 150 })
  })

  // A keyed row's key function reads the row apart from the row itself, so only what the rows show is held to native destructuring here.
  test('a keyed destructured .map row shows what native destructuring gives, whichever binding is the key', () => {
    const keyedCase = fc.tuple(topShape, reads, fc.nat(9)).map(([s, r, k]) => [caseOf(s, r), k] as const).chain(([c, k]) => fc.tuple(
      fc.constant(c),
      fc.constant(c.names[k % c.names.length]!),
      fc.array(inputOf(c.shape), { minLength: 1, maxLength: 3 }),
      fc.array(inputOf(c.shape), { minLength: 1, maxLength: 3 }),
    ))
    fc.assert(fc.property(keyedCase, ([c, keyName, rows, next]) => {
      const src = `export function A({ rows }) { return <ul>{rows.value.map((${c.pattern}) => <li key={fmt(${keyName})}>${readsOf(c)}</li>)}</ul> }`
      const wanted = rows.map(row => native(c, row))
      const wantedNext = next.map(row => native(c, row))
      const keyAt = c.names.indexOf(keyName)
      for (const set of [wanted, wantedNext])
        fc.pre(new Set(set.map(w => fmt(w.values[keyAt]))).size === set.length)
      const texts = (all: Array<{ values: unknown[] }>): string[] => all.map(w => textOf(c, w.values))

      const server = harness(false)
      const html = ssrOf(src, 'A', undefined, { ...server.bindings, fmt })({ rows: signal(rows) })
      expect([...parse(html).querySelectorAll('li')].map(li => li.textContent)).toEqual(texts(wanted))

      const browser = harness(false)
      const rowsSignal = signal(rows)
      const host = document.createElement('div')
      const dispose = domIndex.mount(host, () => domWith(src, { ...browser.bindings, fmt })({ rows: rowsSignal }))
      expect([...host.querySelectorAll('li')].map(li => li.textContent)).toEqual(texts(wanted))
      rowsSignal.value = next
      expect([...host.querySelectorAll('li')].map(li => li.textContent)).toEqual(texts(wantedNext))
      dispose()
    }), { numRuns: 100 })
  })

  test('a keyed row whose key reads a default that reads a binding under a computed key renders', () => {
    const run = harness(false)
    const rows = signal([{ kk: 1 }])
    const host = document.createElement('div')
    const dispose = domIndex.mount(host, () => domWith('export function A({ rows }) { return <ul>{rows.value.map(({ [kfn()]: a, b = a }) => <li key={fmt(b)}>{b}</li>)}</ul> }', { ...run.bindings, fmt })({ rows }))
    expect(host.textContent).toBe('1')
    dispose()
  })

  // Found by the property above, left out of it: the key evaluates a computed default apart from the row, which the compiler warns about rather than ship a shared evaluation in every keyed list (#463).
  test('a keyed row whose key reads a computed default is warned about, the key evaluating it apart from the row', () => {
    const source = 'export function A({ rows }) { return <ul>{rows.value.map(({ a = make() }) => <li key={fmt(a)}>{a}</li>)}</ul> }'
    const run = harness(false)
    const rows = signal([{}])
    const host = document.createElement('div')
    const dispose = domIndex.mount(host, () => domWith(source, { ...run.bindings, fmt })({ rows }))
    expect(run.counter.makes).toBe(2)
    expect(analyzeModule('A.tsx', source).warnings.map(w => w.message)).toEqual(['prunelle compiler: key={fmt(a)} in A.tsx reads `a`, whose default `make()` the key evaluates again on every update, apart from the row: key on a field of the item itself, such as key={item.id}.'])
    dispose()
  })
})
