import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testBrowser } from '../src/test/index'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-spa-shell-browser-'))
const SPA = join(import.meta.dir, '../../plugin-spa/src/index.ts')
const SPA_CLIENT = join(import.meta.dir, '../../plugin-spa/src/client.ts')
let browser: BrowserTest

beforeAll(async () => {
  mkdirSync(join(dir, 'src/components'), { recursive: true })
  mkdirSync(join(dir, 'src/routes/orgs/[org]'), { recursive: true })
  mkdirSync(join(dir, 'src/routes/live'), { recursive: true })
  mkdirSync(join(dir, 'src/routes/headed'), { recursive: true })
  mkdirSync(join(dir, 'node_modules/@prunellejs'), { recursive: true })
  symlinkSync(join(import.meta.dir, '..'), join(dir, 'node_modules/prunelle'), 'dir')
  symlinkSync(join(import.meta.dir, '../../plugin-spa'), join(dir, 'node_modules/@prunellejs/spa'), 'dir')

  writeFileSync(join(dir, 'prunelle.config.ts'), `
    import { defineConfig } from 'prunelle/config'
    import { spa } from ${JSON.stringify(SPA)}
    const probe = { name: 'spa-probe', server(api) {
      let lastSpaReq = { sentLayouts: null as string | null, resLayout: null as string | null, vary: null as string | null }
      api.use(async (ctx, next) => {
        const res = await next()
        if (ctx.request.headers.get('x-pru-spa') === '1') {
          lastSpaReq = {
            sentLayouts: ctx.request.headers.get('x-pru-spa-layouts'),
            resLayout: res.headers.get('x-pru-spa-layout'),
            vary: res.headers.get('vary'),
          }
        }
        return res
      })
      api.route('GET', '/_probe', ctx => ctx.json(lastSpaReq))
    } }
    export default defineConfig({ plugins: [spa(), probe] })
  `)

  // Interactive counter island in the root layout (NO [data-persist] attribute).
  writeFileSync(join(dir, 'src/components/ShellCounter.tsx'), `
    import { signal } from 'prunelle'
    export function ShellCounter() {
      const count = signal(0)
      return <button id="shell-inc" type="button" onClick={() => count.value++}>Shell:{count.value}</button>
    }
  `)

  // Root layout: pure children-only so the server can elide it once verified pure, while the client keeps it mounted.
  writeFileSync(join(dir, 'src/routes/_layout.tsx'), `
    import { ShellCounter } from '../components/ShellCounter'
    export default function RootLayout({ children }: { children: JSX.Element }) {
      return (
        <div id="root-shell">
          <header id="shell-header">
            <nav aria-label="Main">
              <a id="nav-alpha" href="/alpha" aria-current="page">Alpha</a>
              <a id="nav-beta" href="/beta">Beta</a>
              <a id="nav-orgs" href="/orgs/acme/overview?tab=1">Orgs</a>
            </nav>
            <ShellCounter />
          </header>
          <main>{children}</main>
        </div>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/alpha.tsx'), `
    import { Head } from 'prunelle'
    export default function Alpha() {
      return <><Head><title>Alpha</title></Head><h1>Alpha</h1><a id="to-beta" href="/beta">Go Beta</a></>
    }
  `)

  writeFileSync(join(dir, 'src/routes/beta.tsx'), `
    import { Head } from 'prunelle'
    export default function Beta() {
      return <><Head><title>Beta</title></Head><h1>Beta</h1><a id="to-alpha" href="/alpha">Go Alpha</a></>
    }
  `)

  // Dynamic-segment org layout with local island state + reactive useNavigation() reader.
  writeFileSync(join(dir, 'src/components/OrgPanel.tsx'), `
    import { signal } from 'prunelle'
    import { useNavigation } from ${JSON.stringify(SPA_CLIENT)}
    export function OrgPanel({ org }: { org: string }) {
      const nav = useNavigation()
      const clicks = signal(0)
      return (
        <div id="org-panel">
          <button id="org-inc" type="button" onClick={() => clicks.value++}>OrgClicks:{clicks.value}</button>
          <span id="org-prop">{org}</span>
          <span id="nav-org">{nav.params.value.org ?? ''}</span>
          <span id="nav-search">{nav.search.value}</span>
          <span id="nav-hash">{nav.hash.value}</span>
        </div>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/orgs/[org]/_layout.tsx'), `
    import { OrgPanel } from '../../../components/OrgPanel'
    export default function OrgLayout({ children, params }: { children: JSX.Element, params: { org: string } }) {
      return (
        <div id="org-shell" data-org={params.org}>
          <OrgPanel org={params.org} />
          <div id="org-body">{children}</div>
        </div>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/orgs/[org]/overview.tsx'), `
    import { Head } from 'prunelle'
    export default function Overview({ params }: { params: { org: string } }) {
      return (
        <>
          <Head><title>Overview {params.org}</title></Head>
          <h1 id="org-heading">Overview:{params.org}</h1>
          <a id="to-members" href={'/orgs/' + params.org + '/members?tab=2#team'}>Members</a>
          <a id="to-other-org" href="/orgs/beta/overview">Switch to Beta</a>
        </>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/orgs/[org]/members.tsx'), `
    import { Head } from 'prunelle'
    export default function Members({ params }: { params: { org: string } }) {
      return (
        <>
          <Head><title>Members {params.org}</title></Head>
          <h1 id="org-heading">Members:{params.org}</h1>
          <a id="to-other-org" href="/orgs/beta/members">Beta Members</a>
        </>
      )
    }
  `)

  // Route with beforeNavigate / afterNavigate guard island.
  writeFileSync(join(dir, 'src/components/GuardControls.tsx'), `
    import { signal } from 'prunelle'
    import { afterNavigate, beforeNavigate, useNavigation } from ${JSON.stringify(SPA_CLIENT)}
    export function GuardControls() {
      const dirty = signal(true)
      const nav = useNavigation()
      beforeNavigate((ev) => {
        if (dirty.value)
          return false
        ;(window as unknown as { __beforeSeen?: string[] }).__beforeSeen ??= []
        ;(window as unknown as { __beforeSeen: string[] }).__beforeSeen.push(ev.type + ':' + new URL(ev.to).pathname)
      })
      afterNavigate((ev) => {
        ;(window as unknown as { __afterSeen?: string[] }).__afterSeen ??= []
        ;(window as unknown as { __afterSeen: string[] }).__afterSeen.push(ev.type + ':' + new URL(ev.from).pathname + '->' + new URL(ev.to).pathname)
      })
      return (
        <div>
          <button id="toggle-dirty" type="button" onClick={() => { dirty.value = !dirty.value }}>Dirty:{dirty.value ? 'yes' : 'no'}</button>
          <span id="guard-path">{nav.pathname.value}</span>
        </div>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/guard.tsx'), `
    import { Head } from 'prunelle'
    import { GuardControls } from '../components/GuardControls'
    export default function GuardPage() {
      return (
        <>
          <Head><title>Guard</title></Head>
          <h1>Guard</h1>
          <GuardControls />
          <a id="leave-guard" href="/beta">Leave</a>
        </>
      )
    }
  `)

  // Route with invalidate() + server-incrementing counter and outer layout counter.
  writeFileSync(join(dir, 'src/live-state.ts'), `
    export const liveState = { layoutRev: 0, pageRev: 0, savedName: '' }
  `)

  writeFileSync(join(dir, 'src/components/LiveControls.tsx'), `
    import { signal } from 'prunelle'
    import { invalidate } from ${JSON.stringify(SPA_CLIENT)}
    export function LiveLayoutCounter() {
      const n = signal(0)
      return <button id="live-layout-btn" type="button" onClick={() => n.value++}>LiveLocal:{n.value}</button>
    }
    export function LiveActions() {
      return (
        <div>
          <button id="btn-invalidate" type="button" onClick={() => void invalidate()}>Refresh</button>
          <button id="btn-invalidate-all" type="button" onClick={() => void invalidate({ all: true })}>Refresh All</button>
        </div>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/live/_layout.tsx'), `
    import { LiveLayoutCounter } from '../../components/LiveControls'
    import { liveState } from '../../live-state'
    export default function LiveLayout({ children, url }: { children: JSX.Element, url: URL }) {
      liveState.layoutRev++
      return (
        <section id="live-shell" data-url={url.pathname}>
          <span id="layout-rev">LayoutRev:{liveState.layoutRev}</span>
          <LiveLayoutCounter />
          {children}
        </section>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/live/index.tsx'), `
    import { Head } from 'prunelle'
    import { LiveActions } from '../../components/LiveControls'
    import { liveState } from '../../live-state'
    const topFiller = Array.from({ length: 8 }, (_, i) => <p>Top {i}</p>)
    const filler = Array.from({ length: 60 }, (_, i) => <p>Row {i}</p>)
    export function load() {
      liveState.pageRev++
      return { rev: liveState.pageRev }
    }
    export default function LivePage({ data }: { data: { rev: number } }) {
      return (
        <>
          <Head><title>Live {data.rev}</title></Head>
          <h1 id="page-rev">PageRev:{data.rev}</h1>
          {topFiller}
          <LiveActions />
          {filler}
        </>
      )
    }
  `)

  // Route with SPA POST form (validation error 422 + 303 redirect) and [data-persist] element.
  writeFileSync(join(dir, 'src/routes/post-form.tsx'), `
    import type { RequestContext } from 'prunelle/server'
    import { Head } from 'prunelle'
    import { liveState } from '../live-state'
    export async function POST(ctx: RequestContext) {
      const form = await ctx.request.formData()
      const name = String(form.get('name') ?? '').trim()
      if (!name) {
        return new Response('<!doctype html><html><head><title>Post Error</title></head><body><main><h1>Post Form</h1><p id="post-err">Name is required</p><div data-persist="keep-box"><input id="keep-input" value="fallback" /></div><form id="pform" method="post" action="/post-form"><input id="name-input" name="name" value="" /><button id="post-submit" type="submit">Save</button></form></main></body></html>', {
          status: 422,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      }
      liveState.savedName = name
      return new Response(null, { status: 303, headers: { location: '/post-done' } })
    }
    export default function PostForm() {
      return (
        <>
          <Head><title>Post Form</title></Head>
          <h1>Post Form</h1>
          <div data-persist="keep-box">
            <input id="keep-input" type="text" value="initial" />
          </div>
          <form id="pform" method="post" action="/post-form">
            <input id="name-input" name="name" value="" />
            <button id="post-submit" type="submit">Save</button>
          </form>
        </>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/post-done.tsx'), `
    import { Head } from 'prunelle'
    import { liveState } from '../live-state'
    export function load() { return { saved: liveState.savedName } }
    export default function PostDone({ data }: { data: { saved: string } }) {
      return (
        <>
          <Head><title>Saved</title></Head>
          <h1 id="saved-name">Saved:{data.saved}</h1>
          <div data-persist="keep-box"><input id="keep-input" type="text" value="fallback" /></div>
        </>
      )
    }
  `)

  // Route group whose children-only layout renders <Head> so purity guard keeps its icon intact.
  writeFileSync(join(dir, 'src/routes/headed/_layout.tsx'), `
    import { Head } from 'prunelle'
    export default function HeadedLayout({ children }: { children: JSX.Element }) {
      return (
        <>
          <Head><link rel="icon" href="/headed.svg" /></Head>
          <section id="headed-shell">{children}</section>
        </>
      )
    }
  `)

  writeFileSync(join(dir, 'src/routes/headed/one.tsx'), `
    import { Head } from 'prunelle'
    export default function One() {
      return <><Head><title>One</title></Head><h1>One</h1><a id="to-two" href="/headed/two">Two</a></>
    }
  `)

  writeFileSync(join(dir, 'src/routes/headed/two.tsx'), `
    import { Head } from 'prunelle'
    export default function Two() {
      return <><Head><title>Two</title></Head><h1>Two</h1></>
    }
  `)

  browser = await testBrowser({ root: dir })
}, 90_000)

afterAll(async () => {
  await browser?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('@prunellejs/spa progressive app shell (real browser)', () => {
  it('keeps shared _layout.tsx islands and DOM mounted across GET navigations without [data-persist], syncs aria-current, and elides pure outer layouts', async () => {
    const page = await browser.open('/alpha')
    try {
      await page.waitFor(() => document.getElementById('shell-inc')?.textContent === 'Shell:0')
      await page.evaluate(() => {
        ;(window as unknown as { __mark: string, __header: Element | null }).__mark = 'alive'
        ;(window as unknown as { __header: Element | null }).__header = document.getElementById('shell-header')
      })

      await page.click('#shell-inc')
      await page.click('#shell-inc')
      await page.waitFor(() => document.getElementById('shell-inc')?.textContent === 'Shell:2')

      await page.click('#to-beta')
      await page.waitFor(() => document.querySelector('h1')?.textContent === 'Beta')

      const state = await page.evaluate(() => ({
        mark: (window as unknown as { __mark?: string }).__mark,
        sameHeader: document.getElementById('shell-header') === (window as unknown as { __header?: Element | null }).__header,
        counter: document.getElementById('shell-inc')?.textContent,
        alphaCurrent: document.getElementById('nav-alpha')?.getAttribute('aria-current'),
        betaCurrent: document.getElementById('nav-beta')?.getAttribute('aria-current'),
      }))
      expect(state).toEqual({
        mark: 'alive',
        sameHeader: true,
        counter: 'Shell:2',
        alphaCurrent: null,
        betaCurrent: 'page',
      })

      // Island inside preserved layout stays interactive after the partial swap.
      await page.click('#shell-inc')
      await page.waitFor(() => document.getElementById('shell-inc')?.textContent === 'Shell:3')

      // Server received x-pru-spa-layouts and elided the verified-pure root layout.
      const probe = await page.evaluate(() => fetch('/_probe').then(r => r.json())) as { sentLayouts: string | null, resLayout: string | null, vary: string | null }
      expect(probe.sentLayouts).toMatch(/^[0-9a-f]{8}$/)
      expect(probe.resLayout).toBe(probe.sentLayouts)
      expect((probe.vary ?? '').toLowerCase()).toContain('x-pru-spa-layouts')
    }
    finally {
      await page.raw.close()
    }
  }, 30_000)

  it('keeps dynamic-segment _layout.tsx mounted within the same param and re-mounts when the param changes, updating useNavigation().params/search/hash', async () => {
    const page = await browser.open('/orgs/acme/overview?tab=1')
    try {
      await page.waitFor(() => document.getElementById('org-inc')?.textContent === 'OrgClicks:0')
      await page.click('#org-inc')
      await page.waitFor(() => document.getElementById('org-inc')?.textContent === 'OrgClicks:1')
      await page.evaluate(() => {
        ;(window as unknown as { __root: Element | null, __org: Element | null }).__root = document.getElementById('shell-header')
        ;(window as unknown as { __org: Element | null }).__org = document.getElementById('org-shell')
      })

      // Same org (/orgs/acme/overview -> /orgs/acme/members?tab=2#team): both root and org layouts stay mounted!
      await page.click('#to-members')
      await page.waitFor(() => document.getElementById('org-heading')?.textContent === 'Members:acme')
      const sameOrg = await page.evaluate(() => ({
        sameRoot: document.getElementById('shell-header') === (window as unknown as { __root?: Element | null }).__root,
        sameOrg: document.getElementById('org-shell') === (window as unknown as { __org?: Element | null }).__org,
        clicks: document.getElementById('org-inc')?.textContent,
        navOrg: document.getElementById('nav-org')?.textContent,
        navSearch: document.getElementById('nav-search')?.textContent,
        navHash: document.getElementById('nav-hash')?.textContent,
      }))
      expect(sameOrg).toEqual({
        sameRoot: true,
        sameOrg: true,
        clicks: 'OrgClicks:1',
        navOrg: 'acme',
        navSearch: '?tab=2',
        navHash: '#team',
      })

      // Different org (/orgs/acme/members -> /orgs/beta/members): root stays mounted, org layout re-mounts cleanly!
      await page.click('#to-other-org')
      await page.waitFor(() => document.getElementById('org-heading')?.textContent === 'Members:beta')
      const diffOrg = await page.evaluate(() => ({
        sameRoot: document.getElementById('shell-header') === (window as unknown as { __root?: Element | null }).__root,
        sameOrg: document.getElementById('org-shell') === (window as unknown as { __org?: Element | null }).__org,
        orgProp: document.getElementById('org-prop')?.textContent,
        navOrg: document.getElementById('nav-org')?.textContent,
        clicks: document.getElementById('org-inc')?.textContent,
      }))
      expect(diffOrg).toEqual({
        sameRoot: true,
        sameOrg: false,
        orgProp: 'beta',
        navOrg: 'beta',
        clicks: 'OrgClicks:0',
      })
    }
    finally {
      await page.raw.close()
    }
  }, 30_000)

  it('blocks link clicks and popstate back navigation via beforeNavigate, fires afterNavigate on commit, and disposes hooks when leaving', async () => {
    const page = await browser.open('/alpha')
    try {
      await page.evaluate(() => {
        ;(window as unknown as { __mark: string }).__mark = 'alive'
      })
      // Navigate to /guard via SPA so there is a history entry behind it for popstate testing.
      await page.evaluate(() => {
        const a = document.createElement('a')
        a.href = '/guard'
        document.body.append(a)
        a.click()
        a.remove()
      })
      await page.waitFor(() => document.getElementById('toggle-dirty')?.textContent === 'Dirty:yes')

      // Dirty guard blocks link click.
      await page.click('#leave-guard')
      await Bun.sleep(150)
      expect(new URL(page.url).pathname).toBe('/guard')
      expect(await page.locator('h1').textContent()).toBe('Guard')

      // Dirty guard also blocks history.back() and restores both location.pathname and useNavigation().pathname!
      await page.evaluate(() => history.back())
      await Bun.sleep(150)
      expect(new URL(page.url).pathname).toBe('/guard')
      expect(await page.locator('#guard-path').textContent()).toBe('/guard')

      // Clear dirty flag -> link click commits and triggers afterNavigate.
      await page.click('#toggle-dirty')
      await page.waitFor(() => document.getElementById('toggle-dirty')?.textContent === 'Dirty:no')
      await page.click('#leave-guard')
      await page.waitFor(() => document.querySelector('h1')?.textContent === 'Beta')

      // Navigate once more from /beta -> /alpha: GuardControls' hooks were disposed on swap, so they do not fire again.
      await page.click('#to-alpha')
      await page.waitFor(() => document.querySelector('h1')?.textContent === 'Alpha')

      const hooksLog = await page.evaluate(() => ({
        mark: (window as unknown as { __mark?: string }).__mark,
        before: (window as unknown as { __beforeSeen?: string[] }).__beforeSeen ?? [],
        after: (window as unknown as { __afterSeen?: string[] }).__afterSeen ?? [],
      }))
      expect(hooksLog).toEqual({
        mark: 'alive',
        before: ['link:/beta'],
        after: ['link:/guard->/beta'],
      })
    }
    finally {
      await page.raw.close()
    }
  }, 30_000)

  it('refreshes current route data with invalidate() preserving scroll and layout state, and refreshes outer layouts with invalidate({ all: true })', async () => {
    const page = await browser.open('/live')
    try {
      await page.waitFor(() => document.getElementById('live-layout-btn')?.textContent === 'LiveLocal:0')
      const before = await page.evaluate(() => ({
        layoutRev: document.getElementById('layout-rev')?.textContent,
        pageRev: document.getElementById('page-rev')?.textContent,
        historyLen: history.length,
      }))

      await page.click('#live-layout-btn')
      await page.waitFor(() => document.getElementById('live-layout-btn')?.textContent === 'LiveLocal:1')
      await page.evaluate(() => window.scrollTo(0, 220))
      await page.waitFor(() => Math.round(window.scrollY) >= 200)
      const scrolledY = await page.evaluate(() => Math.round(window.scrollY))

      // Partial invalidate(): refreshes page load() data, keeps scroll, history length, and outer layout state intact.
      await page.evaluate(() => (document.getElementById('btn-invalidate') as HTMLButtonElement | null)?.click())
      await page.raw.waitForFunction((prev: string | null) => document.getElementById('page-rev')?.textContent !== prev, before.pageRev)
      const afterPartial = await page.evaluate(() => ({
        layoutRev: document.getElementById('layout-rev')?.textContent,
        localBtn: document.getElementById('live-layout-btn')?.textContent,
        historyLen: history.length,
        scrollY: Math.round(window.scrollY),
      }))
      expect(afterPartial.layoutRev).toBe(before.layoutRev)
      expect(afterPartial.localBtn).toBe('LiveLocal:1')
      expect(afterPartial.historyLen).toBe(before.historyLen)
      expect(Math.abs(afterPartial.scrollY - scrolledY)).toBeLessThanOrEqual(5)

      // Full invalidate({ all: true }): re-renders outer layout too.
      const prevPageRev = await page.locator('#page-rev').textContent()
      await page.click('#btn-invalidate-all')
      await page.raw.waitForFunction((prev: string | null) => document.getElementById('page-rev')?.textContent !== prev, prevPageRev)
      const afterAll = await page.evaluate(() => ({
        layoutRev: document.getElementById('layout-rev')?.textContent,
        historyLen: history.length,
      }))
      expect(afterAll.layoutRev).not.toBe(before.layoutRev)
      expect(afterAll.historyLen).toBe(before.historyLen)
    }
    finally {
      await page.raw.close()
    }
  }, 30_000)

  it('submits same-origin POST forms through SPA for 422 errors and 303 redirects without full reload while keeping [data-persist] alive', async () => {
    const page = await browser.open('/post-form')
    try {
      await page.evaluate(() => {
        ;(window as unknown as { __mark: string, __keepInput: Element | null }).__mark = 'alive'
        ;(window as unknown as { __keepInput: Element | null }).__keepInput = document.getElementById('keep-input')
      })
      await page.fill('#keep-input', 'typed-by-user')

      // Empty submission -> 422 HTML swapped in place, no reload, [data-persist] node and value preserved.
      await page.click('#post-submit')
      await page.waitFor(() => document.getElementById('post-err')?.textContent === 'Name is required')
      const after422 = await page.evaluate(() => ({
        mark: (window as unknown as { __mark?: string }).__mark,
        sameInput: document.getElementById('keep-input') === (window as unknown as { __keepInput?: Element | null }).__keepInput,
        keepVal: (document.getElementById('keep-input') as HTMLInputElement | null)?.value,
        path: location.pathname,
      }))
      expect(after422).toEqual({
        mark: 'alive',
        sameInput: true,
        keepVal: 'typed-by-user',
        path: '/post-form',
      })

      // Valid submission -> 303 redirect to /post-done followed via SPA, still no reload and [data-persist] survives.
      await page.fill('#name-input', 'Ada')
      await page.click('#post-submit')
      await page.waitFor(() => document.getElementById('saved-name')?.textContent === 'Saved:Ada')
      const after303 = await page.evaluate(() => ({
        mark: (window as unknown as { __mark?: string }).__mark,
        sameInput: document.getElementById('keep-input') === (window as unknown as { __keepInput?: Element | null }).__keepInput,
        keepVal: (document.getElementById('keep-input') as HTMLInputElement | null)?.value,
        path: location.pathname,
      }))
      expect(after303).toEqual({
        mark: 'alive',
        sameInput: true,
        keepVal: 'typed-by-user',
        path: '/post-done',
      })
    }
    finally {
      await page.raw.close()
    }
  }, 30_000)

  it('preserves <Head> tags rendered by a children-only _layout.tsx across partial SPA swaps', async () => {
    const page = await browser.open('/headed/one')
    try {
      await page.evaluate(() => {
        ;(window as unknown as { __headed: Element | null }).__headed = document.getElementById('headed-shell')
      })
      expect(await page.evaluate(() => document.head.querySelector('link[rel="icon"]')?.getAttribute('href'))).toBe('/headed.svg')

      await page.click('#to-two')
      await page.waitFor(() => document.querySelector('h1')?.textContent === 'Two')

      const after = await page.evaluate(() => ({
        sameShell: document.getElementById('headed-shell') === (window as unknown as { __headed?: Element | null }).__headed,
        icon: document.head.querySelector('link[rel="icon"]')?.getAttribute('href'),
      }))
      expect(after).toEqual({
        sameShell: true,
        icon: '/headed.svg',
      })
    }
    finally {
      await page.raw.close()
    }
  }, 30_000)
})
