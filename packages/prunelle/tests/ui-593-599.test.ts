import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { handleListKeyDown } from '../../ui/src/behaviors'
import { GRAMMAR_NAMES, renderGrammarPartsCss, ui, UI_EXPORT_TO_PARTS } from '../../ui/src/plugin'
import { build } from '../src/build/index'
import { signal as srcSignal } from '../src/reactivity/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const fixtures = useTempFixtures('prunelle-ui-593-599-')

describe('Zero-JS guarantees for static paths (#596, #597, #598, #599)', () => {
  it('ships 0 B JS when a page uses Popover (no onToggle), Pagination (href-only), NavTabs, and aria-labelled Switch', async () => {
    const dir = fixtures.makeApp({
      'src/routes/index.tsx': `
        import { Badge, NavTabs, Pagination, Popover, Switch } from ${JSON.stringify(UI_ENTRY)}
        export const prerender = true
        export default function Home() {
          return (
            <main>
              <Popover id="filters" triggerLabel={<span class="ico">★</span>} triggerAriaLabel="Filters" triggerClass="icon-btn" class="filter-pop">
                <p>Filter body</p>
              </Popover>
              <Pagination page={2} pageCount={5} href={p => \`/items?page=\${p}\`} />
              <NavTabs
                label="Sections"
                items={[
                  { href: '/overview', label: <>Overview <Badge>3</Badge></>, current: true },
                  { href: '/settings', label: 'Settings' },
                ]}
              />
              <h2 id="sw-heading">Auto-save</h2>
              <Switch name="autosave" aria-labelledby="sw-heading" checked />
              <Switch name="alerts" aria-label="Enable alerts" />
              <Switch name="classic" label="Classic label" />
            </main>
          )
        }
      `,
    }, { prefix: 'prunelle-ui-zerojs-' })

    const plugins = [ui({ grammar: 'editorial' })]
    const manifest = await build({ root: dir, plugins })
    expect(manifest.runtimeScript).toBeUndefined()
    expect(Object.keys(manifest.islands)).toEqual([])

    const app = await testApp({ root: dir, plugins, prebuilt: true })
    const html = await (await app.get('/')).text()
    expect(html.match(/<script\b[^>]*\bsrc=/g)).toBeNull()

    // #596 Popover custom trigger & classes
    expect(html).toContain('aria-label="Filters"')
    expect(html).toContain('class="icon-btn"')
    expect(html).toContain('<span class="ico">★</span>')
    expect(html).toContain('id="filters"')
    expect(html).toContain('class="filter-pop"')

    // #597 Pagination href-only
    expect(html).toContain('<nav data-ui="pagination"')
    expect(html).toContain('href="/items?page=3"')
    expect(html).toContain('aria-current="page"')

    // #598 NavTabs
    expect(html).toContain('<nav data-ui="tabs" aria-label="Sections">')
    expect(html).toContain('href="/overview"')
    expect(html).toContain('data-part="trigger"')
    expect(html).toContain('data-state="active"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('data-ui="badge"')

    // #599 Switch with optional label
    expect(html).toContain('aria-labelledby="sw-heading"')
    expect(html).toContain('aria-label="Enable alerts"')
    // Only the third Switch has a visible <span data-part="label">
    expect(html.match(/<span data-part="label">/g)?.length).toBe(1)
    expect(html).toContain('<span data-part="label">Classic label</span>')
  })

  it('maps ConfirmDialog and NavTabs in UI_EXPORT_TO_PARTS and styles toast action across all themed grammars', () => {
    expect(UI_EXPORT_TO_PARTS.ConfirmDialog).toEqual(['dialog', 'button', 'layout', 'close'])
    expect(UI_EXPORT_TO_PARTS.NavTabs).toEqual(['tabs'])

    for (const grammar of GRAMMAR_NAMES) {
      const toastCss = renderGrammarPartsCss(grammar, ['toast'])
      expect(toastCss, `${grammar} toast action`).toContain('[data-part="action"]')
      const paginationCss = renderGrammarPartsCss(grammar, ['pagination'])
      expect(paginationCss, `${grammar} pagination button`).toContain('button')
    }
  })
})

describe('Unit checks for toast duration clamp (#593), ConfirmDialog FR labels (#594), and IME guard (#595)', () => {
  it('clamps large toast durations and treats Infinity as persistent without calling setTimeout (#593)', async () => {
    const { toast } = await import('../../ui/src/toast')
    const prevDoc = (globalThis as Record<string, unknown>).document
    const delays: number[] = []
    const origSetTimeout = globalThis.setTimeout
    const fakeDoc = {}
    ;(globalThis as Record<string, unknown>).document = fakeDoc
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0)
      return origSetTimeout(fn, 3_600_000)
    }) as typeof setTimeout
    try {
      toast.show('Forever', undefined, Number.POSITIVE_INFINITY)
      toast.show('Huge', { durationMs: 5_000_000_000 })
      toast.show('With action', { action: { label: 'Undo', onClick: () => {} }, durationMs: 4000 })
      expect(delays).toEqual([2_147_483_647, 4000])
      expect(toast.items.value.map(t => t.action?.label)).toEqual([undefined, undefined, 'Undo'])
    }
    finally {
      toast.clear()
      globalThis.setTimeout = origSetTimeout
      ;(globalThis as Record<string, unknown>).document = prevDoc
    }
  })

  it('handleListKeyDown ignores Enter and arrow keys during IME composition (#595)', () => {
    const activeIndex = srcSignal(0)
    const selected: string[] = []
    let closed = false
    const makeEvent = (key: string, isComposing: boolean) => {
      const ev = {
        key,
        isComposing,
        defaultPrevented: false,
        preventDefault() { ev.defaultPrevented = true },
      }
      return ev as unknown as KeyboardEvent
    }

    const opts = {
      items: () => ['alpha', 'beta'],
      activeIndex,
      onSelect: (item: string) => selected.push(item),
      onClose: () => { closed = true },
    }

    expect(handleListKeyDown(makeEvent('Enter', true), opts)).toBe(false)
    expect(handleListKeyDown(makeEvent('ArrowDown', true), opts)).toBe(false)
    expect(handleListKeyDown(makeEvent('Escape', true), opts)).toBe(false)
    expect(selected).toEqual([])
    expect(activeIndex.value).toBe(0)
    expect(closed).toBe(false)

    expect(handleListKeyDown(makeEvent('ArrowDown', false), opts)).toBe(true)
    expect(activeIndex.value).toBe(1)
    expect(handleListKeyDown(makeEvent('Enter', false), opts)).toBe(true)
    expect(selected).toEqual(['beta'])
  })

  it('localizes ConfirmDialog default Cancel/Confirm labels in French when lang is fr (#594)', async () => {
    const dir = fixtures.makeApp({
      'src/components/Del.tsx': `
        import { signal } from 'prunelle'
        import { ConfirmDialog } from ${JSON.stringify(UI_ENTRY)}
        export function Del() {
          const open = signal(false)
          return <ConfirmDialog open={open} title="Supprimer ?" onConfirm={() => {}} />
        }
      `,
      'src/routes/index.tsx': `
        import { Del } from '../components/Del'
        export default function Home() { return <main><Del /></main> }
      `,
    }, { prefix: 'prunelle-ui-confirm-fr-' })

    const plugins = [ui({ grammar: false })]
    await build({ root: dir, plugins, lang: 'fr-FR' })
    const app = await testApp({ root: dir, plugins, prebuilt: true, lang: 'fr-FR' })
    const html = await (await app.get('/')).text()
    expect(html).toContain('Annuler')
    expect(html).toContain('Confirmer')
    expect(html).not.toContain('>Cancel<')
    expect(html).not.toContain('>Confirm<')
  })
})

