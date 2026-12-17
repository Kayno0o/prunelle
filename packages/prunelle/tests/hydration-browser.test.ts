// Real-Chromium hydration & DOM runtime tests for Phase 2 (#574, #575, #600).

import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

let dir: string
let browser: BrowserTest

afterAll(async () => {
  await browser?.close()
})

const fixtures = useTempFixtures('prunelle-hydration-p2-')

beforeAll(async () => {
  dir = fixtures.makeApp({
    'src/components/WrapApp.tsx': `
      import { signal } from 'prunelle'
      function Wrap(props: { children?: unknown }) {
        return <section id="wrap-host">{props.children && <div class="wrap">{props.children}</div>}</section>
      }
      function OrBox(props: { children?: unknown }) {
        return <section id="or-host">{props.children || <p class="fb">empty</p>}</section>
      }
      export function WrapApp() {
        const count = signal(1)
        return (
          <div>
            <Wrap>
              <span id="w-a">A:{count.value}</span>
              <span id="w-b">B</span>
            </Wrap>
            <OrBox>
              <em id="o-a">O1:{count.value}</em>
              <em id="o-b">O2</em>
            </OrBox>
            <button id="bump" type="button" onClick={() => count.value++}>bump</button>
          </div>
        )
      }
    `,
    'src/components/SelectApp.tsx': `
      import { signal } from 'prunelle'
      export function SelectApp() {
        const opts = signal<string[]>([])
        const picked = signal('beta')
        const multiPicked = signal(['alpha', 'gamma'])
        return (
          <div>
            <select id="single" value={picked.value}>
              {opts.value.map(o => <option key={o} value={o}>{o}</option>)}
            </select>
            <select id="multi" multiple value={multiPicked.value}>
              {opts.value.map(o => <option key={o} value={o}>{o}</option>)}
            </select>
            <button id="load-opts" type="button" onClick={() => { opts.value = ['alpha', 'beta', 'gamma'] }}>load</button>
          </div>
        )
      }
    `,
    'src/components/CatchMountApp.tsx': `
      import { Catch, onMount, signal } from 'prunelle'
      function BoomOnMount() {
        onMount(() => {
          throw new Error('mount-kaboom')
        })
        return <span id="before-mount">before</span>
      }
      export function CatchMountApp() {
        const active = signal(true)
        return (
          <div id="catch-host">
            <Catch fallback={err => <p id="mount-fb">{(err as Error).message}</p>}>
              {active.value && <BoomOnMount />}
            </Catch>
          </div>
        )
      }
    `,
    'src/state/shared.ts': `
      import { signal } from 'prunelle'
      export const sharedCount = signal(0)
    `,
    'src/components/SharedSeed.tsx': `
      import { sharedCount } from '../state/shared'
      export function SharedSeed({ count }: { count: number }) {
        if (typeof document === 'undefined')
          sharedCount.value = count
        return <output id="streamed-count">{sharedCount.value}</output>
      }
    `,
    'src/components/SharedReader.tsx': `
      import { sharedCount } from '../state/shared'
      export function SharedReader({ id }: { id: string }) {
        return <output id={id}>{sharedCount.value}</output>
      }
    `,
    'src/routes/index.tsx': `
      import { WrapApp } from '../components/WrapApp'
      import { SelectApp } from '../components/SelectApp'
      import { CatchMountApp } from '../components/CatchMountApp'
      export default function Home() {
        return (
          <main>
            <WrapApp />
            <SelectApp />
            <CatchMountApp />
          </main>
        )
      }
    `,
    'src/components/Phase3App.tsx': `
      import { onMount, signal } from 'prunelle'
      const mountCounts = { single: 0, sibling: 0 }
      function SingleBtn() {
        onMount(() => {
          mountCounts.single++
          ;(window as unknown as Record<string, unknown>).__p3Mounts = { ...mountCounts }
        })
        return <button id="ph-btn" type="button">Go</button>
      }
      function SiblingLink({ id, href, label }: { id: string, href: string, label: string }) {
        onMount(() => {
          mountCounts.sibling++
          ;(window as unknown as Record<string, unknown>).__p3Mounts = { ...mountCounts }
        })
        return <a id={id} href={href}>{label}</a>
      }
      function PageHead(props: { id: string, children?: unknown }) {
        return (
          <header id={props.id}>
            {props.children !== undefined && props.children !== null && props.children !== false && (
              <div class="wrap">{props.children}</div>
            )}
          </header>
        )
      }
      function Card(props: { children?: unknown }) {
        return <article class="p3-card">{props.children}</article>
      }
      export function Phase3App() {
        const items = signal<{ id: number, name: string }[]>([{ id: 1, name: 'A' }, { id: 2, name: 'B' }])
        const emptyItems = signal<{ id: number, name: string }[]>([])
        const limit = signal(2)
        const open = signal(true)
        const opt = signal<{ id: number, name: string }[] | null>([{ id: 10, name: 'X' }])
        const cardCond = signal(true)
        const cardItems = signal(['c1', 'c2'])
        const prev = signal(true)
        const next = signal(false)
        return (
          <div>
            <section id="p3-tern">
              {items.value.length === 0
                ? <p class="empty">Empty</p>
                : items.value.map(item => <div class="row" key={item.id}>{item.name}</div>)}
            </section>
            <section id="p3-empty-init">
              {emptyItems.value.length === 0
                ? <p class="empty">None</p>
                : emptyItems.value.map(item => <div class="row" key={item.id}>{item.name}</div>)}
            </section>
            <section id="p3-slice">
              {items.value.length === 0
                ? <p class="empty">Empty</p>
                : items.value.slice(0, limit.value).map(item => <div class="srow" key={item.id}>{item.name}</div>)}
            </section>
            <section id="p3-and">
              {open.value && items.value.map(item => <span class="arow" key={item.id}>{item.name}</span>)}
            </section>
            <section id="p3-opt">
              {opt.value?.map(item => <em class="orow" key={item.id}>{item.name}</em>)}
            </section>
            <section id="p3-card-loop">
              <Card>{cardCond.value ? <>{cardItems.value.map(x => <span class="crow" key={x}>{x}</span>)}</> : null}</Card>
            </section>
            <section id="p3-card-frag">
              <Card>{cardCond.value ? <><b>1</b><b>2</b></> : null}</Card>
            </section>
            <PageHead id="ph-single"><SingleBtn /></PageHead>
            <PageHead id="ph-multi">
              {prev.value && <SiblingLink id="ph-prev" href="/p" label="Prev" />}
              {next.value && <SiblingLink id="ph-next" href="/n" label="Next" />}
            </PageHead>
            <PageHead id="ph-false">{false}</PageHead>
            <PageHead id="ph-absent" />
            <button id="p3-add" type="button" onClick={() => { items.value = [...items.value, { id: 3, name: 'C' }]; limit.value = 3 }}>add</button>
            <button id="p3-clear" type="button" onClick={() => { items.value = [] }}>clear</button>
            <button id="p3-refill" type="button" onClick={() => { items.value = [{ id: 1, name: 'A!' }] }}>refill</button>
            <button id="p3-fill-empty" type="button" onClick={() => { emptyItems.value = [{ id: 1, name: 'E1' }] }}>fill-empty</button>
            <button id="p3-toggle-open" type="button" onClick={() => { open.value = !open.value }}>toggle-open</button>
            <button id="p3-opt-add" type="button" onClick={() => { opt.value = [...(opt.value ?? []), { id: 11, name: 'Y' }] }}>opt-add</button>
            <button id="p3-card-add" type="button" onClick={() => { cardItems.value = [...cardItems.value, 'c3'] }}>card-add</button>
            <button id="p3-card-tog" type="button" onClick={() => { cardCond.value = !cardCond.value }}>card-tog</button>
            <button id="p3-next-tog" type="button" onClick={() => { next.value = !next.value }}>next-tog</button>
          </div>
        )
      }
    `,
    'src/routes/phase3.tsx': `
      import { Phase3App } from '../components/Phase3App'
      export default function Phase3Page() {
        return <main><Phase3App /></main>
      }
    `,
    'src/routes/stream.tsx': `
      import { Suspense } from 'prunelle'
      import { SharedReader } from '../components/SharedReader'
      import { SharedSeed } from '../components/SharedSeed'
      async function DelayedIsland() {
        await Bun.sleep(150)
        return <SharedSeed count={77} />
      }
      export default function StreamPage() {
        return (
          <main>
            <SharedReader id="initial-count" />
            <Suspense fallback={<p id="loading">loading</p>}>
              <DelayedIsland />
            </Suspense>
          </main>
        )
      }
    `,
  }, { prefix: 'prunelle-hydration-p2-app-' })
  browser = await testBrowser({ root: dir })
}, 60_000)

