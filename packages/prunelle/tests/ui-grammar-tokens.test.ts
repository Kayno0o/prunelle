import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import {
  GRAMMAR_NAMES,
  grammarCssPath,
  renderGrammarBaseCss,
  renderGrammarCss,
  renderGrammarPartsCss,
  ui,
  UI_COMPONENT_PARTS,
  UI_EXPORT_TO_PARTS,
} from '../../ui/src/plugin'
import { createUiPartScanner } from '../../ui/src/styles/scan'
import { build } from '../src/build/index'
import { findChrome } from './helpers/chrome'

const STYLES_DIR = join(import.meta.dir, '../../ui/src/styles')
const THEMED_GRAMMARS = GRAMMAR_NAMES.filter(g => g !== 'bare')

describe('#32 @prunellejs/ui tokenized grammars, single focus ring & per-component CSS', () => {
  it('defines the focus-visible indicator once in base.css and never suppresses focus outlines in any grammar', () => {
    const baseCss = readFileSync(join(STYLES_DIR, 'base.css'), 'utf8')
    expect(baseCss).toContain('[data-ui] :focus-visible')
    expect(baseCss).toContain('outline: 2px solid var(--ui-focus-color, var(--ui-accent, currentColor))')

    const outlineSuppressRe = /\boutline\s*:\s*(?:none|0(?:px)?)\b/i

    for (const grammar of GRAMMAR_NAMES) {
      const rawFile = readFileSync(grammarCssPath(grammar), 'utf8')
      const rendered = renderGrammarCss(grammar)
      expect(outlineSuppressRe.test(rawFile)).toBe(false)
      expect(outlineSuppressRe.test(rendered)).toBe(false)
    }

    for (const part of UI_COMPONENT_PARTS) {
      const compCss = readFileSync(join(STYLES_DIR, 'components', `${part}.css`), 'utf8')
      expect(outlineSuppressRe.test(compCss)).toBe(false)
    }
  })

  it('keeps grammars thin by layering over shared theme/component sheets without restating structural rules', () => {
    for (const grammar of THEMED_GRAMMARS) {
      const rawFile = readFileSync(grammarCssPath(grammar), 'utf8')
      expect(rawFile).toContain("@import '../theme.css'")
      expect(rawFile).not.toMatch(/(?<!-)\bdisplay\s*:\s*inline-flex\b/)
      expect(rawFile).not.toMatch(/(?<!-)\bflex-direction\s*:\s*column\b/)
      expect(rawFile).not.toContain('border-collapse: collapse')
      expect(rawFile).not.toContain('overflow-x: auto')
    }

    // Tokenized grammars stay dramatically smaller than the old 11-12 KB duplicated sheets.
    for (const grammar of ['editorial', 'workshop', 'console', 'soft'] as const) {
      const rawFile = readFileSync(grammarCssPath(grammar), 'utf8')
      expect(rawFile.length).toBeLessThan(7000)
    }
  })

  it('styles prunelle\'s <ConsentBanner> and <ConsentPreferences> when a page imports them from prunelle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-ui-consent-'))
    try {
      const file = (name: string, code: string) => {
        writeFileSync(join(dir, name), code)
        return join(dir, name)
      }
      const scan = createUiPartScanner()
      expect([...scan([file('banner.tsx', `import { ConsentBanner, signal } from 'prunelle'\n`)])].sort()).toEqual(['button', 'consent'])
      expect([...scan([file('prefs.tsx', `import { ConsentPreferences as Prefs } from 'prunelle'\n`)])].sort()).toEqual(['button', 'consent'])
      expect([...scan([file('ns.tsx', `import * as p from 'prunelle'\nexport default () => <p.ConsentBanner />\n`)])].sort()).toEqual(['button', 'consent', 'datatable'])
      expect([...scan([file('other.tsx', `import { ConsentBanner } from 'somewhere-else'\n`)])]).toEqual([])

      for (const grammar of GRAMMAR_NAMES) {
        const css = renderGrammarPartsCss(grammar, ['consent'])
        expect(css).toContain('section[data-ui="consent"]')
        expect(css.includes('background: var(--ui-consent-bg'), grammar).toBe(grammar !== 'bare')
      }
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scans named and star re-exports from @prunellejs/ui and prunelle in app barrels (#172)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-ui-barrel-'))
    try {
      const file = (name: string, code: string) => {
        writeFileSync(join(dir, name), code)
        return join(dir, name)
      }
      const scan = createUiPartScanner()
      expect([...scan([file('named.ts', `export { Button, Card } from '@prunellejs/ui'\n`)])].sort()).toEqual(['button', 'card'])
      expect([...scan([file('aliased.ts', `export { Button as Btn, type ButtonProps, Card as Box } from '@prunellejs/ui'\n`)])].sort()).toEqual(['button', 'card'])
      expect([...scan([file('compact.ts', `export{Badge}from'@prunellejs/ui'\n`)])].sort()).toEqual(['badge'])
      expect([...scan([file('star.ts', `export * from '@prunellejs/ui'\n`)])].sort()).toEqual([...UI_COMPONENT_PARTS].sort())
      expect([...scan([file('star-ns.ts', `export * as UI from '@prunellejs/ui'\n`)])].sort()).toEqual([...UI_COMPONENT_PARTS].sort())
      expect([...scan([file('type-named.ts', `export type { ButtonProps } from '@prunellejs/ui'\n`)])]).toEqual([])
      expect([...scan([file('type-star.ts', `export type * from '@prunellejs/ui'\n`)])]).toEqual([])
      expect([...scan([file('consent.ts', `export { ConsentBanner } from 'prunelle'\n`)])].sort()).toEqual(['button', 'consent'])
      expect([...scan([file('prunelle-star.ts', `export * from 'prunelle'\n`)])].sort()).toEqual(['button', 'consent', 'datatable'])
      expect([...scan([file('mixed.tsx', `export function Home() { const n = 2 * 3; return <div>{n}</div> }\nexport { Button } from '@prunellejs/ui'\n`)])]).toEqual(['button'])
      expect([...scan([file('after-export.tsx', `export const x = { a: 1 }\nimport { Card } from '@prunellejs/ui'\n`)])]).toEqual(['card'])

      // End-to-end build: a route importing Button via an app barrel receives Button CSS.
      const uiEntry = join(import.meta.dir, '../../ui/src/index.ts')
      const appDir = join(dir, 'app')
      mkdirSync(join(appDir, 'src/components'), { recursive: true })
      mkdirSync(join(appDir, 'src/routes'), { recursive: true })
      writeFileSync(join(appDir, 'src/components/ui.ts'), `export { Button, Card } from ${JSON.stringify(uiEntry)}\n`)
      writeFileSync(join(appDir, 'src/routes/index.tsx'), `import { Button } from '../components/ui'\nexport default function Home() { return <main><Button>Go</Button></main> }\n`)
      const manifest = await build({ root: appDir, plugins: [ui({ grammar: 'editorial' })] })
      const css = manifest.styles
        .map(href => readFileSync(join(appDir, 'dist/client', href.replace('/_pru/', '')), 'utf8'))
        .join('\n')
      expect(css).toContain('[data-ui="button"]')
      expect(css).toContain('[data-ui="card"]')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('strips line and block comments inside and around import lists (#191)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-ui-comments-'))
    try {
      const file = (name: string, code: string) => {
        writeFileSync(join(dir, name), code)
        return join(dir, name)
      }
      const scan = createUiPartScanner()
      expect([...scan([file('line.tsx', `import {\n  Toaster // the toasts\n} from '@prunellejs/ui'\n`)])]).toEqual(['toast'])
      expect([...scan([file('block.tsx', `import {\n  Toaster /* the toasts */,\n  /* lead */ Button\n} from '@prunellejs/ui'\n`)])].sort()).toEqual(['button', 'toast'])
      expect([...scan([file('braces-line.tsx', `import {\n  // { toasts }\n  Toaster\n} from '@prunellejs/ui'\n`)])]).toEqual(['toast'])
      expect([...scan([file('braces-block.tsx', `import {\n  Toaster /* { toast } */,\n  Card\n} from '@prunellejs/ui'\n`)])].sort()).toEqual(['card', 'toast'])
      expect([...scan([file('adjacent-block.tsx', `import {\n  Toaster/*alias*/as T,\n  type/*kind*/ButtonProps,\n  Badge\n} from '@prunellejs/ui'\n`)])].sort()).toEqual(['badge', 'toast'])
      expect([...scan([file('around.tsx', `import /* ui */ { Toaster } /* from ui */ from '@prunellejs/ui'\n`)])]).toEqual(['toast'])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('counts a dynamic import and a require of @prunellejs/ui or prunelle as a use (#424)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-ui-dynamic-'))
    try {
      const file = (name: string, code: string) => {
        writeFileSync(join(dir, name), code)
        return join(dir, name)
      }
      const scan = createUiPartScanner()
      const all = [...UI_COMPONENT_PARTS].sort()
      expect([...scan([file('dyn.tsx', `const { Card } = await import('@prunellejs/ui')\n`)])].sort()).toEqual(all)
      expect([...scan([file('req.ts', `const ui = require("@prunellejs/ui")\n`)])].sort()).toEqual(all)
      expect([...scan([file('dyn-prunelle.tsx', `const m = await import('prunelle')\n`)])].sort()).toEqual(['button', 'consent', 'datatable'])
      expect([...scan([file('dyn-other.tsx', `const m = await import('somewhere-else')\n`)])]).toEqual([])
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('maps every UI component export to valid UI_COMPONENT_PARTS including transitive dependencies', () => {
    const valid = new Set<string>(UI_COMPONENT_PARTS)
    for (const [exportName, parts] of Object.entries(UI_EXPORT_TO_PARTS)) {
      expect(parts.length, exportName).toBeGreaterThan(0)
      for (const p of parts)
        expect(valid.has(p), `${exportName} -> ${p}`).toBe(true)
    }

    expect(UI_EXPORT_TO_PARTS.Dialog).toEqual(['dialog', 'button', 'layout'])
    expect(UI_EXPORT_TO_PARTS.Drawer).toEqual(['drawer', 'button', 'layout'])
    expect(UI_EXPORT_TO_PARTS.DataTable).toEqual(['datatable', 'layout', 'button'])
    expect(UI_EXPORT_TO_PARTS.CommandPalette).toEqual(['command', 'button'])
    expect(UI_EXPORT_TO_PARTS.Menu).toEqual(['menu', 'button'])
    expect(UI_EXPORT_TO_PARTS.Popover).toEqual(['popover', 'button'])
    expect(UI_EXPORT_TO_PARTS.Button).toEqual(['button'])
    expect(UI_EXPORT_TO_PARTS.Card).toEqual(['card'])
    expect(UI_EXPORT_TO_PARTS.Stack).toEqual(['layout'])
  })

  it('assembles only requested component parts via renderGrammarBaseCss + renderGrammarPartsCss in @layer pru-ui order', () => {
    const subset = ['button', 'card', 'layout'] as const

    for (const grammar of GRAMMAR_NAMES) {
      const base = renderGrammarBaseCss(grammar)
      const parts = renderGrammarPartsCss(grammar, subset)
      const combined = `${base}\n${parts}`

      expect(base).toContain('@layer pru-ui')
      expect(base).toContain('box-sizing: border-box')
      expect(base).toContain('[data-ui] :focus-visible')
      expect(base).not.toContain('[data-ui="button"]')
      expect(base).not.toContain('[data-ui="datatable"]')

      expect(parts).toContain('@layer pru-ui')
      expect(parts).toContain('[data-ui="button"]')
      expect(parts).toContain('[data-ui="card"]')
      expect(parts).toContain('[data-layout="stack"]')

      // Excluded components must NOT be emitted
      for (const omitted of ['datatable', 'command', 'tabs', 'accordion', 'dialog', 'drawer', 'select', 'menu', 'popover', 'toast', 'switch', 'radio-group', 'progress']) {
        expect(combined, `${grammar} should omit ${omitted}`).not.toContain(`[data-ui="${omitted}"]`)
      }

      // Subset is substantially smaller than the full grammar CSS
      const full = renderGrammarCss(grammar)
      expect(combined.length).toBeLessThan(full.length * 0.65)
      expect(full).not.toContain('@import')
      expect(combined).not.toContain('@import')
    }

    // Prunelle eye animations & @property rules are only emitted when their component parts are requested
    const prunelleSubset = `${renderGrammarBaseCss('prunelle')}\n${renderGrammarPartsCss('prunelle', subset)}`
    expect(prunelleSubset).not.toContain('ui-eye-blink')
    expect(prunelleSubset).not.toContain('@property --ui-progress')
    expect(prunelleSubset).not.toContain('@property --ui-lid-ink')

    const prunelleProgress = renderGrammarPartsCss('prunelle', ['progress'])
    expect(prunelleProgress).toContain('@property --ui-progress')
    expect(prunelleProgress).toContain('@keyframes ui-eye-blink')
    expect(prunelleProgress).not.toContain('@property --ui-lid-ink')

    // Shared eye rule in prunelle is emitted once even when both radio-group and switch are requested
    const prunelleEyePair = renderGrammarPartsCss('prunelle', ['radio-group', 'switch'])
    expect(prunelleEyePair.match(/@property --ui-lid-ink/g)?.length).toBe(1)
    expect(prunelleEyePair.match(/--ui-lid:\s*0\.2;/g)?.length).toBe(1)

    // Empty parts list produces empty string
    expect(renderGrammarPartsCss('editorial', [])).toBe('')
  })

  it('marks the active option, command item and tab with more than a faint background or a hue, and gives every soft control a boundary (#109)', () => {
    const count = (css: string, needle: string) => css.split(needle).length - 1
    for (const grammar of THEMED_GRAMMARS) {
      const css = renderGrammarCss(grammar)
      expect(count(css, '&:hover, &[data-highlighted="true"] { background: var(--ui-it-hbg, var(--ui-surface)); box-shadow: var(--ui-it-hind, inset 2px 0 0 var(--ui-accent)); }'), `${grammar}: Select and Menu`).toBe(2)
      expect(count(css, '&[data-selected="true"] { color: var(--ui-accent); font-weight: 600; }'), `${grammar}: selected option`).toBe(2)
      expect(css, `${grammar}: command item`).toContain('box-shadow: var(--ui-cmd-hind, inset 2px 0 0 var(--ui-accent));')
      expect(css, `${grammar}: tab`).toContain('&[data-state="active"] { color: var(--ui-tab-afg, var(--ui-ink)); background: var(--ui-tab-abg, transparent); box-shadow: var(--ui-tab-aind, inset 0 -2px 0 var(--ui-accent)); }')
    }
    const grammarCss = (name: string) => readFileSync(join(STYLES_DIR, 'grammars', `${name}.css`), 'utf8')
    expect(grammarCss('console')).toContain('--ui-tab-aind: inset 0 2px 0 var(--ui-accent);')
    expect(grammarCss('orbit')).toContain('--ui-tab-aind: inset 0 2px 0 var(--ui-accent);')
    const soft = grammarCss('soft')
    expect(soft).toContain('--ui-tab-aind: inset 0 0 0 1.5px var(--ui-line-strong), 0 1px 4px rgb(0 0 0 / 0.08);')
    for (const border of ['--ui-sel-bd', '--ui-srch-bd', '--ui-sw-bd', '--ui-cmd-ibb'])
      expect(soft, border).toContain(`${border}: 1.5px solid var(--ui-line-strong);`)
  })

  it('preserves cascade order: structural components before themed rules before grammar overrides', () => {
    const css = renderGrammarPartsCss('console', ['badge', 'accordion'])
    const structIdx = css.indexOf('[data-ui="badge"] {\n    display: inline-flex;')
    const themedIdx = css.indexOf('font: var(--ui-badge-f')
    const overrideIdx = css.indexOf("content: '['")
    expect(structIdx).toBeGreaterThan(-1)
    expect(themedIdx).toBeGreaterThan(structIdx)
    expect(overrideIdx).toBeGreaterThan(themedIdx)
  })
})

describe('#125 a browser without light-dark() paints the grammar\'s palette', () => {
  const chromePath = findChrome() ?? ''
  const markup = '<button id="btn" data-ui="button" data-variant="solid" data-tone="accent">Save</button><p id="muted" style="color: var(--ui-muted); border: 1px solid var(--ui-line)">Note</p>'
  const paint = `(() => { const s = (id, p) => getComputedStyle(document.getElementById(id) ?? document.body)[p]; return [s('body', 'backgroundColor'), s('body', 'color'), s('btn', 'backgroundColor'), s('btn', 'color'), s('muted', 'color'), s('muted', 'borderTopColor')] })()`

  it.skipIf(chromePath === '')('resolves every :root token to its light value, or its dark one under prefers-color-scheme: dark, in every grammar', async () => {
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      for (const grammar of THEMED_GRAMMARS) {
        const css = `${renderGrammarBaseCss(grammar)}\n${renderGrammarPartsCss(grammar, ['button'])}`
        // An unknown function stands for light-dark() in a browser that lacks it: its declarations fail and `@supports not` holds.
        const old = css.replaceAll('light-dark(', 'old-light-dark(')
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme })
          await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>${markup}</body></html>`)
          const modern: string[] = await page.evaluate(paint)
          await page.setContent(`<!doctype html><html><head><style>${old}</style></head><body>${markup}</body></html>`)
          expect({ grammar, colorScheme, paint: await page.evaluate(paint) }).toEqual({ grammar, colorScheme, paint: modern })
        }
      }
      const editorial = renderGrammarBaseCss('editorial')
      expect(editorial.split('--ui-paper:')).toHaveLength(4)
      expect(editorial.split('--ui-radius:')).toHaveLength(2)

      // #215: prunelle toast inverted tone colors live in :root so browsers without light-dark() keep their tone bars.
      const prunelleToastCss = `${renderGrammarBaseCss('prunelle')}\n${renderGrammarPartsCss('prunelle', ['toast'])}`
      const oldPrunelleToastCss = prunelleToastCss.replaceAll('light-dark(', 'old-light-dark(')
      const toastMarkup = ['accent', 'success', 'warning', 'danger']
        .map(t => `<div id="t-${t}" data-ui="toast" data-tone="${t}">Note</div>`)
        .join('')
      const toastPaint = `(() => ['accent', 'success', 'warning', 'danger'].map(t => getComputedStyle(document.getElementById('t-' + t)).boxShadow))()`
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.setContent(`<!doctype html><html><head><style>${prunelleToastCss}</style></head><body>${toastMarkup}</body></html>`)
        const modern: string[] = await page.evaluate(toastPaint)
        for (const shadow of modern)
          expect(shadow).not.toBe('none')
        await page.setContent(`<!doctype html><html><head><style>${oldPrunelleToastCss}</style></head><body>${toastMarkup}</body></html>`)
        expect({ colorScheme, shadows: await page.evaluate(toastPaint) }).toEqual({ colorScheme, shadows: modern })
      }
    }
    finally {
      await browser.close()
    }
  })

  it.skipIf(chromePath === '')('does not apply hover styles to disabled link buttons in any grammar (#215)', async () => {
    for (const grammar of THEMED_GRAMMARS) {
      const raw = readFileSync(grammarCssPath(grammar), 'utf8')
      expect(raw, `${grammar}: :not(:disabled) must also exclude [aria-disabled="true"]`).not.toMatch(/:not\(:disabled\)/)
    }

    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      const ids = ['btn-default', 'btn-accent', 'btn-danger', 'btn-outline', 'btn-ghost'] as const
      const linkMarkup = `
        <a id="btn-default" data-ui="button" data-variant="solid" aria-disabled="true">Default</a>
        <a id="btn-accent" data-ui="button" data-variant="solid" data-tone="accent" aria-disabled="true">Accent</a>
        <a id="btn-danger" data-ui="button" data-variant="solid" data-tone="danger" aria-disabled="true">Danger</a>
        <a id="btn-outline" data-ui="button" data-variant="outline" aria-disabled="true">Outline</a>
        <a id="btn-ghost" data-ui="button" data-variant="ghost" aria-disabled="true">Ghost</a>`
      const snapshot = (id: string) => page.locator(`#${id}`).evaluate((el) => {
        const s = getComputedStyle(el)
        return {
          bg: s.backgroundColor,
          color: s.color,
          borderTop: s.borderTopColor,
          borderBottom: s.borderBottomColor,
          shadow: s.boxShadow,
          filter: s.filter,
          transform: s.transform,
          decoration: s.textDecorationThickness,
        }
      })
      for (const grammar of ['editorial', 'console', 'prunelle'] as const) {
        const css = `${renderGrammarBaseCss(grammar)}\n${renderGrammarPartsCss(grammar, ['button'])}\n[data-ui="button"] { transition: none !important; }`
        await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body>${linkMarkup}</body></html>`)
        for (const id of ids) {
          await page.mouse.move(0, 0)
          const before = await snapshot(id)
          await page.locator(`#${id}`).hover()
          expect({ grammar, id, after: await snapshot(id) }).toEqual({ grammar, id, after: before })
        }
      }
    }
    finally {
      await browser.close()
    }
  })
})

