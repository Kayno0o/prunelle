import type { IconSet } from '../../plugin-icons/src/index'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { iconData } from '../../plugin-icons/src/icon-data'
import { licenceProblem } from '../../plugin-icons/src/licence'
import { icons } from '../../plugin-icons/src/plugin'
import { svgHazard, svgIcon } from '../../plugin-icons/src/svg-dir'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { createServer } from '../src/server/index'
import type { BuiltIsland } from './built-island'

const DEMO: IconSet = {
  prefix: 'demo',
  width: 24,
  height: 24,
  icons: { arrow: { body: '<path d="M5 12h14"/>' }, wide: { body: '<rect width="32" height="16"/>', width: 32, height: 16 } },
}
const roots: string[] = []

afterAll(() => {
  for (const root of roots)
    rmSync(root, { recursive: true, force: true })
})

// An app installing @prunellejs/icons and prunelle as links, the way a workspace or `file:` dependency does.
function linkedApp(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'prunelle-icons-'))
  roots.push(root)
  mkdirSync(join(root, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(import.meta.dir, '../../plugin-icons'), join(root, 'node_modules/@prunellejs/icons'))
  symlinkSync(join(import.meta.dir, '..'), join(root, 'node_modules/prunelle'))

  for (const [path, source] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), source)
  }

  return root
}

function clientJs(root: string): string {
  const dir = join(root, 'dist/_pru')
  return readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.js')).map(file => readFileSync(join(dir, file), 'utf8')).join('\n')
}

// The <main> of a static page rendering `jsx` with the demo icon imported as `arrow`.
async function staticMain(jsx: string): Promise<string> {
  const root = linkedApp({
    'src/routes/index.tsx': `
      import { Icon } from '@prunellejs/icons'
      import arrow from '~icons/demo/arrow'
      export default function Home() { return <main>${jsx}</main> }
    `,
  })
  await build({ root, plugins: [icons({ sets: { demo: DEMO } })], static: true })
  return /<main>.*<\/main>/s.exec(readFileSync(join(root, 'dist/index.html'), 'utf8'))![0]
}

describe('<Icon> on the server', () => {
  it('lets the caller\'s width, height and viewBox replace the icon\'s', async () => {
    expect(await staticMain('<Icon icon={arrow} width="24" height="24" viewBox="0 0 12 12" />'))
      .toBe('<main><svg viewBox="0 0 12 12" width="24" height="24" aria-hidden="true"><path d="M5 12h14"/></svg></main>')
  })

  it('names the icon from aria-label, hiding it otherwise', async () => {
    expect(await staticMain('<Icon icon={arrow} aria-label="Next" /><Icon icon={arrow} />'))
      .toBe('<main><svg aria-label="Next" viewBox="0 0 24 24" width="1em" height="1em" role="img"><path d="M5 12h14"/></svg><svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true"><path d="M5 12h14"/></svg></main>')
  })

  it('names the icon from aria-labelledby', async () => {
    expect(await staticMain('<Icon icon={arrow} aria-labelledby="next" />'))
      .toBe('<main><svg aria-labelledby="next" viewBox="0 0 24 24" width="1em" height="1em" role="img"><path d="M5 12h14"/></svg></main>')
  })

  it('hides an icon whose aria-label is blank, as a blank label names nothing', async () => {
    expect(await staticMain('<Icon icon={arrow} aria-label=" " />'))
      .toBe('<main><svg aria-label=" " viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true"><path d="M5 12h14"/></svg></main>')
  })

  it('keeps the caller\'s role and aria-hidden', async () => {
    expect(await staticMain('<Icon icon={arrow} aria-label="Next" role="presentation" aria-hidden="true" />'))
      .toBe('<main><svg aria-label="Next" viewBox="0 0 24 24" width="1em" height="1em" role="presentation" aria-hidden="true"><path d="M5 12h14"/></svg></main>')
  })
})

describe('@prunellejs/icons in an island', () => {
  it('builds an island rendering <Icon> imported from @prunellejs/icons', async () => {
    const root = linkedApp({
      'src/Counter.tsx': `
        import { signal } from 'prunelle'
        import { Icon } from '@prunellejs/icons'
        import arrow from '~icons/demo/arrow'
        export function Counter() {
          const count = signal(0)
          return <button onClick={() => count.value++}><Icon icon={arrow} />{count.value}</button>
        }
      `,
      'src/routes/index.tsx': `
        import { Counter } from '../Counter'
        export default function Home() { return <main><Counter /></main> }
      `,
    })

    await build({ root, plugins: [icons({ sets: { demo: DEMO } })], static: true })

    expect(clientJs(root)).toContain('M5 12h14')
  })
})

// Hydrates the one island of `src/routes/index.tsx` over its server HTML in happy-dom, handing `use` its host and a hydrate call.
async function withHydratedIsland(files: Record<string, string>, use: (host: HTMLElement, hydrate: () => void) => void): Promise<void> {
  const root = linkedApp(files)
  const manifest = await build({ root, plugins: [icons({ sets: { demo: DEMO } })], minify: false })
  const app = await createServer({ root })
  const html = await (await app.handle(new Request('http://localhost/'))).text()
  const chunk = (url: string) => join(root, 'dist/client', url.replace('/_pru/', ''))

  GlobalRegistrator.register()
  try {
    const island = await import(chunk(Object.values(manifest.islands)[0]!)) as BuiltIsland
    const host = document.createElement('div')
    host.innerHTML = /<pru-island[^>]*>([\s\S]*?)<\/pru-island>/.exec(html)![1]!
    document.body.appendChild(host)
    use(host, () => island.hydrate(host, () => island.default()))
  }
  finally {
    await GlobalRegistrator.unregister()
  }
}

