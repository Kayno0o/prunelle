// Property tests for @prunellejs/ui: each property states an invariant a past fix restored, checked over random inputs and programs (#460).
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import fc from 'fast-check'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  findFirstEnabledIndex,
  findLastEnabledIndex,
  findNextEnabledIndex,
  handleListKeyDown,
  isDialogBackdropClick,
  navigateSafeHref,
  safeHref,
} from '../../ui/src/behaviors'
import {
  applyMove,
  boardKeyTarget,
  edgeScroll,
  insertionBar,
  keyTarget,
  moveItem,
  nearestBox,
  offsetOf,
  readingIndex,
  targetIndex,
} from '../../ui/src/dnd/geometry'
import { foldText } from '../../ui/src/fold'
import { LABELS as EN_DIALOG } from '../../ui/src/labels/en/dialog'
import { LABELS as EN_DND } from '../../ui/src/labels/en/dnd'
import { LABELS as EN_PALETTE } from '../../ui/src/labels/en/palette'
import { LABELS as EN_SELECT } from '../../ui/src/labels/en/select'
import { LABELS as EN_TABLE } from '../../ui/src/labels/en/table'
import { LABELS as EN_TOASTER } from '../../ui/src/labels/en/toaster'
import { LABELS as FR_DIALOG } from '../../ui/src/labels/fr/dialog'
import { LABELS as FR_DND } from '../../ui/src/labels/fr/dnd'
import { LABELS as FR_PALETTE } from '../../ui/src/labels/fr/palette'
import { LABELS as FR_SELECT } from '../../ui/src/labels/fr/select'
import { LABELS as FR_TABLE } from '../../ui/src/labels/fr/table'
import { LABELS as FR_TOASTER } from '../../ui/src/labels/fr/toaster'
import { isFrenchLocale } from '../../ui/src/locale'
import { FALLBACK_FILE, withPlatformFallback } from '../../ui/src/platform-fallback'
import {
  GRAMMAR_NAMES,
  renderGrammarBaseCss,
  renderGrammarCss,
  renderGrammarPartsCss,
  UI_COMPONENT_PARTS,
  UI_EXPORT_TO_PARTS,
} from '../../ui/src/plugin'
import { layoutStyle, safeCssLength } from '../../ui/src/static'
import { createUiPartScanner } from '../../ui/src/styles/scan'
import { createDataTable } from '../../ui/src/table-state'
import { createTabs } from '../../ui/src/tabs-state'
import { pauseToasts, resumeToasts, toast } from '../../ui/src/toast'
import { resolvePrunelleSpecifier } from '../src/build/resolve'
import { compileDom, compileSsr } from '../src/compiler/index'
import { effect, root, signal } from '../src/reactivity/index'
import type { GrammarName, UiComponentPart } from '../../ui/src/plugin'
import type { Tone } from '../../ui/src/static'

setDefaultTimeout(60_000)

const TOAST_KEY = Symbol.for('pru.ui.toasts')
const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const DOM_RUNTIME = join(import.meta.dir, '../src/dom/index.ts')
const SSR_RUNTIME = join(import.meta.dir, '../src/ssr/index.ts')
const REACTIVITY_RUNTIME = join(import.meta.dir, '../src/reactivity/index.ts')

function resetToastHost(): void {
  if (typeof document !== 'undefined')
    delete (document as unknown as Record<symbol, unknown>)[TOAST_KEY]
}

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

interface SsrHarness {
  renderField: (props: {
    id: string
    label: string
    hint?: string | undefined
    error?: string | undefined
    required?: boolean | undefined
    controlHtml: string
  }) => string
  renderButton: (props: {
    href?: string | undefined
    disabled?: boolean | undefined
    variant?: 'solid' | 'outline' | 'ghost' | undefined
    tone?: Tone | undefined
    size?: 'sm' | 'md' | 'lg' | undefined
    label: string
  }) => string
  renderMultiTabs: (instances: Array<{ ids: string[], label?: string | undefined }>) => string
  renderSelect: (props: {
    name?: string | undefined
    defaultValue?: string | undefined
    options: Array<{ value: string, label: string, disabled?: boolean | undefined }>
  }) => string
  renderDataTable: (props: {
    rows: Array<Record<string, string | number>>
    columns: Array<{ key: string, label: string }>
    rowKey?: string | undefined
    selectable?: boolean | undefined
  }) => string
  renderCommandPalette: (props: {
    items: Array<{ id: string, label: string, description?: string | undefined, group?: string | undefined }>
    shortcutKey?: string | undefined
    triggerLabel?: string | undefined
  }) => string
}

interface DomHarness {
  mount: typeof import('../src/dom/index').mount
  toast: typeof toast
  Toaster: (props?: { dismissLabel?: string | undefined }) => Node
  renderRequiredFieldSelect: (props: {
    id: string
    name: string
    options: Array<{ value: string, label: string }>
  }) => Node
  renderDataTableDom: (props: {
    rows: Array<Record<string, string | number>>
    columns: Array<{ key: string, label: string }>
    pageSize: number
  }) => Node
  renderCommandPaletteDom: (props: {
    items: Array<{ id: string, label: string, description?: string | undefined, group?: string | undefined, disabled?: boolean | undefined }>
  }) => Node
}

let ssrMod!: SsrHarness
let domMod!: DomHarness

beforeAll(async () => {
  GlobalRegistrator.register()
  HTMLElement.prototype.showPopover ??= function showPopover() {}

  const dir = makeTemp('prunelle-ui-props-')
  mkdirSync(join(dir, 'src'), { recursive: true })

  const ssrEntry = join(dir, 'src/ssr-harness.tsx')
  writeFileSync(ssrEntry, `
    import { renderOnServer } from ${JSON.stringify(REACTIVITY_RUNTIME)}
    import { raw, ssrChild } from ${JSON.stringify(SSR_RUNTIME)}
    import { Button, CommandPalette, DataTable, Field, Select, Tabs } from ${JSON.stringify(UI_ENTRY)}

    const render = (fn: () => unknown): string => renderOnServer(() => ssrChild(fn() as never))

    export function renderField(p: {
      id: string
      label: string
      hint?: string
      error?: string
      required?: boolean
      controlHtml: string
    }): string {
      return render(() => (
        <Field id={p.id} label={p.label} hint={p.hint} error={p.error} required={p.required}>
          {raw(p.controlHtml)}
        </Field>
      ))
    }

    export function renderButton(p: {
      href?: string
      disabled?: boolean
      variant?: 'solid' | 'outline' | 'ghost'
      tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
      size?: 'sm' | 'md' | 'lg'
      label: string
    }): string {
      return render(() => (
        <Button href={p.href} disabled={p.disabled} variant={p.variant} tone={p.tone} size={p.size}>
          {p.label}
        </Button>
      ))
    }

    export function renderMultiTabs(instances: Array<{ ids: string[], label?: string }>): string {
      return render(() => (
        <div>
          {instances.map((inst, idx) => (
            <Tabs
              key={idx}
              label={inst.label}
              items={inst.ids.map(id => ({ id, label: id, content: id }))}
            />
          ))}
        </div>
      ))
    }

    export function renderSelect(p: {
      name?: string
      defaultValue?: string
      options: Array<{ value: string, label: string, disabled?: boolean }>
    }): string {
      return render(() => <Select name={p.name} defaultValue={p.defaultValue} options={p.options} />)
    }

    export function renderDataTable(p: {
      rows: Array<Record<string, string | number>>
      columns: Array<{ key: string, label: string }>
      rowKey?: string
      selectable?: boolean
    }): string {
      return render(() => <DataTable rows={p.rows} columns={p.columns} rowKey={p.rowKey} selectable={p.selectable} />)
    }

    export function renderCommandPalette(p: {
      items: Array<{ id: string, label: string, description?: string, group?: string }>
      shortcutKey?: string
      triggerLabel?: string
    }): string {
      return render(() => <CommandPalette items={p.items} shortcutKey={p.shortcutKey} triggerLabel={p.triggerLabel} />)
    }
  `)

  const domEntry = join(dir, 'src/dom-harness.tsx')
  writeFileSync(domEntry, `
    export { mount } from ${JSON.stringify(DOM_RUNTIME)}
    export { toast, Toaster } from ${JSON.stringify(UI_ENTRY)}
    import { CommandPalette, DataTable, Field, Select } from ${JSON.stringify(UI_ENTRY)}

    export function renderRequiredFieldSelect(p: {
      id: string
      name: string
      options: Array<{ value: string, label: string }>
    }) {
      return (
        <form>
          <Field id={p.id} label="Choice" required>
            <Select name={p.name} options={p.options} />
          </Field>
        </form>
      )
    }

    export function renderDataTableDom(p: {
      rows: Array<Record<string, string | number>>
      columns: Array<{ key: string, label: string }>
      pageSize: number
    }) {
      return <DataTable rows={p.rows} columns={p.columns} pageSize={p.pageSize} />
    }

    export function renderCommandPaletteDom(p: {
      items: Array<{ id: string, label: string, description?: string, group?: string, disabled?: boolean }>
    }) {
      return <CommandPalette items={p.items} />
    }
  `)

  const makePlugin = (name: string, compiler: typeof compileSsr | typeof compileDom) => ({
    name,
    setup(b: import('bun').PluginBuilder) {
      b.onResolve({ filter: /^prunelle(?:\/|$)/ }, (args) => {
        const resolved = resolvePrunelleSpecifier(args.path)
        return resolved !== undefined ? { path: resolved } : undefined
      })
      b.onLoad({ filter: /\.tsx$/ }, async (args) => {
        const src = await Bun.file(args.path).text()
        return { contents: compiler(args.path, src).code, loader: 'ts' as const }
      })
    },
  })

  const [ssrRes, domRes] = await Promise.all([
    Bun.build({
      entrypoints: [ssrEntry],
      outdir: join(dir, 'out-ssr'),
      target: 'bun',
      format: 'esm',
      minify: false,
      plugins: [makePlugin('compile-ui-props-ssr', compileSsr)],
    }),
    Bun.build({
      entrypoints: [domEntry],
      outdir: join(dir, 'out-dom'),
      target: 'browser',
      format: 'esm',
      minify: false,
      plugins: [makePlugin('compile-ui-props-dom', compileDom)],
    }),
  ])

  if (!ssrRes.success)
    throw new Error(ssrRes.logs.map(l => l.message).join('\n'))
  if (!domRes.success)
    throw new Error(domRes.logs.map(l => l.message).join('\n'))

  ssrMod = await import(ssrRes.outputs[0]!.path) as SsrHarness
  domMod = await import(domRes.outputs[0]!.path) as DomHarness
})

