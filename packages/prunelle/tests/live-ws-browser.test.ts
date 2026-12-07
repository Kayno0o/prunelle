import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'
import { findChrome } from './helpers/chrome'

describe('@prunellejs/live WebSocket rooms (browser)', () => {
  it('connects over native WebSocket under DEFAULT_CSP, exchanges typed messages across two Chromium tabs, and replays missed events after disconnect', async () => {
    const chromePath = findChrome()
    if (chromePath === undefined)
      return

    const dir = mkdtempSync(join(tmpdir(), 'prunelle-live-ws-browser-'))
    const configPub = resolve(import.meta.dir, '../src/plugins/public.ts')
    const liveServer = resolve(import.meta.dir, '../../plugin-live/src/index.ts')
    const liveClient = resolve(import.meta.dir, '../../plugin-live/src/client.ts')

    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })

    writeFileSync(join(dir, 'src/rooms.ts'), `
import { createRooms } from ${JSON.stringify(liveServer)}

export type ChatEvent = { seq: number, by: string, text: string }

const saySchema = {
  '~standard': {
    version: 1 as const,
    vendor: 'test',
    validate: (v: unknown) => {
      if (typeof v === 'object' && v !== null && typeof (v as { text?: unknown }).text === 'string')
        return { value: { text: (v as { text: string }).text } }
      return { issues: [{ message: 'text must be a string' }] }
    },
  },
}

let seq = 0
export const chat = createRooms<ChatEvent, string>({
  path: '/api/chat',
  room: 'lobby',
  authorize: () => true,
  member: ctx => ctx.url.searchParams.get('name') ?? 'guest',
  replay: 20,
}).on('say', saySchema, ({ text }, sub) => {
  const next = ++seq
  chat.publish(sub.room, { seq: next, by: sub.member, text }, 'chat', String(next))
})
`)

    writeFileSync(join(dir, 'prunelle.config.ts'), `
import { defineConfig } from ${JSON.stringify(configPub)}
import { chat } from './src/rooms'

export default defineConfig({ plugins: [chat] })
`)

    writeFileSync(join(dir, 'src/components/ChatRoom.tsx'), `
import type { chat } from '../rooms'
import { useLive } from ${JSON.stringify(liveClient)}
import { signal } from 'prunelle'

export function ChatRoom({ name }: { name: string }) {
  const items = signal<string[]>([])
  const live = useLive<typeof chat>(\`/api/chat?name=\${name}\`, (msg) => {
    items.value = [...items.value, \`\${msg.seq}:\${msg.by}:\${msg.text}\`]
  }, { baseDelayMs: 30, maxDelayMs: 60 })

  return (
    <section>
      <p id="status">{live.status.value}</p>
      <button id="send" type="button" onClick={() => live.send('say', { text: \`hi from \${name}\` })}>Send</button>
      <ul id="log">
        {items.value.map(line => <li key={line}>{line}</li>)}
      </ul>
    </section>
  )
}
`)

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
import type { RequestContext } from 'prunelle/server'
import { ChatRoom } from '../components/ChatRoom'

export function load(ctx: RequestContext) {
  return { name: ctx.url.searchParams.get('name') ?? 'guest' }
}

export default function Home({ data }: { data: { name: string } }) {
  return (
    <main>
      <ChatRoom name={data.name} />
    </main>
  )
}
`)

    writeFileSync(join(dir, 'src/routes/drop.ts'), `
import { chat } from '../rooms'
import type { RequestContext } from 'prunelle/server'

export function POST(ctx: RequestContext) {
  const mode = ctx.url.searchParams.get('mode')
  if (mode === 'publish') {
    chat.publish('lobby', { seq: 99, by: 'server', text: 'missed-while-away' }, 'chat', '99')
    return new Response('ok')
  }
  return new Response('noop')
}
`)

    let server: ReturnType<Awaited<ReturnType<typeof createServer>>['serve']> | undefined
    let app: Awaited<ReturnType<typeof createServer>> | undefined
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    try {
      await build({ root: dir, minify: true })
      app = await createServer({ root: dir })
      server = app.serve(0, '127.0.0.1')
      const origin = `http://127.0.0.1:${server.port}`

      browser = await chromium.launch({ headless: true, executablePath: chromePath })
      const ctxA = await browser.newContext()
      const ctxB = await browser.newContext()
      const pageA = await ctxA.newPage()
      const pageB = await ctxB.newPage()

      const errors: string[] = []
      const wsUrls: string[] = []
      const sseRequests: string[] = []
      for (const p of [pageA, pageB]) {
        p.on('pageerror', e => errors.push(e.message))
        p.on('console', (msg) => {
          if (msg.type() === 'error')
            errors.push(msg.text())
        })
        p.on('websocket', ws => wsUrls.push(ws.url()))
        p.on('request', (req) => {
          if (req.url().includes('/api/chat') && req.headers()['accept']?.includes('text/event-stream'))
            sseRequests.push(req.url())
        })
      }

      await pageA.goto(`${origin}/?name=alice`, { waitUntil: 'networkidle' })
      await pageB.goto(`${origin}/?name=bob`, { waitUntil: 'networkidle' })
      await pageA.waitForFunction(() => document.getElementById('status')?.textContent === 'open')
      await pageB.waitForFunction(() => document.getElementById('status')?.textContent === 'open')

      // Opened directly over WebSocket (zero EventSource requests, zero console/CSP errors!).
      expect(wsUrls.length).toBe(2)
      expect(sseRequests).toEqual([])

      // Alice clicks Send -> both tabs receive the typed broadcast over WebSocket.
      await pageA.click('#send')
      await pageA.waitForFunction(() => document.getElementById('log')?.textContent?.includes('1:alice:hi from alice'))
      await pageB.waitForFunction(() => document.getElementById('log')?.textContent?.includes('1:alice:hi from alice'))

      // Drop all open sockets via closeStreams(), publish an id'd event while away, then verify automatic reconnect + replay!
      await app.closeStreams?.()
      await fetch(`${origin}/drop?mode=publish`, { method: 'POST', headers: { origin } })
      await pageA.waitForFunction(() => document.getElementById('log')?.textContent?.includes('99:server:missed-while-away'))
      await pageB.waitForFunction(() => document.getElementById('log')?.textContent?.includes('99:server:missed-while-away'))

      // Reconnect URL carried ?lastEventId=1.
      expect(wsUrls.some(u => u.includes('lastEventId=1'))).toBe(true)
      expect(errors).toEqual([])
    }
    finally {
      await browser?.close()
      server?.stop(true)
      await app?.dispose?.()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
