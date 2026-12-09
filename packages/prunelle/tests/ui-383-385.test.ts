// Tests for Forgejo #385 (@prunellejs/ui ARIA, CookieTable CSS, cross-browser layout vars, per-request i18n labels,
// platform-fallback static/region fixes, island reactivity & shortcut guard) and #383 (pru-ui layer & UI_LAYER_SERVICE).

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { i18n } from '../../plugin-i18n/src/index'
import { isFrenchLocale } from '../../ui/src/locale'
import { withPlatformFallback } from '../../ui/src/platform-fallback'
import { renderGrammarCss, ui } from '../../ui/src/plugin'
import { resolvePrunelleSpecifier } from '../src/build/resolve'
import { build } from '../src/build/index'
import { UI_LAYER_SERVICE } from '../src/plugins/public'
import { testApp } from '../src/test/index'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const DOM_RUNTIME = join(import.meta.dir, '../src/dom/index.ts')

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

describe('#385 and #383 @prunellejs/ui fixes & pru-ui rename', () => {
  it('exports UI_LAYER_SERVICE as prunelle.ui.layer and uses @layer pru-ui / .pru-sr-only with no attr() layout fallback', () => {
    expect(UI_LAYER_SERVICE.name).toBe('prunelle.ui.layer')
    const css = renderGrammarCss('editorial')
    expect(css).toContain('@layer pru-ui')
    expect(css).toContain('.pru-sr-only')
    expect(css).not.toContain('@layer kui')
    expect(css).not.toContain('.kui-sr-only')
    expect(css).not.toContain('attr(data-gap-value')
    expect(css).not.toContain('attr(data-min-value')
    expect(css).not.toContain('attr(data-side-value')
  })

  it('includes datatable CSS rules when a page imports only <CookieTable /> from prunelle', async () => {
    const dir = makeTemp('prunelle-385-cookie-table-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      export default function Home() { return <main><h1>Home</h1></main> }
    `)
    writeFileSync(join(dir, 'src/routes/cookies.tsx'), `
      import { CookieTable } from 'prunelle'
      export default function Cookies() { return <main><h1>Cookies</h1><CookieTable /></main> }
    `)
    const plugins = [ui({ grammar: 'editorial' })]
    const app = await testApp({ root: dir, plugins })
    const homeHtml = await (await app.get('/')).text()
    const cookiesHtml = await (await app.get('/cookies')).text()
    const linksOf = (html: string) => [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]!)
    const cssOf = async (html: string) => (await Promise.all(linksOf(html).map(async href => (await app.get(href)).text()))).join('\n')

    const homeCss = await cssOf(homeHtml)
    const cookiesCss = await cssOf(cookiesHtml)
    expect(homeCss).not.toContain('table[data-ui="table"]')
    expect(cookiesCss).toContain('table[data-ui="table"]')
  })

  it('emits validated inline CSS custom properties on layout primitives, preserves caller style, and rejects unsafe CSS values', async () => {
    const dir = makeTemp('prunelle-385-layout-vars-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { Cluster, Grid, Sidebar, Split, Stack } from ${JSON.stringify(UI_ENTRY)}
      export default function Page() {
        return (
          <main>
            <Stack id="tok" gap="md"><span>token</span></Stack>
            <Stack id="custom-str" gap="1.5rem" style="color: red"><span>str</span></Stack>
            <Cluster id="custom-obj" gap="20px" style={{ padding: '4px' }}><span>obj</span></Cluster>
            <Grid id="grid-ok" min="14rem" gap="clamp(1rem, 2vw, 2rem)"><span>g</span></Grid>
            <Sidebar id="side-ok" side="18rem" gap="1rem"><span>a</span><span>b</span></Sidebar>
            <Split id="split-ok" gap="2rem"><span>l</span><span>r</span></Split>
            <Stack id="bad-semi" gap="1rem; background: red"><span>x</span></Stack>
            <Grid id="bad-url" min="url(https://evil.test/x)" gap="expression(alert(1))"><span>x</span></Grid>
            <Sidebar id="bad-comment" side="10rem /* x */"><span>a</span><span>b</span></Sidebar>
          </main>
        )
      }
    `)
    const app = await testApp({ root: dir, plugins: [ui({ grammar: 'editorial' })] })
    const html = await (await app.get('/')).text()

    expect(html).toContain('<div data-layout="stack" data-gap="md" id="tok">')
    expect(html).not.toMatch(/<div[^>]*id="tok"[^>]*style=/)
    expect(html).toContain('style="--ui-gap:1.5rem;color: red"')
    expect(html).toContain('style="--ui-gap:20px;padding:4px;"')
    expect(html).toContain('style="--ui-min:14rem;--ui-gap:clamp(1rem, 2vw, 2rem);"')
    expect(html).toContain('style="--ui-side:18rem;--ui-gap:1rem;"')
    expect(html).toContain('style="--ui-gap:2rem;"')

    // Unsafe custom length values are dropped completely.
    expect(html).not.toContain('background: red')
    expect(html).not.toContain('evil.test')
    expect(html).not.toContain('expression(')
    expect(html).not.toContain('/* x */')
    expect(html).not.toContain('data-gap-value=')
    expect(html).not.toContain('data-min-value=')
    expect(html).not.toContain('data-side-value=')
  })

  it('resolves UI labels per request when @prunellejs/i18n is active, while single-locale apps ship only one language', async () => {
    const page = `
      import { CommandPalette, DataTable, Dialog, Select, Toaster } from ${JSON.stringify(UI_ENTRY)}
      export default function Page() {
        return (
          <main>
            <Dialog id="d" triggerLabel="Open"><p>Body</p></Dialog>
            <Select ariaLabel="Plan" options={[{ value: 'a', label: 'A' }]} />
            <CommandPalette items={[{ id: '1', label: 'Home' }]} />
            <DataTable pageSize={1} rows={[{ id: '1', name: 'Ada' }, { id: '2', name: 'Bob' }]} columns={[{ key: 'name', label: 'Name' }]} />
            <Toaster />
          </main>
        )
      }
    `
    // Multi-locale app with @prunellejs/i18n
    const multiDir = makeTemp('prunelle-385-i18n-multi-')
    mkdirSync(join(multiDir, 'src/routes'), { recursive: true })
    writeFileSync(join(multiDir, 'src/routes/index.tsx'), page)
    const multiPlugins = [
      i18n({ locales: ['en', 'fr'], defaultLocale: 'en', detectLocale: false }),
      ui({ grammar: false }),
    ]
    const multiApp = await testApp({ root: multiDir, plugins: multiPlugins })
    const enHtml = await (await multiApp.get('/')).text()
    const frHtml = await (await multiApp.get('/fr')).text()

    expect(enHtml).toContain('aria-label="Close"')
    expect(enHtml).toContain('Select…')
    expect(enHtml).toContain('placeholder="Filter rows..."')
    expect(enHtml).toContain('Search (⌘K)')

    expect(frHtml).toContain('aria-label="Fermer"')
    expect(frHtml).toContain('Choisir…')
    expect(frHtml).toContain('placeholder="Filtrer les lignes…"')
    expect(frHtml).toContain('Rechercher (⌘K)')

    // Single-locale English app ships zero French strings and zero dynamic locale lookup
    const singleDir = makeTemp('prunelle-385-i18n-single-')
    mkdirSync(join(singleDir, 'src/routes'), { recursive: true })
    writeFileSync(join(singleDir, 'src/routes/index.tsx'), page)
    await build({ root: singleDir, plugins: [ui({ grammar: false })], lang: 'en' })
    const singleJs = readdirSync(join(singleDir, 'dist/client'))
      .filter(f => f.endsWith('.js'))
      .map(f => readFileSync(join(singleDir, 'dist/client', f), 'utf8'))
      .join('\n')
    expect(singleJs).not.toContain('Choisir…')
    expect(singleJs).not.toContain('Filtrer les lignes')
    expect(singleJs).not.toContain('isFrenchLocale')
    expect(singleJs).not.toContain('fr(?:-|$)')
  })

  it('captures ctx.assetPrefix in --static builds and skips platform-fallback script in HTML fragments / <Region> partials', async () => {
    // Direct unit check on HTML fragment without </head>
    const fragment = '<div data-ui="select"><button commandfor="d1" command="show-modal">Open</button></div>'
    expect(withPlatformFallback(fragment, '/_pru')).toBe(fragment)

    // --static build with custom assetPrefix
    const staticDir = makeTemp('prunelle-385-static-prefix-')
    mkdirSync(join(staticDir, 'src/routes'), { recursive: true })
    writeFileSync(join(staticDir, 'src/routes/index.tsx'), `
      import { Dialog } from ${JSON.stringify(UI_ENTRY)}
      export const prerender = true
      export default function Page() {
        return <main><Dialog id="d1" title="Hi" triggerLabel="Open"><p>Body</p></Dialog></main>
      }
    `)
    await build({ root: staticDir, static: true, assetPrefix: '/custom-assets', plugins: [ui({ grammar: false })] })
    const staticHtml = readFileSync(join(staticDir, 'dist/index.html'), 'utf8')
    expect(staticHtml).toMatch(/data-pru-swap-import="\/custom-assets\/pru-fallback-[0-9a-f]{8}\.js"/)
    expect(existsSync(join(staticDir, 'dist/custom-assets'))).toBe(true)

    // <Region> partial response with a Dialog/Popover must NOT get <script data-pru-swap-import> prepended
    const regionDir = makeTemp('prunelle-385-region-fallback-')
    mkdirSync(join(regionDir, 'src/routes'), { recursive: true })
    writeFileSync(join(regionDir, 'src/routes/index.tsx'), `
      import { Region } from 'prunelle'
      import { Dialog } from ${JSON.stringify(UI_ENTRY)}
      export default function Page() {
        return (
          <main>
            <Region name="panel">
              <Dialog id="d2" title="Partial" triggerLabel="Open"><p>Inside region</p></Dialog>
            </Region>
          </main>
        )
      }
    `)
    const app = await testApp({ root: regionDir, plugins: [ui({ grammar: false })] })
    const fullHtml = await (await app.get('/')).text()
    expect(fullHtml).toContain('data-pru-swap-import=')
    const partialHtml = await (await app.get('/', { 'x-pru-region': 'panel' })).text()
    expect(partialHtml).toContain('data-ui="dialog-root"')
    expect(partialHtml).not.toContain('data-pru-swap-import')
    expect(partialHtml).not.toContain('<script')
  })
})