afterAll(async () => {
  resetToastHost()
  await GlobalRegistrator.unregister()
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('foldText strips combining diacritics and folds case idempotently (d63837e)', () => {
  const accentedChars = fc.constantFrom(
    'a', 'e', 'i', 'o', 'u', 'c', 'n', 'A', 'E', 'O', 'U', 'C', 'N',
    'é', 'É', 'è', 'È', 'ê', 'ë', 'à', 'À', 'â', 'ç', 'Ç', 'ô', 'ù', 'ü', 'Ü', 'ñ', 'Ñ', ' ', '-', '0', '9',
  )
  const textArb = fc.array(accentedChars, { maxLength: 20 }).map(cs => cs.join(''))
  const baseLetters = fc.array(fc.constantFrom('a', 'e', 'i', 'o', 'u', 'c', 'n', 'A', 'E', 'C'), { minLength: 1, maxLength: 12 })
  const combiningMark = fc.constantFrom('\u0300', '\u0301', '\u0302', '\u0303', '\u0308', '\u0327')

  test('foldText is idempotent, removes all combining marks, and equates accented forms with their base', () => {
    fc.assert(fc.property(textArb, baseLetters, fc.array(combiningMark, { minLength: 1, maxLength: 4 }), (s, letters, marks) => {
      const folded = foldText(s)
      expect(foldText(folded)).toBe(folded)
      expect(/\p{M}/u.test(folded)).toBe(false)
      expect(folded).toBe(foldText(s.toUpperCase()))
      expect(folded).toBe(foldText(s.toLowerCase()))

      const base = letters.join('')
      const decorated = letters.map((ch, i) => ch + marks[i % marks.length]!).join('')
      expect(foldText(decorated)).toBe(foldText(base))
    }), { numRuns: 150 })
  })
})

describe('createDataTable matches a reference filter, sort, pagination and O(1) selection model (4489ae8, dfc8314, 8184e45, d63837e)', () => {
  interface Row {
    id: number
    name: string
    score: number | undefined
    code: string
  }

  const namePool = ['Émile', 'emile', 'Albert', 'àlbert', 'Zoé', 'Çédric', 'Item 2', 'Item 10', 'Item 1', 'Alpha']
  const rowArb = (id: number): fc.Arbitrary<Row> => fc.record({
    id: fc.constant(id),
    name: fc.constantFrom(...namePool),
    score: fc.oneof({ weight: 4, arbitrary: fc.integer({ min: -20, max: 100 }) }, { weight: 1, arbitrary: fc.constant(undefined) }),
    code: fc.constantFrom('a1', 'a2', 'a10', 'b1', 'b2', 'B10', 'é1', 'e2'),
  })

  const rowListArb = fc.uniqueArray(fc.integer({ min: 1, max: 14 }), { maxLength: 10 })
    .chain(ids => fc.tuple(...ids.map(rowArb)).map(rows => rows as Row[]))

  type Op =
    | { t: 'query', q: string }
    | { t: 'sort', col: keyof Row }
    | { t: 'page', n: number }
    | { t: 'toggleSelect', key: number }
    | { t: 'setSelected', keys: number[], on: boolean }
    | { t: 'clear' }
    | { t: 'replaceRows', rows: Row[] }

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ t: fc.constant('query' as const), q: fc.constantFrom('', '  ', 'emile', 'ÉMILE', 'item', 'al', 'cedric', 'zoe', 'nope') }),
    fc.record({ t: fc.constant('sort' as const), col: fc.constantFrom<keyof Row>('id', 'name', 'score', 'code') }),
    fc.record({ t: fc.constant('page' as const), n: fc.oneof(fc.integer({ min: -3, max: 10 }), fc.constantFrom(1.9, 2.5, 0.1)) }),
    fc.record({ t: fc.constant('toggleSelect' as const), key: fc.integer({ min: 1, max: 14 }) }),
    fc.record({ t: fc.constant('setSelected' as const), keys: fc.array(fc.integer({ min: 1, max: 14 }), { maxLength: 6 }), on: fc.boolean() }),
    fc.constant({ t: 'clear' as const }),
    fc.record({ t: fc.constant('replaceRows' as const), rows: rowListArb }),
  )

  const refCollator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
  const refCompare = (a: unknown, b: unknown): number => {
    if (typeof a === 'number' && typeof b === 'number')
      return a - b
    return refCollator.compare(String(a), String(b))
  }

  test('after any sequence of filter, sort, page, selection and data changes, state and onSelect match the reference model', () => {
    fc.assert(fc.property(rowListArb, fc.integer({ min: 1, max: 5 }), fc.array(opArb, { maxLength: 18 }), (initial, pageSize, ops) => {
      const rowsSig = signal<Row[]>(initial)
      const selectEvents: Array<Array<string | number>> = []
      const refEvents: Array<Array<string | number>> = []

      const prevLang = document.documentElement.lang
      document.documentElement.lang = 'en'
      try {
        root((dispose) => {
          const table = createDataTable<Row>({
            rows: () => rowsSig.value,
            getKey: r => r.id,
            searchText: r => `${r.name} ${r.code}`,
            pageSize,
            locale: 'en',
            onSelect: keys => selectEvents.push(keys),
          })

          let refRows = initial
          let refQuery = ''
          let refSortBy: keyof Row | undefined
          let refSortDir: 'asc' | 'desc' = 'asc'
          let refRawPage = 1
          let refSelected = new Set<number>()

          const computeRef = () => {
            const q = foldText(refQuery.trim())
            let list = q === '' ? [...refRows] : refRows.filter(r => foldText(`${r.name} ${r.code}`).includes(q))
            if (refSortBy !== undefined) {
              const col = refSortBy
              const mul = refSortDir === 'asc' ? 1 : -1
              list = list.sort((a, b) => {
                const av = a[col]
                const bv = b[col]
                return av === bv ? 0 : av == null ? 1 : bv == null ? -1 : refCompare(av, bv) * mul
              })
            }
            const total = Math.max(1, Math.ceil(list.length / pageSize))
            const page = Math.min(Math.max(1, refRawPage), total)
            const start = (page - 1) * pageSize
            return { list, total, page, visible: list.slice(start, start + pageSize) }
          }

          const refSetSelected = (keys: readonly number[], on: boolean) => {
            const next = new Set(refSelected)
            let changed = false
            for (const k of keys) {
              if (next.has(k) !== on)
                changed = true
              if (on)
                next.add(k)
              else
                next.delete(k)
            }
            if (!changed)
              return
            refSelected = next
            refEvents.push([...next])
          }

          for (const op of ops) {
            switch (op.t) {
              case 'query':
                table.query.value = op.q
                refQuery = op.q
                break
              case 'sort':
                table.toggleSort(op.col)
                if (refSortBy === op.col) {
                  refSortDir = refSortDir === 'asc' ? 'desc' : 'asc'
                }
                else {
                  refSortBy = op.col
                  refSortDir = 'asc'
                }
                break
              case 'page': {
                const beforeTotal = computeRef().total
                table.page.value = op.n
                refRawPage = Math.min(Math.max(1, Math.trunc(op.n)), beforeTotal)
                break
              }
              case 'toggleSelect':
                table.toggleSelect(op.key)
                refSetSelected([op.key], !refSelected.has(op.key))
                break
              case 'setSelected':
                table.setSelected(op.keys, op.on)
                refSetSelected(op.keys, op.on)
                break
              case 'clear':
                table.clearSelection()
                if (refSelected.size > 0) {
                  refSelected = new Set()
                  refEvents.push([])
                }
                break
              case 'replaceRows': {
                rowsSig.value = op.rows
                refRows = op.rows
                const liveKeys = new Set(refRows.map(r => r.id))
                const gone = [...refSelected].filter(k => !liveKeys.has(k))
                if (gone.length > 0)
                  refSetSelected(gone, false)
                break
              }
            }

            const expected = computeRef()
            expect(table.filtered.value.map(r => r.id)).toEqual(expected.list.map(r => r.id))
            expect(table.totalPages.value).toBe(expected.total)
            expect(table.page.value).toBe(expected.page)
            expect(table.page.peek()).toBe(expected.page)
            expect(table.visible.value.map(r => r.id)).toEqual(expected.visible.map(r => r.id))
            expect(table.visible.value.length).toBeLessThanOrEqual(pageSize)
            expect([...table.selected.value]).toEqual([...refSelected])
            for (const row of refRows)
              expect(table.isSelected(row.id)).toBe(refSelected.has(row.id))
            expect(selectEvents).toEqual(refEvents)
          }

          dispose()
        })
      }
      finally {
        document.documentElement.lang = prevLang
      }
    }), { numRuns: 80 })
  })

  test('selection updates notify only rows whose membership flipped (O(1) per-row signals)', () => {
    type SelOp =
      | { t: 'toggle', k: number }
      | { t: 'batch', keys: number[], on: boolean }
      | { t: 'clear' }

    const selOpArb: fc.Arbitrary<SelOp> = fc.oneof(
      fc.record({ t: fc.constant('toggle' as const), k: fc.nat(11) }),
      fc.record({ t: fc.constant('batch' as const), keys: fc.array(fc.nat(11), { maxLength: 6 }), on: fc.boolean() }),
      fc.constant({ t: 'clear' as const }),
    )

    fc.assert(fc.property(fc.array(selOpArb, { minLength: 1, maxLength: 15 }), (ops) => {
      const rows = Array.from({ length: 12 }, (_, id) => ({ id, name: `Row ${id}` }))
      root((dispose) => {
        const table = createDataTable({ rows: () => rows, getKey: r => r.id })
        const runs = new Array<number>(rows.length).fill(0)
        for (const r of rows) {
          effect(() => {
            void table.isSelected(r.id)
            runs[r.id]!++
          })
        }
        expect(runs.every(c => c === 1)).toBe(true)

        for (const op of ops) {
          const beforeSel = new Set(table.selected.peek())
          const beforeRuns = [...runs]
          if (op.t === 'toggle')
            table.toggleSelect(op.k)
          else if (op.t === 'batch')
            table.setSelected(op.keys, op.on)
          else
            table.clearSelection()

          const afterSel = table.selected.peek()
          for (const r of rows) {
            const flipped = beforeSel.has(r.id) !== afterSel.has(r.id)
            expect(runs[r.id]! - beforeRuns[r.id]!).toBe(flipped ? 1 : 0)
          }
        }
        dispose()
      })
    }), { numRuns: 80 })
  })
})