describe('Phase 2 hydration & DOM runtime in Chromium', () => {
  it('hydrates {props.children && <div class="wrap">} and {props.children || <Fallback>} with fragment children without duplication (#575)', async () => {
    const page = await browser.open('/')
    await page.waitFor('#bump')
    expect(await page.evaluate(() => document.querySelectorAll('#wrap-host .wrap').length)).toBe(1)
    expect(await page.text('#w-a')).toBe('A:1')
    expect(await page.text('#w-b')).toBe('B')
    expect(await page.evaluate(() => document.querySelector('#or-host .fb'))).toBeNull()
    expect(await page.text('#o-a')).toBe('O1:1')
    expect(await page.text('#o-b')).toBe('O2')

    await page.click('#bump')
    await page.waitFor(() => document.getElementById('w-a')?.textContent === 'A:2')
    expect(await page.text('#o-a')).toBe('O1:2')
    expect(await page.evaluate(() => document.querySelectorAll('#wrap-host .wrap').length)).toBe(1)
    expect(page.errors).toEqual([])
  }, 30_000)

  it('re-syncs single and multiple <select> values when loop() updates <option> children', async () => {
    const page = await browser.open('/')
    await page.waitFor('#load-opts')
    await page.click('#load-opts')
    await page.waitFor(() => document.querySelectorAll('#single option').length === 3)
    expect(await page.evaluate(() => (document.getElementById('single') as HTMLSelectElement).value)).toBe('beta')
    expect(await page.evaluate(() => [...(document.getElementById('multi') as HTMLSelectElement).selectedOptions].map(o => o.value))).toEqual(['alpha', 'gamma'])
    expect(page.errors).toEqual([])
  }, 30_000)

  it('<Catch> catches errors thrown inside onMount() and renders its fallback', async () => {
    const page = await browser.open('/')
    await page.waitFor('#mount-fb')
    expect(await page.text('#mount-fb')).toBe('mount-kaboom')
    expect(await page.evaluate(() => document.getElementById('before-mount'))).toBeNull()
    expect(page.errors).toEqual([])
  }, 30_000)

  it('streamed <Suspense> reseeds shared signals for islands arriving after initial module load', async () => {
    const page = await browser.open('/stream')
    await page.waitFor(() => document.getElementById('streamed-count')?.textContent === '77')
    expect(await page.text('#initial-count')).toBe('77')
    expect(page.errors).toEqual([])
  }, 30_000)
})

