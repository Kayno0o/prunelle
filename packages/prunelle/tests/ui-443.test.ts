// Regression tests for #443: Button tone+variant CSS cascade, Select required hydration & native select styling, and Toaster pre-mounted live regions.

import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GRAMMAR_NAMES, renderGrammarCss, renderGrammarPartsCss, ui } from '../../ui/src/plugin'
import { compileDom } from '../src/compiler/index'
import { resolvePrunelleSpecifier } from '../src/build/resolve'
import { testApp } from '../src/test/index'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const DOM_RUNTIME = join(import.meta.dir, '../src/dom/index.ts')
const STYLES_DIR = join(import.meta.dir, '../../ui/src/styles')
const THEMED_GRAMMARS = GRAMMAR_NAMES.filter(g => g !== 'bare')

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

describe('#443 Button CSS cascade (tone + variant)', () => {
  it('places variant rules after tone fill rules and supports accent, success, warning and danger tones via --ui-tone', () => {
    const buttonCss = readFileSync(join(STYLES_DIR, 'themed/button.css'), 'utf8')
    const toneIdx = Math.max(
      buttonCss.indexOf('[data-tone="accent"]'),
      buttonCss.indexOf('[data-tone="danger"]'),
    )
    const outlineIdx = buttonCss.indexOf('[data-variant="outline"]')
    const ghostIdx = buttonCss.indexOf('[data-variant="ghost"]')

    expect(toneIdx).toBeGreaterThan(-1)
    expect(outlineIdx).toBeGreaterThan(toneIdx)
    expect(ghostIdx).toBeGreaterThan(toneIdx)

    for (const tone of ['accent', 'success', 'warning', 'danger'])
      expect(buttonCss).toContain(`[data-tone="${tone}"]`)

    expect(buttonCss).toContain('var(--ui-tone, var(--ui-ink))')
    expect(buttonCss).toContain('var(--ui-tone, var(--ui-line-strong))')
  })

  it('scopes grammar solid-tone button overrides so they do not clobber outline or ghost variants', () => {
    for (const grammar of THEMED_GRAMMARS) {
      const css = renderGrammarCss(grammar)
      expect(css, `${grammar}: outline appears after tone fills`).toContain('[data-variant="outline"]')
      expect(css, `${grammar}: ghost appears after tone fills`).toContain('[data-variant="ghost"]')
    }

    // Grammar danger/accent solid overrides must not override outline/ghost background or box-shadow.
    for (const grammar of ['prunelle', 'console', 'orbit'] as const) {
      const raw = readFileSync(join(STYLES_DIR, 'grammars', `${grammar}.css`), 'utf8')
      expect(raw, `${grammar}: danger solid rule should exclude outline and ghost`).toMatch(/\[data-tone="danger"\]:where\(:not\([^)]*outline[^)]*ghost/)
    }
    const prunelleRaw = readFileSync(join(STYLES_DIR, 'grammars/prunelle.css'), 'utf8')
    expect(prunelleRaw).toMatch(/\[data-tone="accent"\]:where\(:not\([^)]*outline[^)]*ghost/)
  })
})

