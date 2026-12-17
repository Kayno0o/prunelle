import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModuleGraph } from '../src/build/graph'
import { analyzeIslands } from '../src/build/islands'
import { renderProblems } from '../src/build/render-rules'
import { assertPathUrls, routeExportProblem } from '../src/build/routes'
import { checkProject } from '../src/cli/check'
import { analyzeModule, compileDom, compileSsr } from '../src/compiler/index'
import { insert, spread } from '../src/dom/extras'
import { jsx } from '../src/jsx-runtime'
import { setAttr, setClass } from '../src/dom/attrs'
import { setText } from '../src/dom/index'
import { signal } from '../src/reactivity/index'
import { esc, raw, ssrAttr, ssrChild, ssrIsland, ssrSpread } from '../src/ssr/index'

// Each mistake must fail both compile targets with the same message naming the fix.
function refuses(jsx: string, message: RegExp, setup = ''): void {
  const page = `${setup}\nexport default function Page() { const fn = () => {}; return ${jsx} }`
  expect(() => compileSsr('Page.tsx', page)).toThrow(message)
  expect(() => compileDom('Page.tsx', page)).toThrow(message)
}

function accepts(jsx: string, setup = ''): void {
  const page = `${setup}\nexport default function Page() { const fn = () => {}; return ${jsx} }`
  expect(() => compileSsr('Page.tsx', page)).not.toThrow()
  expect(() => compileDom('Page.tsx', page)).not.toThrow()
}

