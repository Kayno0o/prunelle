import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { createServer } from '../src/server/index'
import { findChrome, sharedBrowser } from './helpers/chrome'

const NOTICEBOARD_ROOT = join(import.meta.dir, '../../../examples/noticeboard')

describe('@prunellejs/live + full-stack examples/noticeboard (browser)', () => {
  it('builds and runs examples/noticeboard end-to-end across two live Chromium tabs (presence, dialog action, live toast, mail outbox, detail route & 404)', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'prunelle-noticeboard-browser-'))
    try {
      const manifest = await build({ root: NOTICEBOARD_ROOT, outDir, minify: true, precompress: false })
      expect(manifest.routes.length).toBeGreaterThanOrEqual(3)
      expect(manifest.actions.some(a => a.exportName === 'pinNotice')).toBe(true)

      // Verify 404 on unknown notice ID via load() returning Response
      const app = await createServer({ root: NOTICEBOARD_ROOT, outDir })
      const missing = await app.handle(new Request('http://localhost/notices/99999'))
      expect(missing.status).toBe(404)

      // Pre-create a second member (Bob) on this server so posting a notice delivers an announcement email to @prunellejs/mail outbox
      const signupBob = await app.handle(new Request('http://localhost/auth/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'origin': 'http://localhost' },
        body: JSON.stringify({ email: 'bob@noticeboard.local', password: 'bob-password-123', name: 'Bob' }),
      }))
      expect(signupBob.status).toBe(201)

      const server = app.serve(0)
      const origin = `http://127.0.0.1:${server.port}`

      const chromePath = findChrome()

      if (chromePath === undefined) {
        server.stop(true)
        await app.dispose?.()
        return
      }

      const browser = await sharedBrowser(chromePath)
      try {
        const guestCtx = await browser.newContext()
        const aliceCtx = await browser.newContext()
        const guestPage = await guestCtx.newPage()
        const alicePage = await aliceCtx.newPage()

        const errors: string[] = []
        guestPage.on('pageerror', e => errors.push(`guest: ${e.message}`))
        alicePage.on('pageerror', e => errors.push(`alice: ${e.message}`))

        // 1. Guest opens the board -> sees SSE presence "Reading now: a guest"
        await guestPage.goto(`${origin}/`, { waitUntil: 'load' })
        await guestPage.waitForFunction(() => document.getElementById('presence')?.textContent?.includes('a guest'))

        // 2. Alice signs up via /login progressive form -> lands on / -> BOTH tabs update live!
        await alicePage.goto(`${origin}/login`, { waitUntil: 'load' })
        await alicePage.fill('#up-name', 'Alice')
        await alicePage.fill('#up-email', 'alice@noticeboard.local')
        await alicePage.fill('#up-pass', 'alice-secret-123')
        await Promise.all([
          alicePage.waitForURL(`${origin}/`),
          alicePage.click('form[action="/auth/signup"] button[type="submit"]'),
        ])

        await guestPage.waitForFunction(() => document.getElementById('presence')?.textContent?.includes('Alice'))
        expect(await guestPage.locator('#presence').textContent()).toBe('Reading now: Alice, a guest')

        // 3. Alice opens the Dialog, pins a notice -> Guest tab immediately sees live toast AND the new notice card!
        await alicePage.waitForFunction(() => [...document.querySelectorAll('pru-island')].every(el => (el as Element & { _d?: unknown })._d !== undefined))
        await alicePage.click('[data-ui="dialog-root"] [data-part="trigger"]')
        await alicePage.fill('#notice-title', 'Friday Potluck')
        await alicePage.fill('#notice-body', 'Bring snacks at 18:00 in the courtyard.')
        await alicePage.click('#submit-notice')

        // Alice sees her own card + toast
        await alicePage.waitForSelector('#notice-list [data-ui="card"]')
        expect(await alicePage.locator('#notice-list [data-ui="card"] [data-part="header"]').first().textContent()).toBe('Friday Potluck')

        // Guest receives live SSE push: card appears + live toast notification!
        await guestPage.waitForSelector('#notice-list [data-ui="card"]')
        expect(await guestPage.locator('#notice-list [data-ui="card"] [data-part="header"]').first().textContent()).toBe('Friday Potluck')
        await guestPage.waitForSelector('[data-ui="toast"]')
        expect(await guestPage.locator('[data-ui="toast"] [data-part="title"]').first().textContent()).toContain('Alice pinned "Friday Potluck"')

        // 4. Guest clicks through to /notices/:id detail page
        await Promise.all([
          guestPage.waitForURL(/\/notices\/\d+$/),
          guestPage.click('#notice-list [data-ui="card"] footer a'),
        ])
        expect(await guestPage.locator('[data-ui="card"] [data-part="header"]').textContent()).toBe('Friday Potluck')

        // 5. Verify @prunellejs/mail dev outbox recorded the announcement email to Bob
        const mailRes = await fetch(`${origin}/_pru/mail.json`)
        expect(mailRes.status).toBe(200)
        const mailJson = await mailRes.json() as { count: number, messages: Array<{ subject: string, to: string[] }> }
        expect(mailJson.count).toBeGreaterThanOrEqual(1)
        expect(mailJson.messages[0]!.subject).toBe('[Noticeboard] Friday Potluck')
        expect(mailJson.messages[0]!.to).toContain('bob@noticeboard.local')

        expect(errors).toEqual([])
      }
      finally {
        await browser.close()
        server.stop(true)
        await app.dispose?.()
      }
    }
    finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 30_000)
})
