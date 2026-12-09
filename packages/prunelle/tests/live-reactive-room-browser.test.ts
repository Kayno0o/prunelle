import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { testBrowser } from '../src/test/index'

// #441: `useLive()` takes a getter, so a room that follows a signal moves its stream with it.

const dir = mkdtempSync(join(tmpdir(), 'prunelle-live-reactive-browser-'))
const liveServer = resolve(import.meta.dir, '../../plugin-live/src/index.ts')
const liveClient = resolve(import.meta.dir, '../../plugin-live/src/client.ts')
const configPub = resolve(import.meta.dir, '../src/plugins/public.ts')
let browser: BrowserTest

function write(file: string, text: string): void {
  mkdirSync(join(dir, file, '..'), { recursive: true })
  writeFileSync(join(dir, file), text)
}

beforeAll(async () => {
  write('src/rooms.ts', `
    import { createRooms } from ${JSON.stringify(liveServer)}
    export const rooms = createRooms<{ text: string }, string>({
      path: '/api/live',
      room: ctx => ctx.url.searchParams.get('room') ?? 'a',
      authorize: () => true,
      member: () => 'guest',
    })
  `)
  write('prunelle.config.ts', `
    import { defineConfig } from ${JSON.stringify(configPub)}
    import { rooms } from './src/rooms'
    export default defineConfig({ plugins: [rooms] })
  `)
  write('src/components/Follow.tsx', `
    import type { rooms } from '../rooms'
    import { useLive } from ${JSON.stringify(liveClient)}
    import { signal } from 'prunelle'

    export function Follow() {
      const room = signal('a')
      const live = useLive<typeof rooms>(() => '/api/live?room=' + room.value, undefined, { baseDelayMs: 30, maxDelayMs: 60 })
      return (
        <section>
          <p id="status">{live.status.value}</p>
          <p id="room">{room.value}</p>
          <p id="last">{live.last.value?.text ?? ''}</p>
          <button id="switch" type="button" onClick={() => { room.value = 'b' }}>switch</button>
        </section>
      )
    }
  `)
  write('src/routes/index.tsx', `
    import { Follow } from '../components/Follow'
    export default function Home() { return <main><Follow /></main> }
  `)
  write('src/routes/say.ts', `
    import type { RequestContext } from 'prunelle/server'
    import { rooms } from '../rooms'
    export function POST(ctx: RequestContext) {
      rooms.publish(ctx.url.searchParams.get('room') ?? 'a', { text: ctx.url.searchParams.get('text') ?? '' })
      return new Response('ok')
    }
  `)
  browser = await testBrowser({ root: dir })
}, 60_000)

afterAll(async () => {
  await browser.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('useLive() with a reactive room, in a browser (#441)', () => {
  it('follows the signal: the old room stops reaching the page and the new one starts', async () => {
    const say = (room: string, text: string) => fetch(`${browser.origin}/say?room=${room}&text=${text}`, { method: 'POST', headers: { origin: browser.origin } })
    const page = await browser.open('/')
    await page.waitFor(() => document.getElementById('status')?.textContent === 'open')

    await say('a', 'one')
    await page.waitFor(() => document.getElementById('last')?.textContent === 'one')

    await page.click('#switch')
    await page.waitFor(() => document.getElementById('room')?.textContent === 'b')
    await page.waitFor(() => document.getElementById('status')?.textContent === 'open')
    await say('a', 'stale')
    await say('b', 'two')
    await page.waitFor(() => document.getElementById('last')?.textContent === 'two')
    expect(await page.text('#last')).toBe('two')
    expect(page.errors).toEqual([])
    await page.close()
  })
})