describe('toast timers preserve danger toasts, pause with time left, and cancel cleanly on dismiss or clear (dfc8314, ac8e453)', () => {
  interface VirtualTimer {
    id: number
    at: number
    fn: () => void
  }

  function withVirtualClock<T>(run: (clock: { advance: (ms: number) => void, pending: () => number }) => T): T {
    let now = 10_000
    let nextHandle = 1
    const timers = new Map<number, VirtualTimer>()
    const origNow = Date.now
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout

    Date.now = () => now
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = nextHandle++
      timers.set(id, { id, at: now + Math.max(0, ms ?? 0), fn })
      return id as unknown as ReturnType<typeof setTimeout>
    }) as typeof setTimeout
    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined)
        timers.delete(handle as unknown as number)
    }) as typeof clearTimeout

    const advance = (ms: number) => {
      const target = now + ms
      while (true) {
        let next: VirtualTimer | undefined
        for (const t of timers.values()) {
          if (t.at <= target && (next === undefined || t.at < next.at || (t.at === next.at && t.id < next.id)))
            next = t
        }
        if (next === undefined)
          break
        timers.delete(next.id)
        now = next.at
        next.fn()
      }
      now = target
    }

    try {
      return run({ advance, pending: () => timers.size })
    }
    finally {
      toast.clear()
      resetToastHost()
      Date.now = origNow
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  }

  type Method = 'show' | 'info' | 'success' | 'warning' | 'danger' | 'error'
  type Op =
    | { t: 'push', method: Method, title: string, desc?: string | undefined, dur?: number | undefined }
    | { t: 'advance', ms: number }
    | { t: 'pause' }
    | { t: 'resume' }
    | { t: 'dismiss', slot: number }
    | { t: 'clear' }

  const shortText = fc.string({ minLength: 0, maxLength: 300 })
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      t: fc.constant('push' as const),
      method: fc.constantFrom<Method>('show', 'info', 'success', 'warning', 'danger', 'error'),
      title: shortText,
      desc: fc.option(shortText, { nil: undefined }),
      dur: fc.option(fc.constantFrom(0, -100, 1000, 5000, 12_000), { nil: undefined }),
    }),
    fc.record({
      t: fc.constant('advance' as const),
      ms: fc.oneof(
        { weight: 3, arbitrary: fc.integer({ min: 100, max: 2500 }) },
        { weight: 1, arbitrary: fc.integer({ min: 2501, max: 16_000 }) },
      ),
    }),
    fc.constant({ t: 'pause' as const }),
    fc.constant({ t: 'resume' as const }),
    fc.record({ t: fc.constant('dismiss' as const), slot: fc.nat(5) }),
    fc.constant({ t: 'clear' as const }),
  )

  const toneOf: Record<Method, Tone> = {
    show: 'neutral',
    info: 'accent',
    success: 'success',
    warning: 'warning',
    danger: 'danger',
    error: 'danger',
  }

  interface RefToast {
    id: string
    tone: Tone
    title: string
    description: string | undefined
    left: number | null
    running: boolean
  }

  test('any sequence of pushes, pauses, resumes, time advances, dismisses and clears matches the remaining-time model', () => {
    fc.assert(fc.property(fc.array(opArb, { minLength: 1, maxLength: 20 }), (ops) => {
      withVirtualClock((clock) => {
        resetToastHost()
        const model: RefToast[] = []

        for (const op of ops) {
          switch (op.t) {
            case 'push': {
              const id = toast[op.method](op.title, op.desc, op.dur)
              const tone = toneOf[op.method]
              const expectedDur = op.dur !== undefined
                ? op.dur
                : tone === 'danger'
                  ? 0
                  : Math.min(15_000, Math.max(4500, 1000 + (op.title.length + (op.desc?.length ?? 0)) * 60))
              model.push({
                id,
                tone,
                title: op.title,
                description: op.desc,
                left: expectedDur > 0 ? expectedDur : null,
                running: expectedDur > 0,
              })
              break
            }
            case 'advance': {
              clock.advance(op.ms)
              for (let i = model.length - 1; i >= 0; i--) {
                const item = model[i]!
                if (item.running && item.left !== null) {
                  if (item.left <= op.ms)
                    model.splice(i, 1)
                  else
                    item.left -= op.ms
                }
              }
              break
            }
            case 'pause': {
              pauseToasts()
              for (const item of model)
                item.running = false
              break
            }
            case 'resume': {
              resumeToasts()
              for (const item of model) {
                if (item.left !== null)
                  item.running = true
              }
              break
            }
            case 'dismiss': {
              const victim = model[op.slot]
              const id = victim?.id ?? 'non-existent'
              toast.dismiss(id)
              if (victim !== undefined)
                model.splice(op.slot, 1)
              break
            }
            case 'clear': {
              toast.clear()
              model.length = 0
              break
            }
          }

          expect(toast.items.value.map(x => ({ id: x.id, tone: x.tone, title: x.title, description: x.description }))).toEqual(
            model.map(x => ({ id: x.id, tone: x.tone, title: x.title, description: x.description })),
          )
          const expectedRunning = model.filter(x => x.running).length
          expect(clock.pending()).toBe(expectedRunning)
        }

        // Advancing far into the future expires all remaining running timers, while danger/paused toasts stay.
        clock.advance(60_000)
        const survivors = model.filter(x => !x.running)
        expect(toast.items.value.map(x => x.id)).toEqual(survivors.map(x => x.id))
        expect(clock.pending()).toBe(0)
      })
    }), { numRuns: 150 })
  })

  test('pausing (even repeatedly) preserves exact remaining time across arbitrary elapsed intervals', () => {
    fc.assert(fc.property(
      fc.integer({ min: 500, max: 15_000 }),
      fc.integer({ min: 1, max: 498 }),
      fc.integer({ min: 100, max: 20_000 }),
      fc.integer({ min: 100, max: 20_000 }),
      (dur, elapsed, pausedWait1, pausedWait2) => {
        withVirtualClock((clock) => {
          resetToastHost()
          const id = toast.show('Notice', undefined, dur)
          clock.advance(elapsed)
          pauseToasts()
          clock.advance(pausedWait1)
          // Second pause while already paused must not subtract pausedWait1 from remaining time.
          pauseToasts()
          clock.advance(pausedWait2)
          expect(toast.items.value.map(x => x.id)).toEqual([id])

          const remaining = dur - elapsed
          resumeToasts()
          clock.advance(remaining - 1)
          expect(toast.items.value.map(x => x.id)).toEqual([id])
          clock.advance(1)
          expect(toast.items.value).toEqual([])
        })
      },
    ), { numRuns: 100 })
  })
})

