import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'
import {
  GRAMMAR_NAMES,
  grammarCssPath,
  renderGrammarBaseCss,
  renderGrammarCss,
  renderGrammarPartsCss,
} from '../../ui/src/plugin'
import { findChrome } from './helpers/chrome'

const THEMED_GRAMMARS = GRAMMAR_NAMES.filter(g => g !== 'bare')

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
