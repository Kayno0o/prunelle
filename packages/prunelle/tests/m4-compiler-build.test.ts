import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { build } from '../src/build/index'
import { compileDom } from '../src/compiler/dom'
import { compileSsr } from '../src/compiler/ssr'
import { setProp } from '../src/dom/attrs'
import { effect, onCleanup, root, signal } from '../src/index'
import * as ssrRt from '../src/ssr/index'
import { esc, raw, ssrAttr, ssrChild, ssrSpread } from '../src/ssr/index'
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
    expect(ssr.code).not.toContain('const _o0 = []')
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

function evalSsr(src: string, fnName: string, ...args: unknown[]): string {
  const ssr = compileSsr('Page.tsx', src)
  const body = ssr.code
    .replace(/^export\s+/gm, '')
    .replace(/^import\s+.*$/gm, '')
  const fn = new Function(...Object.keys(ssrRt).map(k => `__${k}`), 'args', `${body}\nreturn ${fnName}(...args).__html`)
  return fn(...Object.values(ssrRt), args) as string
}

describe('#177 SSR and DOM parity on form control values', () => {
  test('1. SSR renders value on spread <textarea> and selects matching <option> on spread <select>', () => {
    const src = `
export function Form(pTa, pSel, pMulti) {
  return (
    <div>
      <textarea {...pTa} />
      <textarea value="fallback" {...{ name: 't2' }} />
      <textarea value="old" {...{ value: 'override', name: 't3' }} />
      <select {...pSel}>
        <option value="a">A</option>
        <option value="b">B</option>
      </select>
      <select {...pMulti}>
        <option value="x">X</option>
        <option value="y">Y</option>
        <option value="z">Z</option>
      </select>
    </div>
  )
}
`
    const html = evalSsr(
      src,
      'Form',
      { value: 'hi', name: 'a' },
      { value: 'b', name: 'pick' },
      { value: ['x', 'z'], multiple: true, name: 'tags' },
    )
    expect(html).toContain('<textarea name="a">hi</textarea>')
    expect(html).not.toContain('<textarea value=')
    expect(html).toContain('<textarea name="t2">fallback</textarea>')
    expect(html).toContain('<textarea name="t3">override</textarea>')
    expect(html).toContain('<select name="pick"><option value="a">A</option><option value="b" selected>B</option></select>')
    expect(html).toContain('<select multiple name="tags"><option value="x" selected>X</option><option value="y">Y</option><option value="z" selected>Z</option></select>')
    expect(ssrSpread({ value: 'hi', name: 'a' }, 'textarea')).toBe(' name="a"')
    expect(ssrSpread({ value: 'b', name: 'pick' }, 'select')).toBe(' name="pick"')
  })

  test('2. checked/selected/muted and value={false} follow one rule across SSR and DOM', () => {
    // SSR runtime
    expect(ssrAttr('checked', 0)).toBe('')
    expect(ssrAttr('checked', '')).toBe('')
    expect(ssrAttr('checked', false)).toBe('')
    expect(ssrAttr('checked', 1)).toBe(' checked')
    expect(ssrAttr('checked', true)).toBe(' checked')
    expect(ssrAttr('selected', 0)).toBe('')
    expect(ssrAttr('muted', '')).toBe('')
    expect(ssrAttr('value', false)).toBe('')
    expect(ssrAttr('value', true)).toBe('')
    expect(ssrAttr('value', 0)).toBe(' value="0"')

    // SSR static compile folding
    const html = evalSsr(`
export function Inputs() {
  return <div>
    <input id="c0" type="checkbox" checked={0} />
    <input id="ce" type="checkbox" checked={''} />
    <input id="c1" type="checkbox" checked={1} />
    <input id="vf" value={false} />
  </div>
}
`, 'Inputs')
    expect(html).toContain('<input id="c0" type="checkbox">')
    expect(html).toContain('<input id="ce" type="checkbox">')
    expect(html).toContain('<input id="c1" type="checkbox" checked>')
    expect(html).toContain('<input id="vf">')

    // DOM setProp parity
    const win = new Window()
    const chk = win.document.createElement('input') as unknown as HTMLInputElement
    chk.type = 'checkbox'
    setProp(chk, 'checked', 0)
    expect(chk.checked).toBe(false)
    setProp(chk, 'checked', '')
    expect(chk.checked).toBe(false)
    setProp(chk, 'checked', 1)
    expect(chk.checked).toBe(true)

    const txt = win.document.createElement('input') as unknown as HTMLInputElement
    txt.value = 'prev'
    setProp(txt, 'value', false)
    expect(txt.value).toBe('')
    setProp(txt, 'value', true)
    expect(txt.value).toBe('')
    setProp(txt, 'value', 0)
    expect(txt.value).toBe('0')
    win.close()
  })

  test('3. <textarea> and <pre> preserve a leading newline across HTML parsing in SSR', () => {
    const src = `
export function Newlines(val, preText, p) {
  return (
    <div>
      <textarea id="ta-static" value={'\\nabc'} />
      <textarea id="ta-plain" value={'abc'} />
      <textarea id="ta-dyn" value={val} />
      <textarea id="ta-spread" {...p} />
      <pre id="pre-static">{'\\nabc'}</pre>
      <pre id="pre-plain">{'abc'}</pre>
      <pre id="pre-dyn">{preText}</pre>
      <pre id="pre-code"><code>{'\\nabc'}</code></pre>
    </div>
  )
}
`
    const html = evalSsr(src, 'Newlines', '\ndyn', '\nline1\nline2', { value: '\nfrom-spread' })
    expect(html).toContain('<textarea id="ta-static">\n\nabc</textarea>')
    expect(html).toContain('<textarea id="ta-plain">abc</textarea>')
    expect(html).toContain('<textarea id="ta-dyn">\n\ndyn</textarea>')
    expect(html).toContain('<textarea id="ta-spread">\n\nfrom-spread</textarea>')
    expect(html).toContain('<pre id="pre-static">\n\nabc</pre>')
    expect(html).toContain('<pre id="pre-plain">abc</pre>')
    expect(html).toContain('<pre id="pre-dyn">\n\nline1\nline2</pre>')
    expect(html).toContain('<pre id="pre-code"><code>\nabc</code></pre>')
  })
})