describe('<Icon> in a hydrated island', () => {
  it('keeps the caller\'s width and follows its label when the icon and the label change', async () => {
    await withHydratedIsland({
      'src/Swap.tsx': `
        import { signal } from 'prunelle'
        import { Icon } from '@prunellejs/icons'
        import arrow from '~icons/demo/arrow'
        import wide from '~icons/demo/wide'
        export function Swap() {
          const on = signal(false)
          return <button type="button" onClick={() => { on.value = true }}><Icon icon={on.value ? wide : arrow} width="3em" class={on.value ? 'is-wide' : 'is-arrow'} aria-label={on.value ? 'Wide' : undefined} /></button>
        }
      `,
      'src/routes/index.tsx': `import { Swap } from '../Swap'\nexport default function Home() { return <main><Swap /></main> }`,
    }, (host, hydrate) => {
      hydrate()
      const svg = host.querySelector('svg')!
      expect(svg.innerHTML).toContain('M5 12h14')
      expect(svg.getAttribute('class')).toBe('is-arrow')

      host.querySelector('button')!.click()

      expect([svg.getAttribute('viewBox'), svg.getAttribute('width'), svg.getAttribute('class'), svg.getAttribute('role'), svg.getAttribute('aria-hidden')]).toEqual(['0 0 32 16', '3em', 'is-wide', 'img', null])
      expect(svg.innerHTML).toContain('width="32"')
      expect(svg.innerHTML).not.toContain('M5 12h14')
    })
  })

  it('adopts the server-rendered SVG body rather than parsing it again', async () => {
    await withHydratedIsland({
      'src/Counter.tsx': `
        import { signal } from 'prunelle'
        import { Icon } from '@prunellejs/icons'
        import arrow from '~icons/demo/arrow'
        export function Counter() {
          const count = signal(0)
          return <button type="button" onClick={() => count.value++}><Icon icon={arrow} />{count.value}</button>
        }
      `,
      'src/routes/index.tsx': `import { Counter } from '../Counter'\nexport default function Home() { return <main><Counter /></main> }`,
    }, (host, hydrate) => {
      const path = host.querySelector('path')
      hydrate()

      expect(host.querySelector('path') === path).toBe(true)
    })
  })
})

describe('iconData', () => {
  // A 32×16 glyph, wider than tall, so a quarter turn shows in the viewBox.
  const wide = (alias: IconSet['icons'][string], set: Partial<IconSet> = {}): ReturnType<typeof iconData> =>
    iconData({ prefix: 'w', width: 32, height: 16, icons: { a: { body: '<path/>' } }, aliases: { x: { parent: 'a', ...alias } }, ...set }, 'x')

  it('turns a quarter rotation about the glyph and swaps the viewBox sides', () => {
    expect(wide({ rotate: 1 })).toEqual({ viewBox: '0 0 16 32', width: '0.5em', height: '1em', body: '<g transform="rotate(90 8 8)"><path/></g>' })
  })

  it('reads a negative rotation as the same turn counted forward', () => {
    expect(wide({ rotate: -1 })).toEqual({ viewBox: '0 0 16 32', width: '0.5em', height: '1em', body: '<g transform="rotate(-90 16 16)"><path/></g>' })
  })

  it('drops a full turn', () => {
    expect(wide({ rotate: 4 })).toEqual({ viewBox: '0 0 32 16', width: '2em', height: '1em', body: '<path/>' })
  })

  it('rotates the flipped glyph, as Iconify does', () => {
    expect(wide({ hFlip: true, rotate: 1 })).toEqual({ viewBox: '0 0 16 32', width: '0.5em', height: '1em', body: '<g transform="rotate(90 8 8) translate(32 0) scale(-1 1)"><path/></g>' })
  })

  it('draws both flips as a half turn', () => {
    expect(wide({ hFlip: true, vFlip: true })).toEqual({ viewBox: '0 0 32 16', width: '2em', height: '1em', body: '<g transform="rotate(180 16 8)"><path/></g>' })
  })

  it('draws a flipped glyph with an offset in a box at the origin', () => {
    expect(wide({ hFlip: true }, { left: 2, top: 3 })).toEqual({ viewBox: '0 0 32 16', width: '2em', height: '1em', body: '<g transform="translate(34 -3) scale(-1 1)"><path/></g>' })
  })

  it('takes left and top from the set when the icon has none', () => {
    expect(wide({}, { left: 2, top: 3 })?.viewBox).toBe('2 3 32 16')
  })

  it('finds no icon of zero height', () => {
    expect(wide({ height: 0 })).toBeUndefined()
  })
})

describe('icons() loading an installed set', () => {
  it('reads and parses a set once however many of its icons a build imports', async () => {
    const root = linkedApp({
      'node_modules/@iconify-json/demo/icons.json': JSON.stringify(DEMO),
      'src/routes/index.tsx': `
        import { Icon } from '@prunellejs/icons'
        import a from '~icons/demo/arrow'
        import b from '~icons/demo/wide'
        import c from '~icons/demo/demo:arrow'
        export default function Home() { return <main><Icon icon={a} /><Icon icon={b} /><Icon icon={c} /></main> }
      `,
    })
    const file = spyOn(Bun, 'file')

    try {
      await build({ root, plugins: [icons()], static: true })

      expect(file.mock.calls.filter(([path]) => String(path).endsWith('@iconify-json/demo/icons.json'))).toHaveLength(1)
    }
    finally {
      file.mockRestore()
    }
  })

  it('loads a set installed after a build failed to find it', async () => {
    const root = linkedApp({
      'src/routes/index.tsx': `
        import { Icon } from '@prunellejs/icons'
        import arrow from '~icons/demo/arrow'
        export default function Home() { return <main><Icon icon={arrow} /></main> }
      `,
    })
    const plugin = icons()

    await expect(build({ root, plugins: [plugin], static: true })).rejects.toThrow('@iconify-json/demo')
    mkdirSync(join(root, 'node_modules/@iconify-json/demo'), { recursive: true })
    writeFileSync(join(root, 'node_modules/@iconify-json/demo/icons.json'), JSON.stringify(DEMO))
    await build({ root, plugins: [plugin], static: true })

    expect(readFileSync(join(root, 'dist/index.html'), 'utf8')).toContain('M5 12h14')
  })

  it('scopes the installed-set cache by (root, prefix) so two apps sharing one plugin instance do not collide (#442)', async () => {
    const setA: IconSet = { prefix: 'demo', width: 24, height: 24, icons: { mark: { body: '<path d="M1 1h10"/>' } } }
    const setB: IconSet = { prefix: 'demo', width: 24, height: 24, icons: { mark: { body: '<path d="M9 9h10"/>' } } }
    const page = `
      import { Icon } from '@prunellejs/icons'
      import mark from '~icons/demo/mark'
      export default function Home() { return <main><Icon icon={mark} /></main> }
    `
    const rootA = linkedApp({ 'node_modules/@iconify-json/demo/icons.json': JSON.stringify(setA), 'src/routes/index.tsx': page })
    const rootB = linkedApp({ 'node_modules/@iconify-json/demo/icons.json': JSON.stringify(setB), 'src/routes/index.tsx': page })
    const rootC = linkedApp({ 'src/routes/index.tsx': page })
    const plugin = icons()

    await build({ root: rootA, plugins: [plugin], static: true })
    await build({ root: rootB, plugins: [plugin], static: true })

    expect(readFileSync(join(rootA, 'dist/index.html'), 'utf8')).toContain('M1 1h10')
    expect(readFileSync(join(rootB, 'dist/index.html'), 'utf8')).toContain('M9 9h10')
    await expect(build({ root: rootC, plugins: [plugin], static: true })).rejects.toThrow('@iconify-json/demo')
  })
})

