import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
      expect([...scan([file('line.tsx', `import {\n  Toaster // the toasts\n} from '@prunellejs/ui'\n`)])]).toEqual(['toast', 'close'])
      expect([...scan([file('block.tsx', `import {\n  Toaster /* the toasts */,\n  /* lead */ Button\n} from '@prunellejs/ui'\n`)])].sort()).toEqual(['button', 'close', 'toast'])
      expect([...scan([file('braces-line.tsx', `import {\n  // { toasts }\n  Toaster\n} from '@prunellejs/ui'\n`)])]).toEqual(['toast', 'close'])
      expect([...scan([file('braces-block.tsx', `import {\n  Toaster /* { toast } */,\n  Card\n} from '@prunellejs/ui'\n`)])].sort()).toEqual(['card', 'close', 'toast'])
      expect([...scan([file('adjacent-block.tsx', `import {\n  Toaster/*alias*/as T,\n  type/*kind*/ButtonProps,\n  Badge\n} from '@prunellejs/ui'\n`)])].sort()).toEqual(['badge', 'close', 'toast'])
      expect([...scan([file('around.tsx', `import /* ui */ { Toaster } /* from ui */ from '@prunellejs/ui'\n`)])]).toEqual(['toast', 'close'])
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

    expect(UI_EXPORT_TO_PARTS.Dialog).toEqual(['dialog', 'button', 'layout', 'close'])
    expect(UI_EXPORT_TO_PARTS.Drawer).toEqual(['drawer', 'button', 'layout', 'close'])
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