test('a mistake found while building names file:line:col and shows its line (#3651)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-mistake-loc-'))
  try {
    mkdirSync(join(dir, 'src'))
    writeFileSync(join(dir, 'src/P.tsx'), [
      'export default function P() {',
      '  const fn = () => {}',
      '  return <button onclick={fn}>x</button>',
      '}',
      '',
    ].join('\n'))
    expect(() => new ModuleGraph(dir).load(join(dir, 'src/P.tsx'))).toThrow([
      'src/P.tsx:3:18: error: prunelle compiler: onclick in src/P.tsx: write onClick={...}, prunelle binds camelCase event props only.',
      '  2 |   const fn = () => {}',
      '  3 |   return <button onclick={fn}>x</button>',
      '    |                  ^',
      '  4 | }',
    ].join('\n'))
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('prunelle refuses mistakes carried over from other frameworks', () => {
  test('a lowercase or namespaced event prop, which binds nothing', () => {
    refuses('<button onclick={fn}>x</button>', /onclick in Page\.tsx: write onClick=\{\.\.\.\}/)
    refuses('<input onkeydown={fn} />', /write onKeyDown=/)
    refuses('<button on:click={fn}>x</button>', /on:click in Page\.tsx: write onClick=/)
    accepts('<button onClick={fn}>x</button>')
    accepts('<Button onclick={fn} />', 'const Button = (p: any) => <button>{p.x}</button>')
  })

  test('a string handler, which would land in the HTML as an inline script', () => {
    refuses('<button onClick="save()">x</button>', /onClick="\.\.\." in Page\.tsx: pass a function, onClick=\{\(\) => \.\.\.\}/)
    refuses('<button onClick={\'save()\'}>x</button>', /pass a function/)
    refuses('<button onClick={`save()`}>x</button>', /pass a function/)
  })

  test('a handler that runs at render instead of on the event', () => {
    refuses('<button onClick={n.value++}>x</button>', /onClick runs n\.value\+\+ at render in Page\.tsx: write onClick=\{\(\) => n\.value\+\+\}/, 'const n = { value: 0 }')
    refuses('<button onClick={n.value = 1}>x</button>', /write onClick=\{\(\) => n\.value = 1\}/, 'const n = { value: 0 }')
    accepts('<button onClick={make()}>x</button>', 'const make = () => () => {}')
  })

  test('an event the DOM never fires, which binds a listener that never runs', () => {
    refuses('<div onDoubleClick={fn} />', /onDoubleClick in Page\.tsx: write onDblClick=\{\.\.\.\}/)
    refuses('<div onClickCapture={fn} />', /onClickCapture in Page\.tsx: prunelle has no capture props, call addEventListener\('click', fn, \{ capture: true \}\) in a ref/)
    refuses('<div onClik={fn} />', /onClik in Page\.tsx: no DOM event is named "clik"/)
    accepts('<my-widget onSelected={fn} />')
    accepts('<video onTimeUpdate={fn} onLoadedMetadata={fn} />')
    accepts('<form onSubmit={fn} onFormData={fn} />')
  })

  test('onFocus or onBlur on an element that never takes focus, since focus does not bubble', () => {
    refuses('<div onFocus={fn}><input /></div>', /onFocus on <div> in Page\.tsx: focus does not bubble, write onFocusIn=\{\.\.\.\}, or give the <div> a tabIndex/)
    refuses('<form onBlur={fn}><input /></form>', /write onFocusOut=\{\.\.\.\}/)
    accepts('<div tabIndex={0} onFocus={fn} />')
    accepts('<input onFocus={fn} onBlur={fn} />')
    accepts('<div onFocusIn={fn} />')
  })

  test('a list key reading a row binding with a computed default warns, since the key evaluates it again on every update (#463)', () => {
    const warningsOf = (row: string): string[] => analyzeModule('List.tsx', `export default function List({ rows, make }) { return <ul>{rows.map(${row})}</ul> }`).warnings.map(w => w.message)
    expect(warningsOf('({ a = make() }) => <li key={a}>{a}</li>')).toEqual(['prunelle compiler: key={a} in List.tsx reads `a`, whose default `make()` the key evaluates again on every update, apart from the row: key on a field of the item itself, such as key={item.id}.'])
    expect(warningsOf('({ a: { b } = {} }) => <li key={String(b)}>x</li>')).toHaveLength(1)
    expect(warningsOf('(row = make()) => <li key={row.id}>x</li>')).toHaveLength(1)
    expect(warningsOf('([first = make()]) => <li key={first}>x</li>')).toHaveLength(1)
    expect(warningsOf('({ ...rest } = make()) => <li key={rest.id}>x</li>')).toHaveLength(1)
    expect(warningsOf('({ a = make() }) => <li title={a}>x</li>')).toEqual([])
    expect(warningsOf('({ a = 1, b = \'x\' }) => <li key={`${a}${b}`}>x</li>')).toEqual([])
    expect(warningsOf('({ id, a = make() }) => <li key={id}>{a}</li>')).toEqual([])
    expect(warningsOf('({ id, a = make() }) => <li key={id.a}>{a}</li>')).toEqual([])
    expect(warningsOf('({ a = make() }) => <li>{a}</li>')).toEqual([])
  })

  test('onChange on a text field warns, since it fires on commit rather than per keystroke', () => {
    const warningsOf = (jsx: string): string[] => analyzeModule('Page.tsx', `export default function Page() { const fn = () => {}; return ${jsx} }`).warnings.map(w => w.message)
    expect(warningsOf('<input aria-label="x" onChange={fn} />')).toEqual(['prunelle compiler: onChange on <input> in Page.tsx fires when the field loses focus, not per keystroke; write onInput={...} for every keystroke.'])
    expect(warningsOf('<textarea aria-label="x" onChange={fn} />')).toHaveLength(1)
    expect(warningsOf('<input type="checkbox" aria-label="x" onChange={fn} />')).toEqual([])
    expect(warningsOf('<select aria-label="x" onChange={fn} />')).toEqual([])
  })

  test('a browser global read while a component renders or its module loads warns, since the server has none (#3657)', () => {
    const warningsOf = (source: string): string[] => analyzeModule('Page.tsx', `import { effect, onMount } from 'prunelle'\n${source}`).warnings.map(w => w.message)
    const read = (name: string, when: string): string => `prunelle compiler: \`${name}\` read ${when} in Page.tsx: the server has no \`${name}\`, so it throws; read it in onMount() or an event handler, or check \`typeof ${name} !== 'undefined'\` first.`
    expect(warningsOf('export default function Page() { return <p>{window.innerWidth}</p> }')).toEqual([read('window', 'while <Page> renders')])
    expect(warningsOf('export default function Page() { const t = localStorage.getItem(\'t\'); return <p>{t}</p> }')).toEqual([read('localStorage', 'while <Page> renders')])
    expect(warningsOf('function readTheme() { return localStorage.getItem(\'t\') }\nexport default function Page() { return <p>{readTheme()}</p> }')).toEqual([read('localStorage', 'while <Page> renders')])
    expect(warningsOf('export default function Page({ items }: { items: string[] }) { return <ul>{items.map(i => <li>{location.href}{i}</li>)}</ul> }')).toEqual([read('location', 'while <Page> renders')])
    expect(warningsOf('const wide = matchMedia(\'(min-width: 40em)\')\nexport default function Page() { return <p>{String(wide)}</p> }')).toEqual([read('matchMedia', 'when the module loads')])
    expect(warningsOf('export default function Page({ n }: { n: unknown }) { return <p>{typeof n}{window.name}</p> }')).toEqual([read('window', 'while <Page> renders')])
    expect(warningsOf('function readTheme() { return localStorage.getItem(\'t\') }\nexport function Badge() { return <b>{readTheme()}</b> }\nexport default function Page() { return <p>{readTheme()}</p> }')).toEqual([read('localStorage', 'while <Badge> renders')])

    expect(warningsOf('export default function Page() { return <button type="button" onClick={() => localStorage.clear()}>x</button> }')).toEqual([])
    expect(warningsOf('export default function Page() { onMount(() => document.title); effect(() => window.scrollTo(0, 0)); return <p>x</p> }')).toEqual([])
    expect(warningsOf('function readTheme() { return localStorage.getItem(\'t\') }\nexport default function Page() { return <button type="button" onClick={readTheme}>x</button> }')).toEqual([])
    expect(warningsOf('export default function Page() { return <p>{typeof window !== \'undefined\' ? window.innerWidth : 0}</p> }')).toEqual([])
    expect(warningsOf('export default function Page({ location }: { location: string }) { return <p>{location}</p> }')).toEqual([])
    expect(warningsOf('import { history } from \'./router\'\nexport default function Page() { return <p>{history.length}</p> }')).toEqual([])
    expect(warningsOf('const screen = { width: 1 }\nexport default function Page() { return <p>{screen.width}</p> }')).toEqual([])
  })

  test('React\'s dangerouslySetInnerHTML, which would print [object Object] as an attribute', () => {
    refuses('<div dangerouslySetInnerHTML={{ __html: html }} />', /dangerouslySetInnerHTML in Page\.tsx: write innerHTML=\{html\}/, 'const html = \'<p>x</p>\'')
    const props = { dangerouslySetInnerHTML: { __html: '<p>x</p>' } }
    expect(() => ssrSpread(props)).toThrow(/dangerouslySetInnerHTML in a spread: write innerHTML=\{html\}/)
    expect(() => spread({} as Element, () => props)).toThrow(/dangerouslySetInnerHTML in a spread: write innerHTML=\{html\}/)
  })

  test('innerHTML with children or on a void element, which drops one of the two', () => {
    refuses('<div innerHTML={html}><p>x</p></div>', /innerHTML with children in Page\.tsx: keep one, the children or innerHTML/, 'const html = \'\'')
    refuses('<img innerHTML={html} />', /innerHTML on <img> in Page\.tsx: a void element has no content/, 'const html = \'\'')
    accepts('<div innerHTML={html}>\n</div>', 'const html = \'\'')
  })

  test('region markup the browser would ignore (#3597)', () => {
    const region = 'import { Region } from \'prunelle\''
    refuses('<Region><p>x</p></Region>', /<Region> without a name in Page\.tsx: write <Region name="pane">/, region)
    accepts('<Region name="pane"><p>x</p></Region>', region)
    accepts('<Region name="a"><Region name="b"><p>x</p></Region></Region>', region)
    refuses('<Region name="a"><div><Region name="a"><p>x</p></Region></div></Region>', /<Region name="a"> inside <Region name="a"> in Page\.tsx: give the inner one its own name/, region)
    accepts('<Region {...{ name: \'pane\' }}><p>x</p></Region>', region)
    // Aliased and namespaced <Region> (#3629)
    refuses('<R><p>x</p></R>', /<Region> without a name/, 'import { Region as R } from \'prunelle\'')
    refuses('<R name="a"><R name="a"><p>x</p></R></R>', /<Region name="a"> inside <Region name="a">/, 'import { Region as R } from \'prunelle\'')
    refuses('<prunelle.Region><p>x</p></prunelle.Region>', /<Region> without a name/, 'import * as prunelle from \'prunelle\'')
    refuses('<prunelle.Region name="a"><prunelle.Region name="a"><p>x</p></prunelle.Region></prunelle.Region>', /<Region name="a"> inside <Region name="a">/, 'import * as prunelle from \'prunelle\'')
    refuses('<button data-pru-target="pane">x</button>', /data-pru-target on <button> in Page\.tsx: put it on the <a href>/)
    accepts('<form method="post" data-pru-target="pane"></form>')
    refuses('<form method="post" data-pru-target="pane" data-pru-live></form>', /data-pru-live on a <form method="post"> in Page\.tsx: a form that swaps while typing is a GET/)
    accepts('<form method="get" data-pru-target="pane" data-pru-live></form>')
    accepts('<form data-pru-target="pane"></form>')
    refuses('<a href="?page=2" data-pru-append>More</a>', /data-pru-append without data-pru-target in Page\.tsx: name the region/)
    accepts('<a href="?page=2" data-pru-target="results" data-pru-append>More</a>')
    refuses('<a href="?q=1" data-pru-target="results" data-pru-live>x</a>', /data-pru-live in Page\.tsx: it belongs on a <form method="get"/)
    refuses('<form data-pru-live></form>', /data-pru-live in Page\.tsx/)
  })

  test('<Suspense> with several children, which renders none of them', () => {
    refuses('<Suspense fallback={<p>...</p>}><A /><B /></Suspense>', /<Suspense> with 2 children in Page\.tsx: give it one child/, 'import { Suspense } from \'prunelle\'\nconst A = () => <p>a</p>\nconst B = () => <p>b</p>')
    accepts('<Suspense fallback={<p>...</p>}>\n  <A />\n</Suspense>', 'import { Suspense } from \'prunelle\'\nconst A = () => <p>a</p>')
    // Aliased and namespaced <Suspense> (#3629)
    refuses('<S fallback={<p>...</p>}><A /><B /></S>', /<Suspense> with 2 children/, 'import { Suspense as S } from \'prunelle\'\nconst A = () => <p>a</p>\nconst B = () => <p>b</p>')
    refuses('<prunelle.Suspense fallback={<p>...</p>}><A /><B /></prunelle.Suspense>', /<Suspense> with 2 children/, 'import * as prunelle from \'prunelle\'\nconst A = () => <p>a</p>\nconst B = () => <p>b</p>')
  })

  test('a signal used without .value, which renders [object Object] or is always truthy', () => {
    const page = (jsx: string): string => `import { signal, computed } from 'prunelle'\nconst Card = (p: any) => <div>{p.children}</div>\nexport default function Page() { const flag = true; const count = signal(0); const label = computed(() => 'x'); return ${jsx} }`
    const refusesPage = (jsx: string, message: RegExp): void => {
      expect(() => compileSsr('Page.tsx', page(jsx))).toThrow(message)
      expect(() => compileDom('Page.tsx', page(jsx))).toThrow(message)
    }
    refusesPage('<p>{count}</p>', /count without \.value in Page\.tsx: write count\.value/)
    refusesPage('<p title={label}>x</p>', /label without \.value in Page\.tsx: write label\.value/)
    refusesPage('<div>{count > 0 && <b>x</b>}</div>', /count without \.value/)
    refusesPage('<div>{label ? <b>x</b> : null}</div>', /label without \.value/)
    refusesPage('<div>{flag ? count : 0}</div>', /count without \.value/)
    refusesPage('<div>{flag ? 0 : count}</div>', /count without \.value/)
    refusesPage('<Card>{count}</Card>', /count without \.value/)
    refusesPage('<p>{count!}</p>', /count without \.value/)
    refusesPage('<p>{(count as unknown)}</p>', /count without \.value/)
    refusesPage('<p>{`n=${count}`}</p>', /count without \.value/)
    expect(() => compileSsr('Page.tsx', `import { signal } from 'prunelle'\nexport default function Page() { const count = signal(0) as any; return <p>{count}</p> }`)).toThrow(/count without \.value/)
    expect(() => compileSsr('Page.tsx', page('<p>{count.value} {label.value}</p>'))).not.toThrow()
    expect(() => compileSsr('Page.tsx', page('<Child n={count} />').replace('export default', 'const Child = (p: any) => <p>{p.n.value}</p>\nexport default'))).not.toThrow()
    expect(() => compileSsr('Page.tsx', `import { signal } from 'prunelle'\nconst A = () => { const n = signal(0); return <p>{n.value}</p> }\nexport default function B({ n }: { n: number }) { return <p>{n}</p> }`)).not.toThrow()
  })

  test('React and Next habits in plain code: directives, async effects, a signal read without .value (#3611)', () => {
    const both = (src: string, message: RegExp): void => {
      expect(() => compileSsr('Page.tsx', src)).toThrow(message)
      expect(() => compileDom('Page.tsx', src)).toThrow(message)
    }
    const page = (body: string): string => `import { computed, effect, signal } from 'prunelle'\nexport default function Page() { const count = signal(0); ${body} return <p>{count.value}</p> }`
    both(`'use client'\n${page('')}`, /'use client' in Page\.tsx: delete it, prunelle makes a component an island by itself when it uses state or handlers/)
    both(`export async function save() { 'use server'; return 1 }\n${page('')}`, /'use server' in Page\.tsx: delete it, a server function is an action\(\) exported from its own file/)
    both(page('effect(async () => { await fetch(\'/\') });'), /effect\(async \.\.\.\) in Page\.tsx: effect tracks only what it reads before the first await and takes a cleanup function, not a Promise; start the async work inside a plain effect/)
    both(page('const { value } = count; void value;'), /\{ value \} = count in Page\.tsx: read count\.value where it is used, a copied value never updates/)
    both(page('if (count) count.value++;'), /count without \.value in Page\.tsx: write count\.value/)
    both(page('const label = computed(() => count ? \'a\' : \'b\'); void label;'), /count without \.value/)
    expect(() => compileSsr('Page.tsx', page('effect(() => { void (async () => { await fetch(\'/\') })() }); if (count.value) count.value++;'))).not.toThrow()
    expect(() => compileSsr('Page.tsx', `'use strict'\n${page('')}`)).not.toThrow()
    expect(() => compileSsr('Page.tsx', page('const { value } = { value: 1 }; void value;'))).not.toThrow()
  })

  test('a bare signal in one of two components declaring the same name (#3603)', () => {
    const two = (second: string): string => `import { signal } from 'prunelle'\nexport function Menu() { const open = signal(false); return <p>{open.value}</p> }\nexport function Drawer() { const open = signal(false); return ${second} }`
    expect(() => compileSsr('Page.tsx', two('<p>{open}</p>'))).toThrow(/open without \.value in Page\.tsx: write open\.value/)
    expect(() => compileDom('Page.tsx', two('<p>{open}</p>'))).toThrow(/open without \.value/)
    expect(() => compileSsr('Page.tsx', two('<p>{open.value}</p>'))).not.toThrow()
    // A parameter or inner binding shadowing the signal is a plain value.
    expect(() => compileSsr('Page.tsx', `import { signal } from 'prunelle'\nexport function Menu() { const open = signal(false); return <ul>{[1].map(open => <li>{open}</li>)}{open.value}</ul> }`)).not.toThrow()
    expect(() => compileSsr('Page.tsx', `import { signal } from 'prunelle'\nexport function Menu() { const open = signal(false); { const open = 1; void open } return <p>{open}</p> }`)).toThrow(/open without \.value/)
  })

  test('a ref that is not a function, which fails at hydration far from the cause', () => {
    refuses('<input ref={{ current: null }} />', /ref=\{\{ \.\.\. \}\} in Page\.tsx: pass a function, ref=\{el => \.\.\.\}/)
    refuses('<input ref="field" />', /ref="\.\.\." in Page\.tsx: pass a function/)
    accepts('<input ref={el => el.focus()} />')
  })

  test('React spellings that set nothing or the wrong thing', () => {
    refuses('<svg><path strokeWidth={2} /></svg>', /strokeWidth in Page\.tsx: write stroke-width=\{\.\.\.\}, SVG attributes are case-sensitive/)
    refuses('<svg><path fillRule="evenodd" /></svg>', /write fill-rule=/)
    refuses('<svg><use xlinkHref="#a" /></svg>', /write xlink:href=/)
    refuses('<input defaultValue="x" />', /defaultValue in Page\.tsx: write value=\{\.\.\.\}/)
    refuses('<input type="checkbox" defaultChecked />', /defaultChecked in Page\.tsx: write checked=\{\.\.\.\}/)
    refuses('<div class="a" className="b" />', /class and className in Page\.tsx: keep one/)
    refuses('<label for="a" htmlFor="b">x</label>', /for and htmlFor in Page\.tsx: keep one/)
    refuses('<div ariaLabel="box" />', /ariaLabel in Page\.tsx: write aria-label=\{\.\.\.\}, ARIA attributes use kebab-case/)
    refuses('<div ariaDescribedBy="hint" />', /ariaDescribedBy in Page\.tsx: write aria-describedby=\{\.\.\.\}/)
    accepts('<Dialog ariaLabel="box" />', 'const Dialog = (p: any) => <div aria-label={p.ariaLabel} />')
    refuses('<div $hydrate="visible" />', /\$hydrate on <div> in Page\.tsx: only components can be islands/)
    refuses('<img src="/a.png">bad</img>', /<img> with children in Page\.tsx: a void element has no content/)
    refuses('<input children="bad" />', /<input> with children in Page\.tsx: a void element has no content/)
    refuses('<iframe srcdoc="<p>x</p>" />', /srcdoc on <iframe> in Page\.tsx: prunelle blocks srcdoc/)
    refuses('<button disabled="false">x</button>', /disabled="false" in Page\.tsx: write disabled=\{false\}, any string turns it on/)
    const urlWarnings = (jsx: string): string[] => analyzeModule('Page.tsx', `export default function Page() { return ${jsx} }`).warnings.map(w => w.message)
    expect(urlWarnings('<a href="javascript:alert(1)">x</a>')).toEqual(expect.arrayContaining([expect.stringContaining('unsafe URL in href on <a>')]))
    expect(urlWarnings('<iframe title="x" src="data:text/html,<script>1</script>" />')).toEqual([expect.stringContaining('unsafe URL in src on <iframe>')])
    expect(urlWarnings('<link rel="icon" href="data:image/svg+xml,%3Csvg/%3E" />')).toEqual([])
    expect(urlWarnings('<img src="data:image/svg+xml,%3Csvg/%3E" alt="" width="1" height="1" />')).toEqual([])
    accepts('<svg viewBox="0 0 1 1" preserveAspectRatio="none"><linearGradient gradientUnits="userSpaceOnUse" /></svg>')
    accepts('<input readOnly tabIndex={0} autoComplete="off" />')
  })

  test('a hydrate mode prunelle does not have, which hydrates on load instead', () => {
    const counter = 'import { Counter } from \'./Counter\''
    refuses('<Counter $hydrate="visble" />', /\$hydrate="visble" in Page\.tsx: use load, visible, idle, interaction, client or media\(<query>\)/, counter)
    accepts('<Counter $hydrate="media(max-width: 600px)" />', counter)
    accepts('<Counter $hydrate={mode} />', `${counter}\nconst mode = 'idle'`)
    expect(() => compileSsr('Counter.tsx', 'export const hydrate = \'idle \'\nexport default function C() { return <p>x</p> }')).toThrow(/hydrate = "idle " in Counter\.tsx: use load, visible/)
    expect(() => compileSsr('Counter.tsx', 'export const hydrate = true\nexport default function C() { return <p>x</p> }')).toThrow(/hydrate in Counter\.tsx: use load, visible/)
    expect(() => compileSsr('Counter.tsx', 'export const hydrate = \'bad\' as const\nexport default function C() { return <p>x</p> }')).toThrow(/hydrate = "bad" in Counter\.tsx: use load, visible/)
    expect(() => compileSsr('Counter.tsx', 'const hydrate = \'bad\'\nexport { hydrate }\nexport default function C() { return <p>x</p> }')).toThrow(/hydrate = "bad" in Counter\.tsx: use load, visible/)
    expect(analyzeModule('Counter.tsx', 'export const hydrate = \'visible\' as const\nexport default function C() { return <p>x</p> }').defaultHydrate).toBe('visible')
  })

  test('<Head> or <Suspense> in an island, which renders once on the server and never updates (#3583)', () => {
    refuses('<button onClick={fn}><Head><title>x</title></Head></button>', /prunelle compiler: <Head> in an island in Page\.tsx: Page is an island because it uses onClick; move <Head> to the page or a layout, outside any component with state or handlers\./, 'import { Head } from \'prunelle\'')
    refuses('<prunelle.Suspense fallback="..."><p>{String(n.value)}</p></prunelle.Suspense>', /<Suspense> in an island in Page\.tsx: Page is an island because it uses n, which uses signal;/, 'import * as prunelle from \'prunelle\'\nimport { signal } from \'prunelle\'\nconst n = signal(0)')
    accepts('<Head><title>x</title></Head>', 'import { Head } from \'prunelle\'')
  })

  test('island(), the removed third way to set hydration (#3583)', () => {
    const fix = 'prunelle compiler: island() in Counter.tsx: it is gone; write export const hydrate = \'visible\' in the component\'s file, or set $hydrate where it renders.'
    expect(() => compileSsr('Counter.tsx', 'import { island as wrap } from \'prunelle\'\nconst C = () => <p>x</p>\nexport default wrap(C, { hydrate: \'idle\' })')).toThrow(fix)
    expect(() => compileSsr('Counter.tsx', 'import * as prunelle from \'prunelle\'\nconst C = () => <p>x</p>\nexport default prunelle.island(C)')).toThrow(fix)
  })

  test('$hydrate on a component that is not an island, which prunelle ignores', () => {
    const page = 'import { Card } from \'./Card\'\nimport { Counter } from \'./Counter\'\nexport default function Page() { return <div><Counter $hydrate="idle" /><Card $hydrate="idle" /></div> }'
    const islands = new Map([['Counter', { id: 'c', chunk: 'c.js' }]])
    expect(() => compileSsr('Page.tsx', page, { islands })).toThrow(/\$hydrate on <Card> in Page\.tsx: Card is not an island, so it never hydrates/)
    expect(() => compileSsr('Page.tsx', page.replace('<Card $hydrate="idle" />', '<Card />'), { islands })).not.toThrow()
  })

  test('Astro and Solid directives, which become plain attributes or island props', () => {
    refuses('<Counter client:visible />', /client:visible in Page\.tsx: write \$hydrate="visible"/, 'const Counter = () => <p>x</p>')
    refuses('<Counter client:only="solid" />', /write \$hydrate="client"/, 'const Counter = () => <p>x</p>')
    refuses('<div class:list={[\'a\']} />', /class:list in Page\.tsx: pass one string to class/)
    refuses('<div set:html={fn} />', /set:html in Page\.tsx: write innerHTML=\{\.\.\.\}/)
    refuses('<input use:model={fn} />', /use:model in Page\.tsx: call model in a ref/)
    refuses('<input prop:value={fn} />', /prop:value in Page\.tsx: write value=\{\.\.\.\}/)
    refuses('<div classList={{ on: true }} />', /classList in Page\.tsx: pass one string to class/)
    accepts('<svg xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#a" /></svg>')
  })
})

describe('prunelle refuses values it cannot render, instead of printing them', () => {
  const cases: [string, unknown, RegExp][] = [
    ['a Promise', Promise.resolve('x'), /cannot render a Promise as text; await it in an async component, or make that component the only child of <Suspense>/],
    ['a function', () => 'x', /cannot render a function as text; call it/],
    ['a signal', signal(1), /cannot render a signal as text; read its \.value/],
    ['a plain object', { a: 1 }, /cannot render a plain object as text; render one of its fields/],
  ]
  for (const [label, value, message] of cases) {
    test(`${label} as a child, on both targets`, () => {
      expect(() => esc(value)).toThrow(message)
      expect(() => ssrChild(value as never)).toThrow(message)
      expect(() => setText({ data: '' } as Text, value)).toThrow(message)
      expect(() => insert({} as Node, () => value)).toThrow(message)
    })
  }

  test('raw() HTML as an island child, which the DOM cannot insert', () => {
    expect(() => insert({} as Node, () => raw('<b>x</b>'))).toThrow(/prunelle: raw\(\) HTML cannot be a dynamic child in the browser; set it with innerHTML=\{html\} on an element/)
  })

  test('an object as an attribute or class', () => {
    expect(() => ssrAttr('class', { on: true })).toThrow(/cannot render a plain object as the class attribute/)
    expect(() => ssrAttr('title', signal('x'))).toThrow(/cannot render a signal as the title attribute; read its \.value/)
    expect(() => setClass({ className: '' } as Element, ['a'])).toThrow(/cannot render an array as the class attribute; join the names into one string/)
    expect(() => setAttr({ setAttribute() {} } as unknown as Element, 'title', { a: 1 })).toThrow(/as the title attribute/)
  })

  test('values that do render stay accepted', () => {
    expect(esc(new URL('https://prunelle.dev/'))).toBe('https://prunelle.dev/')
    expect(ssrAttr('class', 'a b')).toBe(' class="a b"')
    expect(ssrChild(['a', 1, null])).toBe('a1')
    expect(ssrAttr('action', Object.assign(() => {}, { toString: () => '/_pru/action/x' }))).toBe(' action="/_pru/action/x"')
    expect(esc({ toString: () => 'custom' })).toBe('custom')
  })
})

describe('prunelle refuses island props the browser cannot receive', () => {
  test('server-rendered JSX, which JSON turns into a plain object (#3611)', () => {
    expect(() => ssrIsland('c', () => '', { header: raw('<h2>Hi</h2>') })).toThrow(/island prop "header" is server-rendered JSX, which cannot reach the browser; pass it as children, or build it inside the island/)
  })

  test('a function or a signal, which JSON drops on the way to the browser', () => {
    expect(() => ssrIsland('c', () => '', { onSave: () => {} })).toThrow(/island prop "onSave" is a function, which cannot reach the browser; define it inside the island, or import it there/)
    expect(() => ssrIsland('c', () => '', { opts: { format: () => '' } })).toThrow(/island prop "format" is a function/)
    expect(() => ssrIsland('c', () => '', { count: signal(1) })).toThrow(/island prop "count" is a signal; pass count\.value, or import the signal in the island from a shared module/)
    expect(ssrIsland('c', () => '', { n: 1, when: new Date(0), tags: new Set(['a']) })).toContain(' p="')
  })
})

describe('prunelle refuses actions it cannot give a URL', () => {
  const server = 'import { action } from \'prunelle/server\'\n'
  test('an action() that is not an exported const, which posts to the page and gets 405', () => {
    expect(() => compileSsr('actions.ts', `${server}const save = action(async () => {})\nexport { save }`)).toThrow(/action\(\) not declared as export const in actions\.ts: write export const save = action\(\.\.\.\) at the top level/)
    expect(() => compileSsr('actions.ts', `${server}export default action(async () => {})`)).toThrow(/write export const name = action/)
    expect(() => compileSsr('actions.ts', `${server}export function make() { return action(async () => {}) }`)).toThrow(/action\(\) not declared as export const/)
    expect(compileSsr('actions.ts', `${server}export const save = action(async () => {})`).code).toContain('save')
  })
})

describe('prunelle refuses route exports it never reads', () => {
  const check = (code: string): void => {
    const problem = routeExportProblem(analyzeModule('page.tsx', code), 'routes/page.tsx')
    if (problem !== undefined)
      throw new Error(problem)
  }
  test('exports from Next, Remix and Astro, which prunelle ignores', () => {
    expect(() => check('export async function getStaticProps() { return {} }\nexport default function P() { return <p>x</p> }')).toThrow(/export getStaticProps in routes\/page\.tsx: prunelle never calls it; export async function load\(\)/)
    expect(() => check('export async function loader() { return {} }')).toThrow(/export loader in routes\/page\.tsx: prunelle never calls it; export async function load\(\)/)
    expect(() => check('export function getStaticPaths() { return [] }\nexport default function P() { return <p>x</p> }')).toThrow(/export function paths\(\) returning URL strings/)
    expect(() => check('export const metadata = { title: \'x\' }\nexport default function P() { return <p>x</p> }')).toThrow(/render <Head> in the page/)
    expect(() => check('export function get() { return new Response(\'x\') }')).toThrow(/export get in routes\/page\.tsx: prunelle never calls it; export function GET\(\)/)
  })

  test('paths and prerender prunelle cannot use', () => {
    expect(() => check('export const paths = [\'/a\']\nexport default function P() { return <p>x</p> }')).toThrow(/export const paths in routes\/page\.tsx: export function paths\(\) returning the URLs/)
    expect(() => check('export const prerender = \'true\'\nexport default function P() { return <p>x</p> }')).toThrow(/prerender = 'true' in routes\/page\.tsx: write prerender = true/)
    expect(() => check('export const prerender = true\nexport function paths() { return [\'/a\'] }\nexport default function P() { return <p>x</p> }')).not.toThrow()
  })

  test('lang that is not a language tag written in the file (#325)', () => {
    expect(() => check('export const lang = \'\'\nexport default function P() { return <p>x</p> }')).toThrow(/lang = '' in routes\/page\.tsx: write the language the page is written in, such as lang = 'fr'/)
    expect(() => check('export const lang = \'french\'\nexport default function P() { return <p>x</p> }')).toThrow(/lang = 'french' in routes\/page\.tsx: write the language/)
    expect(() => check('export const lang = 1\nexport default function P() { return <p>x</p> }')).toThrow(/lang = 1 in routes\/page\.tsx: write the language/)
    expect(() => check('const l = \'fr\'\nexport const lang = l\nexport default function P() { return <p>x</p> }')).toThrow(/lang set at runtime in routes\/page\.tsx: write the language/)
    expect(() => check('export const lang = \'fr-CA\'\nexport default function P() { return <p>x</p> }')).not.toThrow()
  })

  test('idleTimeout that is not a duration written in the file (#322)', () => {
    expect(() => check('export const idleTimeout = -1\nexport function GET() { return new Response("") }')).toThrow(/idleTimeout = -1 in routes\/page\.tsx: write the seconds a request may stay silent/)
    expect(() => check('export const idleTimeout = \'soon\'\nexport function GET() { return new Response("") }')).toThrow(/idleTimeout = 'soon' in routes\/page\.tsx: write/)
    expect(() => check('const s = 90\nexport const idleTimeout = s\nexport function GET() { return new Response("") }')).toThrow(/idleTimeout set at runtime in routes\/page\.tsx: write/)
    for (const ok of ['120', '\'2m\'', '0'])
      expect(() => check(`export const idleTimeout = ${ok}\nexport function GET() { return new Response("") }`)).not.toThrow()
  })

  test('paths() returning something other than URL paths, which prerenders http://localhost[object Object]', () => {
    expect(() => assertPathUrls([{ params: { slug: 'a' } }], 'routes/[slug].tsx')).toThrow(/prunelle build: paths\(\) in routes\/\[slug\]\.tsx returned \{"params":\{"slug":"a"\}\}: return URL paths such as "\/posts\/a"/)
    expect(() => assertPathUrls(['posts/a'], 'routes/[slug].tsx')).toThrow(/returned "posts\/a"/)
    expect(() => assertPathUrls('/a', 'routes/[slug].tsx')).toThrow(/returned "\/a": return an array/)
    expect(() => assertPathUrls(['/posts/a'], 'routes/[slug].tsx')).not.toThrow()
  })
})

describe('data-pru-keep-scroll names a panel the page can be read for (#3639)', () => {
  test('a key that is not a literal string, or is empty', () => {
    refuses('<ul data-pru-keep-scroll={fn}>x</ul>', /data-pru-keep-scroll without a literal key in Page\.tsx: write data-pru-keep-scroll="side"/)
    refuses('<ul data-pru-keep-scroll="">x</ul>', /without a literal key/)
    refuses('<ul data-pru-keep-scroll>x</ul>', /without a literal key/)
    accepts('<ul data-pru-keep-scroll="side">x</ul>')
    accepts('<ul data-pru-keep-scroll={\'side\'}>x</ul>')
    refuses('<ul data-pru-keep-scroll={\'a"b\'}>x</ul>', /without a literal key/)
  })

  test('a panel inside a panel of the same key, which the page could keep one offset for', () => {
    refuses('<ul data-pru-keep-scroll="side"><li><div data-pru-keep-scroll="side">x</div></li></ul>', /data-pru-keep-scroll="side" inside data-pru-keep-scroll="side" in Page\.tsx: give each panel its own key/)
    accepts('<ul data-pru-keep-scroll="side"><li><div data-pru-keep-scroll="inner">x</div></li></ul>')
  })
})

describe('#253 prunelle refuses a primitive imported from another framework', () => {
  test('a hook or signal from react, solid, vue or svelte, naming the prunelle form', () => {
    refuses('<p />', /import \{ useState \} from 'react' in Page\.tsx: prunelle has no react; write signal\(\) from 'prunelle'/, 'import { useState } from \'react\'')
    refuses('<p />', /import \{ useEffect \} from 'preact\/hooks' in Page\.tsx: .*effect\(\) or onMount\(\)/, 'import { useEffect } from \'preact/hooks\'')
    refuses('<p />', /import \{ useMemo \} from 'react' in Page\.tsx: .*computed\(\)/, 'import { useMemo as memo } from \'react\'')
    refuses('<p />', /import \{ createSignal \} from 'solid-js' in Page\.tsx: .*signal\(\)/, 'import { createSignal } from \'solid-js\'')
    refuses('<p />', /import \{ ref \} from 'vue' in Page\.tsx: .*signal\(\)/, 'import { ref } from \'vue\'')
    refuses('<p />', /import \{ onDestroy \} from 'svelte' in Page\.tsx: .*onCleanup/, 'import { onDestroy } from \'svelte\'')
    refuses('<p />', /import \{ writable \} from 'svelte\/store' in Page\.tsx/, 'import { writable } from \'svelte/store\'')
  })

  test('a name outside the table, a type import and another package are left alone', () => {
    accepts('<p />', 'import { somethingElse } from \'react\'')
    accepts('<p />', 'import type { useState } from \'react\'')
    accepts('<p />', 'import { type useState } from \'react\'')
    accepts('<p />', 'import { useState } from \'my-hooks\'')
    accepts('<p />', 'import { toString } from \'react\'')
  })

  test('#297 check skips unresolved-import for refused foreign-framework and @kayjs/* imports', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-297-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), [
        `import { useState } from 'react'`,
        `import { action } from '@kayjs/kay/server'`,
        `import { somethingElse } from 'nonexistent-prunelle-test-pkg'`,
        `export default function Page() { return <p>{String(useState)}{String(action)}{String(somethingElse)}</p> }`,
      ].join('\n'))
      const result = await checkProject(dir, { skipTypecheck: true })
      expect(result.errors.some(e => e.includes(`import { useState } from 'react'`) && e.includes('prunelle has no react'))).toBe(true)
      expect(result.errors.some(e => e.includes(`import from '@kayjs/kay/server'`))).toBe(true)
      expect(result.errors.some(e => e.includes('run bun add react'))).toBe(false)
      expect(result.errors.some(e => e.includes('run bun add @kayjs/kay'))).toBe(false)
      expect(result.errors.some(e => e.includes('run bun add nonexistent-prunelle-test-pkg'))).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('#255 prunelle names what an Astro, Vue or Svelte habit and an uncompiled file got wrong', () => {
  test('<slot>, which renders literally, points at children', () => {
    refuses('<div><slot /></div>', /<slot> in Page\.tsx: prunelle has no slots, take children as a prop/)
    refuses('<div><slot name="footer">x</slot></div>', /<slot> in Page\.tsx: .*pass the named part as its own prop, <Card footer=\{<p \/>\} \/>/)
    accepts('<div><Slot /></div>', 'const Slot = () => <i />')
    accepts('<my-slot />')
    accepts('<div slot="x" />')
  })

  test('a leading --- block names the frontmatter instead of a bare syntax error', () => {
    const astro = '---\nconst a = 1\n---\n<p>{a}</p>'
    expect(() => compileSsr('Page.tsx', astro)).toThrow(/prunelle compiler: a --- frontmatter block in Page\.tsx: .*write that code above the component/)
    expect(() => compileDom('Page.tsx', `\n  ${astro}`)).toThrow(/a --- frontmatter block/)
    expect(() => compileSsr('Page.tsx', 'export default function Page() { return <p>{1 --- 2}</p> }')).toThrow(/syntax error/)
  })

  test('a file that was not compiled throws at runtime instead of rendering null', () => {
    expect(() => jsx('div', {})).toThrow(/^prunelle: <div> reached the JSX runtime, so this file was not compiled by prunelle: run it with prunelle dev, build or prunelle\/test/)
    expect(jsx((p: { n: number }) => p.n, { n: 3 })).toBe(3)
  })
})

describe('#254 prunelle warns on props destructured in the body of a component that runs in the browser', () => {
  const handler = '<button onClick={() => {}}>x</button>'
  const component = (head: string, body: string): string => `export default function Counter(${head}) {\n  ${body}\n  return <button onClick={() => {}}>{a}</button>\n}`
  const warned = (source: string): string[] => analyzeModule('Counter.tsx', source).warnings.map(w => w.message)

  test('const { a } = props, which reads once and never updates', () => {
    const fix = /`(?:const|let) \{ a \} = props` in Counter\.tsx reads the props once, so a change to them never reaches this component: destructure in the parameter list, \(\{ a \}\), which stays reactive/
    expect(warned(component('props: { a: number }', 'const { a } = props'))).toEqual([expect.stringMatching(fix)])
    expect(warned(`const Counter = (props: { a: number }) => {\n  let { a } = props\n  return <button onClick={() => {}}>{a}</button>\n}\nexport default Counter`)).toEqual([expect.stringMatching(fix)])
    expect(warned(`export function Counter(props: { a: number }) {\n  const { a } = props\n  return <button onClick={() => {}}>{a}</button>\n}`)).toEqual([expect.stringMatching(fix)])
  })

  test('the parameter form, a nested read, an alias, another name and a server component raise nothing', () => {
    expect(warned(component('{ a }: { a: number }', ''))).toEqual([])
    expect(warned(component('props: { a: { n: number } }', 'const { a } = props.a'))).toEqual([])
    expect(warned(component('props: { a: number }', 'const a = props.a'))).toEqual([])
    expect(warned(`export default function Counter(props: { a: number }, other: { b: number }) {\n  const p = props\n  const { b } = other\n  return <button onClick={() => {}}>{b}{p.a}</button>\n}`)).toEqual([])
    expect(warned('export default function Page(props: { a: number }) {\n  const { a } = props\n  return <p>{a}</p>\n}')).toEqual([])
    expect(warned('function helper(opts: { a: number }) {\n  const { a } = opts\n  return a\n}\nexport default function Counter(props: { a: number }) {\n  return <button onClick={() => helper(props)}>x</button>\n}')).toEqual([])
    expect(warned(`export function Counter() {\n  return ${handler}\n}\nexport default function Page(props: { a: number }) {\n  const { a } = props\n  return <p>{a}</p>\n}`)).toEqual([])
  })

  test('a top-level class or constant holding a handler is not a component to read', () => {
    expect(warned(`export class K {}\nexport const k = 5\nexport default function Counter() { return ${handler} }`)).toEqual([])
    expect(warned(`export default (props: { a: number }) => ${handler}`)).toEqual([])
    expect(warned(`export const view = ${handler}`)).toEqual([])
    expect(warned(`export class K {\n  render() { return ${handler} }\n}`)).toEqual([])
  })

  test('#286 catches display children, transitive islands and defaulted props, and skips non-JSX composables', () => {
    const displayChild = `
      import { signal } from 'prunelle'
      function Badge(props: { count: number }) {
        const { count } = props
        return <span>{count}</span>
      }
      export default function Counter() {
        const n = signal(0)
        return <button onClick={() => n.value++}>+<Badge count={n.value} /></button>
      }
    `
    expect(warned(displayChild)).toEqual([expect.stringMatching(/`const \{ count \} = props` in Counter\.tsx reads the props once/)])

    const transitive = `
      import { signal } from 'prunelle'
      function useCount() { return signal(0) }
      export default function Counter(props: { x: number }) {
        const { x } = props
        const n = useCount()
        return <p>{x + n.value}</p>
      }
    `
    expect(warned(transitive)).toEqual([expect.stringMatching(/`const \{ x \} = props` in Counter\.tsx reads the props once/)])

    const defaulted = `
      import { signal } from 'prunelle'
      export default function Counter(props: { x?: number } = {}) {
        const { x } = props
        const n = signal(0)
        return <p>{(x ?? 0) + n.value}</p>
      }
    `
    expect(warned(defaulted)).toEqual([expect.stringMatching(/`const \{ x \} = props` in Counter\.tsx reads the props once/)])

    const composable = `
      import { signal } from 'prunelle'
      export function usePagination(opts: { page: number }) {
        const { page } = opts
        return signal(page)
      }
    `
    expect(warned(composable)).toEqual([])
  })
})

describe('#364 each refusal of an Astro or Next habit links the guide for that framework', () => {
  const astro = '; see https://prunelle.kaynooo.fr/docs/getting-started/coming-from-astro.'
  const next = '; see https://prunelle.kaynooo.fr/docs/getting-started/coming-from-next.'
  const message = (fn: () => unknown): string => {
    try {
      fn()
    }
    catch (error) {
      return (error as Error).message
    }
    throw new Error('expected a throw')
  }
  const page = (jsx: string, head = ''): string => `${head}export default function Page() { return ${jsx} }`
  const routeProblem = (code: string): string | undefined => routeExportProblem(analyzeModule('page.tsx', code), 'routes/page.tsx')

  test('Astro habits in a component', () => {
    expect(message(() => compileSsr('Page.tsx', `---\nconst a = 1\n---\n${page('<p />')}`))).toEndWith(astro)
    expect(message(() => compileSsr('Page.tsx', page('<Counter client:visible />', 'const Counter = () => <p />\n')))).toEndWith(`write $hydrate="visible"${astro}`)
    expect(message(() => compileSsr('Page.tsx', page('<p class:list={["a"]} />')))).toEndWith(astro)
    expect(message(() => compileSsr('Page.tsx', page('<p set:html={"x"} />')))).toEndWith(`write innerHTML={...}${astro}`)
    expect(message(() => compileSsr('Page.tsx', page('<p set:text={"x"} />')))).toEndWith(astro)
    expect(message(() => compileSsr('Page.tsx', page('<div><slot /></div>')))).toEndWith(astro)
  })

  test('Next and React habits in a component, and none for Solid', () => {
    expect(message(() => compileSsr('Page.tsx', `'use client'\n${page('<p />')}`))).toEndWith(next)
    expect(message(() => compileSsr('Page.tsx', `export async function save() { 'use server'; return 1 }\n${page('<p />')}`))).toEndWith(next)
    expect(message(() => compileSsr('Page.tsx', page('<p />', 'import { useState } from \'react\'\n')))).toEndWith(`write signal() from 'prunelle' (count.value reads and writes it)${next}`)
    expect(message(() => compileSsr('Page.tsx', page('<p />', 'import { createSignal } from \'solid-js\'\n')))).not.toContain('see https://')
  })

  test('route exports, Next revalidate included', () => {
    const body = '\nexport default function P() { return <p>x</p> }'
    expect(routeProblem(`export async function getStaticProps() { return {} }${body}`)).toEndWith(next)
    expect(routeProblem(`export function generateStaticParams() { return [] }${body}`)).toEndWith(next)
    expect(routeProblem(`export const metadata = {}${body}`)).toEndWith(next)
    expect(routeProblem(`export const revalidate = 60${body}`)).toBe(`export revalidate in routes/page.tsx: prunelle never reads it; export const cache = '60s' (any duration), and call invalidateCache() where the data changes${next}`)
    expect(routeProblem(`export function getStaticPaths() { return [] }${body}`)).toEndWith(astro)
    expect(routeProblem('export function get() { return new Response(\'x\') }')).toEndWith(astro)
    expect(routeProblem('export async function loader() { return {} }')).not.toContain('see https://')
  })
})

describe('#416 a static component that spreads its props warns only about a handler that reaches the spread', () => {
  const warned = (source: string): string[] => analyzeModule('Page.tsx', source).warnings.map(w => w.message)
  const page = (alert: string): string => `${alert}\nexport default function Page() { return <Alert onDismiss={() => {}}>x</Alert> }`

  test('a handler the parameter pattern takes out of the rest is not warned about', () => {
    expect(warned(page('function Alert({ onDismiss, ...rest }) { return <div {...rest}>x</div> }'))).toEqual([])
    expect(warned(page('function Alert({ onDismiss: dismiss, ...rest }) { return <div {...rest}>{String(dismiss)}</div> }'))).toEqual([])
  })

  test('a handler that stays in the rest, or comes through props, still warns', () => {
    expect(warned(page('function Alert({ title, ...rest }) { return <div {...rest}>{title}</div> }'))).toHaveLength(1)
    expect(warned(page('function Alert(props) { return <div {...props}>x</div> }'))).toHaveLength(1)
    expect(warned(page('function Inner({ onDismiss, ...rest }) { return <div {...rest}>x</div> }\nfunction Alert({ title, ...rest }) { return <Inner {...rest}>{title}</Inner> }'))).toEqual([])
    expect(warned(page('function Inner(props) { return <div {...props}>x</div> }\nfunction Alert({ title, ...rest }) { return <Inner {...rest}>{title}</Inner> }'))).toHaveLength(1)
  })
})

describe('#492 prunelle refuses a component or a prunelle function the file never imports, which the build would let through to a ReferenceError', () => {
  test('a prunelle component used without its import names the import to add', () => {
    refuses('<Head><title>x</title></Head>', /<Head> without an import in Page\.tsx: add import \{ Head \} from 'prunelle'\./)
  })

  test('a prunelle function called without its import names the import to add', () => {
    refuses('<p>{count.value}</p>', /signal\(\) without an import in Page\.tsx: add import \{ signal \} from 'prunelle'\./, 'const count = signal(0)')
  })

  test('an app component neither imported nor declared is refused, a member tag by its root', () => {
    refuses('<Counter />', /<Counter> without an import or a declaration in Page\.tsx: import it from the file that exports it\./)
    refuses('<Ui.Button />', /<Ui\.Button> without an import or a declaration in Page\.tsx/)
  })

  test('a type-only import gives the component no value at runtime', () => {
    refuses('<Head><title>x</title></Head>', /<Head> without an import in Page\.tsx/, 'import type { Head } from \'prunelle\'')
    refuses('<Head><title>x</title></Head>', /<Head> without an import in Page\.tsx/, 'import { type Head } from \'prunelle\'')
  })

  test('a component bound by an import, a declaration later in the file or a parameter is accepted', () => {
    accepts('<Head><title>x</title></Head>', 'import { Head } from \'prunelle\'')
    accepts('<p>{count.value}</p>', 'import { signal as signal } from \'prunelle\'\nconst count = signal(0)')
    accepts('<Ui.Button />', 'import * as Ui from \'./ui\'')
    accepts('<Card />', 'import Card from \'./Card\'')
    expect(() => compileSsr('Page.tsx', 'export default function Page() { return <Card /> }\nfunction Card() { return <p>x</p> }')).not.toThrow()
    expect(() => compileSsr('Page.tsx', 'export default function Page() { return <Card /> }\nconst Card = () => <p>x</p>')).not.toThrow()
    expect(() => compileSsr('Page.tsx', 'export default function List({ Item }) { return <Item /> }')).not.toThrow()
  })
})

describe('extended bare signal detection and prunelle/reactivity source', () => {
  test('recognizes prunelle/reactivity imports for interactivity and bare signal checks', () => {
    const src = `import { signal } from 'prunelle/reactivity'\nexport default function Page() { const count = signal(0); return <p>{count}</p> }`
    expect(() => compileSsr('Page.tsx', src)).toThrow(/count without \.value in Page\.tsx: write count\.value/)
    const ok = `import { signal } from 'prunelle/reactivity'\nexport default function Page() { const count = signal(0); return <p>{count.value}</p> }`
    expect(analyzeModule('Page.tsx', ok).isInteractive).toBe(true)
  })

  test('catches bare signals in binary expressions, style objects, String/Number/Boolean calls, key={}, aliases, and props.s destructuring', () => {
    const page = (body: string, ret = '<p>{count.value}</p>'): string =>
      `import { signal } from 'prunelle'\nimport type { Signal } from 'prunelle'\nexport default function Page() { const count = signal(0); ${body} return ${ret} }`

    expect(() => compileSsr('Page.tsx', page('const isZero = count === 0; void isZero;'))).toThrow(/count without \.value/)
    expect(() => compileDom('Page.tsx', page('const isZero = count === 0; void isZero;'))).toThrow(/count without \.value/)
    expect(() => compileSsr('Page.tsx', page('', '<div style={{ opacity: count }} />'))).toThrow(/count without \.value/)
    expect(() => compileSsr('Page.tsx', page('const s = String(count); void s;'))).toThrow(/count without \.value/)
    expect(() => compileSsr('Page.tsx', page('', '<p>{String(count)}</p>'))).toThrow(/count without \.value/)
    expect(() => compileSsr('Page.tsx', page('', '<li key={count}>x</li>'))).toThrow(/count without \.value/)
    expect(() => compileSsr('Page.tsx', page('const alias = count;', '<p>{alias}</p>'))).toThrow(/alias without \.value/)
    expect(() => compileSsr('Page.tsx', `
      import type { Signal } from 'prunelle'
      export function Child(props: { s: Signal<number> }) {
        const { value } = props.s
        return <p>{value}</p>
      }
    `)).toThrow(/\{ value \} = props\.s in Page\.tsx: read props\.s\.value/)

    // Safe patterns stay accepted: returning { count } from a hook, comparing signal !== undefined, passing signal to user helper.
    expect(() => compileSsr('Page.tsx', `
      import { signal } from 'prunelle'
      import type { Signal } from 'prunelle'
      export function useCounter() { const count = signal(0); return { count } }
      function sync(s: Signal<number>) { void s }
      export function Opt(props: { s?: Signal<number> }) {
        if (props.s !== undefined) sync(props.s)
        const local = props.s ?? signal(0)
        return <p>{local.value}</p>
      }
    `)).not.toThrow()
  })
})

describe('island boundary and static prop validation hardening', () => {
  test('load() and clientData() using signal/computed do not falsely mark a static route file interactive', () => {
    const src = `
      import { computed, signal } from 'prunelle'
      export async function load() {
        const n = signal(1)
        const d = computed(() => n.value * 2)
        return { total: d.value }
      }
      export const clientData = (data: { total: number }) => {
        const s = signal(data.total)
        return { total: s.value }
      }
      export default function Page({ data }: { data: { total: number } }) {
        return <main><p>{data.total}</p></main>
      }
    `
    const analysis = analyzeModule('routes/index.tsx', src)
    expect(analysis.isInteractive).toBe(false)
    expect(analysis.exports.get('default')?.interactive).toBe(false)
  })

  test('render-rules refuses ref, imported/member handlers on static components, dynamic tag handlers, and nested JSX in island props', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-render-rules-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'src/ui'), { recursive: true })
      writeFileSync(join(dir, 'src/ui/handlers.ts'), 'export function save() {}\nexport const handlers = { save }\n')
      writeFileSync(join(dir, 'src/ui/Button.tsx'), 'export function Button(props: Record<string, unknown>) { return <button type="button" {...props} /> }\n')
      writeFileSync(join(dir, 'src/ui/Tabs.tsx'), 'import { signal } from \'prunelle\'\nexport function Tabs(props: { items: { id: string, content: unknown }[] }) { const active = signal(0); return <div onClick={() => active.value++}>{props.items.length}</div> }\n')
      const pageFile = join(dir, 'src/routes/index.tsx')
      writeFileSync(pageFile, [
        'import { handlers, save } from \'../ui/handlers\'',
        'import { Button } from \'../ui/Button\'',
        'import { Tabs } from \'../ui/Tabs\'',
        'export default function Home({ kind }: { kind?: string }) {',
        '  const Tag = kind === \'a\' ? \'a\' : \'button\'',
        '  return (',
        '    <main>',
        '      <Button ref={(el: Element) => void el} />',
        '      <Button onClick={save} />',
        '      <Button onClick={handlers.save} />',
        '      <Tag onClick={() => 1}>Go</Tag>',
        '      <Tabs items={[{ id: \'a\', content: <p>Hi</p> }]} />',
        '    </main>',
        '  )',
        '}',
      ].join('\n'))

      const graph = new ModuleGraph(dir)
      graph.load(pageFile)
      const plan = analyzeIslands({ graph, root: dir, pageFiles: [pageFile], specialFiles: [] })
      const problems = renderProblems(graph.analyses.get(pageFile)!, plan, pageFile, 'src/routes/index.tsx', 'prunelle check').map(p => p.message)
      expect(problems.some(m => m.includes('cannot pass a ref to <Button>'))).toBe(true)
      expect(problems.some(m => m.includes('cannot pass event handler "onClick" to <Button>') && problems.filter(x => x.includes('to <Button>')).length >= 3)).toBe(true)
      expect(problems.some(m => m.includes('cannot pass event handler "onClick" to <Tag>'))).toBe(true)
      expect(problems.some(m => m.includes('cannot pass JSX at "items[0].content" from a server component into island <Tabs>'))).toBe(true)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('island-promote promotes @prunellejs/* and linked workspace components under node_modules and drops stale spread-handler warnings after promotion', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-promote-nm-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'src/components'), { recursive: true })
      mkdirSync(join(dir, 'node_modules/@prunellejs/test-kit/src'), { recursive: true })
      mkdirSync(join(dir, 'workspace-pkg/src'), { recursive: true })
      mkdirSync(join(dir, 'node_modules/@ws'), { recursive: true })
      symlinkSync('../../workspace-pkg', join(dir, 'node_modules/@ws/kit'))

      writeFileSync(join(dir, 'node_modules/@prunellejs/test-kit/package.json'), JSON.stringify({ name: '@prunellejs/test-kit', type: 'module', exports: { '.': './src/Badge.tsx' } }))
      writeFileSync(join(dir, 'node_modules/@prunellejs/test-kit/src/state.ts'), 'import { signal } from \'prunelle\'\nexport const count = signal(0)\n')
      writeFileSync(join(dir, 'node_modules/@prunellejs/test-kit/src/Badge.tsx'), 'import { count } from \'./state\'\nexport function Badge() { return <output>{count.value}</output> }\n')

      writeFileSync(join(dir, 'workspace-pkg/package.json'), JSON.stringify({ name: '@ws/kit', type: 'module', exports: { '.': './src/Meter.tsx' } }))
      writeFileSync(join(dir, 'workspace-pkg/src/state.ts'), 'import { signal } from \'prunelle\'\nexport const level = signal(1)\n')
      writeFileSync(join(dir, 'workspace-pkg/src/Meter.tsx'), 'import { level } from \'./state\'\nexport function Meter() { return <output>{level.value}</output> }\n')

      writeFileSync(join(dir, 'src/state.ts'), 'import { signal } from \'prunelle\'\nexport const shared = signal(0)\n')
      const panelFile = join(dir, 'src/components/Panel.tsx')
      writeFileSync(panelFile, [
        'import { shared } from \'../state\'',
        'function Btn(props: Record<string, unknown>) { return <button type="button" {...props} /> }',
        'export function Panel() { return <div>{shared.value}<Btn onClick={() => shared.value++} /></div> }',
      ].join('\n'))
      const pageFile = join(dir, 'src/routes/index.tsx')
      writeFileSync(pageFile, [
        'import { Badge } from \'@prunellejs/test-kit\'',
        'import { Meter } from \'@ws/kit\'',
        'import { Panel } from \'../components/Panel\'',
        'export default function Home() { return <main><Badge /><Meter /><Panel /></main> }',
      ].join('\n'))

      const graph = new ModuleGraph(dir)
      graph.load(pageFile)
      // Before promotion, Panel had a stale static spread-handler warning.
      expect(graph.analyses.get(panelFile)!.warnings.some(w => w.message.includes('will not bind because <Btn> is static'))).toBe(true)

      const plan = analyzeIslands({ graph, root: dir, pageFiles: [pageFile], specialFiles: [] })
      const islandNames = [...plan.targets.values()].map(t => t.exportName).sort()
      expect(islandNames).toEqual(['Badge', 'Meter', 'Panel'])
      // After promotion, Panel's stale static spread-handler warning must be filtered out!
      expect(graph.analyses.get(panelFile)!.warnings.some(w => w.message.includes('will not bind because <Btn> is static'))).toBe(false)
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
