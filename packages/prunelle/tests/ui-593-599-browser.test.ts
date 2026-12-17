import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { ui } from '../../ui/src/plugin'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const UI_ENTRY = join(import.meta.dir, '../../ui/src/index.ts')
const fixtures = useTempFixtures('prunelle-ui-593-browser-')

describe('Interactive browser verification for Phase 10 UI primitives (#593–#599, #543)', () => {
  it('verifies Toaster actions + Infinity clamp, ConfirmDialog, CommandPalette, Popover onToggle, Pagination callback, Tabs controlled/decoupled, and DataTable render + numeric keys in Chromium', async () => {
    const dir = fixtures.makeApp({
      'src/components/Showcase.tsx': `
        import { signal } from 'prunelle'
        import {
          Badge,
          CommandPalette,
          ConfirmDialog,
          DataTable,
          Pagination,
          Popover,
          Tabs,
          Toaster,
          toast,
        } from ${JSON.stringify(UI_ENTRY)}

        export function Showcase() {
          // #593 toast action + Infinity clamp
          const undoCount = signal(0)
          let resolveUndo: (() => void) | undefined
          const pushUndoToast = () => {
            toast.show('Item archived', {
              description: 'Moved to archive.',
              durationMs: 4000,
              action: {
                label: 'Undo',
                onClick: () => new Promise<void>((res) => {
                  undoCount.value += 1
                  resolveUndo = res
                }),
              },
            })
          }
          const pushInfinityToast = () => {
            toast.info('Pinned forever', undefined, Number.POSITIVE_INFINITY)
          }
          const pushPlainToast = () => {
            toast.success('Plain toast', undefined, 0)
          }
          ;(globalThis as Record<string, unknown>).__finishUndo = () => resolveUndo?.()

          // #594 ConfirmDialog
          const confirmOpen = signal(false)
          const confirmCalls = signal(0)
          let settleConfirm: ((ok: boolean) => void) | undefined
          ;(globalThis as Record<string, unknown>).__settleConfirm = (ok: boolean) => settleConfirm?.(ok)

          // #595 CommandPalette
          const paletteLog = signal<string[]>([])
          const abortedQueries = signal<string[]>([])
          const sourceCalls = signal<string[]>([])
          let resolveSearch: ((items: Array<{ id: string, label: string }>) => void) | undefined
          ;(globalThis as Record<string, unknown>).__resolveSearch = (items: Array<{ id: string, label: string }>) => resolveSearch?.(items)

          // #596 Popover
          const popEvents = signal<boolean[]>([])

          // #597 Pagination
          const curPage = signal(1)
          const hrefClicks = signal<number[]>([])

          // #598 Tabs
          const controlledTab = signal('one')
          const sigTab = signal('x')

          // #543 DataTable
          const selectedKeys = signal<Array<string | number>>([])
          const tableRows = [
            { id: 101, name: 'Alice', role: 'admin' },
            { id: 202, name: 'Bob', role: 'editor' },
          ]

          return (
            <div>
              <Toaster />
              <section id="sec-toast">
                <button id="btn-before-toast" type="button">Before toast</button>
                <button id="btn-push-undo" type="button" onClick={pushUndoToast}>Push undo</button>
                <button id="btn-push-inf" type="button" onClick={pushInfinityToast}>Push infinity</button>
                <button id="btn-push-plain" type="button" onClick={pushPlainToast}>Push plain</button>
                <output id="undo-count">{String(undoCount.value)}</output>
              </section>

              <section id="sec-confirm">
                <button id="btn-open-confirm" type="button" onClick={() => { confirmOpen.value = true }}>Open confirm</button>
                <output id="confirm-state">{confirmOpen.value ? 'open' : 'closed'}</output>
                <output id="confirm-calls">{String(confirmCalls.value)}</output>
                <ConfirmDialog
                  id="del-confirm"
                  open={confirmOpen}
                  title="Delete item?"
                  message="This action cannot be undone."
                  onConfirm={() => new Promise<void>((res, rej) => {
                    confirmCalls.value += 1
                    settleConfirm = ok => (ok ? res() : rej(new Error('nope')))
                  })}
                />
              </section>

              <section id="sec-palette">
                <input id="outside-input" type="text" />
                <div id="outside-editable" contentEditable="true">edit</div>
                <button id="btn-open-other-dialog" type="button" onClick={() => {
                  ;(document.getElementById('other-modal') as HTMLDialogElement).showModal()
                }}>Open other</button>
                <dialog id="other-modal">Other</dialog>
                <CommandPalette
                  id="cmd"
                  slashShortcut
                  debounceMs={40}
                  items={[{ id: 'home', label: 'Home' }]}
                  source={(q, { signal: abortSignal }) => new Promise((res, rej) => {
                    sourceCalls.value = [...sourceCalls.peek(), q]
                    abortSignal.addEventListener('abort', () => {
                      abortedQueries.value = [...abortedQueries.peek(), q]
                      rej(new DOMException('Aborted', 'AbortError'))
                    })
                    resolveSearch = res
                  })}
                  fallbackAction={q => q.trim() ? { id: \`create:\${q.trim()}\`, label: \`Create "\${q.trim()}"\` } : null}
                  onSelect={id => { paletteLog.value = [...paletteLog.peek(), id] }}
                />
                <output id="palette-log">{JSON.stringify(paletteLog.value)}</output>
                <output id="palette-aborted">{JSON.stringify(abortedQueries.value)}</output>
                <output id="palette-calls">{JSON.stringify(sourceCalls.value)}</output>
              </section>

              <section id="sec-popover">
                <Popover
                  id="isl-pop"
                  triggerLabel={<span class="pop-ico">⚙</span>}
                  triggerAriaLabel="Settings popover"
                  onToggle={open => { popEvents.value = [...popEvents.peek(), open] }}
                >
                  <p>Inside popover</p>
                </Popover>
                <output id="pop-events">{JSON.stringify(popEvents.value)}</output>
              </section>

              <section id="sec-pagination">
                <div id="pg-btn-wrap">
                  <Pagination page={curPage.value} pageCount={5} onPageChange={p => { curPage.value = p }} />
                </div>
                <div id="pg-href-wrap">
                  <Pagination page={curPage.value} pageCount={5} href={p => \`#p=\${p}\`} onPageChange={p => { hrefClicks.value = [...hrefClicks.peek(), p]; curPage.value = p }} />
                </div>
                <output id="pg-cur">{String(curPage.value)}</output>
                <output id="pg-href-clicks">{JSON.stringify(hrefClicks.value)}</output>
              </section>

              <section id="sec-tabs">
                <div id="tabs-controlled">
                  <Tabs
                    id="ctrl-tabs"
                    value={controlledTab.value}
                    onChange={id => { controlledTab.value = id }}
                    items={[
                      { id: 'one', label: () => <>One <Badge>1</Badge></> },
                      { id: 'two', label: () => <>Two <Badge>2</Badge></> },
                    ]}
                  />
                  <output id="ctrl-tab-val">{controlledTab.value}</output>
                </div>
                <div id="tabs-signal">
                  <Tabs
                    id="sig-tabs"
                    active={sigTab}
                    items={[
                      { id: 'x', label: 'X', content: () => <p>Panel X</p> },
                      { id: 'y', label: 'Y', content: () => <p>Panel Y</p> },
                    ]}
                  />
                  <output id="sig-tab-val">{sigTab.value}</output>
                </div>
              </section>

              <section id="sec-table">
                <DataTable
                  rows={tableRows}
                  selectable
                  onSelect={keys => { selectedKeys.value = keys }}
                  columns={[
                    { key: 'name', label: 'Name', render: (row, idx) => <a class="user-link" href={\`/u/\${row.id}\`}>{idx}:{row.name}</a> },
                    { key: 'role', label: 'Role', render: row => <Badge>{String(row.role)}</Badge> },
                  ]}
                />
                <output id="table-selected">{JSON.stringify(selectedKeys.value)}</output>
                <output id="table-selected-types">{JSON.stringify(selectedKeys.value.map(k => typeof k))}</output>
              </section>
            </div>
          )
        }
      `,
      'src/routes/index.tsx': `
        import { Showcase } from '../components/Showcase'
        export default function Home() { return <main><Showcase /></main> }
      `,
    }, { prefix: 'prunelle-ui-593-browser-' })

    const browser = await testBrowser({ root: dir, plugins: [ui()] })
    if (browser === undefined)
      return
    try {
      const page = await browser.open('/')

      // --- #593 Toaster action button + Infinity duration ---
      await page.click('#btn-push-plain')
      await page.waitFor(() => document.querySelectorAll('[data-ui="toast"]').length === 1)
      expect(await page.evaluate(() => document.querySelectorAll('[data-ui="toast"] [data-part="action"]').length)).toBe(0)
      await page.click('[data-ui="toast"] [data-part="close"]')

      await page.click('#btn-push-inf')
      await page.waitFor(() => document.querySelectorAll('[data-ui="toast"]').length === 1)
      // Must NOT immediately auto-dismiss due to 32-bit setTimeout overflow
      await new Promise(r => setTimeout(r, 80))
      expect(await page.evaluate(() => document.querySelectorAll('[data-ui="toast"]').length)).toBe(1)
      await page.click('[data-ui="toast"] [data-part="close"]')

      await page.click('#btn-push-undo')
      await page.waitFor(() => document.querySelector('[data-part="action"]') !== null)
      // Focus the action button from #btn-before-toast and click it twice while async handler is pending
      await page.evaluate(() => {
        const before = document.getElementById('btn-before-toast') as HTMLButtonElement
        const action = document.querySelector('[data-part="action"]') as HTMLButtonElement
        before.focus()
        action.focus()
      })
      await page.click('[data-part="action"]')
      await page.waitFor(() => (document.querySelector('[data-part="action"]') as HTMLButtonElement | null)?.disabled === true)
      // Second click while disabled/pending must be ignored
      await page.evaluate(() => (document.querySelector('[data-part="action"]') as HTMLButtonElement).click())
      expect(await page.text('#undo-count')).toBe('1')
      // Resolve undo -> toast dismisses and focus returns cleanly to #btn-before-toast
      await page.evaluate(() => (globalThis as unknown as Record<string, () => void>).__finishUndo!())
      await page.waitFor(() => document.querySelectorAll('[data-ui="toast"]').length === 0)
      expect(await page.evaluate(() => document.activeElement?.id)).toBe('btn-before-toast')

      // --- #594 ConfirmDialog ---
      await page.click('#btn-open-confirm')
      await page.waitFor(() => (document.getElementById('del-confirm') as HTMLDialogElement).open === true)
      // Click confirm while pending: both buttons disabled, double click ignored
      await page.click('#del-confirm [data-part="confirm"]')
      await page.waitFor(() => (document.querySelector('#del-confirm [data-part="confirm"]') as HTMLButtonElement).disabled === true)
      expect(await page.evaluate(() => (document.querySelector('#del-confirm [data-part="cancel"]') as HTMLButtonElement).disabled)).toBe(true)
      expect(await page.text('#confirm-calls')).toBe('1')
      // Reject -> stays open, buttons re-enabled
      await page.evaluate(() => (globalThis as unknown as Record<string, (ok: boolean) => void>).__settleConfirm!(false))
      await page.waitFor(() => (document.querySelector('#del-confirm [data-part="confirm"]') as HTMLButtonElement).disabled === false)
      expect(await page.evaluate(() => (document.getElementById('del-confirm') as HTMLDialogElement).open)).toBe(true)
      expect(await page.text('#confirm-state')).toBe('open')
      // Confirm again and resolve -> closes automatically
      await page.click('#del-confirm [data-part="confirm"]')
      await page.waitFor(() => (document.querySelector('#del-confirm [data-part="confirm"]') as HTMLButtonElement).disabled === true)
      await page.evaluate(() => (globalThis as unknown as Record<string, (ok: boolean) => void>).__settleConfirm!(true))
      await page.waitFor(() => (document.getElementById('del-confirm') as HTMLDialogElement).open === false)
      expect(await page.text('#confirm-state')).toBe('closed')

      // --- #595 CommandPalette ---
      // Pressing '/' inside input or contentEditable must NOT open palette
      await page.click('#outside-input')
      await page.press('/')
      expect(await page.evaluate(() => (document.querySelector('[data-ui="command"]') as HTMLDialogElement).open)).toBe(false)
      await page.click('#outside-editable')
      await page.press('/')
      expect(await page.evaluate(() => (document.querySelector('[data-ui="command"]') as HTMLDialogElement).open)).toBe(false)
      // Pressing '/' when another modal dialog is open must NOT open palette
      await page.click('#btn-open-other-dialog')
      await page.press('/')
      expect(await page.evaluate(() => (document.querySelector('[data-ui="command"]') as HTMLDialogElement).open)).toBe(false)
      await page.evaluate(() => (document.getElementById('other-modal') as HTMLDialogElement).close())

      // Pressing '/' on page body opens palette
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await page.press('/')
      await page.waitFor(() => (document.querySelector('[data-ui="command"]') as HTMLDialogElement).open === true)
      // Loading indicator shown while source promise is pending
      await page.waitFor(() => document.querySelector('[data-ui="command"] [data-part="loading"]') !== null)
      expect(await page.evaluate(() => document.querySelector('[data-ui="command"] [data-part="panel"]')?.getAttribute('aria-busy'))).toBe('true')
      // Typing supersedes previous request (aborts '') and debounces
      await page.fill('[data-ui="command"] [data-part="input"]', 'alpha')
      await page.waitFor(() => JSON.parse(document.getElementById('palette-calls')!.textContent!).includes('alpha'))
      expect(JSON.parse(await page.text('#palette-aborted'))).toContain('')
      // Resolve search with one item + fallbackAction item appears too
      await page.evaluate(() => (globalThis as unknown as Record<string, (items: Array<{ id: string, label: string }>) => void>).__resolveSearch!([{ id: 'r1', label: 'Alpha Result' }]))
      await page.waitFor(() => document.querySelector('[data-ui="command"] [data-part="loading"]') === null)
      // Navigate down to fallbackAction ("Create \"alpha\"") and press Enter
      await page.press('ArrowDown')
      await page.press('Enter')
      await page.waitFor(() => (document.querySelector('[data-ui="command"]') as HTMLDialogElement).open === false)
      expect(JSON.parse(await page.text('#palette-log'))).toEqual(['create:alpha'])
      // Closing the palette while a search is in flight aborts it
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
      await page.press('/')
      await page.waitFor(() => (document.querySelector('[data-ui="command"]') as HTMLDialogElement).open === true)
      await page.waitFor(() => document.querySelector('[data-ui="command"] [data-part="loading"]') !== null)
      const abortedBeforeClose = JSON.parse(await page.text('#palette-aborted')).length
      await page.press('Escape')
      await page.waitFor(() => (document.querySelector('[data-ui="command"]') as HTMLDialogElement).open === false)
      expect(JSON.parse(await page.text('#palette-aborted')).length).toBeGreaterThan(abortedBeforeClose)

      // --- #596 Popover onToggle ---
      await page.click('button[popovertarget="isl-pop"]')
      await page.waitFor(() => JSON.parse(document.getElementById('pop-events')!.textContent!).length === 1)
      await page.click('button[popovertarget="isl-pop"]')
      await page.waitFor(() => JSON.parse(document.getElementById('pop-events')!.textContent!).length === 2)
      expect(JSON.parse(await page.text('#pop-events'))).toEqual([true, false])

      // --- #597 Pagination callback mode ---
      expect(await page.evaluate(() => document.querySelectorAll('#pg-btn-wrap button').length)).toBeGreaterThan(2)
      expect(await page.evaluate(() => (document.querySelector('#pg-btn-wrap [data-part="step"]') as HTMLButtonElement).disabled)).toBe(true)
      await page.click('#pg-btn-wrap button[aria-label="Page 2"]')
      await page.waitFor(() => document.getElementById('pg-cur')!.textContent === '2')
      expect(await page.evaluate(() => document.querySelector('#pg-btn-wrap button[aria-current="page"]')?.textContent)).toBe('2')
      // Paired href + onPageChange prevents default navigation and invokes callback
      await page.click('#pg-href-wrap a[aria-label="Page 5"]')
      await page.waitFor(() => document.getElementById('pg-cur')!.textContent === '5')
      expect(JSON.parse(await page.text('#pg-href-clicks'))).toEqual([5])

      // --- #598 Tabs rich labels, controlled mode & decoupled tablist ---
      // Decoupled tablist renders NO role="tabpanel", NO aria-controls, and exact 2 hydrated tabs with rich Badge labels
      expect(await page.evaluate(() => document.querySelectorAll('#tabs-controlled [role="tab"]').length)).toBe(2)
      expect(await page.evaluate(() => document.querySelector('#ctrl-tabs-tab-one [data-ui="badge"]')?.textContent)).toBe('1')
      expect(await page.evaluate(() => document.querySelectorAll('#tabs-controlled [role="tabpanel"]').length)).toBe(0)
      expect(await page.evaluate(() => document.querySelector('#tabs-controlled [role="tab"]')?.getAttribute('aria-controls'))).toBeNull()
      await page.click('#ctrl-tabs-tab-two')
      await page.waitFor(() => document.getElementById('ctrl-tab-val')!.textContent === 'two')
      await page.press('ArrowLeft')
      await page.waitFor(() => document.getElementById('ctrl-tab-val')!.textContent === 'one')
      // Signal-controlled Tabs
      await page.click('#sig-tabs-tab-y')
      await page.waitFor(() => document.getElementById('sig-tab-val')!.textContent === 'y')
      expect(await page.evaluate(() => (document.getElementById('sig-tabs-panel-y') as HTMLElement).hidden)).toBe(false)

      // --- #543 DataTable custom renderers & numeric keys ---
      expect(await page.evaluate(() => document.querySelector('#sec-table a.user-link')?.textContent)).toBe('0:Alice')
      expect(await page.evaluate(() => document.querySelector('#sec-table a.user-link')?.getAttribute('href'))).toBe('/u/101')
      expect(await page.evaluate(() => document.querySelector('#sec-table [data-ui="badge"]')?.textContent)).toBe('admin')
      await page.click('#sec-table tbody input[type="checkbox"]')
      await page.waitFor(() => document.getElementById('table-selected')!.textContent === '[101]')
      expect(JSON.parse(await page.text('#table-selected-types'))).toEqual(['number'])

      expect(page.errors).toEqual([])
    }
    finally {
      await browser.close()
    }
  }, 60_000)
})