describe('safeHref, navigateSafeHref, list keyboard navigation, backdrop clicks and createTabs preserve their invariants (85be865, 4489ae8, dfc8314, 24b0a4e)', () => {
  const controlChar = fc.constantFrom('\x00', '\x07', '\t', '\n', '\r', ' ', '\x1F', '\x7F')
  const unsafeScheme = fc.constantFrom('javascript', 'vbscript', 'data')

  test('safeHref rejects obfuscated dangerous schemes and accepts safe URLs trimmed', () => {
    fc.assert(fc.property(
      unsafeScheme,
      fc.array(fc.boolean(), { minLength: 10, maxLength: 10 }),
      fc.array(controlChar, { maxLength: 4 }),
      fc.string({ maxLength: 20 }),
      (scheme, caseMask, noise, payload) => {
        const mixed = [...scheme].map((ch, i) => (caseMask[i % caseMask.length] ? ch.toUpperCase() : ch)).join('')
        const obfuscated = noise.slice(0, 2).join('') + mixed.slice(0, 3) + noise.join('') + mixed.slice(3) + noise.slice(2).join('') + ':' + payload
        expect(safeHref(obfuscated)).toBeUndefined()
      },
    ), { numRuns: 150 })

    const safePrefix = fc.constantFrom('https://example.com/', 'http://localhost/', 'mailto:user@example.com', '/', '#', '?q=', './rel/')
    const safeTail = fc.stringMatching(/^[a-zA-Z0-9._~/?#&=-]{0,20}$/)
    const pad = fc.array(fc.constantFrom(' ', '\t', '\n'), { maxLength: 3 }).map(a => a.join(''))

    fc.assert(fc.property(pad, safePrefix, safeTail, pad, (lead, prefix, tail, trail) => {
      expect(safeHref(`${lead}${prefix}${tail}${trail}`)).toBe(`${prefix}${tail}`)
    }), { numRuns: 120 })

    expect(safeHref(undefined)).toBeUndefined()
    expect(safeHref('   \t\n  ')).toBeUndefined()
  })

  test('navigateSafeHref dispatches exactly one anchor click, cleans up the anchor, and rejects unsafe URLs', () => {
    const safePath = fc.stringMatching(/^\/[a-z0-9/-]{0,20}$/)
    fc.assert(fc.property(safePath, (path) => {
      let clicks = 0
      let clickedHref = ''
      const onClick = (e: Event) => {
        clicks++
        clickedHref = (e.target as HTMLAnchorElement).getAttribute('href') ?? ''
        e.preventDefault()
      }
      const beforeChildren = document.body.children.length
      document.body.addEventListener('click', onClick)
      try {
        expect(navigateSafeHref(`  ${path}  `)).toBe(true)
        expect(clicks).toBe(1)
        expect(clickedHref).toBe(path)
        expect(document.body.children.length).toBe(beforeChildren)
        expect(navigateSafeHref('java\tscript:alert(1)')).toBe(false)
        expect(clicks).toBe(1)
      }
      finally {
        document.body.removeEventListener('click', onClick)
      }
    }), { numRuns: 60 })
  })

  test('findNextEnabledIndex and handleListKeyDown never land on or select disabled items', () => {
    interface Entry { id: number, disabled: boolean }
    const entriesArb = fc.array(fc.boolean(), { maxLength: 12 }).map(flags => flags.map((disabled, id) => ({ id, disabled })))
    const keyArb = fc.constantFrom('ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ', 'Escape', 'Tab', 'a')

    fc.assert(fc.property(
      entriesArb,
      fc.integer({ min: -2, max: 14 }),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.array(keyArb, { maxLength: 16 }),
      (items, startIdx, selectOnSpace, homeEnd, closeOnTab, keys) => {
        const isDisabled = (e: Entry) => e.disabled
        const enabledIndices = items.map((e, i) => (e.disabled ? -1 : i)).filter(i => i !== -1)

        expect(findFirstEnabledIndex(items, isDisabled)).toBe(enabledIndices[0] ?? -1)
        expect(findLastEnabledIndex(items, isDisabled)).toBe(enabledIndices.at(-1) ?? -1)

        // Repeated +1 stepping cycles through every enabled item in order without skipping or hitting disabled ones.
        if (enabledIndices.length > 0) {
          let cur = findNextEnabledIndex(items, -1, 1, isDisabled)
          const visited: number[] = []
          for (let step = 0; step < enabledIndices.length; step++) {
            expect(items[cur]!.disabled).toBe(false)
            visited.push(cur)
            cur = findNextEnabledIndex(items, cur, 1, isDisabled)
          }
          expect(visited).toEqual(enabledIndices)
          expect(cur).toBe(enabledIndices[0]!)
        }
        else {
          expect(findNextEnabledIndex(items, startIdx, 1, isDisabled)).toBe(-1)
          expect(findNextEnabledIndex(items, startIdx, -1, isDisabled)).toBe(-1)
        }

        const active = signal(startIdx)
        const selected: Entry[] = []
        const closes: Array<boolean | undefined> = []

        for (const key of keys) {
          const prevIdx = active.peek()
          const evt = new KeyboardEvent('keydown', { key, cancelable: true })
          const handled = handleListKeyDown(evt, {
            items: () => items,
            activeIndex: active,
            isDisabled,
            onSelect: item => selected.push(item),
            onClose: rf => closes.push(rf),
            selectOnSpace,
            homeEnd,
            closeOnTab,
          })

          if (key === 'ArrowDown' || key === 'ArrowUp') {
            expect(handled).toBe(true)
            expect(evt.defaultPrevented).toBe(true)
            if (enabledIndices.length === 0)
              expect(active.peek()).toBe(-1)
            else
              expect(items[active.peek()]!.disabled).toBe(false)
          }
          else if (key === 'Home' || key === 'End') {
            if (homeEnd) {
              expect(handled).toBe(true)
              expect(active.peek()).toBe(key === 'Home' ? (enabledIndices[0] ?? -1) : (enabledIndices.at(-1) ?? -1))
            }
            else {
              expect(handled).toBe(false)
              expect(active.peek()).toBe(prevIdx)
            }
          }
          else if (key === 'Escape') {
            expect(handled).toBe(true)
            expect(closes.at(-1)).toBe(true)
          }
          else if (key === 'Tab') {
            expect(handled).toBe(closeOnTab)
            if (closeOnTab)
              expect(closes.at(-1)).toBe(false)
          }
          else if (key === 'Enter' || (selectOnSpace && key === ' ')) {
            const valid = prevIdx >= 0 && prevIdx < items.length && !items[prevIdx]!.disabled
            expect(handled).toBe(valid)
            if (valid)
              expect(selected.at(-1)).toBe(items[prevIdx]!)
          }
          else {
            expect(handled).toBe(false)
          }
        }

        expect(selected.every(s => !s.disabled)).toBe(true)
      },
    ), { numRuns: 120 })
  })

  test('isDialogBackdropClick is true iff target is the dialog and the click falls outside its rect', () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 300 }),
      fc.integer({ min: 0, max: 300 }),
      fc.integer({ min: 1, max: 400 }),
      fc.integer({ min: 1, max: 400 }),
      fc.constantFrom<'left-1' | 'left' | 'right' | 'right+1' | 'rand'>('left-1', 'left', 'right', 'right+1', 'rand'),
      fc.constantFrom<'top-1' | 'top' | 'bottom' | 'bottom+1' | 'rand'>('top-1', 'top', 'bottom', 'bottom+1', 'rand'),
      fc.integer({ min: -50, max: 750 }),
      fc.integer({ min: -50, max: 750 }),
      fc.boolean(),
      (left, top, width, height, xMode, yMode, randX, randY, targetIsDialog) => {
        const clientX = xMode === 'left-1' ? left - 1 : xMode === 'left' ? left : xMode === 'right' ? left + width : xMode === 'right+1' ? left + width + 1 : randX
        const clientY = yMode === 'top-1' ? top - 1 : yMode === 'top' ? top : yMode === 'bottom' ? top + height : yMode === 'bottom+1' ? top + height + 1 : randY
        const dialog = document.createElement('dialog')
        const child = document.createElement('div')
        dialog.appendChild(child)
        dialog.getBoundingClientRect = () => new DOMRect(left, top, width, height)

        const e = { target: targetIsDialog ? dialog : child, clientX, clientY } as unknown as MouseEvent
        const outside = clientX < left || clientX > left + width || clientY < top || clientY > top + height
        expect(isDialogBackdropClick(e, dialog)).toBe(targetIsDialog && outside)
        expect(isDialogBackdropClick(e, undefined)).toBe(false)
      },
    ), { numRuns: 150 })
  })

  test('createTabs wraps ArrowLeft/ArrowRight, jumps Home/End, and activates exactly one tab', () => {
    const idsArb = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/), { minLength: 1, maxLength: 8 })
    const keyArb = fc.constantFrom('ArrowRight', 'ArrowLeft', 'Home', 'End', 'Enter', 'Tab')

    fc.assert(fc.property(idsArb, fc.nat(7), fc.array(keyArb, { maxLength: 16 }), (ids, startSlot, keys) => {
      const startIdx = startSlot % ids.length
      const tabs = createTabs(ids[startIdx]!)
      let refIdx = startIdx

      for (const key of keys) {
        const evt = new KeyboardEvent('keydown', { key, cancelable: true })
        tabs.onKeyDown(evt, ids)

        if (key === 'ArrowRight') {
          refIdx = (refIdx + 1) % ids.length
          expect(evt.defaultPrevented).toBe(true)
        }
        else if (key === 'ArrowLeft') {
          refIdx = (refIdx - 1 + ids.length) % ids.length
          expect(evt.defaultPrevented).toBe(true)
        }
        else if (key === 'Home') {
          refIdx = 0
          expect(evt.defaultPrevented).toBe(true)
        }
        else if (key === 'End') {
          refIdx = ids.length - 1
          expect(evt.defaultPrevented).toBe(true)
        }
        else {
          expect(evt.defaultPrevented).toBe(false)
        }

        expect(tabs.active.value).toBe(ids[refIdx]!)
        const activeIds = ids.filter(id => tabs.isActive(id))
        expect(activeIds).toEqual([ids[refIdx]!])
      }
    }), { numRuns: 100 })
  })
})

describe('safeCssLength and layoutStyle reject unsafe CSS values while preserving balanced lengths (dfc8314)', () => {
  const safeAtom = fc.oneof(
    fc.integer({ min: 0, max: 999 }).map(n => `${n}px`),
    fc.integer({ min: 1, max: 20 }).map(n => `${n}rem`),
    fc.integer({ min: 1, max: 100 }).map(n => `${n}%`),
    fc.constantFrom('auto', '1fr', 'min-content', 'clamp(1rem, 2vw, 3rem)', 'calc(100% - 2rem)', 'min(50ch, calc(100% - 1rem))'),
  )
  const forbiddenChar = fc.constantFrom(';', '{', '}', '\r', '\n', '\f', '\\', '"', '\'', '`', '<', '>')
  const forbiddenToken = fc.constantFrom('/*', '*/', 'url(x)', 'URL(x)', 'expression(1)', 'image-set(a)')
  const unbalanced = fc.constantFrom('(1rem', '1rem)', ')1rem(', 'clamp((1rem)', 'calc(1px))')

  test('safeCssLength accepts balanced safe lengths and rejects injection chars, banned functions and unbalanced parens', () => {
    fc.assert(fc.property(safeAtom, (val) => {
      expect(safeCssLength(`  ${val}  `)).toBe(val)
    }), { numRuns: 100 })

    fc.assert(fc.property(safeAtom, forbiddenChar, safeAtom, (a, bad, b) => {
      expect(safeCssLength(`${a}${bad}${b}`)).toBeUndefined()
    }), { numRuns: 100 })

    fc.assert(fc.property(safeAtom, forbiddenToken, safeAtom, (a, bad, b) => {
      expect(safeCssLength(bad)).toBeUndefined()
      expect(safeCssLength(`${a} ${bad} ${b}`)).toBeUndefined()
    }), { numRuns: 100 })

    fc.assert(fc.property(unbalanced, (bad) => {
      expect(safeCssLength(bad)).toBeUndefined()
    }), { numRuns: 30 })

    fc.assert(fc.property(safeAtom, fc.oneof(forbiddenChar, forbiddenToken), fc.oneof(fc.constant(undefined), fc.constant('color:red'), fc.constant({ color: 'red' })), (good, bad, userStyle) => {
      const merged = layoutStyle({ '--ui-gap': good, '--ui-min': `1rem ${bad} 2rem` }, userStyle)
      if (typeof merged === 'string') {
        expect(merged).toContain(`--ui-gap:${good}`)
        expect(merged).not.toContain('--ui-min')
      }
      else {
        expect(merged).toBeDefined()
        expect(merged?.['--ui-gap']).toBe(good)
        expect(merged?.['--ui-min']).toBeUndefined()
      }
    }), { numRuns: 80 })
  })
})