describe('#443 Select required preservation, native select styling & Toaster pre-mounted live regions', () => {
  let builtMod: {
    FormSelectSameIsland: () => Node
    HydrateSelect: (props: { name?: string, options: Array<{ value: string, label: string }> }) => Node
    Toaster: (props?: { dismissLabel?: string }) => Node
    toast: typeof import('../../ui/src/toast').toast
    mount: typeof import('../src/dom/index').mount
    hydrate: typeof import('../src/dom/index').hydrate
  }

  beforeAll(async () => {
    GlobalRegistrator.register()
    HTMLElement.prototype.showPopover ??= function showPopover() {}

    const dir = makeTemp('prunelle-443-dom-')
    mkdirSync(join(dir, 'src'), { recursive: true })
    const entry = join(dir, 'src/harness.tsx')
    writeFileSync(entry, `
      export { hydrate, mount } from ${JSON.stringify(DOM_RUNTIME)}
      export { toast, Toaster } from ${JSON.stringify(UI_ENTRY)}
      import { Field, Select } from ${JSON.stringify(UI_ENTRY)}

      export function FormSelectSameIsland() {
        return (
          <form>
            <Field id="plan" label="Plan" required>
              <Select name="plan" options={[{ value: 'free', label: 'Free' }, { value: 'pro', label: 'Pro' }]} />
            </Field>
          </form>
        )
      }

      export function HydrateSelect(props: { name?: string, options: Array<{ value: string, label: string }> }) {
        return <Select name={props.name} options={props.options} />
      }
    `)

    const res = await Bun.build({
      entrypoints: [entry],
      outdir: join(dir, 'out'),
      target: 'browser',
      format: 'esm',
      minify: false,
      plugins: [{
        name: 'compile-443',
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

  it('keeps required on native <select> after hydration (same-island and across island boundary) and validates form submission', async () => {
    // 1) Same island (<Field required><Select /></Field>)
    const host1 = document.createElement('div')
    document.body.appendChild(host1)
    const dispose1 = builtMod.mount(host1, () => builtMod.FormSelectSameIsland())
    await Promise.resolve()
    try {
      const root = host1.querySelector<HTMLElement>('[data-ui="select"]')!
      const btn = host1.querySelector<HTMLButtonElement>('button[role="combobox"]')!
      const sel = host1.querySelector<HTMLSelectElement>('select[name="plan"]')!
      const form = host1.querySelector<HTMLFormElement>('form')!

      expect(root.getAttribute('data-enhanced')).toBe('true')
      expect(btn.hidden).toBe(false)
      expect(btn.getAttribute('aria-required')).toBe('true')
      // Native select keeps `required` and is visually hidden (NOT display:none `hidden`) so native validation still runs.
      expect(sel.hasAttribute('required')).toBe(true)
      expect(sel.hidden).toBe(false)
      expect(sel.getAttribute('aria-hidden')).toBe('true')
      expect(sel.getAttribute('tabindex')).toBe('-1')
      expect(sel.checkValidity()).toBe(false)
      expect(form.checkValidity()).toBe(false)

      // Picking an option satisfies native constraint validation.
      btn.click()
      host1.querySelector<HTMLButtonElement>('[role="option"]:nth-child(2)')!.click()
      expect(sel.value).toBe('pro')
      expect(sel.checkValidity()).toBe(true)
      expect(form.checkValidity()).toBe(true)
    }
    finally {
      dispose1()
      host1.remove()
    }

    // 2) Across an island boundary (SSR -> hydrate)
    const ssrDir = makeTemp('prunelle-443-select-ssr-')
    mkdirSync(join(ssrDir, 'src/routes'), { recursive: true })
    writeFileSync(join(ssrDir, 'src/routes/index.tsx'), `
      import { Field, Select } from ${JSON.stringify(UI_ENTRY)}
      export default function Page() {
        return (
          <form>
            <Field id="tier" label="Tier" required>
              <Select name="tier" options={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]} />
            </Field>
          </form>
        )
      }
    `)
    const app = await testApp({ root: ssrDir, plugins: [ui({ grammar: false })] })
    const html = await (await app.get('/')).text()

    const host2 = document.createElement('div')
    host2.innerHTML = html.match(/<body[^>]*>([\s\S]*?)<\/body>/)![1]!
    document.body.appendChild(host2)
    const island = host2.querySelector('pru-island')!
    const dispose2 = builtMod.hydrate(island, () => builtMod.HydrateSelect({
      name: 'tier',
      options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
    }))
    await Promise.resolve()
    try {
      const form = host2.querySelector<HTMLFormElement>('form')!
      const root = island.querySelector<HTMLElement>('[data-ui="select"]')!
      const btn = island.querySelector<HTMLButtonElement>('button[role="combobox"]')!
      const sel = island.querySelector<HTMLSelectElement>('select[name="tier"]')!

      expect(root.getAttribute('data-enhanced')).toBe('true')
      expect(btn.id).toBe('tier')
      expect(btn.getAttribute('aria-required')).toBe('true')
      expect(sel.hasAttribute('required')).toBe(true)
      expect(sel.hidden).toBe(false)
      expect(sel.getAttribute('aria-hidden')).toBe('true')
      expect(sel.getAttribute('tabindex')).toBe('-1')
      expect(form.checkValidity()).toBe(false)

      btn.click()
      island.querySelector<HTMLButtonElement>('[role="option"]:first-child')!.click()
      expect(sel.value).toBe('a')
      expect(form.checkValidity()).toBe(true)
    }
    finally {
      dispose2()
      host2.remove()
    }
  })

  it('styles the pre-hydration native <select> identically to [data-part="trigger"] and visually hides it when enhanced', () => {
    const bareSelect = renderGrammarPartsCss('bare', ['select'])
    expect(bareSelect).toContain('[data-ui="select"][data-enhanced="true"] select')
    expect(bareSelect).toContain('opacity: 0')
    expect(bareSelect).toContain('pointer-events: none')

    for (const grammar of THEMED_GRAMMARS) {
      const css = renderGrammarPartsCss(grammar, ['select'])
      expect(css, `${grammar}: themed select styles both trigger and native select`).toMatch(/\[data-ui="select"\]\s+:is\(\[data-part="trigger"\],\s*select\)/)
    }
  })

  it('pre-mounts polite and assertive live regions in Toaster and updates them in place without dynamic role="status"/"alert" on toast nodes', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const dispose = builtMod.mount(host, () => builtMod.Toaster({}))
    try {
      const wrapper = host.querySelector<HTMLElement>('[data-ui="toaster"]')!
      expect(wrapper.getAttribute('aria-live')).toBeNull()

      // Both live regions exist in the DOM BEFORE any toast is pushed.
      const statusRegion = wrapper.querySelector<HTMLElement>('[role="status"][aria-live="polite"]')!
      const alertRegion = wrapper.querySelector<HTMLElement>('[role="alert"][aria-live="assertive"]')!
      expect(statusRegion).toBeTruthy()
      expect(alertRegion).toBeTruthy()
      expect(statusRegion.classList.contains('pru-sr-only')).toBe(true)
      expect(alertRegion.classList.contains('pru-sr-only')).toBe(true)
      expect(statusRegion.textContent).toBe('')
      expect(alertRegion.textContent).toBe('')

      // Pushing a polite toast updates the pre-mounted status region in place.
      const id1 = builtMod.toast.success('Saved', 'Changes are live.', 0)
      expect(wrapper.querySelector('[role="status"][aria-live="polite"]')).toBe(statusRegion)
      expect(statusRegion.textContent).toContain('Saved')
      expect(statusRegion.textContent).toContain('Changes are live.')
      expect(alertRegion.textContent).toBe('')

      // Pushing a danger toast updates the pre-mounted alert region in place.
      const id2 = builtMod.toast.error('Failed', 'Disk full', 0)
      expect(wrapper.querySelector('[role="alert"][aria-live="assertive"]')).toBe(alertRegion)
      expect(alertRegion.textContent).toContain('Failed')
      expect(alertRegion.textContent).toContain('Disk full')

      // Visual toast cards do NOT carry redundant dynamic role="status" / role="alert".
      const cards = [...wrapper.querySelectorAll<HTMLElement>('[data-ui="toast"]')]
      expect(cards.length).toBe(2)
      for (const card of cards) {
        expect(card.getAttribute('role')).toBeNull()
        expect(card.getAttribute('aria-live')).toBeNull()
      }

      // Pushing an identical polite toast mutates textContent so AT announces it again.
      const beforeText = statusRegion.textContent
      const id3 = builtMod.toast.success('Saved', 'Changes are live.', 0)
      expect(statusRegion.textContent).not.toBe(beforeText)
      expect(statusRegion.textContent?.trim()).toBe(beforeText?.trim())

      // Dismissing a toast does not re-announce remaining toasts.
      const afterThird = statusRegion.textContent
      builtMod.toast.dismiss(id3)
      expect(statusRegion.textContent).toBe(afterThird)
      builtMod.toast.dismiss(id1)
      builtMod.toast.dismiss(id2)
    }
    finally {
      builtMod.toast.clear()
      dispose()
      host.remove()
    }
  })
})