describe('Phase 3 hydration & keyed conditional loops in Chromium (#574, #575, #577)', () => {
  it('#577 preserves row DOM nodes across keyed .map() inside ternary, slice().map(), &&, and ?.map() and toggles empty <-> populated cleanly', async () => {
    const page = await browser.open('/phase3')
    await page.waitFor('#p3-add')

    // Tag hydrated initial DOM nodes to verify identity preservation across mutations
    await page.evaluate(() => {
      const mark = (sel: string) => {
        const el = document.querySelector(sel) as (Element & { __keep?: boolean }) | null
        if (el) el.__keep = true
      }
      mark('#p3-tern .row')
      mark('#p3-slice .srow')
      mark('#p3-and .arow')
      mark('#p3-opt .orow')
    })

    // Append item & bump slice limit: existing row DOM nodes MUST be preserved
    await page.click('#p3-add')
    await page.waitFor(() => document.querySelectorAll('#p3-tern .row').length === 3)
    expect(await page.evaluate(() => ({
      ternKept: (document.querySelector('#p3-tern .row') as { __keep?: boolean })?.__keep === true,
      sliceKept: (document.querySelector('#p3-slice .srow') as { __keep?: boolean })?.__keep === true,
      andKept: (document.querySelector('#p3-and .arow') as { __keep?: boolean })?.__keep === true,
      ternTexts: [...document.querySelectorAll('#p3-tern .row')].map(n => n.textContent),
      sliceTexts: [...document.querySelectorAll('#p3-slice .srow')].map(n => n.textContent),
    }))).toEqual({
      ternKept: true,
      sliceKept: true,
      andKept: true,
      ternTexts: ['A', 'B', 'C'],
      sliceTexts: ['A', 'B', 'C'],
    })

    // Optional chain ?.map() preserves existing row node
    await page.click('#p3-opt-add')
    await page.waitFor(() => document.querySelectorAll('#p3-opt .orow').length === 2)
    expect(await page.evaluate(() => (document.querySelector('#p3-opt .orow') as { __keep?: boolean })?.__keep === true)).toBe(true)

    // Populated -> empty -> populated transition: zero orphaned or duplicated nodes
    await page.click('#p3-clear')
    await page.waitFor(() => document.querySelector('#p3-tern .empty')?.textContent === 'Empty')
    expect(await page.evaluate(() => document.querySelectorAll('#p3-tern .row').length)).toBe(0)
    await page.click('#p3-refill')
    await page.waitFor(() => document.querySelectorAll('#p3-tern .row').length === 1)
    expect(await page.evaluate(() => ({
      emptyGone: document.querySelector('#p3-tern .empty') === null,
      texts: [...document.querySelectorAll('#p3-tern .row')].map(n => n.textContent),
    }))).toEqual({ emptyGone: true, texts: ['A!'] })

    // Empty initial state -> populated transition
    expect(await page.text('#p3-empty-init .empty')).toBe('None')
    await page.click('#p3-fill-empty')
    await page.waitFor(() => document.querySelectorAll('#p3-empty-init .row').length === 1)
    expect(await page.evaluate(() => ({
      emptyGone: document.querySelector('#p3-empty-init .empty') === null,
      texts: [...document.querySelectorAll('#p3-empty-init .row')].map(n => n.textContent),
    }))).toEqual({ emptyGone: true, texts: ['E1'] })

    // && toggle
    await page.click('#p3-toggle-open')
    await page.waitFor(() => document.querySelectorAll('#p3-and .arow').length === 0)
    await page.click('#p3-toggle-open')
    await page.waitFor(() => document.querySelectorAll('#p3-and .arow').length === 1)
    expect(page.errors).toEqual([])
  }, 30_000)

  it('#574 sibling hydrates component conditional fragment and loop children cleanly and preserves row identity', async () => {
    const page = await browser.open('/phase3')
    await page.waitFor('#p3-card-add')

    await page.evaluate(() => {
      ;(document.querySelector('#p3-card-loop .crow') as { __keep?: boolean }).__keep = true
    })

    await page.click('#p3-card-add')
    await page.waitFor(() => document.querySelectorAll('#p3-card-loop .crow').length === 3)
    expect(await page.evaluate(() => ({
      kept: (document.querySelector('#p3-card-loop .crow') as { __keep?: boolean })?.__keep === true,
      loopTexts: [...document.querySelectorAll('#p3-card-loop .crow')].map(n => n.textContent),
      fragTexts: [...document.querySelectorAll('#p3-card-frag b')].map(n => n.textContent),
    }))).toEqual({
      kept: true,
      loopTexts: ['c1', 'c2', 'c3'],
      fragTexts: ['1', '2'],
    })

    await page.click('#p3-card-tog')
    await page.waitFor(() => document.querySelectorAll('#p3-card-loop .crow').length === 0)
    expect(await page.evaluate(() => document.querySelectorAll('#p3-card-frag b').length)).toBe(0)
    await page.click('#p3-card-tog')
    await page.waitFor(() => document.querySelectorAll('#p3-card-loop .crow').length === 3)
    expect(await page.evaluate(() => [...document.querySelectorAll('#p3-card-frag b')].map(n => n.textContent))).toEqual(['1', '2'])
    expect(page.errors).toEqual([])
  }, 30_000)

  it('#575 hydrates PageHead single, multi-conditional, falsy, and absent children with 1:1 SSR parity and single child mount', async () => {
    // Check raw SSR HTML omits .wrap for {false} and absent children
    const res = await browser.app.get('/phase3')
    const ssrHtml = await res.text()
    expect(ssrHtml).toContain('<header id="ph-false"></header>')
    expect(ssrHtml).toContain('<header id="ph-absent"></header>')

    const page = await browser.open('/phase3')
    await page.waitFor('#ph-btn')

    expect(await page.evaluate(() => ({
      singleWraps: document.querySelectorAll('#ph-single .wrap').length,
      singleBtn: document.querySelector('#ph-single .wrap #ph-btn')?.textContent,
      multiWraps: document.querySelectorAll('#ph-multi .wrap').length,
      prevHref: document.querySelector('#ph-multi .wrap #ph-prev')?.getAttribute('href'),
      nextPresent: document.querySelector('#ph-multi .wrap #ph-next') !== null,
      falseWraps: document.querySelectorAll('#ph-false .wrap').length,
      absentWraps: document.querySelectorAll('#ph-absent .wrap').length,
      mounts: (window as unknown as Record<string, { single: number, sibling: number }>).__p3Mounts,
    }))).toEqual({
      singleWraps: 1,
      singleBtn: 'Go',
      multiWraps: 1,
      prevHref: '/p',
      nextPresent: false,
      falseWraps: 0,
      absentWraps: 0,
      mounts: { single: 1, sibling: 1 },
    })

    // Toggle next link inside multi-conditional PageHead
    await page.click('#p3-next-tog')
    await page.waitFor('#ph-next')
    expect(await page.evaluate(() => ({
      multiWraps: document.querySelectorAll('#ph-multi .wrap').length,
      nextHref: document.querySelector('#ph-multi .wrap #ph-next')?.getAttribute('href'),
      mounts: (window as unknown as Record<string, { single: number, sibling: number }>).__p3Mounts,
    }))).toEqual({
      multiWraps: 1,
      nextHref: '/n',
      mounts: { single: 1, sibling: 2 },
    })
    expect(page.errors).toEqual([])
  }, 30_000)
})