describe('TypeScript type check for Switch optional label (#599)', () => {
  it('rejects Switch without label, aria-label, or aria-labelledby', () => {
    const repoRoot = join(import.meta.dir, '../../..')
    const dir = fixtures.makeApp({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          noEmit: true,
          strict: true,
          jsx: 'react-jsx',
          jsxImportSource: 'prunelle',
          moduleResolution: 'bundler',
          target: 'esnext',
          module: 'esnext',
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          paths: {
            'prunelle': [join(repoRoot, 'packages/prunelle/src/index.ts')],
            'prunelle/jsx-runtime': [join(repoRoot, 'packages/prunelle/src/jsx-runtime.ts')],
          },
        },
        include: ['check.tsx'],
      }),
      'check.tsx': `
        import { Switch } from ${JSON.stringify(UI_ENTRY)}
        export const ok1 = () => <Switch name="a" label="Dark" />
        export const ok2 = () => <Switch name="b" aria-label="Dark" />
        export const ok3 = () => <Switch name="c" aria-labelledby="h1" />
        export const bad = () => <Switch name="d" />
      `,
    }, { prefix: 'prunelle-ui-switch-ts-' })

    const proc = Bun.spawnSync(
      ['bunx', 'tsc', '-p', join(dir, 'tsconfig.json')],
      { cwd: repoRoot },
    )
    const out = proc.stdout.toString() + proc.stderr.toString()
    expect(proc.exitCode).not.toBe(0)
    expect(out).toContain('check.tsx(6,')
    expect(out).not.toContain('check.tsx(3,')
    expect(out).not.toContain('check.tsx(4,')
    expect(out).not.toContain('check.tsx(5,')
  }, 30_000)
})