describe('#110 Windows high contrast keeps every state @prunellejs/ui draws', () => {
  const chromePath = findChrome() ?? ''
  const markup = `
    <div data-ui="tabs"><div data-part="list" role="tablist"><button id="tab-on" data-part="trigger" role="tab" data-state="active">On</button><button id="tab-off" data-part="trigger" role="tab" data-state="inactive">Off</button></div></div>
    <div data-ui="select"><div data-part="listbox" role="listbox" style="position:static;display:grid"><div id="opt-on" data-part="option" role="option" data-highlighted="true">On</div><div id="opt-off" data-part="option" role="option">Off</div></div></div>
    <label data-ui="switch"><input type="checkbox" checked><span id="sw-on" data-part="track"></span><span data-part="label">On</span></label>
    <label data-ui="switch"><input type="checkbox"><span id="sw-off" data-part="track"></span><span data-part="label">Off</span></label>
    <button id="btn" data-ui="button" data-variant="solid" data-tone="accent">Save</button>
    <a id="btn-link-locked" data-ui="button" data-variant="solid" data-tone="accent" aria-disabled="true">Locked link</a>
    <label id="sw-locked" data-ui="switch" data-disabled="true"><input type="checkbox" disabled><span data-part="track"></span><span data-part="label">Locked</span></label>
    <fieldset data-ui="radio-group"><div data-part="options"><label id="rad-locked" data-part="option" data-disabled="true"><input type="radio" name="hc" value="x" disabled><span data-part="label">Locked radio</span></label></div></fieldset>
    <span id="gray" style="color: GrayText">probe</span>
    <span id="hl-text" style="background: HighlightText">probe</span>`

  it.skipIf(chromePath === '')('marks the active option and tab, the switch thumb and a filled button\'s edge with system colors in every grammar', async () => {
    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      await page.emulateMedia({ forcedColors: 'active' })
      for (const grammar of THEMED_GRAMMARS) {
        await page.setContent(`<!doctype html><html><head><style>${renderGrammarCss(grammar)}</style></head><body>${markup}</body></html>`)
        const seen = await page.evaluate(() => {
          const style = (id: string, pseudo?: string) => getComputedStyle(document.getElementById(id)!, pseudo)
          const edge = (s: CSSStyleDeclaration) => s.outlineStyle !== 'none' || (s.borderTopStyle !== 'none' && s.borderTopWidth !== '0px')
          return {
            option: [style('opt-on').outlineStyle, style('opt-off').outlineStyle],
            tab: [style('tab-on').textDecorationLine, style('tab-off').textDecorationLine],
            switchOn: [style('sw-on', '::after').backgroundColor === style('hl-text').backgroundColor, style('sw-on').backgroundColor !== style('sw-off').backgroundColor],
            switchOff: style('sw-off').backgroundColor !== style('sw-off', '::after').backgroundColor,
            button: edge(style('btn')),
            disabled: style('sw-locked').color === style('gray').color,
            disabledLink: style('btn-link-locked').color === style('gray').color,
            disabledRadio: style('rad-locked').color === style('gray').color,
          }
        })
        expect(seen, grammar).toEqual({
          option: ['solid', 'none'],
          tab: ['underline', 'none'],
          switchOn: [true, true],
          switchOff: true,
          button: true,
          disabled: true,
          disabledLink: true,
          disabledRadio: true,
        })
      }
    }
    finally {
      await browser.close()
    }
  })

  it.skipIf(chromePath === '')('keeps prunelle grammar checkbox, radio and switch visible in forced-colors: active (#206)', async () => {
    // Part splitting keeps each forced-colors override scoped to its own component part.
    const checkboxOnly = renderGrammarPartsCss('prunelle', ['checkbox'])
    expect(checkboxOnly).toContain('forced-colors: active')
    expect(checkboxOnly).not.toContain('[data-ui="radio-group"]')
    expect(checkboxOnly).not.toContain('[data-ui="switch"]')

    const formMarkup = `
      <label data-ui="checkbox"><input id="chk-off" type="checkbox"><span data-part="label">Off</span></label>
      <label data-ui="checkbox"><input id="chk-on" type="checkbox" checked><span data-part="label">On</span></label>
      <fieldset data-ui="radio-group"><div data-part="options">
        <label data-part="option"><input id="rad-off" type="radio" name="r" value="a"><span data-part="label">A</span></label>
        <label data-part="option"><input id="rad-on" type="radio" name="r" value="b" checked><span data-part="label">B</span></label>
      </div></fieldset>
      <label data-ui="switch"><input id="sw-in-off" type="checkbox" role="switch"><span id="sw-kn-off" data-part="track" aria-hidden="true"></span><span data-part="label">Off</span></label>
      <label data-ui="switch"><input id="sw-in-on" type="checkbox" role="switch" checked><span id="sw-kn-on" data-part="track" aria-hidden="true"></span><span data-part="label">On</span></label>
      <span id="hl-text" style="background: HighlightText">probe</span>`

    const browser = await chromium.launch({ headless: true, executablePath: chromePath })
    try {
      const page = await browser.newPage()
      await page.emulateMedia({ forcedColors: 'active' })
      await page.setContent(`<!doctype html><html><head><style>${renderGrammarCss('prunelle')}</style></head><body>${formMarkup}</body></html>`)
      const seen = await page.evaluate(() => {
        const s = (id: string, pseudo?: string) => getComputedStyle(document.getElementById(id)!, pseudo)
        const visibleBorder = (d: CSSStyleDeclaration) =>
          d.borderTopStyle !== 'none' && d.borderTopWidth !== '0px' && d.borderTopColor !== 'rgba(0, 0, 0, 0)'
        const hlText = s('hl-text').backgroundColor
        const chkOff = s('chk-off')
        const chkOn = s('chk-on')
        const chkMark = s('chk-on', '::after')
        const radOff = s('rad-off')
        const radOn = s('rad-on')
        const radDot = s('rad-on', '::after')
        const swInOff = s('sw-in-off')
        const swInOn = s('sw-in-on')
        const swKnOff = s('sw-kn-off')
        const swKnOffDot = s('sw-kn-off', '::after')
        const swKnOn = s('sw-kn-on')
        const swKnOnDot = s('sw-kn-on', '::after')
        return {
          checkboxOff: visibleBorder(chkOff) && chkOff.opacity === '1',
          checkboxOn: visibleBorder(chkOn) && chkOn.opacity === '1' && chkOn.backgroundColor !== chkOff.backgroundColor && chkMark.borderRightColor === hlText,
          radioOff: visibleBorder(radOff) && radOff.opacity === '1',
          radioOn: visibleBorder(radOn) && radOn.opacity === '1' && radOn.backgroundColor !== radOff.backgroundColor && radDot.opacity === '1' && radDot.backgroundColor === hlText,
          switchOff: visibleBorder(swInOff) && swInOff.opacity === '1' && visibleBorder(swKnOff) && swKnOff.opacity === '1' && swKnOffDot.opacity === '1' && swKnOffDot.backgroundColor !== swKnOff.backgroundColor,
          switchOn: visibleBorder(swInOn) && swInOn.opacity === '1' && swInOn.backgroundColor !== swInOff.backgroundColor && visibleBorder(swKnOn) && swKnOn.opacity === '1' && swKnOnDot.opacity === '1' && swKnOnDot.backgroundColor === hlText,
        }
      })
      expect(seen).toEqual({
        checkboxOff: true,
        checkboxOn: true,
        radioOff: true,
        radioOn: true,
        switchOff: true,
        switchOn: true,
      })
    }
    finally {
      await browser.close()
    }
  })
})