describe('#385 DOM hydration, island reactivity & CommandPalette shortcut guard', () => {
  let buildDir = ''
  let builtMod: {
    HydrateSelectHarness: (props: Record<string, unknown>) => Node
    FieldSelectSameIsland: (props: Record<string, unknown>) => Node
    ReactiveUiHarness: (props: Record<string, unknown>) => Node
    ShortcutHarness: (props: Record<string, unknown>) => Node
    signal: typeof import('../src/reactivity/index').signal
    mount: typeof import('../src/dom/index').mount
    hydrate: typeof import('../src/dom/index').hydrate
  }

  beforeAll(async () => {
    GlobalRegistrator.register()
    buildDir = makeTemp('prunelle-385-dom-')
    mkdirSync(join(buildDir, 'src/routes'), { recursive: true })
    mkdirSync(join(buildDir, 'src/islands'), { recursive: true })

    writeFileSync(join(buildDir, 'src/islands/Harness.tsx'), `
      import type { Signal } from 'prunelle'
      export { signal } from 'prunelle'
      export { hydrate, mount } from ${JSON.stringify(DOM_RUNTIME)}
      import { Checkbox, CommandPalette, DataTable, Field, Menu, Progress, RadioGroup, Select, Switch, Tabs } from ${JSON.stringify(UI_ENTRY)}

      export function HydrateSelectHarness(props: { options: Array<{ value: string, label: string }>, name?: string }) {
        return <Select name={props.name} options={props.options} />
      }

      export function FieldSelectSameIsland() {
        return (
          <Field id="plan" label="Plan" hint="Pick a tier" error="Required" required>
            <Select name="plan" options={[{ value: 'free', label: 'Free' }, { value: 'pro', label: 'Pro' }]} />
          </Field>
        )
      }

      export function ReactiveUiHarness(props: {
        pct: Signal<number>
        label: Signal<string>
        checked: Signal<boolean>
        disabled: Signal<boolean>
        tabs: Signal<Array<{ id: string, label: string, content: string }>>
        menuLabel: Signal<string>
        menuVariant: Signal<'solid' | 'outline' | 'ghost'>
        cmdPlaceholder: Signal<string>
        cmdItems: Signal<Array<{ id: string, label: string }>>
        cmdOpen: Signal<boolean>
        tableCaption: Signal<string>
        tableCols: Signal<Array<{ key: string, label: string }>>
        tableRows: Signal<Array<Record<string, string | number>>>
        radioLegend: Signal<string>
        radioOpts: Signal<Array<{ value: string, label: string }>>
      }) {
        return (
          <div>
            <Progress label={props.label.value} value={props.pct.value} />
            <Checkbox label={props.label.value} checked={props.checked.value} disabled={props.disabled.value} />
            <Switch label={props.label.value} checked={props.checked.value} disabled={props.disabled.value} />
            <RadioGroup name="r" legend={props.radioLegend.value} options={props.radioOpts.value} />
            <Tabs label={props.label.value} items={props.tabs.value} />
            <Menu label={props.menuLabel.value} variant={props.menuVariant.value} items={[{ id: 'a', label: 'A' }]} />
            <CommandPalette open={props.cmdOpen} placeholder={props.cmdPlaceholder.value} items={props.cmdItems.value} />
            <DataTable caption={props.tableCaption.value} columns={props.tableCols.value} rows={props.tableRows.value} />
          </div>
        )
      }

      export function ShortcutHarness(props: { open: Signal<boolean> }) {
        return <CommandPalette open={props.open} items={[{ id: 'a', label: 'Alpha' }]} />
      }
    `)

    writeFileSync(join(buildDir, 'src/routes/index.tsx'), `
      import { HydrateSelectHarness, FieldSelectSameIsland, ReactiveUiHarness, ShortcutHarness } from '../islands/Harness'
      export default function Page() {
        return (
          <main>
            <FieldSelectSameIsland />
            <HydrateSelectHarness options={[{ value: 'free', label: 'Free' }]} />
            <ShortcutHarness open={null as never} />
            <ReactiveUiHarness {...({} as never)} />
          </main>
        )
      }
    `)

    const { compileDom } = await import('../src/compiler/index')
    const harnessFile = join(buildDir, 'src/islands/Harness.tsx')
    const res = await Bun.build({
      entrypoints: [harnessFile],
      outdir: join(buildDir, 'out'),
      target: 'browser',
      format: 'esm',
      minify: false,
      plugins: [{
        name: 'compile-ui',
        setup(b) {
          b.onResolve({ filter: /^prunelle(?:\/|$)/ }, (args) => {
            const resolved = resolvePrunelleSpecifier(args.path)
            return resolved !== undefined ? { path: resolved } : undefined
          })
          b.onLoad({ filter: /\.tsx$/ }, async (args) => {
            const src = await Bun.file(args.path).text()
            return { contents: compileDom(args.path, src).code, loader: 'ts' }
          })
        },
      }],
    })
    if (!res.success)
      throw new Error(res.logs.map(l => l.message).join('\n'))
    builtMod = await import(res.outputs[0]!.path)
  })

  afterAll(async () => {
    await GlobalRegistrator.unregister()
  })

  it('forwards Field ARIA (describedBy, invalid, required) onto Select combobox both via FieldContext and across an island boundary', async () => {
    // 1) Same island (FieldContext available)
    const host1 = document.createElement('div')
    document.body.appendChild(host1)
    const dispose1 = builtMod.mount(host1, () => builtMod.FieldSelectSameIsland({}))
    await Promise.resolve()
    try {
      const btn = host1.querySelector<HTMLButtonElement>('button[role="combobox"]')!
      const sel = host1.querySelector<HTMLSelectElement>('select')!
      expect(btn.hidden).toBe(false)
      expect(btn.id).toBe('plan')
      expect(btn.getAttribute('aria-describedby')).toBe('plan-error plan-hint')
      expect(btn.getAttribute('aria-invalid')).toBe('true')
      expect(btn.getAttribute('aria-required')).toBe('true')
      expect(sel.hasAttribute('required')).toBe(true)
      expect(sel.getAttribute('aria-hidden')).toBe('true')
      expect(sel.getAttribute('tabindex')).toBe('-1')
    }
    finally {
      dispose1()
      host1.remove()
    }

    // 2) Across an island boundary: SSR renders <Field><Select /></Field> where Select has no FieldContext,
    //    Field's wireFieldHtml stamps ARIA + required onto <select>, then hydration copies them onto <button role="combobox">.
    const ssrDir = makeTemp('prunelle-385-field-select-ssr-')
    mkdirSync(join(ssrDir, 'src/routes'), { recursive: true })
    writeFileSync(join(ssrDir, 'src/routes/index.tsx'), `
      import { Field, Select } from ${JSON.stringify(UI_ENTRY)}
      export default function Page() {
        return (
          <Field id="billing" label="Billing" hint="Monthly or yearly" error="Choose one" required>
            <Select name="billing" options={[{ value: 'm', label: 'Monthly' }, { value: 'y', label: 'Yearly' }]} />
          </Field>
        )
      }
    `)
    const app = await testApp({ root: ssrDir, plugins: [ui({ grammar: false })] })
    const html = await (await app.get('/')).text()

    const host2 = document.createElement('div')
    host2.innerHTML = html.match(/<body[^>]*>([\s\S]*?)<\/body>/)![1]!
    document.body.appendChild(host2)
    const island = host2.querySelector('pru-island')!
    const dispose2 = builtMod.hydrate(island, () => builtMod.HydrateSelectHarness({
      name: 'billing',
      options: [{ value: 'm', label: 'Monthly' }, { value: 'y', label: 'Yearly' }],
    }))
    await Promise.resolve()
    try {
      const btn = island.querySelector<HTMLButtonElement>('button[role="combobox"]')!
      const sel = island.querySelector<HTMLSelectElement>('select')!
      expect(btn.hidden).toBe(false)
      expect(btn.id).toBe('billing')
      expect(btn.getAttribute('aria-describedby')).toBe('billing-error billing-hint')
      expect(btn.getAttribute('aria-invalid')).toBe('true')
      expect(btn.getAttribute('aria-required')).toBe('true')
      expect(sel.hasAttribute('required')).toBe(true)
      expect(sel.getAttribute('aria-hidden')).toBe('true')
      expect(sel.getAttribute('tabindex')).toBe('-1')
    }
    finally {
      dispose2()
      host2.remove()
    }
  })

  it('reactively updates Progress, Checkbox, Switch, RadioGroup, Tabs, Menu, CommandPalette and DataTable props inside an island', () => {
    const pct = builtMod.signal(20)
    const label = builtMod.signal('Initial')
    const checked = builtMod.signal(false)
    const disabled = builtMod.signal(false)
    const tabs = builtMod.signal([{ id: 't1', label: 'Tab 1', content: 'Body 1' }])
    const menuLabel = builtMod.signal('Actions')
    const menuVariant = builtMod.signal<'solid' | 'outline' | 'ghost'>('outline')
    const cmdPlaceholder = builtMod.signal('Search…')
    const cmdItems = builtMod.signal([{ id: '1', label: 'First' }])
    const cmdOpen = builtMod.signal(true)
    const tableCaption = builtMod.signal('Users')
    const tableCols = builtMod.signal([{ key: 'name', label: 'Name' }])
    const tableRows = builtMod.signal<Array<Record<string, string | number>>>([{ id: 1, name: 'Ada' }])
    const radioLegend = builtMod.signal('Tier')
    const radioOpts = builtMod.signal([{ value: 'a', label: 'Alpha' }])

    const host = document.createElement('div')
    document.body.appendChild(host)
    const dispose = builtMod.mount(host, () => builtMod.ReactiveUiHarness({
      pct, label, checked, disabled, tabs, menuLabel, menuVariant, cmdPlaceholder, cmdItems, cmdOpen, tableCaption, tableCols, tableRows, radioLegend, radioOpts,
    }))
    try {
      expect(host.querySelector('[data-ui="progress"]')?.getAttribute('data-value')).toBe('20')
      expect(host.querySelector('[data-ui="checkbox"] input')?.hasAttribute('disabled')).toBe(false)
      expect(host.querySelector('[data-ui="switch"] [data-part="label"]')?.textContent).toBe('Initial')
      expect(host.querySelector('[data-ui="radio-group"] legend')?.textContent).toBe('Tier')
      expect(host.querySelectorAll('[data-ui="tabs"] [role="tab"]').length).toBe(1)
      expect(host.querySelector('[data-ui="menu"] [data-part="trigger"]')?.textContent).toBe('Actions')
      expect(host.querySelector('[data-ui="command"] input')?.getAttribute('placeholder')).toBe('Search…')
      expect(host.querySelector('[data-ui="datatable"] caption')?.textContent).toBe('Users')

      // Mutate reactive props -> DOM must update across every component!
      pct.value = 75
      label.value = 'Updated'
      checked.value = true
      disabled.value = true
      tabs.value = [{ id: 't1', label: 'Tab 1', content: 'Body 1' }, { id: 't2', label: 'Tab 2', content: 'Body 2' }]
      menuLabel.value = 'More'
      menuVariant.value = 'solid'
      cmdPlaceholder.value = 'Filter commands…'
      cmdItems.value = [{ id: '1', label: 'First' }, { id: '2', label: 'Second' }]
      tableCaption.value = 'Members'
      tableCols.value = [{ key: 'name', label: 'Full Name' }]
      tableRows.value = [{ id: 1, name: 'Ada' }, { id: 2, name: 'Grace' }]
      radioLegend.value = 'Plan'
      radioOpts.value = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }]

      expect(host.querySelector('[data-ui="progress"]')?.getAttribute('data-value')).toBe('75')
      expect(host.querySelector('[data-ui="progress"] [data-part="label"]')?.textContent).toBe('Updated')
      expect((host.querySelector('[data-ui="checkbox"] input') as HTMLInputElement).checked).toBe(true)
      expect(host.querySelector('[data-ui="checkbox"]')?.getAttribute('data-disabled')).toBe('true')
      expect((host.querySelector('[data-ui="switch"] input') as HTMLInputElement).checked).toBe(true)
      expect(host.querySelector('[data-ui="switch"] [data-part="label"]')?.textContent).toBe('Updated')
      expect(host.querySelector('[data-ui="radio-group"] legend')?.textContent).toBe('Plan')
      expect(host.querySelectorAll('[data-ui="radio-group"] input[type="radio"]').length).toBe(2)
      expect(host.querySelectorAll('[data-ui="tabs"] [role="tab"]').length).toBe(2)
      expect(host.querySelector('[data-ui="tabs"] [role="tablist"]')?.getAttribute('aria-label')).toBe('Updated')
      expect(host.querySelector('[data-ui="menu"] [data-part="trigger"]')?.textContent).toBe('More')
      expect(host.querySelector('[data-ui="menu"] [data-part="trigger"]')?.getAttribute('data-variant')).toBe('solid')
      expect(host.querySelector('[data-ui="command"] input')?.getAttribute('placeholder')).toBe('Filter commands…')
      expect(host.querySelectorAll('[data-ui="command"] [role="option"]').length).toBe(2)
      expect(host.querySelector('[data-ui="datatable"] caption')?.textContent).toBe('Members')
      expect(host.querySelector('[data-ui="datatable"] thead button')?.textContent?.trim()).toBe('Full Name')
      expect(host.querySelectorAll('[data-ui="datatable"] tbody tr').length).toBe(2)
    }
    finally {
      dispose()
      host.remove()
    }
  })

  it('guards CommandPalette shortcut with !e.altKey && !e.shiftKey', async () => {
    const open = builtMod.signal(false)
    const host = document.createElement('div')
    document.body.appendChild(host)
    const dispose = builtMod.mount(host, () => builtMod.ShortcutHarness({ open }))
    await Promise.resolve()
    try {
      // Ctrl+Shift+K and Ctrl+Alt+K must NOT open the palette
      const shiftEvt = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, shiftKey: true, cancelable: true })
      window.dispatchEvent(shiftEvt)
      expect(open.value).toBe(false)
      expect(shiftEvt.defaultPrevented).toBe(false)

      const altEvt = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, altKey: true, cancelable: true })
      window.dispatchEvent(altEvt)
      expect(open.value).toBe(false)
      expect(altEvt.defaultPrevented).toBe(false)

      // Plain Ctrl+K toggles it open
      const okEvt = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true })
      window.dispatchEvent(okEvt)
      expect(open.value).toBe(true)
      expect(okEvt.defaultPrevented).toBe(true)
    }
    finally {
      dispose()
      host.remove()
    }
  })

  it('resolves browser multi-locale UI labels dynamically from document.documentElement.lang', () => {
    const prev = document.documentElement.lang
    try {
      document.documentElement.lang = 'fr'
      expect(isFrenchLocale('en')).toBe(true)
      document.documentElement.lang = 'fr-CA'
      expect(isFrenchLocale('en')).toBe(true)
      document.documentElement.lang = 'en'
      expect(isFrenchLocale('fr')).toBe(false)
      document.documentElement.lang = ''
      expect(isFrenchLocale('fr')).toBe(true)
      expect(isFrenchLocale('en')).toBe(false)
    }
    finally {
      document.documentElement.lang = prev
    }
  })
})