describe('Field HTML wiring, Button disabled links, Tabs IDs, Select SSR, DataTable, CommandPalette and Toaster hold over arbitrary inputs (4489ae8, dfc8314, 2dac379, 8184e45, d63837e, e24ae23, 563e002, a1976cf, 940cd5e, 96a5f8d, fd5521f, 4ea661f, 53c67ce)', () => {
  const idArb = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}$/)
  const wordArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,14}$/)

  test('Field wires attributes strictly by name, tolerates > in quotes, skips hidden inputs, and merges hint + error aria-describedby', () => {
    const controlKind = fc.constantFrom('input', 'textarea', 'select', 'combobox')
    const idMode = fc.constantFrom('none', 'pru', 'custom')

    fc.assert(fc.property(
      idArb,
      fc.option(wordArb, { nil: undefined }),
      fc.option(wordArb, { nil: undefined }),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.option(idArb, { nil: undefined }),
      controlKind,
      idMode,
      (fieldId, hint, error, required, leadingHidden, addDecoys, existingDesc, kind, mode) => {
        const decoys = addDecoys
          ? ' data-id="decoy" data-type="hidden" data-required="true" placeholder="x > 0 && id=fake"'
          : ''
        const idAttr = mode === 'pru' ? ' id="pru-auto-1"' : mode === 'custom' ? ' id="keep-me"' : ''
        const descAttr = existingDesc ? ` aria-describedby="${existingDesc}"` : ''
        const prefix = leadingHidden ? '<input type="hidden" name="csrf" value="1" />' : ''
        const ctrl = kind === 'input'
          ? `<input name="v"${idAttr}${decoys}${descAttr} />`
          : kind === 'textarea'
            ? `<textarea name="v"${idAttr}${decoys}${descAttr}></textarea>`
            : kind === 'select'
              ? `<select name="v"${idAttr}${decoys}${descAttr}><option>A</option></select>`
              : `<div role="combobox"${idAttr}${decoys}${descAttr}></div>`

        const html = ssrMod.renderField({ id: fieldId, label: 'Label', hint, error, required, controlHtml: `${prefix}${ctrl}` })
        const host = document.createElement('div')
        host.innerHTML = html

        const label = host.querySelector('label[data-part="label"]')
        expect(label?.getAttribute('for')).toBe(fieldId)

        if (leadingHidden) {
          const hiddenInput = host.querySelector('input[type="hidden"]')
          expect(hiddenInput?.getAttribute('id')).toBeNull()
          expect(hiddenInput?.hasAttribute('required')).toBe(false)
        }

        const targetSel = kind === 'combobox' ? '[role="combobox"]' : kind === 'input' ? 'input:not([type="hidden"])' : kind
        const target = host.querySelector(targetSel)
        expect(target).not.toBeNull()

        const expectedId = mode === 'custom' ? 'keep-me' : fieldId
        expect(target!.getAttribute('id')).toBe(expectedId)

        if (addDecoys)
          expect(target!.getAttribute('placeholder')).toBe('x > 0 && id=fake')

        const expectedDescTokens = [existingDesc, error ? `${fieldId}-error` : undefined, hint ? `${fieldId}-hint` : undefined]
          .filter((t): t is string => Boolean(t))
        const uniqueExpectedDesc = [...new Set(expectedDescTokens)]
        const actualDesc = (target!.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
        expect(actualDesc).toEqual(uniqueExpectedDesc)

        expect(target!.getAttribute('aria-invalid')).toBe(error ? 'true' : null)
        expect(Boolean(host.querySelector(`[data-part="hint"][id="${fieldId}-hint"]`))).toBe(Boolean(hint))
        expect(Boolean(host.querySelector(`[data-part="error"][id="${fieldId}-error"][role="alert"]`))).toBe(Boolean(error))

        const isNative = kind !== 'combobox'
        expect(target!.hasAttribute('required')).toBe(required && isNative)
        expect(target!.getAttribute('aria-required')).toBe(required ? 'true' : null)
      },
    ), { numRuns: 100 })
  })

  test('disabled link Buttons drop href and set aria-disabled="true", while enabled links keep href', () => {
    fc.assert(fc.property(
      fc.option(fc.stringMatching(/^\/[a-z0-9/]{1,12}$/), { nil: undefined }),
      fc.boolean(),
      fc.option(fc.constantFrom<'solid' | 'outline' | 'ghost'>('solid', 'outline', 'ghost'), { nil: undefined }),
      fc.option(fc.constantFrom<Tone>('neutral', 'accent', 'success', 'warning', 'danger'), { nil: undefined }),
      (href, disabled, variant, tone) => {
        const html = ssrMod.renderButton({ href, disabled, variant, tone, label: 'Go' })
        const host = document.createElement('div')
        host.innerHTML = html

        if (href !== undefined) {
          const a = host.querySelector('a[data-ui="button"]')
          expect(a).not.toBeNull()
          if (disabled) {
            expect(a!.hasAttribute('href')).toBe(false)
            expect(a!.getAttribute('aria-disabled')).toBe('true')
          }
          else {
            expect(a!.getAttribute('href')).toBe(href)
            expect(a!.hasAttribute('aria-disabled')).toBe(false)
          }
        }
        else {
          const btn = host.querySelector('button[data-ui="button"]')
          expect(btn).not.toBeNull()
          expect(btn!.hasAttribute('disabled')).toBe(disabled)
        }
      },
    ), { numRuns: 80 })
  })

  test('multiple Tabs instances emit globally unique paired tab/panel IDs with focusable panels and optional tablist label', () => {
    const tabIds = fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/), { minLength: 1, maxLength: 4 })
    const instArb = fc.record({ ids: tabIds, label: fc.option(wordArb, { nil: undefined }) })

    fc.assert(fc.property(fc.array(instArb, { minLength: 2, maxLength: 4 }), (instances) => {
      const html = ssrMod.renderMultiTabs(instances)
      const host = document.createElement('div')
      host.innerHTML = html

      const allIds = new Set<string>()
      const roots = [...host.querySelectorAll('[data-ui="tabs"]')]
      expect(roots.length).toBe(instances.length)

      roots.forEach((el, i) => {
        const list = el.querySelector('[role="tablist"]')!
        expect(list.getAttribute('aria-label')).toBe(instances[i]!.label ?? null)

        const tabs = [...el.querySelectorAll('[role="tab"]')]
        const panels = [...el.querySelectorAll('[role="tabpanel"]')]
        expect(tabs.length).toBe(instances[i]!.ids.length)
        expect(panels.length).toBe(instances[i]!.ids.length)

        tabs.forEach((tab, j) => {
          const panel = panels[j]!
          expect(allIds.has(tab.id)).toBe(false)
          expect(allIds.has(panel.id)).toBe(false)
          allIds.add(tab.id)
          allIds.add(panel.id)
          expect(tab.getAttribute('aria-controls')).toBe(panel.id)
          expect(panel.getAttribute('aria-labelledby')).toBe(tab.id)
          expect(panel.getAttribute('tabindex')).toBe('0')
        })
      })
    }), { numRuns: 60 })
  })

  test('Select SSR renders an accessible native select with a single empty placeholder option, and hydrated Field required preserves native validation', async () => {
    const optVal = fc.stringMatching(/^[a-z0-9]{1,8}$/)
    const optsArb = fc.uniqueArray(optVal, { minLength: 1, maxLength: 5 }).chain(vals =>
      fc.boolean().map(includeEmpty =>
        (includeEmpty ? ['', ...vals] : vals).map(value => ({ value, label: value || 'Blank' })),
      ),
    )

    fc.assert(fc.property(optsArb, fc.boolean(), (options, pickFirst) => {
      const defaultValue = pickFirst ? options[0]!.value : undefined
      const html = ssrMod.renderSelect({ name: 'choice', defaultValue, options })
      const host = document.createElement('div')
      host.innerHTML = html

      const btn = host.querySelector('button[role="combobox"]')!
      const nativeSel = host.querySelector('select[name="choice"]')!
      expect(btn.hasAttribute('hidden')).toBe(true)
      expect(nativeSel.hasAttribute('aria-hidden')).toBe(false)
      expect(nativeSel.hasAttribute('tabindex')).toBe(false)

      const emptyOpts = [...nativeSel.querySelectorAll('option')].filter(o => o.getAttribute('value') === '')
      expect(emptyOpts.length).toBe(1)
    }), { numRuns: 60 })

    // Hydrated Field[required] > Select preserves native select `required` and form validation for arbitrary option sets.
    await fc.assert(fc.asyncProperty(
      fc.uniqueArray(optVal, { minLength: 1, maxLength: 4 }),
      async (vals) => {
        const host = document.createElement('div')
        document.body.appendChild(host)
        const options = vals.map(v => ({ value: v, label: v.toUpperCase() }))
        const dispose = domMod.mount(host, () => domMod.renderRequiredFieldSelect({ id: 'plan', name: 'plan', options }))
        await Promise.resolve()
        try {
          const rootEl = host.querySelector('[data-ui="select"]')!
          const btn = host.querySelector<HTMLButtonElement>('button[role="combobox"]')!
          const sel = host.querySelector<HTMLSelectElement>('select[name="plan"]')!
          const form = host.querySelector<HTMLFormElement>('form')!

          expect(rootEl.getAttribute('data-enhanced')).toBe('true')
          expect(btn.getAttribute('aria-required')).toBe('true')
          expect(sel.hasAttribute('required')).toBe(true)
          expect(sel.hidden).toBe(false)
          expect(sel.getAttribute('aria-hidden')).toBe('true')
          expect(sel.getAttribute('tabindex')).toBe('-1')
          expect(form.checkValidity()).toBe(false)

          btn.click()
          host.querySelector<HTMLButtonElement>('[role="option"]')!.click()
          expect(sel.value).toBe(options[0]!.value)
          expect(form.checkValidity()).toBe(true)
        }
        finally {
          dispose()
          host.remove()
        }
      },
    ), { numRuns: 25 })
  })

  test('DataTable refuses missing or duplicate row keys and disables select-all when empty', () => {
    const cols = [{ key: 'name', label: 'Name' }]

    // Duplicate keys (including number/string collisions like 1 vs '1') always throw.
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 50 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 4 }),
      (dup, stringifySecond, extra) => {
        const rows: Array<Record<string, string | number>> = Array.from({ length: extra }, (_, i) => ({ id: 100 + i, name: `R${i}` }))
        rows.push({ id: dup, name: 'First' }, { id: stringifySecond ? String(dup) : dup, name: 'Second' })
        expect(() => ssrMod.renderDataTable({ rows, columns: cols })).toThrow(/^prunelle: DataTable rows \d+ and \d+ share the key/)
      },
    ), { numRuns: 40 })

    // Missing or empty key always throws.
    fc.assert(fc.property(fc.constantFrom<'missing' | 'empty'>('missing', 'empty'), fc.integer({ min: 0, max: 3 }), (kind, prefix) => {
      const rows: Array<Record<string, string | number>> = Array.from({ length: prefix }, (_, i) => ({ id: i + 1, name: `R${i}` }))
      rows.push(kind === 'empty' ? { id: '', name: 'Bad' } : { name: 'Bad' })
      expect(() => ssrMod.renderDataTable({ rows, columns: cols })).toThrow(/^prunelle: DataTable row \d+ has no "id" value/)
    }), { numRuns: 20 })

    // Empty selectable table renders disabled select-all checkbox.
    const emptyHtml = ssrMod.renderDataTable({ rows: [], columns: cols, selectable: true })
    const host = document.createElement('div')
    host.innerHTML = emptyHtml
    const selectAll = host.querySelector<HTMLInputElement>('thead input[type="checkbox"]')
    expect(selectAll?.disabled).toBe(true)

    // Multi-page table hands focus to the opposite enabled pager button when reaching the first or last page (2+ pages).
    fc.assert(fc.property(fc.integer({ min: 2, max: 5 }), fc.integer({ min: 1, max: 3 }), (totalPages, pageSize) => {
      const rows = Array.from({ length: totalPages * pageSize }, (_, i) => ({ id: i + 1, name: `Row ${i + 1}` }))
      const domHost = document.createElement('div')
      document.body.appendChild(domHost)
      const dispose = domMod.mount(domHost, () => domMod.renderDataTableDom({ rows, columns: cols, pageSize }))
      try {
        const pagerButtons = [...domHost.querySelectorAll<HTMLButtonElement>('[data-part="pagination"] button')]
        const prevBtn = pagerButtons[0]!
        const nextBtn = pagerButtons[1]!
        expect(prevBtn.disabled).toBe(true)
        expect(nextBtn.disabled).toBe(false)

        for (let p = 1; p < totalPages; p++) {
          nextBtn.focus()
          nextBtn.click()
        }
        expect(nextBtn.disabled).toBe(true)
        expect(prevBtn.disabled).toBe(false)
        expect(document.activeElement).toBe(prevBtn)

        for (let p = totalPages; p > 1; p--) {
          prevBtn.focus()
          prevBtn.click()
        }
        expect(prevBtn.disabled).toBe(true)
        expect(nextBtn.disabled).toBe(false)
        expect(document.activeElement).toBe(nextBtn)
      }
      finally {
        dispose()
        domHost.remove()
      }
    }), { numRuns: 20 })
  })

  test('CommandPalette uses type="text" combobox, sets aria-keyshortcuts, and filters static items accent-insensitively', () => {
    const shortcutChar = fc.constantFrom('k', 'p', 'j', 'f', 'K', 'P')
    const itemPool = [
      { id: '1', label: 'Émile Zola', description: 'Auteur français', group: 'Écrivains' },
      { id: '2', label: 'Créer un compte', description: 'Inscription rapide', group: 'Actions' },
      { id: '3', label: 'Paramètres', description: 'Préférences', group: 'Système' },
      { id: '4', label: 'Dashboard', description: 'Overview', group: 'Nav' },
    ]

    fc.assert(fc.property(shortcutChar, fc.boolean(), (key, hasTrigger) => {
      const html = ssrMod.renderCommandPalette({ items: itemPool, shortcutKey: key, triggerLabel: hasTrigger ? 'Open' : '' })
      const host = document.createElement('div')
      host.innerHTML = html
      const input = host.querySelector<HTMLInputElement>('input[data-part="input"]')!
      expect(input.getAttribute('type')).toBe('text')
      expect(input.getAttribute('role')).toBe('combobox')

      const expectedShortcut = `Control+${key.toUpperCase()} Meta+${key.toUpperCase()}`
      if (hasTrigger) {
        expect(host.querySelector('[data-part="trigger"]')?.getAttribute('aria-keyshortcuts')).toBe(expectedShortcut)
        expect(host.querySelector('dialog')?.getAttribute('aria-keyshortcuts')).toBeNull()
      }
      else {
        expect(host.querySelector('dialog')?.getAttribute('aria-keyshortcuts')).toBe(expectedShortcut)
      }
    }), { numRuns: 30 })

    // Accent-folded filtering over random item subsets and queries matches reference foldText filter.
    fc.assert(fc.property(
      fc.subarray(itemPool, { minLength: 1 }),
      fc.constantFrom('', 'emile', 'ÉMILE', 'creer', 'francais', 'preferences', 'ecrivains', 'xyz'),
      (items, query) => {
        const host = document.createElement('div')
        document.body.appendChild(host)
        const dialogProto = HTMLDialogElement.prototype as unknown as { showModal?: () => void, close?: () => void }
        dialogProto.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') }
        dialogProto.close ??= function close(this: HTMLDialogElement) { this.removeAttribute('open') }

        const dispose = domMod.mount(host, () => domMod.renderCommandPaletteDom({ items }))
        try {
          const input = host.querySelector<HTMLInputElement>('input[data-part="input"]')!
          input.value = query
          input.dispatchEvent(new Event('input', { bubbles: true }))

          const q = foldText(query.trim())
          const expectedIds = q === ''
            ? items.map(it => it.label)
            : items.filter(it =>
                foldText(it.label).includes(q)
                || (it.group !== undefined && foldText(it.group).includes(q))
                || (it.description !== undefined && foldText(it.description).includes(q)),
              ).map(it => it.label)

          const renderedLabels = [...host.querySelectorAll('[data-part="item-label"]')].map(el => el.textContent ?? '')
          expect(renderedLabels).toEqual(expectedIds)
        }
        finally {
          dispose()
          host.remove()
        }
      },
    ), { numRuns: 40 })
  })

  test('Toaster pre-mounts polite/assertive live regions, announces consecutive duplicates, and resets focus state on detached returnTo', () => {
    const msgArb = fc.record({
      tone: fc.constantFrom<'show' | 'success' | 'danger' | 'error'>('show', 'success', 'danger', 'error'),
      title: fc.constantFrom('Saved', 'Failed', 'Copied'),
    })

    fc.assert(fc.property(fc.array(msgArb, { minLength: 1, maxLength: 8 }), (msgs) => {
      resetToastHost()
      const host = document.createElement('div')
      document.body.appendChild(host)
      const dispose = domMod.mount(host, () => domMod.Toaster())
      try {
        const polite = host.querySelector('[role="status"][aria-live="polite"]')
        const assertive = host.querySelector('[role="alert"][aria-live="assertive"]')
        expect(polite).not.toBeNull()
        expect(assertive).not.toBeNull()

        for (const m of msgs) {
          const region = m.tone === 'danger' || m.tone === 'error' ? assertive! : polite!
          const prev = region.textContent ?? ''
          domMod.toast[m.tone](m.title, undefined, 0)
          const next = region.textContent ?? ''
          expect(next.trim()).toBe(m.title)
          if (prev === m.title)
            expect(next).toBe(`${m.title}\u00A0`)
          else
            expect(next).toBe(m.title)
        }

        // Focus into the last toast with a detached returnTo, close every toast, and verify focus state was reset (a subsequent toast keeps its running timer instead of being immediately paused).
        const ghost = document.createElement('button')
        const toaster = host.querySelector<HTMLElement>('[data-ui="toaster"]')!
        const closeBtns = [...host.querySelectorAll<HTMLButtonElement>('[data-part="close"]')]
        const lastClose = closeBtns.at(-1)!
        toaster.dispatchEvent(new FocusEvent('focusin', { bubbles: true, relatedTarget: ghost }))
        lastClose.focus()
        for (let i = closeBtns.length - 1; i >= 0; i--)
          closeBtns[i]!.click()
        expect(domMod.toast.items.value.length).toBe(0)

        const afterId = domMod.toast.show('Fresh', undefined, 5000)
        const store = (document as unknown as Record<symbol, { t: Map<string, { h: unknown }> } | undefined>)[TOAST_KEY]
        expect(store?.t.get(afterId)?.h).toBeDefined()
      }
      finally {
        domMod.toast.clear()
        dispose()
        host.remove()
        resetToastHost()
      }
    }), { numRuns: 30 })
  })
})