describe('svgIcon', () => {
  it('keeps the glyph and the viewBox, wrapping the root\'s paint attributes around the glyph', () => {
    expect(svgIcon('<?xml version="1.0"?>\n<!-- <svg viewBox="0 0 1 1"> -->\n<svg xmlns="http://www.w3.org/2000/svg" class="logo" viewBox="2,1 32 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M0 0h32"/></svg>\n'))
      .toEqual({ body: '<g fill="none" stroke="currentColor" stroke-width="2"><path d="M0 0h32"/></g>', left: 2, top: 1, width: 32, height: 16 })
  })

  it('sizes an SVG with no viewBox from its width and height', () => {
    expect(svgIcon('<svg width="24px" height=\'20\'><circle r="4"/></svg>')).toEqual({ body: '<circle r="4"/>', left: 0, top: 0, width: 24, height: 20 })
  })

  it('sizes an SVG from its width and height when its viewBox is malformed', () => {
    expect(svgIcon('<svg viewBox="0 0 24" width="16" height="16"><circle r="4"/></svg>')).toEqual({ body: '<circle r="4"/>', left: 0, top: 0, width: 16, height: 16 })
  })

  it('reads lowercase viewbox and case-insensitive width/height while keeping paint attributes (#442)', () => {
    expect(svgIcon('<svg viewbox="0 0 24 24" fill="none" stroke="currentColor"><path d="M0 0h24"/></svg>'))
      .toEqual({ body: '<g fill="none" stroke="currentColor"><path d="M0 0h24"/></g>', left: 0, top: 0, width: 24, height: 24 })
    expect(svgIcon('<svg VIEWBOX="1 2 16 12"><path d="M0 0"/></svg>'))
      .toEqual({ body: '<path d="M0 0"/>', left: 1, top: 2, width: 16, height: 12 })
    expect(svgIcon('<svg Width="20" Height="10"><circle r="2"/></svg>'))
      .toEqual({ body: '<circle r="2"/>', left: 0, top: 0, width: 20, height: 10 })
  })

  it('refuses an SVG with no size', () => {
    expect(svgIcon('<svg width="100%" height="100%"><circle r="4"/></svg>')).toBe('has no viewBox, nor a width and height, to size it: add viewBox="0 0 <width> <height>" to its <svg>')
  })

  it('refuses an SVG whose viewBox has no area', () => {
    expect(svgIcon('<svg viewBox="0 0 0 16"><circle r="4"/></svg>')).toBe('has no viewBox, nor a width and height, to size it: add viewBox="0 0 <width> <height>" to its <svg>')
  })

  it('refuses a file with no <svg> element', () => {
    expect(svgIcon('<!-- <svg viewBox="0 0 1 1"></svg> -->')).toBe('holds no <svg> element')
  })

  it('escapes a root paint attribute whose single-quoted value holds a double quote (#276)', () => {
    const icon = svgIcon(`<svg viewBox="0 0 8 8" fill='x" onload="alert(1)'><path d="M0 0h8"/></svg>`)

    expect(icon).toEqual({ body: '<g fill="x&quot; onload=&quot;alert(1)"><path d="M0 0h8"/></g>', left: 0, top: 0, width: 8, height: 8 })
  })

  it('does not split <svg> on > inside a quoted attribute, nor take the text inside it for an attribute (#285, #307)', () => {
    const raw = '<svg viewBox="0 0 8 8" fill="x><img/onerror=alert(1)>"><path d="M0 0h8"/></svg>'
    const icon = svgIcon(raw)

    expect(icon).toEqual({ body: '<g fill="x&gt;&lt;img/onerror=alert(1)&gt;"><path d="M0 0h8"/></g>', left: 0, top: 0, width: 8, height: 8 })
    expect(svgHazard(raw)).toBeUndefined()
  })

  it('flags <foreignObject>, <style>, and <iframe srcdoc> with script, and no on…= text inside a quoted value (#307, #386)', () => {
    const svg = (inner: string): string => `<svg viewBox="0 0 8 8">${inner}</svg>`

    expect(svgHazard(svg('<foreignObject><div>hi</div></foreignObject>'))).toBe('a <foreignObject> element')
    expect(svgHazard(svg('<style>.a { fill: red }</style><path class="a" d="M0 0h8"/>'))).toBe('a <style> element')
    expect(svgHazard(svg('<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe>'))).toBe('a <script> element')
    expect(svgHazard(svg('<iframe srcdoc="&#60;img src=x onerror=alert(1)&#62;"></iframe>'))).toBe('an on* event attribute')
    expect(svgHazard(svg('<iframe srcdoc="&lt;b&gt;hi&lt;/b&gt;"></iframe>'))).toBeUndefined()
    expect(svgHazard(svg('<path aria-label="hover onmouseover= to see" d="M0 0h8"/>'))).toBeUndefined()
    expect(svgHazard(svg('<path data-x=\'a onclick="b"\' d="M0 0h8"/>'))).toBeUndefined()
  })

  it('scopes internal id, url(#...), href="#...", and xlink:href="#..." references deterministically (#386)', () => {
    const src = '<svg viewBox="0 0 24 24"><defs><clipPath id="clip0"><rect width="24" height="24"/></clipPath><linearGradient id="g1"><stop offset="0"/></linearGradient></defs><g clip-path="url(#clip0)"><path id="p" fill="url(#g1)" d="M0 0h24"/><use href="#p"/><use xlink:href=\'#p\'/><use href="#external"/></g></svg>'
    const a = svgIcon(src, 'local/a')
    const b = svgIcon(src, 'local/b')
    expect(typeof a).toBe('object')
    expect(typeof b).toBe('object')
    const bodyA = (a as { body: string }).body
    const bodyB = (b as { body: string }).body

    expect(bodyA).not.toContain('id="clip0"')
    expect(bodyA).not.toContain('url(#clip0)')
    expect(bodyA).toContain('href="#external"')
    const prefixA = /id="(i-[a-z0-9]+-)clip0"/.exec(bodyA)?.[1]
    const prefixB = /id="(i-[a-z0-9]+-)clip0"/.exec(bodyB)?.[1]
    expect(prefixA).toBeDefined()
    expect(prefixB).toBeDefined()
    expect(prefixA).not.toBe(prefixB)
    expect(bodyA).toContain(`clip-path="url(#${prefixA}clip0)"`)
    expect(bodyA).toContain(`fill="url(#${prefixA}g1)"`)
    expect(bodyA).toContain(`href="#${prefixA}p"`)
    expect(bodyA).toContain(`xlink:href='#${prefixA}p'`)
  })

  it('catches HTML5 delimiter, quoted >, entity, control-char, vbscript and data:text/html bypasses in svgHazard (#285)', () => {
    const svg = (inner: string): string => `<svg viewBox="0 0 8 8">${inner}</svg>`

    expect(svgHazard(svg('<path/onload="alert(1)"/>'))).toBe('an on* event attribute')
    expect(svgHazard(svg('<path d="M0 0"onload="alert(1)"/>'))).toBe('an on* event attribute')
    expect(svgHazard(svg('<path d=\'M0 0\'onload=\'alert(1)\'/>'))).toBe('an on* event attribute')
    expect(svgHazard(svg('<path data-x=">" onload="alert(1)"/>'))).toBe('an on* event attribute')
    expect(svgHazard(svg('<a href="&#106;avascript:alert(1)"><path d="M0 0"/></a>'))).toBe('a javascript: URL')
    expect(svgHazard(svg('<a href="&#x6A;avascript&colon;alert(1)"><path d="M0 0"/></a>'))).toBe('a javascript: URL')
    expect(svgHazard(svg('<a href="java\tscript:alert(1)"><path d="M0 0"/></a>'))).toBe('a javascript: URL')
    expect(svgHazard(svg('<a href="vbscript:msgbox(1)"><path d="M0 0"/></a>'))).toBe('a vbscript: URL')
    expect(svgHazard(svg('<a href="data:text/html;base64,PHNjcmlwdD4="><path d="M0 0"/></a>'))).toBe('a data:text/html URL')
    expect(svgHazard(svg('<path fill="currentColor" d="M0 0h8"/>'))).toBeUndefined()
  })

  it('rejects external http(s):// and protocol-relative // URLs in href, xlink:href, and url(...) while keeping #fragments and xmlns (#442)', () => {
    const svg = (inner: string): string => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 8 8">${inner}</svg>`

    expect(svgHazard(svg('<use href="https://evil.test/sprite.svg#icon"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<use xlink:href="http://evil.test/sprite.svg#icon"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<use href="//evil.test/sprite.svg#icon"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<image href="https://evil.test/a.png" width="8" height="8"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<image xlink:href="//evil.test/a.png" width="8" height="8"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<feImage href="http://evil.test/a.png"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<feImage xlink:href="https://evil.test/a.png"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<path fill="url(https://evil.test/g.svg#g)" d="M0 0h8"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<path stroke="url(\'http://evil.test/g.svg#g\')" d="M0 0h8"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<path clip-path=\'url("//evil.test/c.svg#c")\' d="M0 0h8"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<path style="fill: url( https://evil.test/g.svg#g )" d="M0 0h8"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<use href="&#104;ttps://evil.test/s.svg#i"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<use href="ht\ttps&colon;//evil.test/s.svg#i"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<use href="&sol;&sol;evil.test/s.svg#i"/>'))).toBe('an external URL')
    expect(svgHazard(svg('<path fill="url(&#x68;ttps://evil.test/g#a)" d="M0 0h8"/>'))).toBe('an external URL')

    expect(svgIcon(svg('<use href="https://evil.test/sprite.svg#icon"/>')))
      .toBe('holds an external URL, which is not allowed in inlined icons: remove it from the file')

    // Valid local #fragment references and XML namespace declarations stay allowed.
    expect(svgHazard(svg('<defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs><path id="p" fill="url(#g)" d="M0 0h8"/><use href="#p"/><use xlink:href="#p"/>'))).toBeUndefined()
    expect(svgHazard('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:dc="http://purl.org/dc/elements/1.1/" viewBox="0 0 8 8"><path d="M0 0h8"/></svg>')).toBeUndefined()
  })
})

