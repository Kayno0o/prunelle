import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, describe, expect, it } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import rootPkg from '../../../package.json' with { type: 'json' }
import pkg from '../package.json' with { type: 'json' }
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { scaffoldProject } from '../src/cli/new'
import { compileDom, compileSsr } from '../src/compiler/index'
import { hydrate, mount, setMismatchHook } from '../src/dom/index'
import { signal } from '../src/index'
import { testApp } from '../src/test/index'
import type { BuiltIsland } from './built-island'
import { evalDom, evalSsr } from './helpers/eval-compiler'
import { linkWorkspacePackages } from './link-workspace'

const PRUNELLE_PKG_DIR = join(import.meta.dir, '..')
const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('Milestone 4: Compiler hardening (spreads, SVG, destructured .map, pru-slot)', () => {
  it('compiles JSX spread attributes on intrinsic elements for SSR and DOM and folds static literal attrs', () => {
    const spreadSrc = `
      import { signal } from 'prunelle'
      export function Btn({ label, ...rest }: { label: string, [k: string]: unknown }) {
        return <button type="button" {...rest}>{label}</button>
      }
    `
    const ssr = compileSsr('Btn.tsx', spreadSrc)
    expect(ssr.code).toContain('__ssrSpread({ type: "button", ...(rest) }, "button")')

    const dom = compileDom('Btn.tsx', spreadSrc)
    expect(dom.code).toContain('__omit(__p, ["label"])')
    expect(dom.code).toContain('__spread(')
    expect(dom.code).not.toContain('__setAttr')

    // Static literals without a spread fold straight into template HTML — zero setAttr effects!
    const staticSrc = `
      export function StaticBtn({ label }: { label: string }) {
        return <button type="button" tabIndex={-1} rows={4} disabled={false} hidden={true}>{label}</button>
      }
    `
    const staticDom = compileDom('StaticBtn.tsx', staticSrc)
    expect(staticDom.code).toContain('tabIndex=\\"-1\\"')
    expect(staticDom.code).toContain('rows=\\"4\\"')
    expect(staticDom.code).toContain(' hidden')
    expect(staticDom.code).not.toContain('disabled')
    expect(staticDom.code).not.toContain('__setAttr')
  })

  it('compiles SVG child root templates with isSvg=true and handles destructured .map()', () => {
    const src = `
      import { signal } from 'prunelle'
      export function Chart() {
        const pts = signal([{ id: 1, cx: 10 }, { id: 2, cx: 20 }])
        return (
          <svg viewBox="0 0 100 100">
            {pts.value.map(({ id, cx }) => (
              <circle key={id} cx={cx} cy="50" r="5" class={cx > 15 ? 'big' : 'small'} />
            ))}
          </svg>
        )
      }
    `
    const dom = compileDom('Chart.tsx', src)
    expect(dom.code).toContain('__template("<circle cy=\\"50\\" r=\\"5\\"></circle>", true)')
    expect(dom.code).toContain('.value.cx')
  })

  it('executes spread attributes, SVG rendering, and <pru-slot> hydration in DOM', async () => {
    const dir = makeTemp('prunelle-m4-dom-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })

    writeFileSync(join(dir, 'src/components/Drawer.tsx'), `
      import { signal } from 'prunelle'
      import type { PrunelleChild } from 'prunelle'

      export function Drawer({ title, children, ...rest }: { title: string, children?: PrunelleChild, [k: string]: unknown }) {
        const open = signal(true)
        const clicks = signal(0)
        const pts = signal([{ id: 1, x: 10 }, { id: 2, x: 30 }])
        return (
          <section {...rest} data-clicks={clicks.value}>
            <button id="toggle" type="button" onClick={() => { open.value = !open.value; clicks.value++ }}>{title}</button>
            {open.value && <div class="slot-wrap">{children}</div>}
            <svg width="40" height="20">
              {pts.value.map(({ id, x }) => (
                <circle key={id} cx={x} cy="10" r="4" class={clicks.value > 0 ? 'lit' : 'dim'} />
              ))}
            </svg>
          </section>
        )
      }
    `)

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Drawer } from '../components/Drawer'
      export default async function Page() {
        return (
          <Drawer title="Details" id="drawer-root" data-kind="panel" className="box">
            <p class="server-only">Rendered on server</p>
          </Drawer>
        )
      }
    `)

    const app = await testApp({ root: dir, outDir: 'dist' })
    const res = await app.get('/')
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('id="drawer-root"')
    expect(html).toContain('data-kind="panel"')
    expect(html).toContain('class="box"')
    expect(html).toContain('<pru-slot><p class="server-only">Rendered on server</p></pru-slot>')
    expect(html).toContain('pru-island,pru-slot{display:contents}')

    // Hydrate in Happy-DOM and verify spread, SVG class update, and <pru-slot> toggle
    GlobalRegistrator.register()
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'dist/manifest.json'), 'utf8'))

      const drawerChunk = Object.values(manifest.islands)[0] as string
      const drawerAbs = join(dir, 'dist/client', drawerChunk.replace(/^\/_pru\//, ''))

      const bodyMatch = /<body>([\s\S]*)<\/body>/.exec(html)
      document.body.innerHTML = bodyMatch![1]!

      const islandEl = document.querySelector('pru-island')!
      islandEl.removeAttribute('c')
      const props = JSON.parse(islandEl.getAttribute('p') ?? '{}')
      const slot = islandEl.querySelector('pru-slot')
      expect(slot).not.toBeNull()
      props.children = slot

      const drawerMod = await import(drawerAbs) as BuiltIsland<[Record<string, unknown>]>
      const dispose = drawerMod.hydrate(islandEl, () => drawerMod.default(props))

      const sec = islandEl.querySelector('section')!
      expect(sec.getAttribute('data-kind')).toBe('panel')
      expect(sec.getAttribute('class')).toBe('box')
      expect(islandEl.querySelector('.server-only')?.textContent).toBe('Rendered on server')

      // Click toggle -> closes slot AND updates SVG circle class to 'lit'
      const btn = islandEl.querySelector('#toggle') as HTMLButtonElement
      btn.click()
      expect(islandEl.querySelector('.server-only')).toBeNull()
      expect(islandEl.querySelector('circle')?.getAttribute('class')).toBe('lit')

      // Click again -> re-opens and re-inserts preserved server-rendered <pru-slot>!
      btn.click()
      expect(islandEl.querySelector('.server-only')?.textContent).toBe('Rendered on server')

      dispose()
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })

  it('renders the children a spread carries on an element with none of its own, on the server, hydrated and client-built (#506)', async () => {
    const src = `
      export function Button(props) { return <button type="button" {...props} /> }
      export function Icon() { return <svg aria-hidden="true" /> }
      export function Page(props) { return <main><Button>{props.label}</Button><Button><Icon /> <b>Save</b></Button><p {...props.rest}>own</p><i {...props.a} {...props.b} /><div {...{ children: 'x' }} /><input {...props.a} /><textarea {...props.a} /><select {...props.a} /><style {...props.a} /><pre {...props.pre} /><section {...props.a} innerHTML="<b>h</b>" /></main> }
    `
    const label = signal('<b>one</b>')
    const props = { get label() { return label.value }, rest: { children: 'spread' }, a: { children: 'A' }, b: { title: 't', children: 'B' }, pre: { children: '\nx' } }
    const html = evalSsr(src, 'Page', { compile: { isIsland: true } })(props).__html
    const shown = '<main><!--k[--><button type="button">&lt;b&gt;one&lt;/b&gt;</button><!--k]--><!--k[--><button type="button"><!--k[--><svg aria-hidden="true"></svg><!--k]--> <b>Save</b></button><!--k]--><p>own</p><i title="t">B</i><div>x</div><input><textarea></textarea><select></select><style></style><pre>\n\nx</pre><section><b>h</b></section></main>'
    expect(html).toBe(shown)

    GlobalRegistrator.register()
    try {
      const Page = evalDom(src, 'Page')
      const host = document.createElement('div')
      host.innerHTML = html
      const button = host.querySelector('button')
      const bold = host.querySelector('b')
      const mismatches: string[] = []
      const previousHook = setMismatchHook((_parent, stale) => mismatches.push(stale.nodeName))
      const dispose = hydrate(host, () => Page(props))
      setMismatchHook(previousHook)
      // happy-dom writes a <pre> back without the newline the server doubles, which the parser drops.
      expect(host.innerHTML).toBe(shown.replace('\n\nx', '\nx'))
      expect(mismatches).toEqual([])
      expect(host.querySelector('button')).toBe(button)
      expect(host.querySelector('b')).toBe(bold)
      label.value = 'two'
      expect(button?.textContent).toBe('two')
      dispose()

      const fresh = document.createElement('div')
      const unmount = mount(fresh, () => Page(props))
      // A component built in the browser is bracketed by empty comments rather than the server's range marks.
      expect(fresh.innerHTML).toBe(shown.replace('&lt;b&gt;one&lt;/b&gt;', 'two').replace('\n\nx', '\nx').replace('<!--k[--><svg aria-hidden="true"></svg><!--k]-->', '<!----><svg aria-hidden="true"></svg><!---->'))
      unmount()
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})

describe('Milestone 4: CSS Modules, public/ static files, and plugins in --compile', () => {
  it('bundles static CSS + CSS Modules (0 KB JS) and serves public/ files with ETag/304', async () => {
    const dir = makeTemp('prunelle-m4-css-pub-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/styles'), { recursive: true })
    mkdirSync(join(dir, 'public/images'), { recursive: true })

    writeFileSync(join(dir, 'public/robots.txt'), 'User-agent: *\nDisallow:\n')
    writeFileSync(join(dir, 'public/images/dot.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')

    writeFileSync(join(dir, 'src/styles/base.css'), 'body { margin: 0; }\n')
    writeFileSync(join(dir, 'src/styles/card.module.css'), '.card { border: 1px solid #ccc; }\n')

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import '../styles/base.css'
      import styles from '../styles/card.module.css'
      export default async function Home() {
        return <div class={styles.card}>Styled statically</div>
      }
    `)

    const manifest = await build({ root: dir, static: true })
    // Zero JS runtime shipped when there are no islands, and both CSS files consolidate into 1 hashed sheet (#29)!
    expect(manifest.runtimeScript).toBeUndefined()
    expect(manifest.styles.length).toBe(1)
    expect(manifest.publicFiles).toEqual(['images/dot.svg', 'robots.txt'])
    // --static copied public files directly into dist/ with no server/ folder
    expect(existsSync(join(dir, 'dist/server'))).toBe(false)
    expect(existsSync(join(dir, 'dist/robots.txt'))).toBe(true)
    expect(existsSync(join(dir, 'dist/images/dot.svg'))).toBe(true)

    const app = await testApp({ root: dir, prebuilt: true })
    const pageRes = await app.get('/')
    const html = await pageRes.text()
    // The speculation rules are data, not JS.
    expect(html.replace(/<script type="speculationrules">[\s\S]*?<\/script>/, '')).not.toContain('<script')
    expect(html).toContain('<link rel="stylesheet" href="/_pru/')

    // Extract scoped class name from HTML and verify matching rule exists in bundled CSS!
    const clsMatch = /class="([^"]+)"/.exec(html)
    expect(clsMatch).not.toBeNull()
    const scopedClass = clsMatch![1]!
    expect(scopedClass).toStartWith('card_')

    let allCss = ''
    for (const styleUrl of manifest.styles) {
      const cssRes = await app.get(styleUrl)
      expect(cssRes.status).toBe(200)
      allCss += await cssRes.text()
    }
    expect(allCss).toContain(`.${scopedClass}`)
    expect(allCss).toContain('margin:0')

    // public/ serving + ETag + 304
    const robots = await app.get('/robots.txt')
    expect(robots.status).toBe(200)
    expect(robots.headers.get('content-type')).toContain('text/plain')
    const etag = robots.headers.get('etag')
    expect(etag).toBeTruthy()
    expect(await robots.text()).toContain('User-agent: *')

    const notMod = await app.fetch(new Request('http://localhost/robots.txt', {
      headers: { 'if-none-match': etag! },
    }))
    expect(notMod.status).toBe(304)

    const svg = await app.get('/images/dot.svg')
    expect(svg.status).toBe(200)
    expect(svg.headers.get('content-type')).toBe('image/svg+xml')
  })

  it('embeds prunelle.config.ts plugins and public/ assets inside --compile standalone binary', async () => {
    const dir = makeTemp('prunelle-m4-compile-')
    linkWorkspacePackages(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'public'), { recursive: true })

    writeFileSync(join(dir, 'public/hello.txt'), 'compiled-public-ok')
    const i18nPath = join(import.meta.dir, '../../plugin-i18n/src/index.ts')
    writeFileSync(join(dir, 'prunelle.config.ts'), `
      import { defineConfig } from 'prunelle/config'
      import { i18n } from ${JSON.stringify(i18nPath)}
      export default defineConfig({
        plugins: [
          i18n({
            locales: ['en', 'fr'],
            defaultLocale: 'en',
            messages: { en: { hi: 'Hello binary' }, fr: { hi: 'Bonjour binaire' } },
          }),
        ],
      })
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      export default async function Home({ locals }: { locals: { t?: (k: string) => string } }) {
        return <h1>{locals.t ? locals.t('hi') : 'none'}</h1>
      }
    `)

    const binPath = join(dir, 'dist/app-bin')
    await build({ root: dir, compile: binPath })
    expect(existsSync(binPath)).toBe(true)

    const proc = Bun.spawn([binPath], {
      env: { ...process.env, PORT: '0' },
      stdout: 'pipe',
      stderr: 'pipe',
    })

    try {
      // Wait for binary to print "listening on" on stdout (deterministic, zero polling sleep!)
      const reader = proc.stdout.getReader()
      const decoder = new TextDecoder()
      let stdoutBuf = ''
      while (!stdoutBuf.includes('listening on')) {
        const { done, value } = await reader.read()
        if (done)
          throw new Error(`compiled binary exited early: ${stdoutBuf} ${await new Response(proc.stderr).text()}`)
        stdoutBuf += decoder.decode(value)
      }
      reader.releaseLock()
      const port = Number(/listening on http:\/\/[^:]+:(\d+)/.exec(stdoutBuf)![1])

      const helloRes = await fetch(`http://127.0.0.1:${port}/hello.txt`)
      expect(helloRes.status).toBe(200)
      expect(await helloRes.text()).toBe('compiled-public-ok')

      const enHtml = await (await fetch(`http://127.0.0.1:${port}/`)).text()
      expect(enHtml).toContain('<html lang="en">')
      expect(enHtml).toContain('<h1>Hello binary</h1>')

      const frHtml = await (await fetch(`http://127.0.0.1:${port}/fr`)).text()
      expect(frHtml).toContain('<html lang="fr">')
      expect(frHtml).toContain('<h1>Bonjour binaire</h1>')

      const localesRes = await (await fetch(`http://127.0.0.1:${port}/_i18n/locales`)).json() as { locales: string[] }
      expect(localesRes.locales).toEqual(['en', 'fr'])
    }
    finally {
      proc.kill()
      await proc.exited
    }
  }, 60_000)
})