describe('CSS part scanner resolves imports, re-exports, comments and dynamic calls accurately (e3ae658, cecfb5c, cd7fb6c)', () => {
  const exportNames = Object.keys(UI_EXPORT_TO_PARTS)
  const commentArb = fc.constantFrom('', '/* c1 */', '/* multi\nline */', '// line\n', '/* a */ // b\n')
  const quoteArb = fc.constantFrom('\'', '"')

  test('named imports and re-exports with arbitrary aliases, type specifiers and comments yield exact mapped parts', () => {
    const dir = makeTemp('prunelle-ui-scan-')
    const filePath = join(dir, 'sample.tsx')
    const specArb = fc.record({
      name: fc.constantFrom(...exportNames),
      alias: fc.boolean(),
      typeOnly: fc.boolean(),
      before: commentArb,
      after: commentArb,
    })

    fc.assert(fc.property(
      fc.constantFrom<'import' | 'export'>('import', 'export'),
      fc.array(specArb, { minLength: 1, maxLength: 6 }),
      commentArb,
      commentArb,
      quoteArb,
      (kw, specs, preBrace, preFrom, q) => {
        const list = specs
          .map((s, i) => `${s.before} ${s.typeOnly ? 'type ' : ''}${s.name}${s.alias ? ` as A${i}` : ''} ${s.after}`)
          .join(', ')
        const code = `${kw} ${preBrace} { ${list} } ${preFrom} from ${q}@prunellejs/ui${q}\n`
        writeFileSync(filePath, code)

        const expected = new Set<UiComponentPart>()
        for (const s of specs) {
          if (!s.typeOnly) {
            for (const p of UI_EXPORT_TO_PARTS[s.name]!)
              expected.add(p)
          }
        }
        const scanned = createUiPartScanner()([filePath])
        expect([...scanned].sort()).toEqual([...expected].sort())
      },
    ), { numRuns: 100 })
  })

  test('namespace, star, dynamic import and require forms resolve to all UI parts or all prunelle UI parts, while type-only forms yield none', () => {
    const dir = makeTemp('prunelle-ui-scan-forms-')
    const filePath = join(dir, 'forms.ts')

    const allUiForms = fc.constantFrom(
      'import * as UI from "@prunellejs/ui"',
      'export * from "@prunellejs/ui"',
      'export * as UI from "@prunellejs/ui"',
      'const m = await import("@prunellejs/ui")',
      'const m = require("@prunellejs/ui")',
      'const x = <div data-ui={kind} />',
    )
    const prunelleAllForms = fc.constantFrom(
      'import * as P from "prunelle"',
      'export * from "prunelle"',
      'const p = await import("prunelle")',
      'const p = require("prunelle")',
    )
    const emptyForms = fc.constantFrom(
      'import type { ButtonProps } from "@prunellejs/ui"',
      'export type { ButtonProps, CardProps } from "@prunellejs/ui"',
      'export type * from "@prunellejs/ui"',
      'import { Button } from "other-pkg"',
    )

    fc.assert(fc.property(allUiForms, (code) => {
      writeFileSync(filePath, code)
      expect([...createUiPartScanner()([filePath])].sort()).toEqual([...UI_COMPONENT_PARTS].sort())
    }), { numRuns: 20 })

    fc.assert(fc.property(prunelleAllForms, (code) => {
      writeFileSync(filePath, code)
      expect([...createUiPartScanner()([filePath])].sort()).toEqual(['button', 'consent', 'datatable'])
    }), { numRuns: 20 })

    fc.assert(fc.property(emptyForms, (code) => {
      writeFileSync(filePath, code)
      expect([...createUiPartScanner()([filePath])]).toEqual([])
    }), { numRuns: 20 })
  })
})