describe('a folder of .svg files as a set', () => {
  const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 16"><path d="M0 0h32"/></svg>'
  const page = (...specifiers: string[]): Record<string, string> => ({
    'src/routes/index.tsx': `import { Icon } from '@prunellejs/icons'\n${specifiers.map((specifier, i) => `import icon${i} from '${specifier}'`).join('\n')}\nexport default function Home() { return <main>${specifiers.map((_, i) => `<Icon icon={icon${i}} />`).join('')}</main> }\n`,
  })
  const html = (root: string): string => /<main>.*<\/main>/s.exec(readFileSync(join(root, 'dist/index.html'), 'utf8'))![0]

  it('reads src/icons as the set local, with no option', async () => {
    const root = linkedApp({ ...page('~icons/local/logo'), 'src/icons/logo.svg': LOGO })
    await build({ root, plugins: [icons()], static: true })

    expect(html(root)).toBe('<main><svg viewBox="0 0 32 16" width="2em" height="1em" aria-hidden="true"><path d="M0 0h32"/></svg></main>')
  })

  it('reads the folder once however many of its icons a build imports', async () => {
    const root = linkedApp({ ...page('~icons/local/logo', '~icons/local/mark'), 'src/icons/logo.svg': LOGO, 'src/icons/mark.svg': LOGO })
    const file = spyOn(Bun, 'file')

    try {
      await build({ root, plugins: [icons()], static: true })

      expect(file.mock.calls.filter(([path]) => String(path).endsWith('src/icons/logo.svg'))).toHaveLength(1)
    }
    finally {
      file.mockRestore()
    }
  })

  it('adds the folders named in dirs beside local', async () => {
    const root = linkedApp({ ...page('~icons/local/logo', '~icons/brand/mark'), 'src/icons/logo.svg': LOGO, 'assets/brand/mark.svg': '<svg viewBox="0 0 8 8"><rect/></svg>' })
    await build({ root, plugins: [icons({ dirs: { brand: 'assets/brand' } })], static: true })

    expect(html(root)).toContain('<rect/>')
    expect(html(root)).toContain('M0 0h32')
  })

  it('renames local when dirs names src/icons', async () => {
    const root = linkedApp({ ...page('~icons/local/logo'), 'src/icons/logo.svg': LOGO })

    await expect(build({ root, plugins: [icons({ dirs: { app: 'src/icons' } })], static: true })).rejects.toThrow('no icon set "local" is installed')
  })

  it('leaves local to icons({ sets }) when it holds a set of that name', async () => {
    const root = linkedApp({ ...page('~icons/local/arrow'), 'src/icons/logo.svg': LOGO })
    await build({ root, plugins: [icons({ sets: { local: { ...DEMO, prefix: 'local' } } })], static: true })

    expect(html(root)).toContain('M5 12h14')
  })

  it('reads a file edited since the last build, as prunelle dev rebuilds', async () => {
    const root = linkedApp({ ...page('~icons/local/logo'), 'src/icons/logo.svg': LOGO })
    const plugin = icons()
    await build({ root, plugins: [plugin], static: true })
    writeFileSync(join(root, 'src/icons/logo.svg'), '<svg viewBox="0 0 16 16"><circle r="2"/></svg>')
    await build({ root, plugins: [plugin], static: true })

    expect(html(root)).toContain('<circle r="2"/>')
    expect(plugin.watchPaths).toBeFunction()
    expect((plugin.watchPaths as (root: string) => string[])(root)).toEqual([join(root, 'src/icons')])
  })

  it('fails the build on an unusable file, naming it and its importer', async () => {
    const root = linkedApp({ ...page('~icons/local/logo'), 'src/icons/logo.svg': '<svg><path d="M0 0h32"/></svg>' })

    await expect(build({ root, plugins: [icons()], static: true }))
      .rejects.toThrow('@prunellejs/icons: src/icons/logo.svg, imported by src/routes/index.tsx, has no viewBox, nor a width and height, to size it: add viewBox="0 0 <width> <height>" to its <svg>.')
  })

  it('fails prunelle check once on an unusable file, at the file rather than its imports', async () => {
    const root = linkedApp({
      ...page('~icons/local/logo'),
      'src/icons/logo.svg': '<svg><path d="M0 0h32"/></svg>',
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons()] }\n`,
    })

    expect((await checkProject(root, { skipTypecheck: true })).errors.filter(error => error.includes('@prunellejs/icons')))
      .toEqual(['src/icons/logo.svg:1:1: error: @prunellejs/icons: this file has no viewBox, nor a width and height, to size it: add viewBox="0 0 <width> <height>" to its <svg>.'])
  })

  it('rejects <script>, <foreignObject>, <style>, on* handlers, and javascript: URLs in prunelle check and build (#276, #386)', async () => {
    const svg = (inner: string): string => `<svg viewBox="0 0 8 8">${inner}</svg>`
    const root = linkedApp({
      ...page('~icons/local/clean'),
      'src/icons/clean.svg': svg('<path d="M0 0h8"/>'),
      'src/icons/script.svg': svg('<script>alert(1)</script>'),
      'src/icons/event.svg': svg('<path onload="alert(1)" d="M0 0h8"/>'),
      'src/icons/link.svg': svg('<a href="javascript:alert(1)"><path d="M0 0h8"/></a>'),
      'src/icons/foreign.svg': svg('<foreignObject><div>hi</div></foreignObject>'),
      'src/icons/styled.svg': svg('<style>.a{fill:red}</style><path class="a" d="M0 0h8"/>'),
      'src/icons/commented.svg': svg('<!-- <script>alert(1)</script> --><path d="M0 0h8"/>'),
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons()] }\n`,
    })

    const errors = (await checkProject(root, { skipTypecheck: true })).errors.filter(e => e.includes('@prunellejs/icons')).sort()
    expect(errors).toEqual([
      'src/icons/event.svg:1:1: error: @prunellejs/icons: this file holds an on* event attribute, which is not allowed in inlined icons: remove it from the file.',
      'src/icons/foreign.svg:1:1: error: @prunellejs/icons: this file holds a <foreignObject> element, which is not allowed in inlined icons: remove it from the file.',
      'src/icons/link.svg:1:1: error: @prunellejs/icons: this file holds a javascript: URL, which is not allowed in inlined icons: remove it from the file.',
      'src/icons/script.svg:1:1: error: @prunellejs/icons: this file holds a <script> element, which is not allowed in inlined icons: remove it from the file.',
      'src/icons/styled.svg:1:1: error: @prunellejs/icons: this file holds a <style> element, which breaks Prunelle\'s strict CSP: inline its fill/stroke attributes on the shapes instead.',
    ])

    // Importing a rejected hazardous SVG also fails prunelle build
    const badBuildRoot = linkedApp({
      ...page('~icons/local/styled'),
      'src/icons/styled.svg': svg('<style>.a{fill:red}</style><path class="a" d="M0 0h8"/>'),
    })
    await expect(build({ root: badBuildRoot, plugins: [icons()], static: true })).rejects.toThrow('breaks Prunelle\'s strict CSP')
  })

  it('scopes colliding ids across two local SVGs rendered on the same page (#386)', async () => {
    const clipSvg = '<svg viewBox="0 0 16 16"><defs><clipPath id="clip0"><rect width="16" height="16"/></clipPath></defs><g clip-path="url(#clip0)"><path d="M0 0h16"/></g></svg>'
    const root = linkedApp({
      ...page('~icons/local/first', '~icons/local/second'),
      'src/icons/first.svg': clipSvg,
      'src/icons/second.svg': clipSvg,
    })
    await build({ root, plugins: [icons()], static: true })
    const out = html(root)
    const ids = [...out.matchAll(/id="([^"]+)"/g)].map(m => m[1]!)
    const urls = [...out.matchAll(/url\(#([^)]+)\)/g)].map(m => m[1]!)
    expect(ids).toHaveLength(2)
    expect(new Set(ids).size).toBe(2)
    expect(ids).not.toContain('clip0')
    expect(urls).toEqual(ids)
  })

  it('fails prunelle check on a dirs folder that does not exist or a prefix that is no set name', async () => {
    const root = linkedApp({ 'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ dirs: { brand: 'assets/brand', Logos: 'src/icons' } })] }\n`, 'src/icons/logo.svg': LOGO })

    expect((await checkProject(root, { skipTypecheck: true })).errors.filter(error => error.includes('@prunellejs/icons'))).toEqual([
      'prunelle.config.ts:1:1: error: @prunellejs/icons: icons({ dirs }) reads the set "brand" from assets/brand, which does not exist.',
      'prunelle.config.ts:1:1: error: @prunellejs/icons: "Logos" in icons({ dirs }) is not an icon set name: name it in lowercase words joined by dashes, such as brand.',
    ])
  })
})

describe('an icon or set that does not exist', () => {
  const page = (specifier: string): Record<string, string> => ({
    'src/routes/index.tsx': `import { Icon } from '@prunellejs/icons'\nimport arrow from '${specifier}'\nexport default function Home() { return <main><Icon icon={arrow} /></main> }\n`,
  })

  it('fails the build naming the importing file and the closest icons', async () => {
    const root = linkedApp(page('~icons/demo/arow'))

    await expect(build({ root, plugins: [icons({ sets: { demo: DEMO } })], static: true }))
      .rejects.toThrow('@prunellejs/icons: no icon "arow" in set "demo", imported by src/routes/index.tsx. Did you mean ~icons/demo/arrow? Search with prunelle icons-find <words>.')
  })

  it('fails prunelle check at the import, naming the closest icons', async () => {
    const root = linkedApp({
      ...page('~icons/demo/arow'),
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
    })

    expect((await checkProject(root, { skipTypecheck: true })).errors)
      .toContain('src/routes/index.tsx:2:19: error: @prunellejs/icons: no icon "arow" in set "demo". Did you mean ~icons/demo/arrow? Search with prunelle icons-find <words>.')
  })

  it('fails prunelle check on a set that is not installed, naming the closest installed set', async () => {
    const root = linkedApp({
      ...page('~icons/dmeo/arrow'),
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
    })

    expect((await checkProject(root, { skipTypecheck: true })).errors)
      .toContain('src/routes/index.tsx:2:19: error: @prunellejs/icons: no icon set "dmeo" is installed. Did you mean ~icons/demo/arrow? Otherwise install @iconify-json/dmeo, or add it to icons({ sets }) or icons({ dirs }).')
  })

  it('suggests no other set when the closest one lacks the icon', async () => {
    const root = linkedApp({
      ...page('~icons/dmeo/nope'),
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
    })

    expect((await checkProject(root, { skipTypecheck: true })).errors)
      .toContain('src/routes/index.tsx:2:19: error: @prunellejs/icons: no icon set "dmeo" is installed. Otherwise install @iconify-json/dmeo, or add it to icons({ sets }) or icons({ dirs }).')
  })

  it('explains the specifier shape when the set part is not a set name', async () => {
    const root = linkedApp({
      ...page('~icons/Demo/arrow'),
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
    })

    expect((await checkProject(root, { skipTypecheck: true })).errors)
      .toContain('src/routes/index.tsx:2:19: error: @prunellejs/icons: "Demo" is not an icon set name: write ~icons/<set>/<name>, such as ~icons/tabler/home.')
  })

  it('passes prunelle check when every imported icon exists', async () => {
    const root = linkedApp({
      ...page('~icons/demo/arrow'),
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
    })

    expect((await checkProject(root, { skipTypecheck: true })).errors.filter(error => error.includes('@prunellejs/icons'))).toEqual([])
  })

  it('reports a missing icon at its real import, not at the same specifier in an earlier comment (#442)', async () => {
    const root = linkedApp({
      'src/routes/index.tsx': '// was: import a from \'~icons/demo/arow\'\nimport a from \'~icons/demo/arow\'\nexport default function Home() { return <main>{String(a)}</main> }\n',
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
    })
    const errors = (await checkProject(root, { skipTypecheck: true })).errors.filter(error => error.includes('@prunellejs/icons'))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toStartWith('src/routes/index.tsx:2:15: error:')
  })

  it('checks only real imports, not an import spelled in a string, a template or a comment (#3618)', async () => {
    const root = linkedApp({
      'src/snippets.ts': [
        '// copy: import x from \'~icons/demo/arow\'',
        'export const quoted = "import x from \'~icons/demo/nope\'"',
        'export function snippet(set: string, name: string): string { return `import x from \'~icons/${set}/${name}\'` }',
        'export const lazy = (): Promise<unknown> => import(\'~icons/demo/gone\')',
        '',
      ].join('\n'),
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
    })

    expect((await checkProject(root, { skipTypecheck: true })).errors.filter(error => error.includes('@prunellejs/icons')))
      .toEqual(['src/snippets.ts:4:52: error: @prunellejs/icons: no icon "gone" in set "demo". Search with prunelle icons-find <words>.'])
  })
})

describe('the licence of an installed set (#138)', () => {
  const under = (spdx: string | undefined): string | undefined =>
    licenceProblem('demo', { name: 'Demo', author: { name: 'Ada' }, license: spdx === undefined ? undefined : { title: spdx, spdx } })?.detail

  it('asks nothing of a set under a licence that needs no credit', () => {
    expect(['MIT', 'Apache-2.0', 'ISC', 'BSD-3-Clause', 'OFL-1.1', 'MPL-2.0', 'CC0-1.0', 'Unlicense'].map(under)).toEqual(Array.from({ length: 8 }, () => undefined))
  })

  it('names the credit, the copyleft or the commercial ban each licence asks, the strictest first', () => {
    expect(under('CC-BY-4.0')).toBe('the icon set "demo" (Demo) is under CC-BY-4.0, which asks for credit to Ada wherever its icons show')
    expect(under('CC-BY-SA-4.0')).toBe('the icon set "demo" (Demo) is under CC-BY-SA-4.0, which asks that a work including its icons be shared under the same licence, crediting Ada')
    expect(under('GPL-3.0-or-later')).toBe('the icon set "demo" (Demo) is under GPL-3.0-or-later, which asks that a work including its icons be shared under the same licence')
    expect(under('LGPL-2.1-only')).toContain('shared under the same licence')
    expect(under('AGPL-3.0')).toContain('shared under the same licence')
    expect(under('CC-BY-NC-SA-4.0')).toBe('the icon set "demo" (Demo) is under CC-BY-NC-SA-4.0, which forbids commercial use')
    expect(under('CC-BY-NC-4.0')).toBe('the icon set "demo" (Demo) is under CC-BY-NC-4.0, which forbids commercial use')
    expect(under(undefined)).toBe('the icon set "demo" (Demo) names no licence, so nothing grants the app the use of its icons')
    expect(licenceProblem('demo', undefined)?.detail).toBe('the icon set "demo" names no licence, so nothing grants the app the use of its icons')
  })

  it('warns in prunelle check once per installed set, at its first import, for both ways of installing one', async () => {
    const set = (prefix: string): string => JSON.stringify({ ...DEMO, prefix })
    const root = linkedApp({
      'node_modules/@iconify-json/byset/icons.json': set('byset'),
      'node_modules/@iconify-json/byset/info.json': JSON.stringify({ name: 'By Set', author: { name: 'Ada', url: 'https://ada.test' }, license: { title: 'CC BY 4.0', spdx: 'CC-BY-4.0', url: 'https://creativecommons.org/licenses/by/4.0/' } }),
      'node_modules/@iconify-json/mitset/icons.json': set('mitset'),
      'node_modules/@iconify-json/mitset/info.json': JSON.stringify({ name: 'MIT Set', license: { title: 'MIT', spdx: 'MIT' } }),
      'node_modules/@iconify/json/json/gplset.json': JSON.stringify({ ...DEMO, prefix: 'gplset', info: { name: 'GPL Set', license: { title: 'GPL 3.0', spdx: 'GPL-3.0' } } }),
      'src/routes/index.tsx': `import { Icon } from '@prunellejs/icons'\nimport a from '~icons/byset/arrow'\nimport b from '~icons/mitset/arrow'\nimport c from '~icons/gplset/arrow'\nimport d from '~icons/own/arrow'\nexport default function Home() { return <main><Icon icon={a} /><Icon icon={b} /><Icon icon={c} /><Icon icon={d} /></main> }\n`,
      'src/routes/about.tsx': `import { Icon } from '@prunellejs/icons'\nimport a from '~icons/byset/wide'\nimport logo from '~icons/local/logo'\nexport default function About() { return <><Icon icon={a} /><Icon icon={logo} /></> }\n`,
      'src/icons/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16H0z"/></svg>',
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { own: ${set('own')} } })] }\n`,
    })

    expect((await checkProject(root, { skipTypecheck: true })).warnings.filter(w => w.includes('[icons/licence]'))).toEqual([
      'src/routes/about.tsx:2:15: warning: [icons/licence] the icon set "byset" (By Set) is under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/), which asks for credit to Ada (https://ada.test) wherever its icons show: credit it (for instance on the legal notice page) and list "byset" in icons({ credited: [...] }), or use a set under MIT or Apache-2.0.',
      'src/routes/index.tsx:4:15: warning: [icons/licence] the icon set "gplset" (GPL Set) is under GPL 3.0, which asks that a work including its icons be shared under the same licence: check the app may be, or use a set under MIT or Apache-2.0.',
    ])
  })

  it('warns on unrecognized or non-permissive SPDX identifiers against the permissive allowlist (#214)', () => {
    expect(under('Custom')).toContain('not a known permissive licence')
    expect(under('Proprietary')).toContain('not a known permissive licence')
    expect(under('EPL-2.0')).toContain('not a known permissive licence')
    expect(under('GPL')).toContain('shared under the same licence')
    expect(under('CC BY 4.0')).toContain('asks for credit to Ada')
  })

  it('silences [icons/licence] for sets listed in icons({ credited }) so prunelle check --strict can pass (#214)', async () => {
    const set = (prefix: string): string => JSON.stringify({ ...DEMO, prefix })
    const root = linkedApp({
      'node_modules/@iconify-json/byset/icons.json': set('byset'),
      'node_modules/@iconify-json/byset/info.json': JSON.stringify({ name: 'By Set', author: { name: 'Ada' }, license: { title: 'CC BY 4.0', spdx: 'CC-BY-4.0' } }),
      'node_modules/@iconify-json/customset/icons.json': set('customset'),
      'node_modules/@iconify-json/customset/info.json': JSON.stringify({ name: 'Custom Set', license: { title: 'Custom', spdx: 'Custom' } }),
      'src/routes/index.tsx': `import { Icon } from '@prunellejs/icons'\nimport a from '~icons/byset/arrow'\nimport b from '~icons/customset/arrow'\nexport default function Home() { return <main><Icon icon={a} /><Icon icon={b} /></main> }\n`,
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { lang: 'en', compliance: { legalNotice: false }, plugins: [icons({ credited: ['byset'] })] }\n`,
    })

    const res = await checkProject(root, { skipTypecheck: true })
    expect(res.ok).toBe(true)
    const licenceWarnings = res.warnings.filter(w => w.includes('[icons/licence]'))
    expect(licenceWarnings).toHaveLength(1)
    expect(licenceWarnings[0]).toContain('"customset"')

    writeFileSync(join(root, 'prunelle.config.ts'), `import { icons } from '@prunellejs/icons/plugin'\nexport default { lang: 'en', compliance: { legalNotice: false, ignore: ['rgaa/page-title'] }, plugins: [icons({ credited: ['byset', 'customset'] })] }\n`)
    const strictRes = await checkProject(root, { skipTypecheck: true })
    expect(strictRes.ok).toBe(true)
    expect(strictRes.warnings).toEqual([])
  })
})