describe('#252 prunelle new on a fresh repo, --force, pinned types and the packed files', () => {
  it('scaffolds into a folder holding only .git, and refuses one with anything else', () => {
    const fresh = makeTemp('prunelle-252-')
    mkdirSync(join(fresh, '.git'))
    expect(scaffoldProject(fresh).files).toContain('package.json')

    const used = makeTemp('prunelle-252-')
    mkdirSync(join(used, '.git'))
    writeFileSync(join(used, 'README.md'), '')
    expect(() => scaffoldProject(used)).toThrow('is not empty')
  })

  it('lists the files --force replaced, and prints them from the command', async () => {
    const dir = makeTemp('prunelle-252-')
    writeFileSync(join(dir, 'package.json'), '{}')
    expect(scaffoldProject(dir, { force: true }).overwritten).toEqual(['package.json'])
    expect(scaffoldProject(makeTemp('prunelle-252-'), { force: true }).overwritten).toEqual([])
    expect(scaffoldProject(dir, { force: true }).overwritten).toContain('src/routes/accessibilite.tsx')

    const again = makeTemp('prunelle-252-')
    writeFileSync(join(again, 'package.json'), '{}')
    const proc = Bun.spawn(['bun', join(PRUNELLE_PKG_DIR, 'src/cli/index.ts'), 'new', again, '--force'], { stdout: 'pipe', stderr: 'pipe' })
    const out = await new Response(proc.stdout).text()
    await proc.exited
    expect(out).toContain('prunelle new: overwrote package.json')
  })

  it('pins @types/bun in every template to the version the repo root uses', () => {
    for (const template of ['minimal', 'fullstack', 'blog', 'app', 'plugin']) {
      const templatePkg = JSON.parse(readFileSync(join(PRUNELLE_PKG_DIR, 'templates', template, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }
      expect(templatePkg.devDependencies['@types/bun']).toBe(rootPkg.devDependencies['@types/bun'])
    }
  })

  it('leaves node_modules, dist and the cache of a template out of the packed files', async () => {
    const pkgDir = makeTemp('prunelle-pack-')
    cpSync(join(PRUNELLE_PKG_DIR, 'package.json'), join(pkgDir, 'package.json'))
    const templateDir = join(pkgDir, 'templates/minimal')
    cpSync(join(PRUNELLE_PKG_DIR, 'templates/minimal'), templateDir, { recursive: true })
    const leftovers = ['node_modules/.cache/x.ts', 'dist/y.js', '.prunelle-cache/z.json']
    for (const file of leftovers) {
      mkdirSync(join(templateDir, file, '..'), { recursive: true })
      writeFileSync(join(templateDir, file), '')
    }
    const proc = Bun.spawn(['bun', 'pm', 'pack', '--dry-run'], { cwd: pkgDir, stdout: 'pipe', stderr: 'pipe' })
    const out = await new Response(proc.stdout).text()
    await proc.exited
    expect(out).toContain('templates/minimal/package.json')
    expect(out).not.toMatch(/templates\/\S*(node_modules|\/dist\/|prunelle-cache)/)
  })

  it('typechecks an app importing prunelle/test without playwright-core installed (#445)', () => {
    const dir = makeTemp('prunelle-445-')
    const installed = join(dir, 'node_modules/prunelle')
    mkdirSync(join(dir, 'node_modules/@types'), { recursive: true })
    cpSync(join(PRUNELLE_PKG_DIR, 'src'), join(installed, 'src'), { recursive: true })
    cpSync(join(PRUNELLE_PKG_DIR, 'package.json'), join(installed, 'package.json'))
    for (const dep of ['oxc-parser', '@kaynooo'])
      symlinkSync(realpathSync(join(PRUNELLE_PKG_DIR, 'node_modules', dep)), join(dir, 'node_modules', dep), 'dir')
    symlinkSync(realpathSync(join(PRUNELLE_PKG_DIR, '../../node_modules/@types/bun')), join(dir, 'node_modules/@types/bun'), 'dir')
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: 'preserve', moduleResolution: 'bundler', target: 'esnext', skipLibCheck: true, types: ['bun'] }, files: ['app.test.ts'] }))
    writeFileSync(join(dir, 'app.test.ts'), `import { testApp } from 'prunelle/test'\nexport const app = testApp\n`)

    const tsc = Bun.spawnSync([join(PRUNELLE_PKG_DIR, '../../node_modules/.bin/tsc'), '-p', 'tsconfig.json'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
    expect(tsc.stdout.toString()).toBe('')
    expect(tsc.exitCode).toBe(0)
  }, 60_000)
})