describe('grammar CSS splitting is order-independent, resolves light-dark() fallbacks, avoids system-ui and preserves Button variant cascade (182cd35, f360576, 53c67ce)', () => {
  const grammarArb = fc.constantFrom<GrammarName>(...GRAMMAR_NAMES)
  const themedArb = fc.constantFrom<GrammarName>(...GRAMMAR_NAMES.filter(g => g !== 'bare'))
  const partsSubset = fc.subarray([...UI_COMPONENT_PARTS])

  test('renderGrammarPartsCss is invariant under part order and emits no @import or system-ui', () => {
    fc.assert(fc.property(grammarArb, partsSubset, fc.nat(100), (grammar, parts, seed) => {
      const reversed = [...parts].reverse()
      const rotated = parts.length > 0 ? [...parts.slice(seed % parts.length), ...parts.slice(0, seed % parts.length)] : []

      const css = renderGrammarPartsCss(grammar, parts)
      expect(renderGrammarPartsCss(grammar, reversed)).toBe(css)
      expect(renderGrammarPartsCss(grammar, rotated)).toBe(css)
      expect(css.includes('@import')).toBe(false)
      expect(css.includes('system-ui')).toBe(false)

      if (parts.length === 0)
        expect(css).toBe('')
      else
        expect(css).toContain('@layer pru-ui {')
    }), { numRuns: 100 })
  })

  test('every themed grammar resolves every light-dark() :root token into @supports not fallbacks and orders Button variants after tone fills', () => {
    fc.assert(fc.property(themedArb, (grammar) => {
      const base = renderGrammarBaseCss(grammar)
      const full = renderGrammarCss(grammar)
      expect(full.includes('@import')).toBe(false)
      expect(full.includes('system-ui')).toBe(false)

      const fallbackStart = base.indexOf('@supports not (color: light-dark(#000, #fff))')
      expect(fallbackStart).toBeGreaterThan(-1)
      const fallbackBlock = base.slice(fallbackStart)
      expect(fallbackBlock).toContain('@media (prefers-color-scheme: dark)')
      // Inside the fallback block itself (after the @supports condition header), no light-dark() calls remain.
      const fallbackBody = fallbackBlock.slice(fallbackBlock.indexOf('{') + 1)
      expect(fallbackBody.includes('light-dark(')).toBe(false)

      // Every --ui-* token defined with light-dark() in :root appears twice in the fallback (light + dark).
      const rootBodies = [...base.slice(0, fallbackStart).matchAll(/:root\s*\{([^}]*)\}/g)].map(m => m[1]!).join('\n')
      const lightDarkTokens = [...rootBodies.matchAll(/(--ui-[\w-]+)\s*:[^;]*light-dark\(/g)].map(m => m[1]!)
      expect(lightDarkTokens.length).toBeGreaterThan(0)
      for (const tok of lightDarkTokens) {
        const occurrences = fallbackBody.split(`${tok}:`).length - 1
        expect(occurrences).toBeGreaterThanOrEqual(2)
      }

      // Button part CSS orders outline and ghost variants after tone fill rules.
      const btnCss = renderGrammarPartsCss(grammar, ['button'])
      const toneIdx = Math.max(btnCss.indexOf('[data-tone="accent"]'), btnCss.indexOf('[data-tone="danger"]'))
      expect(toneIdx).toBeGreaterThan(-1)
      expect(btnCss.indexOf('[data-variant="outline"]')).toBeGreaterThan(toneIdx)
      expect(btnCss.indexOf('[data-variant="ghost"]')).toBeGreaterThan(toneIdx)
    }), { numRuns: 30 })
  })
})

describe('locale detection matches French BCP-47 tags and EN/FR labels stay in sync (189c7d8)', () => {
  const region = fc.stringMatching(/^[A-Za-z]{2,4}$/)
  const frenchTag = fc.oneof(
    fc.constantFrom('fr', 'FR', 'Fr', 'fR'),
    fc.tuple(fc.constantFrom('fr', 'FR', 'Fr'), region).map(([l, r]) => `${l}-${r}`),
  )
  const nonFrenchTag = fc.constantFrom('en', 'en-US', 'en-FR', 'de', 'de-CH', 'es-ES', 'fra', 'french', 'fr_FR', 'x-fr')

  test('isFrenchLocale matches fr / fr-* case-insensitively and falls back when html lang is empty', () => {
    const prev = document.documentElement.lang
    try {
      fc.assert(fc.property(frenchTag, nonFrenchTag, (fr, other) => {
        document.documentElement.lang = fr
        expect(isFrenchLocale(other)).toBe(true)

        document.documentElement.lang = other
        expect(isFrenchLocale(fr)).toBe(false)

        document.documentElement.lang = ''
        expect(isFrenchLocale(fr)).toBe(true)
        expect(isFrenchLocale(other)).toBe(false)
      }), { numRuns: 80 })
    }
    finally {
      document.documentElement.lang = prev
    }
  })

  test('every EN and FR label module exports identical non-empty keys and placeholder tokens', () => {
    const pairs: ReadonlyArray<[string, Record<string, string>, Record<string, string>]> = [
      ['dialog', { ...EN_DIALOG }, { ...FR_DIALOG }],
      ['dnd', { ...EN_DND }, { ...FR_DND }],
      ['palette', { ...EN_PALETTE }, { ...FR_PALETTE }],
      ['select', { ...EN_SELECT }, { ...FR_SELECT }],
      ['table', { ...EN_TABLE }, { ...FR_TABLE }],
      ['toaster', { ...EN_TOASTER }, { ...FR_TOASTER }],
    ]
    const placeholders = (s: string) => [...s.matchAll(/\{[\w-]+\}/g)].map(m => m[0]).sort()

    for (const [name, en, fr] of pairs) {
      expect(Object.keys(fr).sort(), name).toEqual(Object.keys(en).sort())
      for (const k of Object.keys(en)) {
        expect(en[k]!.trim().length, `${name}.${k} en`).toBeGreaterThan(0)
        expect(fr[k]!.trim().length, `${name}.${k} fr`).toBeGreaterThan(0)
        expect(placeholders(fr[k]!), `${name}.${k} placeholders`).toEqual(placeholders(en[k]!))
      }
    }
  })
})