const tempDirs: string[] = []
const repoRoot = join(import.meta.dir, '../../..')

function makeAppDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages/prunelle'), join(dir, 'node_modules/prunelle'))
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'prunelle.config.ts'), `export default { lang: 'en', compliance: { legalNotice: false } }\n`)
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('#180 build output edge configurations', () => {
  test('1. empty or comment-only CSS file is deleted and its URL is dropped from manifest and route styles', async () => {
    const dir = makeAppDir('prunelle-180-css-')
    writeFileSync(join(dir, 'src/empty.css'), '/* nothing yet */\n')
    writeFileSync(join(dir, 'src/real.css'), 'body { color: red; }\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
import '../empty.css'
import '../real.css'
export default function Home() { return <main><h1>Hi</h1></main> }
`)
    const manifest = await build({ root: dir })
    const route = manifest.routes.find(r => r.path === '/')!
    expect(manifest.styles.some(u => u.includes('empty'))).toBe(false)
    expect((route.styles ?? []).some(u => u.includes('empty'))).toBe(false)
    // Every linked stylesheet actually exists in dist/client
    for (const url of route.styles ?? []) {
      const rel = url.replace(/^\/_pru\//, '')
      expect(existsSync(join(dir, 'dist/client', rel))).toBe(true)
    }
    expect((route.styles ?? []).length).toBeGreaterThan(0)
  })

  test('2. assetPrefix rejects relative paths without a leading / or absolute URL', async () => {
    const dir = makeAppDir('prunelle-180-prefix-')
    writeFileSync(join(dir, 'src/routes/index.tsx'), `export default function Home() { return <main><h1>Hi</h1></main> }\n`)
    await expect(build({ root: dir, assetPrefix: 'assets' })).rejects.toThrow(/assetPrefix.*"assets".*\/|absolute URL/i)
    await expect(build({ root: dir, assetPrefix: '' })).rejects.toThrow(/assetPrefix/i)
    await expect(build({ root: dir, assetPrefix: '/assets?v=1' })).rejects.toThrow(/assetPrefix/i)
  })

  test('3. --static export with an absolute assetPrefix puts assets in dist/client/ instead of dist/https:/...', async () => {
    const dir = makeAppDir('prunelle-180-static-cdn-')
    writeFileSync(join(dir, 'src/site.css'), 'body { margin: 0; }\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
import '../site.css'
export default function Home() { return <main><h1>CDN</h1></main> }
`)
    await build({ root: dir, static: true, assetPrefix: 'https://cdn.example.com/_pru' })
    expect(existsSync(join(dir, 'dist/https:'))).toBe(false)
    expect(existsSync(join(dir, 'dist/client'))).toBe(true)
    expect(readdirSync(join(dir, 'dist/client')).some(f => f.endsWith('.css'))).toBe(true)
  })

  test('4. two prerendered routes mapping to the same output file fail the build naming both routes', async () => {
    const dir = makeAppDir('prunelle-180-dup-prerender-')
    writeFileSync(join(dir, 'src/routes/a.tsx'), `
export const prerender = true
export function GET() { return Response.json({ from: 'a' }) }
`)
    writeFileSync(join(dir, 'src/routes/a.json.tsx'), `
export const prerender = true
export function GET() { return Response.json({ from: 'a.json' }) }
`)
    await expect(build({ root: dir })).rejects.toThrow(/prerendered\/a\.json.*\/a.*\/a\.json|prerendered\/a\.json.*\/a\.json.*\/a/s)
  })

  test('5. paths() returning values containing ? or # fails naming the route, and %2F also names the route', async () => {
    for (const bad of ['/tags/c#', '/tags/q?x', '/tags/a%2Fb']) {
      const dir = makeAppDir('prunelle-180-bad-paths-')
      mkdirSync(join(dir, 'src/routes/tags'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/tags/[slug].tsx'), `
export const prerender = true
export function paths() { return [${JSON.stringify(bad)}] }
export default function Tag() { return <main><h1>Tag</h1></main> }
`)
      await expect(build({ root: dir })).rejects.toThrow(/\/tags\/:slug.*src\/routes\/tags\/\[slug\]\.tsx/)
    }
  })
})

describe('#361 server render allocations', () => {
  test('a loop pushes each row into one array joined once, never a string grown row by row', () => {
    const code = compileSsr('List.tsx', 'export function List({ rows }) { return <ul>{rows.map(row => <li>{row.label}</li>)}</ul> }').code
    expect(code).toContain('const _o0 = []; _o0.push("<ul>");')
    expect(code).toContain('_o0.push("<li>" + (__esc(row.label)) + "</li>"); } _o0.push("</ul>"); return _o0.join("");')
    expect(code).not.toContain('+=')
  })
})