describe('Milestone 4: prunelle new scaffolder & prunelle check validator', () => {
  it('leaves out the build and test folders a template\'s own runs left in it (#3658)', () => {
    const templatesDir = makeTemp('prunelle-3658-templates-')
    cpSync(join(PRUNELLE_PKG_DIR, 'templates/_shared'), join(templatesDir, '_shared'), { recursive: true })
    const templateDir = join(templatesDir, 'minimal')
    cpSync(join(PRUNELLE_PKG_DIR, 'templates/minimal'), templateDir, { recursive: true })
    const leftovers = ['dist/server/_entry.js', '.prunelle-cache/test-1-1-a/manifest.json', 'src/.prunelle-dev/b1/x.js']
    for (const file of leftovers) {
      mkdirSync(join(templateDir, file, '..'), { recursive: true })
      writeFileSync(join(templateDir, file), '')
    }
    const { files } = scaffoldProject(join(makeTemp('prunelle-3658-'), 'my-app'), { template: 'minimal', templatesDir })

    expect(files.filter(file => file.includes('dist/') || file.includes('.prunelle-'))).toEqual([])
    expect(files).toContain('src/routes/index.tsx')
  })

  it('scaffolds a .gitignore keeping dependencies, the build and prunelle\'s cache out of git (#3685)', () => {
    const dir = join(makeTemp('prunelle-3685-'), 'my-app')
    const { files } = scaffoldProject(dir, { template: 'minimal' })

    expect(files).toContain('.gitignore')
    expect(files).not.toContain('gitignore')
    // Secrets, the SQLite data folders (dev, and the container's) and the dev error log hold personal data or credentials, so a first `git add .` must skip them.
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('node_modules/\ndist/\n.*.stage-*/\n.*.prev-*/\n.prunelle-cache/\n.prunelle-dev/\n.env\n.env.*\n!.env.example\ndata/\ndata-prod/\nsrc/prunelle-*.d.ts\n')
    expect(files).toContain('.mcp.json')
    expect(files).not.toContain('mcp.json')
    expect(JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8'))).toEqual({
      mcpServers: {
        prunelle: {
          command: 'bunx',
          args: ['prunelle', 'mcp'],
        },
      },
    })
    const tsconfig = JSON.parse(readFileSync(join(dir, 'tsconfig.json'), 'utf8')) as { compilerOptions?: { plugins?: { name: string }[] } }
    expect(tsconfig.compilerOptions?.plugins).toEqual([{ name: 'prunelle/ts-plugin' }])
  })

  // Their types are checked by the repo's tsconfig, which includes packages/prunelle/templates.
  for (const template of ['minimal', 'fullstack', 'blog', 'app'] as const) {
    it(`scaffolds the ${template} template on prunelle's version and the repo's TypeScript, passing prunelle check and prunelle build (#3586)`, async () => {
      const dir = join(makeTemp('prunelle-3586-'), 'my-app')
      const { files } = scaffoldProject(dir, { template })
      linkWorkspacePackages(dir)

      // The accessibility statement, the legal notice, and the app template's privacy notice, ship with placeholders only their publisher can fill in, the app template's auth secret, mail server and site address are the publisher's to set, and so is the blog's share image, so a fresh app warns about them and nothing else.
      const checked = await checkProject(dir, { skipTypecheck: true })
      expect(checked).toMatchObject({ ok: true, errors: [] })
      expect(checked.warnings).toHaveLength(template === 'app' ? 7 : template === 'blog' ? 3 : 2)

      expect(checked.warnings[0]).toStartWith('src/routes/accessibilite.tsx:20:')
      expect(checked.warnings[0]).toContain('[rgaa/accessibility-statement]')
      expect(checked.warnings[1]).toStartWith('src/routes/legal.tsx:13:')
      expect(checked.warnings[1]).toContain('[lcen/legal-notice]')
      if (template === 'app') {
        expect(checked.warnings[2]).toStartWith('src/routes/privacy.tsx:13:')
        expect(checked.warnings[2]).toContain('[rgpd/privacy-notice]')
        expect(checked.warnings.slice(3)).toEqual([
          'prunelle.config.ts:1:1: warning: @prunellejs/auth: no `secret`, so TOTP seeds are encrypted, and the two-factor, passkey and OAuth cookies signed, with a key made at each start, and after a restart no one with two-factor sign-in can sign in: set `AUTH_SECRET` to 32 random bytes or more (`openssl rand -base64 32`), or pass `secret` to `createAuth()`. (a production start refuses until it is set)',
          'prunelle.config.ts:1:1: warning: @prunellejs/auth: `inactivity` mails each owner a link to sign in, which needs the site\'s address: set `site` in prunelle.config.ts. (a production start refuses until it is set)',
          'prunelle.config.ts:1:1: warning: @prunellejs/mail: no transport, so every send() throws: set `MAIL_URL` or `RESEND_API_KEY`, or pass `transport` to `createMailer()` (`optional: true` drops mail instead). (a production start refuses until it is set)',
          'prunelle.config.ts:1:1: warning: @prunellejs/mail: no sender, so mail goes out from noreply@<your site host> (noreply@localhost with no `site`): set `MAIL_FROM`, or pass `from` to `createMailer()`. (a production start refuses until it is set)',
        ])
      }
      if (template === 'blog')
        expect(checked.warnings[2]).toContain('[seo/missing-image-file] seo({ image }) is "/og.png", but public/og.png does not exist')
      expect((await build({ root: dir, minify: false, precompress: false })).routes.map(r => r.path)).toContain('/')
      // #495: the statement is French whatever the template's lang, and says so on the whole page.
      expect(readFileSync(join(dir, 'dist/prerendered/accessibilite/index.html'), 'utf8')).toStartWith('<!DOCTYPE html><html lang="fr">')
      const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string, scripts: Record<string, string>, dependencies: Record<string, string>, devDependencies: Record<string, string> }
      expect(json.name).toBe('my-app')
      expect(json.scripts.test).toBe('bun test')
      expect(Object.values(json.dependencies)).toEqual(Object.keys(json.dependencies).map(() => `^${pkg.version}`))
      expect(json.devDependencies.typescript).toBe(rootPkg.devDependencies.typescript)
      expect(files).toContain('tsconfig.json')
      expect(files.filter(file => readFileSync(join(dir, file), 'utf8').includes('__'))).toEqual([])
      // #342: an image of the app on the Bun that scaffolded it, and the app template's compose file.
      expect(files).toEqual(expect.arrayContaining(['Dockerfile', '.dockerignore']))
      expect(readFileSync(join(dir, 'Dockerfile'), 'utf8')).toContain(`FROM oven/bun:${Bun.version} AS build`)
      expect(files.includes('compose.yaml')).toBe(template === 'app')

      if (template === 'fullstack' || template === 'app') {
        expect(files).toContain('tests/app.test.ts')
        const testRun = Bun.spawnSync([process.execPath, 'test'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
        if (testRun.exitCode !== 0)
          throw new Error(`${template} starter tests failed:\n${testRun.stdout.toString()}\n${testRun.stderr.toString()}`)
      }
    }, 60_000)
  }

  it('scaffolds a plugin package, none of an app\'s files, whose own tests pass on prunelle\'s version (#365)', () => {
    const dir = join(makeTemp('prunelle-365-'), 'prunelle-security-txt')
    const { files } = scaffoldProject(dir, { template: 'plugin' })
    linkWorkspacePackages(dir)

    expect(files.sort()).toEqual(['.gitignore', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'llms.txt', 'package.json', 'src/index.ts', 'tests/fixture/prunelle.config.ts', 'tests/fixture/src/routes/index.tsx', 'tests/plugin.test.ts', 'tsconfig.json'])
    expect(files.filter(file => readFileSync(join(dir, file), 'utf8').includes('__'))).toEqual([])
    const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string, files: string[], peerDependencies: Record<string, string>, devDependencies: Record<string, string> }
    expect(json.name).toBe('prunelle-security-txt')
    expect(json.files).toEqual(['src', 'llms.txt'])
    expect(json.peerDependencies.prunelle).toBe(`^${pkg.version}`)
    expect(json.devDependencies.prunelle).toBe(`^${pkg.version}`)
    expect(json.devDependencies.typescript).toBe(rootPkg.devDependencies.typescript)

    const testRun = Bun.spawnSync([process.execPath, 'test'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' })
    if (testRun.exitCode !== 0)
      throw new Error(`plugin starter tests failed:\n${testRun.stdout.toString()}\n${testRun.stderr.toString()}`)
    expect(testRun.stderr.toString()).toContain('4 pass')
  })

  it('scaffolds minimal & fullstack templates that build, pass check, and serve correctly', async () => {
    const dir = makeTemp('prunelle-m4-new-')
    const fullDir = join(dir, 'my-fullstack-app')
    const res = scaffoldProject(fullDir, { template: 'fullstack' })
    linkWorkspacePackages(fullDir)
    expect(res.files).toContain('src/routes/index.tsx')
    expect(res.files).toContain('src/routes/api/health.ts')
    expect(res.files).toContain('src/actions/greet.ts')

    // Refuses overwrite without --force
    expect(() => scaffoldProject(fullDir)).toThrow(/not empty/)

    // prunelle check passes (skipping tsc since node_modules isn't installed in temp dir)
    const checkOk = await checkProject(fullDir, { skipTypecheck: true })
    expect(checkOk.ok).toBe(true)
    expect(checkOk.checkedFiles).toBeGreaterThanOrEqual(5)

    // Builds and runs cleanly via testApp
    const app = await testApp({ root: fullDir })
    const home = await app.get('/')
    expect(home.status).toBe(200)
    const html = await home.text()
    expect(html).toContain('Welcome to Prunelle')
    expect(html).toContain('<title>my-fullstack-app</title>')
    expect(html).toContain('<link rel="stylesheet"')

    const health = await app.get('/api/health')
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true, runtime: 'bun' })

    // Inject an illegal interactive async route and verify prunelle check catches it
    writeFileSync(join(fullDir, 'src/routes/bad.tsx'), `
      import { signal } from 'prunelle'
      export default async function Bad() {
        const n = signal(0)
        return <div>{n.value}</div>
      }
    `)
    const checkFail = await checkProject(fullDir, { skipTypecheck: true })
    expect(checkFail.ok).toBe(false)
    expect(checkFail.errors.some(e => e.includes('async route component'))).toBe(true)
  })

  it('scaffolds blog (0 KB JS + RSS) and app (@prunellejs/auth + @prunellejs/ui) templates that build and run end-to-end', async () => {
    const dir = makeTemp('prunelle-m4-new-eco-')

    // 1. Blog template (0 KB JS, prerendered posts, /rss.xml, /sitemap.xml)
    const blogDir = join(dir, 'my-blog')
    scaffoldProject(blogDir, { template: 'blog' })
    linkWorkspacePackages(blogDir)
    const blogCheck = await checkProject(blogDir, { skipTypecheck: true })
    expect(blogCheck.ok).toBe(true)

    const blogApp = await testApp({ root: blogDir })
    expect(blogApp.manifest!.runtimeScript).toBeUndefined() // 0 KB client JS!
    const blogHome = await blogApp.get('/')
    expect(blogHome.status).toBe(200)
    expect(await blogHome.text()).toContain('Welcome to my-blog')
    const blogPost = await blogApp.get('/blog/welcome')
    expect(blogPost.status).toBe(200)
    expect((await blogApp.get('/blog/..%2F..%2FREADME')).status).toBe(404)
    expect((await blogApp.get('/blog/missing')).status).toBe(404)
    expect(await blogPost.text()).toContain('<h2 id="fast-by-default">Fast by Default</h2>')
    const rss = await blogApp.get('/rss.xml')
    expect(rss.status).toBe(200)
    expect(await rss.text()).toContain('<title>Welcome to my-blog</title>')

    // 2. App template (@prunellejs/auth + @prunellejs/db + @prunellejs/ui + guarded /dashboard)
    const appDir = join(dir, 'my-saas')
    scaffoldProject(appDir, { template: 'app' })
    linkWorkspacePackages(appDir)
    const appCheck = await checkProject(appDir, { skipTypecheck: true })
    expect(appCheck.ok).toBe(true)

    const saasApp = await testApp({ root: appDir })
    const unauth = await saasApp.get('/dashboard')
    expect(unauth.status).toBe(302)
    expect(unauth.headers.get('location')).toBe('/login?next=%2Fdashboard')

    const reg = await saasApp.submit('/auth/signup', {
      email: 'founder@my-saas.dev',
      password: 'strong-password-123',
      redirect: '/dashboard',
    })
    expect(reg.status).toBe(303)
    expect(reg.headers.get('location')).toBe('/dashboard')

    // Sign-up does not open a session before email verification (#3526 box 11)
    const dash = await saasApp.get('/dashboard')
    expect(dash.status).toBe(302)
    expect(dash.headers.get('location')).toBe('/login?next=%2Fdashboard')
    expect(existsSync(join(appDir, 'data/app.db'))).toBe(true)
  }, 60_000)
})

describe('#160 outDir inside publicDir is refused', () => {
  it('refuses outDir inside public/ or custom publicDir so server bundles cannot be published', async () => {
    const dir = makeTemp('prunelle-160-')
    linkWorkspacePackages(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'public'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>ok</p> }\n')

    await expect(build({ root: dir, outDir: 'public/out', prerender: false })).rejects.toThrow(/refusing unsafe outDir.*public/i)
    await expect(build({ root: dir, publicDir: 'static', outDir: 'static/build', prerender: false })).rejects.toThrow(/refusing unsafe outDir.*public/i)
    expect(existsSync(join(dir, 'public/out'))).toBe(false)

    // Sibling folder starting with "public" is still allowed
    await build({ root: dir, outDir: 'public-out', prerender: false })
    expect(existsSync(join(dir, 'public-out/manifest.json'))).toBe(true)
  })
})
