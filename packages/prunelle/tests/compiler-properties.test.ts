// Property tests for the compiler: each property states an invariant a past fix restored, checked over random inputs against an oracle that is not the compiler (#453).
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import { readFileSync } from 'node:fs'
import { isBlockedAttr, isUnsafeUrlAttr } from '../src/attrs'
import { analyzeModule, parseTsx } from '../src/compiler/analyze'
import { compileDom, compileSsr } from '../src/compiler/index'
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
  })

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

// The same component through both compilers on the same props: the HTML the server writes, parsed, and the nodes the browser builds.
function bothShapes(src: string, props: unknown): [Shape[], Shape[]] {
  const server = shapeOf(parse(ssrOf(src)(props)), true)
  const host = document.createElement('div')
  host.appendChild(domOf(src)(props))
  return [server, shapeOf(host)]
}

describe('SSR and DOM output show the same page for the same props (d296fd7, 48d6926, 0f79d9f, 4deba15, 39ea18a, b84216b)', () => {
  const text = fc.oneof(nasty, fc.constantFrom('', 'a', '\nlead', '\n\nlead', '\r\nlead', '\rlead', 'x\n'))
  const value = fc.oneof(text, fc.integer({ min: -3, max: 3 }), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, ''))
  // A text field drops line breaks from its value in a browser and not in the oracle.
  const fieldValue = fc.oneof(nasty.map(s => s.replace(/[\r\n]/g, '')), fc.integer({ min: -3, max: 3 }), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, ''))
  const areaValue = fc.oneof(text,fc.integer({ min: -3, max: 3 }), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, ''))
  const flag = fc.oneof(fc.boolean(), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, 1, '', 'yes'))

  const parity = (src: string, props: fc.Arbitrary<unknown>, numRuns = 100): void => {
    fc.assert(fc.property(props, (p) => {
      const [server, dom] = bothShapes(src, p)
      expect(dom).toEqual(server)
    }), { numRuns })
  }

  // The same attributes written as literals, which the compiler folds into the template, and passed as props, which the runtime writes.
  test('a literal folded at compile time renders the same as the value passed as a prop, on both targets', () => {
    const names = ['class', 'title', 'data-n', 'aria-expanded', 'hidden', 'draggable', 'tabindex'] as const
    const literal = fc.oneof(text, fc.integer({ min: -3, max: 3 }), fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constantFrom(0, ''))
    const code = (v: unknown): string => v === undefined ? 'undefined' : JSON.stringify(v)
    const props = names.map(n => `${n}={p[${JSON.stringify(n)}]}`).join(' ')
    const viaProps = `export function A(p) { return <div ${props}><input type="checkbox" checked={p.checked} indeterminate={p.indeterminate} /><input type="text" value={p.value} /><select><option>first</option><option selected={p.selected}>{p.text}</option></select><video muted={p.muted} /></div> }`
    fc.assert(fc.property(fc.record({ class: literal, title: literal, 'data-n': literal, 'aria-expanded': literal, hidden: literal, draggable: literal, tabindex: literal, checked: flag, indeterminate: flag, value: fieldValue, selected: flag, muted: flag, text: literal }), (p) => {
      const folded = `export function A() { return <div ${names.map(n => `${n}={${code(p[n])}}`).join(' ')}><input type="checkbox" checked={${code(p.checked)}} indeterminate={${code(p.indeterminate)}} /><input type="text" value={${code(p.value)}} /><select><option>first</option><option selected={${code(p.selected)}}>{${code(p.text)}}</option></select><video muted={${code(p.muted)}} /></div> }`
      const [server, dom] = bothShapes(folded, undefined)
      expect(dom).toEqual(server)
      expect(shapeOf(parse(ssrOf(viaProps)(p)), true)).toEqual(server)
      expect(parse(ssrOf(viaProps)(p)).innerHTML).toBe(parse(ssrOf(folded)()).innerHTML)
      expect(bothShapes(viaProps, p)[1]).toEqual(dom)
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
    for (const name of taken) {
      for (let slot = 0; slot < 8; slot++) {
        const n = ['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7']
        n[slot] = name
        const src = template(n)
        const props = { on: true, hit: () => {} }
        expect(ssrOf(src)(props)).toBe(ssrOf(canonical)(props))
        const host = document.createElement('div')
        host.appendChild(domOf(src)(props))
        const reference = document.createElement('div')
        reference.appendChild(domOf(canonical)(props))
        expect(shapeOf(host)).toEqual(shapeOf(reference))
      }
    }
  })

  test('a name with a number of two digits is not taken by the compiler\'s thirteenth loop either', () => {
    const page = (name: string): string => `export function A(props) {\n  const ${name} = ['q']\n  return <div>${'{props.xs.map((x, k) => <b>{x}{k}{NAME.length}</b>)}'.repeat(14)}</div>\n}`.replaceAll('NAME', name)
    const props = { xs: ['a', 'b', 'c'] }
    const wanted = ssrOf(page('plain'))(props)
    for (const base of ['_a', '_i', '_o', '_ov', '_e'])
      for (let k = 9; k <= 14; k++)
        expect(ssrOf(page(`${base}${k}`))(props)).toBe(wanted)
  })

  test('the page renders the same whatever the app calls its constants, parameters and destructured props', () => {
    fc.assert(fc.property(fc.oneof(names, colliding), fc.boolean(), (n, on) => {
      const src = template(n)
      let hits = 0
      const props = { on, hit: () => { hits++ } }
      expect(ssrOf(src)(props)).toBe(ssrOf(canonical)(props))
      const host = document.createElement('div')
      host.appendChild(domOf(src)(props))
      const reference = document.createElement('div')
      reference.appendChild(domOf(canonical)(props))
      expect(shapeOf(host)).toEqual(shapeOf(reference))
      document.body.replaceChildren(host)
      host.querySelector('p')!.dispatchEvent(new Event('click', { bubbles: true }))
      expect(hits).toBe(1)
    }), { numRuns: 80 })
  })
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
  })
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