describe('the type of an ~icons import', () => {
  it('comes with registering icons(), so an app declares no module', async () => {
    const root = linkedApp({
      'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, jsx: 'react-jsx', jsxImportSource: 'prunelle' }, include: ['src', 'prunelle.config.ts'] }),
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
      'src/size.ts': `import arrow from '~icons/demo/arrow'\nexport const width: string = arrow.width\n`,
    })

    expect((await checkProject(root)).errors.filter(error => error.includes('src/size.ts'))).toEqual([])
  })
})

describe('@prunellejs/icons in a compiled binary (#538)', () => {
  it('boots outside node_modules and serves a route when icons() is registered', async () => {
    const root = linkedApp({
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
      'src/routes/index.tsx': `import { Icon } from '@prunellejs/icons'\nimport arrow from '~icons/demo/arrow'\nexport default function Home() { return <main><Icon icon={arrow} /></main> }\n`,
    })
    symlinkSync(join(import.meta.dir, '../../../node_modules/oxc-parser'), join(root, 'node_modules/oxc-parser'))
    const runDir = mkdtempSync(join(tmpdir(), 'prunelle-538-run-'))
    roots.push(runDir)
    const binPath = join(runDir, 'server-bin')

    await build({ root, compile: binPath })

    const entry = readFileSync(join(root, 'dist/server/_entry.js'), 'utf8')
    expect(entry).not.toMatch(/^\s*import\b.*['"]oxc-parser['"]/m)

    const proc = Bun.spawn([binPath], {
      cwd: runDir,
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const reader = proc.stdout.getReader()
      const decoder = new TextDecoder()
      let out = ''
      let url = ''
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const { value, done } = await reader.read()
        if (done)
          break
        out += decoder.decode(value)
        const match = /http:\/\/\S+/.exec(out)
        if (match) {
          url = match[0]
          break
        }
      }
      reader.releaseLock()
      if (url === '') {
        const stderr = await new Response(proc.stderr).text()
        throw new Error(`compiled server did not start:\n${stderr}`)
      }

      const res = await fetch(`${url}/`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('M5 12h14')
    }
    finally {
      proc.kill()
      await proc.exited
    }
  })
})

describe('@prunellejs/icons in a compiled binary (#538)', () => {
  it('boots outside node_modules and serves a route when icons() is registered', async () => {
    const root = linkedApp({
      'prunelle.config.ts': `import { icons } from '@prunellejs/icons/plugin'\nexport default { plugins: [icons({ sets: { demo: ${JSON.stringify(DEMO)} } })] }\n`,
      'src/routes/index.tsx': `import { Icon } from '@prunellejs/icons'\nimport arrow from '~icons/demo/arrow'\nexport default function Home() { return <main><Icon icon={arrow} /></main> }\n`,
    })
    symlinkSync(join(import.meta.dir, '../../../node_modules/oxc-parser'), join(root, 'node_modules/oxc-parser'))
    const runDir = mkdtempSync(join(tmpdir(), 'prunelle-538-run-'))
    roots.push(runDir)
    const binPath = join(runDir, 'server-bin')

    await build({ root, compile: binPath })

    const entry = readFileSync(join(root, 'dist/server/_entry.js'), 'utf8')
    expect(entry).not.toMatch(/^\s*import\b.*['"]oxc-parser['"]/m)

    const proc = Bun.spawn([binPath], {
      cwd: runDir,
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const reader = proc.stdout.getReader()
      const decoder = new TextDecoder()
      let out = ''
      let url = ''
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const { value, done } = await reader.read()
        if (done)
          break
        out += decoder.decode(value)
        const match = /http:\/\/\S+/.exec(out)
        if (match) {
          url = match[0]
          break
        }
      }
      reader.releaseLock()
      if (url === '') {
        const stderr = await new Response(proc.stderr).text()
        throw new Error(`compiled server did not start:\n${stderr}`)
      }

      const res = await fetch(`${url}/`)
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('M5 12h14')
    }
    finally {
      proc.kill()
      await proc.exited
    }
  })
})