describe('withPlatformFallback injects idempotently only when needed (1648d78)', () => {
  const triggerSnippet = fc.constantFrom(
    '<button commandfor="d1" command="show-modal">Open</button>',
    '<div data-ui="menu"></div>',
    '<div data-ui="select"></div>',
    '<div data-ui="popover"></div>',
  )
  const plainSnippet = fc.constantFrom('<button type="button">Hi</button>', '<div data-ui="button"></div>', '<p>Static</p>')
  const prefixArb = fc.constantFrom('/_pru', '/_pru/', '/assets/pru', '/assets/pru/')

  test('withPlatformFallback is idempotent, normalizes prefix slashes, and only injects when head and a trigger are present', () => {
    fc.assert(fc.property(
      fc.boolean(),
      fc.boolean(),
      triggerSnippet,
      plainSnippet,
      prefixArb,
      (hasHead, needsFallback, trigger, plain, prefix) => {
        const body = needsFallback ? `${plain}${trigger}` : plain
        const html = hasHead ? `<html><head><title>T</title></head><body>${body}</body></html>` : `<div>${body}</div>`

        const once = withPlatformFallback(html, prefix)
        const twice = withPlatformFallback(once, prefix)
        expect(twice).toBe(once)

        const expectedInject = hasHead && needsFallback
        expect(once.includes('data-pru-swap-import')).toBe(expectedInject)
        if (expectedInject) {
          const cleanPrefix = prefix.replace(/\/$/, '')
          expect(once).toContain(`data-pru-swap-import="${cleanPrefix}/${FALLBACK_FILE}"`)
          expect(once.indexOf('data-pru-swap-import')).toBeLessThan(once.indexOf('</head>'))
        }
        else {
          expect(once).toBe(html)
        }
      },
    ), { numRuns: 100 })
  })
})

describe('DnD geometry and move arithmetic conserve items and stay in bounds (b9c0f13)', () => {
  test('moveItem is pure, conserves all items, is invertible, and ignores negative from', () => {
    fc.assert(fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 12 }),
      fc.nat(20),
      fc.nat(20),
      (items, rawFrom, rawTo) => {
        const from = rawFrom % items.length
        const to = rawTo % items.length
        const snapshot = [...items]

        const moved = moveItem(items, from, to)
        expect(items).toEqual(snapshot)
        expect(moved.length).toBe(items.length)
        expect([...moved].sort((a, b) => a - b)).toEqual([...items].sort((a, b) => a - b))
        expect(moved[to]).toBe(items[from])
        // Moving back restores the exact original order.
        expect(moveItem(moved, to, from)).toEqual(items)
        // Negative `from` never splices from the end.
        expect(moveItem(items, -1, to)).toEqual(items)
      },
    ), { numRuns: 150 })
  })

  test('applyMove is pure, preserves untouched column references, conserves total items, and is invertible', () => {
    interface Card { id: string }
    const colKeys = ['a', 'b', 'c'] as const
    const colsArb = fc.uniqueArray(fc.integer({ min: 1, max: 30 }), { minLength: 1, maxLength: 12 }).chain(ids =>
      fc.array(fc.constantFrom(...colKeys), { minLength: ids.length, maxLength: ids.length }).map((buckets) => {
        const cols: Record<string, Card[]> = { a: [], b: [], c: [] }
        ids.forEach((id, i) => cols[buckets[i]!]!.push({ id: `c${id}` }))
        return cols
      }),
    )

    fc.assert(fc.property(
      colsArb,
      fc.constantFrom(...colKeys),
      fc.nat(15),
      fc.nat(15),
      (cols, to, pickIdx, rawSlot) => {
        const nonEmpty = colKeys.filter(k => cols[k]!.length > 0)
        const from = nonEmpty[pickIdx % nonEmpty.length]!
        const fromIndex = pickIdx % cols[from]!.length
        const card = cols[from]![fromIndex]!
        const targetPoolLen = to === from ? cols[from]!.length - 1 : cols[to]!.length
        const index = rawSlot % (targetPoolLen + 1)

        const next = applyMove(cols, { item: card.id, from, to, index }, c => c.id)

        // Untouched columns keep exact array reference.
        for (const k of colKeys) {
          if (k !== from && k !== to)
            expect(next[k]).toBe(cols[k])
        }

        // Global multiset of card IDs is conserved.
        const allIds = (c: Record<string, Card[]>) => colKeys.flatMap(k => c[k] ?? []).map(x => x.id).sort()
        expect(allIds(next)).toEqual(allIds(cols))
        expect(next[to]?.[index]?.id).toBe(card.id)
        if (to !== from)
          expect(next[from]?.some(x => x.id === card.id)).toBe(false)

        // Reversing the move restores the original columns.
        const restored = applyMove(next, { item: card.id, from: to, to: from, index: fromIndex }, c => c.id)
        expect(restored).toEqual(cols)
      },
    ), { numRuns: 120 })
  })

  test('targetIndex, offsetOf, keyTarget, boardKeyTarget, nearestBox, readingIndex, insertionBar and edgeScroll uphold geometric bounds', () => {
    // targetIndex monotonicity + offsetOf exact displaced count & sign.
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 0, max: 500 }), { minLength: 1, maxLength: 10 }),
      fc.nat(9),
      fc.integer({ min: -50, max: 550 }),
      fc.integer({ min: 0, max: 100 }),
      fc.integer({ min: 1, max: 80 }),
      (rawMids, rawFrom, y1, dy, shift) => {
        const items = [...rawMids].sort((a, b) => a - b).map(mid => ({ mid }))
        const from = rawFrom % items.length
        const to1 = targetIndex(items, from, y1)
        const to2 = targetIndex(items, from, y1 + dy)

        expect(to1).toBeGreaterThanOrEqual(0)
        expect(to1).toBeLessThanOrEqual(items.length - 1)
        expect(to2).toBeGreaterThanOrEqual(to1)

        const offsets = items.map((_, i) => offsetOf(i, from, to1, shift))
        expect(offsets[from]).toBe(0)
        const moved = offsets.filter(o => o !== 0)
        expect(moved.length).toBe(Math.abs(to1 - from))
        const expectedShift = to1 > from ? -shift : shift
        expect(moved.every(o => o === expectedShift)).toBe(true)
      },
    ), { numRuns: 100 })

    // keyTarget and boardKeyTarget stay in bounds and ignore non-arrow keys.
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 1, maxLength: 5 }),
      fc.nat(4),
      fc.nat(10),
      fc.constantFrom('ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape'),
      (sizes, rawC, rawI, key) => {
        const c = rawC % sizes.length
        const i = rawI % sizes[c]!

        const kt = keyTarget(key, i, sizes[c]!)
        if (key === 'ArrowUp' || key === 'ArrowDown') {
          expect(kt).not.toBeNull()
          expect(kt!).toBeGreaterThanOrEqual(0)
          expect(kt!).toBeLessThan(sizes[c]!)
        }
        else {
          expect(kt).toBeNull()
        }

        const bt = boardKeyTarget(key, c, i, sizes)
        if (key.startsWith('Arrow')) {
          expect(bt).not.toBeNull()
          expect(bt!.container).toBeGreaterThanOrEqual(0)
          expect(bt!.container).toBeLessThan(sizes.length)
          const maxIndex = bt!.container === c ? sizes[c]! - 1 : sizes[bt!.container]!
          expect(bt!.index).toBeGreaterThanOrEqual(0)
          expect(bt!.index).toBeLessThanOrEqual(maxIndex)
        }
        else {
          expect(bt).toBeNull()
        }
      },
    ), { numRuns: 120 })

    // nearestBox picks the containing box when point is inside a disjoint box; readingIndex and insertionBar stay in bounds.
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 5 }),
      fc.nat(4),
      fc.integer({ min: 1, max: 40 }),
      fc.integer({ min: 1, max: 40 }),
      (count, pickRaw, dx, dy) => {
        const boxes = Array.from({ length: count }, (_, idx) => ({
          left: idx * 100,
          top: 10,
          right: idx * 100 + 80,
          bottom: 70,
        }))
        const pick = pickRaw % count
        const target = boxes[pick]!
        const pt = { x: target.left + (dx % 78) + 1, y: target.top + (dy % 58) + 1 }

        expect(nearestBox(pt, [])).toBe(-1)
        expect(nearestBox(pt, boxes)).toBe(pick)

        const slot = readingIndex(boxes, pt)
        expect(slot).toBeGreaterThanOrEqual(0)
        expect(slot).toBeLessThanOrEqual(boxes.length)

        const container = { left: 0, top: 0, right: count * 100, bottom: 100 }
        const bar = insertionBar(container, boxes, slot)
        expect(bar.height).toBeGreaterThanOrEqual(0)
        expect(insertionBar(container, [], 0).height).toBeGreaterThanOrEqual(0)

        // A point directly under a short column wins over a taller neighbour beside it.
        const shortCol = { left: 0, top: 0, right: 80, bottom: 50 }
        const tallCol = { left: 90, top: 0, right: 170, bottom: 250 }
        const underShort = { x: (dx % 80), y: 60 + (dy % 150) }
        expect(nearestBox(underShort, [shortCol, tallCol])).toBe(0)
      },
    ), { numRuns: 80 })

    // edgeScroll antisymmetry, dead-zone, and speed cap.
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 300 }),
      fc.integer({ min: 200, max: 800 }),
      fc.integer({ min: -40, max: 840 }),
      (start, span, offset) => {
        const end = start + span
        const speed = edgeScroll(start + offset, start, end)
        expect(Math.abs(speed)).toBeLessThanOrEqual(22)
        expect(speed + edgeScroll(end - offset, start, end)).toBe(0)
        if (offset >= 64 && span - offset >= 64)
          expect(speed).toBe(0)
      },
    ), { numRuns: 100 })
  })
})
