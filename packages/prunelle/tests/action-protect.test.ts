import type { ServerAction } from '../src/server/index'
import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { walkRoutes } from '../src/build/files'
import { ModuleGraph } from '../src/build/graph'
import { checkAppForms } from '../src/cli/check-forms'
import { createAppContext, runWithAppContext } from '../src/plugins/context'
import { action } from '../src/server/action'
import {
  DEFAULT_HONEYPOT_FIELD,
  FORM_TIMESTAMP_FIELD,
  MAX_FORM_AGE_MS,
  renderProtectFields,
  signFormTimestamp,
  verifyActionProtection,
  verifyFormTimestamp,
} from '../src/server/action-protect'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function appWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-action-protect-'))
  tempDirs.push(dir)
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('action protect helpers (#5)', () => {
  it('signs and verifies form timestamps with minTime and two-hour expiry', () => {
    const now = 1_700_000_000_000
    const okToken = signFormTimestamp(now - 2000)
    expect(verifyFormTimestamp(okToken, 1000, now)).toEqual({ ok: true })

    const fastToken = signFormTimestamp(now - 200)
    expect(verifyFormTimestamp(fastToken, 1000, now).ok).toBe(false)

    const futureToken = signFormTimestamp(now + 5000)
    expect(verifyFormTimestamp(futureToken, 0, now).ok).toBe(false)

    const oldToken = signFormTimestamp(now - MAX_FORM_AGE_MS - 1000)
    expect(verifyFormTimestamp(oldToken, 0, now).ok).toBe(false)

    expect(verifyFormTimestamp(signFormTimestamp(now - 119 * 60_000), 0, now)).toEqual({ ok: true })
    expect(verifyFormTimestamp(signFormTimestamp(now - 121 * 60_000), 0, now).ok).toBe(false)

    const tampered = `${okToken.slice(0, -1)}${okToken.endsWith('a') ? 'b' : 'a'}`
    expect(verifyFormTimestamp(tampered, 0, now).ok).toBe(false)
    expect(verifyFormTimestamp(undefined, 0, now).ok).toBe(false)
    expect(verifyFormTimestamp('not-a-token', 0, now).ok).toBe(false)
  })

  it('signs with a key derived from the app secret for its purpose, not the secret itself', () => {
    const before = { form: process.env.PRUNELLE_FORM_SECRET, auth: process.env.AUTH_SECRET }
    process.env.PRUNELLE_FORM_SECRET = 'a-form-secret-of-at-least-32-bytes!!'
    try {
      const token = signFormTimestamp(1_700_000_000_000, '/_pru/action/x')
      const sig = token.slice(token.indexOf('.') + 1)
      const plain = new Bun.CryptoHasher('sha256', process.env.PRUNELLE_FORM_SECRET).update('1700000000000\0/_pru/action/x').digest('hex')
      expect(sig).not.toBe(plain)
      expect(verifyFormTimestamp(token, 0, 1_700_000_005_000, '/_pru/action/x')).toEqual({ ok: true })
      process.env.PRUNELLE_FORM_SECRET = 'another-form-secret-of-32-bytes-or-more'
      expect(verifyFormTimestamp(token, 0, 1_700_000_005_000, '/_pru/action/x').ok).toBe(false)
    }
    finally {
      if (before.form === undefined) delete process.env.PRUNELLE_FORM_SECRET
      else process.env.PRUNELLE_FORM_SECRET = before.form
      if (before.auth === undefined) delete process.env.AUTH_SECRET
      else process.env.AUTH_SECRET = before.auth
    }
  })

  it('refuses a missing, forged, too fast and expired timestamp with the same message', () => {
    const now = 1_700_000_000_000
    const messages = [
      undefined,
      'not-a-token',
      signFormTimestamp(now - 200),
      signFormTimestamp(now - MAX_FORM_AGE_MS - 1000),
    ].map((token) => {
      const refused = verifyActionProtection({ minTime: 1000 }, { [FORM_TIMESTAMP_FIELD]: token }, now)
      return refused.ok ? 'accepted' : refused.error
    })
    expect(messages).toEqual(['Submission rejected', 'Submission rejected', 'Submission rejected', 'Submission rejected'])
  })

  it('warns when a minTime action is defined in production with no secret set, not on its first submit', () => {
    const env = { node: process.env.NODE_ENV, form: process.env.PRUNELLE_FORM_SECRET, auth: process.env.AUTH_SECRET }
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      process.env.NODE_ENV = 'production'
      delete process.env.PRUNELLE_FORM_SECRET
      delete process.env.AUTH_SECRET
      action(() => 'ok', { protect: { honeypot: true } })
      expect(warn).not.toHaveBeenCalled()
      action(() => 'ok', { protect: { minTime: 500 } })
      expect(String(warn.mock.calls[0]?.[0])).toContain('PRUNELLE_FORM_SECRET and AUTH_SECRET are unset')
      process.env.AUTH_SECRET = 'an-auth-secret-of-at-least-32-bytes!!!'
      action(() => 'ok', { protect: { minTime: 500 } })
      expect(warn).toHaveBeenCalledTimes(1)
    }
    finally {
      warn.mockRestore()
      if (env.node === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = env.node
      if (env.form === undefined) delete process.env.PRUNELLE_FORM_SECRET
      else process.env.PRUNELLE_FORM_SECRET = env.form
      if (env.auth === undefined) delete process.env.AUTH_SECRET
      else process.env.AUTH_SECRET = env.auth
    }
  })

  it('strips internal protection fields and rejects non-empty honeypots', () => {
    const now = Date.now()
    const ts = signFormTimestamp(now - 5000)
    const ok = verifyActionProtection(
      { honeypot: true, minTime: 1000 },
      { email: 'a@b.com', [DEFAULT_HONEYPOT_FIELD]: '', [FORM_TIMESTAMP_FIELD]: ts },
      now,
    )
    expect(ok).toEqual({ ok: true, cleanedBody: { email: 'a@b.com' } })

    const bot = verifyActionProtection(
      { honeypot: true, minTime: 1000 },
      { email: 'a@b.com', [DEFAULT_HONEYPOT_FIELD]: 'spam', [FORM_TIMESTAMP_FIELD]: ts },
      now,
    )
    expect(bot.ok).toBe(false)
    expect(bot.cleanedBody).toEqual({ email: 'a@b.com' })

    const custom = verifyActionProtection(
      { honeypot: 'website' },
      { email: 'a@b.com', website: 'http://spam.example' },
      now,
    )
    expect(custom.ok).toBe(false)
  })

  it('validates protect options eagerly in action()', () => {
    expect(() => action(() => 'ok', { protect: { minTime: -1 } })).toThrow(/protect\.minTime/)
    expect(() => action(() => 'ok', { protect: { honeypot: '   ' } })).toThrow(/protect\.honeypot/)
    expect(() => action(() => 'ok', { protect: { rateLimit: { max: 0, windowMs: 1000 } } })).toThrow(/rateLimit\.max/)
  })

  it('#413 refuses a honeypot name the form parser would nest, since the trap would never trip', () => {
    for (const name of ['website.url', 'trap[]', 'trap[0]'])
      expect(() => action(() => 'ok', { protect: { honeypot: name } })).toThrow(/protect\.honeypot .* holds a "\." or a "\["/)
    expect(() => action(() => 'ok', { protect: { honeypot: 'trap-field_2' } })).not.toThrow()
  })

  it('renders accessible visually-hidden honeypot and hidden signed timestamp', () => {
    const html = renderProtectFields({ honeypot: true, minTime: 1500 })
    expect(html).toContain('name="_pru_hp"')
    expect(html).toContain('aria-hidden="true"')
    expect(html).toContain('tabindex="-1"')
    expect(html).toContain('autocomplete="off"')
    expect(html).toContain('name="_pru_ts"')
  })
})

describe('a minTime submit with no signed timestamp (#139)', () => {
  it('says in dev, once per action, that a form rendered in the browser carries none', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const appContext = (dev: boolean) => createAppContext({ root: '/app', outDir: '/app/dist', publicDir: '/app/dist/public', assetPrefix: '/_pru', dev })
      const submit = (url: string, body: Record<string, unknown>) => verifyActionProtection({ minTime: 1000 }, body, Date.now(), url)
      const early = { [FORM_TIMESTAMP_FIELD]: signFormTimestamp(Date.now(), '/_pru/action/early') }

      runWithAppContext(appContext(false), () => submit('/_pru/action/prod', {}))
      runWithAppContext(appContext(true), () => submit('/_pru/action/early', early))
      expect(warn).not.toHaveBeenCalled()

      const refused = runWithAppContext(appContext(true), () => submit('/_pru/action/join', { email: 'a@b.test' }))
      runWithAppContext(appContext(true), () => submit('/_pru/action/join', {}))
      runWithAppContext(appContext(true), () => submit('/_pru/action/leave', {}))
      expect(refused).toMatchObject({ ok: false, error: 'Submission rejected' })
      expect(warn.mock.calls.map(([message]) => String(message).split(', which')[0])).toEqual([
        'prunelle: the action at /_pru/action/join refused a submit with no signed _pru_ts timestamp',
        'prunelle: the action at /_pru/action/leave refused a submit with no signed _pru_ts timestamp',
      ])
      expect(String(warn.mock.calls[0]![0])).toContain('render the form in the page\'s first render and hide it until needed, or drop minTime')
    }
    finally {
      warn.mockRestore()
    }
  })
})

describe('public form action protection end-to-end (#5)', () => {
  it('injects honeypot + signed timestamp on zero-JS form (0 B client JS), enforces all protections, and strips internal fields before strict schema', async () => {
    const dir = appWith({
      'src/actions/contact.ts': `
        import { action } from 'prunelle/server'

        let calls = 0
        export function getCalls() { return calls }

        // Strict schema that rejects any unknown keys (like _pru_hp or _pru_ts if they were not stripped).
        const strictSchema = {
          '~standard': {
            version: 1 as const,
            vendor: 'test',
            validate(raw: unknown) {
              const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
              const keys = Object.keys(obj)
              const extra = keys.filter(k => k !== 'email' && k !== 'message')
              if (extra.length > 0)
                return { issues: [{ message: 'Unexpected keys: ' + extra.join(',') }] }
              if (typeof obj.email !== 'string' || !obj.email.includes('@'))
                return { issues: [{ message: 'Invalid email', path: ['email'] }] }
              if (typeof obj.message !== 'string' || obj.message.length < 3)
                return { issues: [{ message: 'Too short', path: ['message'] }] }
              return { value: { email: obj.email, message: obj.message } }
            },
          },
        }

        export const sendContact = action(strictSchema, async (input) => {
          calls++
          return { received: input }
        }, {
          flashFields: ['email', 'message'],
          protect: {
            rateLimit: { max: 2, windowMs: 60_000 },
            honeypot: true,
            minTime: 500,
          },
        })

        let pingCalls = 0
        export function getPingCalls() { return pingCalls }
        export const ping = action(async () => {
          pingCalls++
          return { pong: true }
        }, {
          protect: { honeypot: 'company', minTime: 500 },
        })
      `,
      'src/routes/index.tsx': `
        import type { PageProps } from 'prunelle/server'
        import { getActionError } from 'prunelle/server'
        import { ping, sendContact } from '../actions/contact'

        export default function ContactPage({ locals }: PageProps) {
          const err = getActionError(locals)
          return (
            <main>
              {err && <p class="err">{err.error}|{err.values?.email ?? ''}</p>}
              <form action={sendContact} method="post">
                <label>Email <input name="email" /></label>
                <label>Message <textarea name="message" /></label>
                <button type="submit">Send</button>
              </form>
              <form action={ping} method="post">
                <button type="submit">Ping</button>
              </form>
            </main>
          )
        }
      `,
    })

    const app = await testApp({ root: dir, trustProxy: true })
    try {
      // Static form page ships 0 B client JS (no islands).
      const homeRoute = app.manifest!.routes.find(r => r.path === '/')!
      expect(homeRoute.islandChunks).toEqual([])

      // SSR automatically injects honeypot and signed _pru_ts right before </form>.
      const html = await (await app.get('/')).text()
      expect(html).toContain('name="_pru_hp"')
      expect(html).toContain('aria-hidden="true"')
      expect(html).toContain('name="_pru_ts"')
      expect(html).toContain('name="company"')
      const tsMatch = /name="_pru_ts" value="(\d+\.[0-9a-f]+)"/.exec(html)
      expect(tsMatch).not.toBeNull()

      const mod = await app.import('src/actions/contact.ts') as {
        sendContact: ServerAction<{ email: string, message: string }, { received: { email: string, message: string } }>
        ping: ServerAction<void, { pong: boolean }>
        getCalls: () => number
        getPingCalls: () => number
      }

      // 1. Filled honeypot is rejected BEFORE handler runs (JSON & zero-JS form).
      const hpRes = await app.submit(mod.sendContact, { email: 'bot@x.com', message: 'hello', _pru_hp: 'gotcha' }, { 'accept': 'application/json', 'x-forwarded-for': '10.0.0.1' })
      expect(hpRes.status).toBe(400)
      expect(mod.getCalls()).toBe(0)

      // 2. Too-fast submission (fresh SSR timestamp) is rejected BEFORE handler runs.
      const fastRes = await app.submit(mod.sendContact, { email: 'fast@x.com', message: 'hello', _pru_ts: tsMatch![1]! }, { 'accept': 'application/json', 'x-forwarded-for': '10.0.0.2' })
      expect(fastRes.status).toBe(400)
      expect(mod.getCalls()).toBe(0)

      // 3. Zero-JS form submit rejection flashes error + safe values (without _pru_hp/_pru_ts) and redirects 303.
      const noJsBot = await app.submit(
        mod.sendContact,
        { email: 'user@x.com', message: 'hello', _pru_ts: signFormTimestamp(Date.now(), mod.sendContact.url) },
        { 'accept': 'text/html', 'referer': 'http://localhost/', 'x-forwarded-for': '10.0.0.3' },
      )
      expect(noJsBot.status).toBe(303)
      const afterFlash = await (await app.get('/')).text()
      expect(afterFlash).toContain('<p class="err">Submission rejected|user@x.com</p>')
      expect(mod.getCalls()).toBe(0)

      // 4. Direct JSON RPC without _pru_ts is rejected with 400.
      const rpcMissingTs = await app.post(mod.sendContact.url, { email: 'a@b.com', message: 'hello' }, { 'x-forwarded-for': '10.0.0.4' })
      expect(rpcMissingTs.status).toBe(400)
      expect(mod.getCalls()).toBe(0)

      // 5. testApp().submit() auto-fills valid aged _pru_ts + empty honeypot; strict schema sees no internal fields.
      const ok1 = await app.submit(mod.sendContact, { email: 'a@b.com', message: 'hello' }, { 'accept': 'application/json', 'x-forwarded-for': '10.0.0.5' })
      expect(ok1.status).toBe(200)
      expect(await ok1.json()).toEqual({ ok: true, data: { received: { email: 'a@b.com', message: 'hello' } } })
      expect(mod.getCalls()).toBe(1)

      const ok2 = await app.submit(mod.sendContact, { email: 'b@b.com', message: 'world' }, { 'accept': 'application/json', 'x-forwarded-for': '10.0.0.5' })
      expect(ok2.status).toBe(200)
      expect(mod.getCalls()).toBe(2)

      // 6. Third submission hits protect.rateLimit -> 429 + Retry-After, handler not run.
      const limited = await app.submit(mod.sendContact, { email: 'c@b.com', message: 'again' }, { 'accept': 'application/json', 'x-forwarded-for': '10.0.0.5' })
      expect(limited.status).toBe(429)
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
      expect(mod.getCalls()).toBe(2)

      // 7. Schema-less action still parses body and enforces custom honeypot & minTime.
      const pingBot = await app.submit(mod.ping, { company: 'SpamCorp' }, { accept: 'application/json' })
      expect(pingBot.status).toBe(400)
      expect(mod.getPingCalls()).toBe(0)

      const pingOk = await app.submit(mod.ping, {}, { accept: 'application/json' })
      expect(pingOk.status).toBe(200)
      expect(await pingOk.json()).toEqual({ ok: true, data: { pong: true } })
      expect(mod.getPingCalls()).toBe(1)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('injects protect fields into island forms using useAction(fn).action', async () => {
    const dir = appWith({
      'src/actions/newsletter.ts': `
        import { action } from 'prunelle/server'
        export const subscribe = action(async () => ({ ok: 1 }), {
          protect: { honeypot: true, minTime: 1000 },
        })
      `,
      'src/routes/index.tsx': `
        import { useAction } from 'prunelle'
        import { subscribe } from '../actions/newsletter'

        export default function Newsletter() {
          const form = useAction(subscribe)
          return (
            <form action={form.action} method="post" onSubmit={form.onSubmit}>
              <input name="email" />
              <button type="submit">Join</button>
            </form>
          )
        }
      `,
    })

    const app = await testApp({ root: dir })
    try {
      const html = await (await app.get('/')).text()
      expect(html).toContain('name="_pru_hp"')
      expect(html).toContain('name="_pru_ts"')
      // Hidden fields are injected right before </form> so hydration child indices stay intact.
      expect(html).toMatch(/<button type="submit">Join<\/button><input type="text" name="_pru_hp"[\s\S]*name="_pru_ts"[^>]*><\/form>/)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('warns in checkAppForms on unguarded public form actions, but skips protected or middleware-guarded ones', async () => {
    const dir = appWith({
      'src/actions/forms.ts': `
        import { action } from 'prunelle/server'
        export const publicOpen = action(async () => 'open')
        export const publicProtected = action(async () => 'safe', { protect: { honeypot: true } })
        export const publicLimited = action(async () => 'limited', { rateLimit: { max: 5, windowMs: 60_000 } })
      `,
      'src/routes/contact.tsx': `
        import { publicLimited, publicOpen, publicProtected } from '../actions/forms'
        export default function Contact() {
          return (
            <main>
              <form action={publicOpen} method="post"><button>Open</button></form>
              <form action={publicProtected} method="post"><button>Safe</button></form>
              <form action={publicLimited} method="post"><button>Limited</button></form>
            </main>
          )
        }
      `,
      'src/routes/admin/_middleware.ts': `
        import type { Middleware } from 'prunelle/server'
        const guard: Middleware = (_ctx, next) => next()
        export default guard
      `,
      'src/routes/admin/actions.ts': `
        import { action } from 'prunelle/server'
        export const adminAction = action(async () => 'admin')
      `,
      'src/routes/admin/index.tsx': `
        import { publicOpen } from '../../actions/forms'
        import { adminAction } from './actions'
        export default function Admin() {
          return (
            <main>
              <form action={adminAction} method="post"><button>Admin</button></form>
              <form action={publicOpen} method="post"><button>Reuse</button></form>
            </main>
          )
        }
      `,
    })

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const result = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(result.errors).toEqual([])
    const unguarded = result.warnings.filter(w => w.includes('action/unguarded-public-form'))
    expect(unguarded).toHaveLength(1)
    expect(unguarded[0]).toContain('src/routes/contact.tsx')
    expect(unguarded[0]).toContain('publicOpen')
    expect(unguarded[0]).toContain('protect')
  })

  it('refuses in checkAppForms a minTime form on a prerendered or cached page, whose signed timestamp would be rendered once', async () => {
    const dir = appWith({
      'src/actions/forms.ts': `
        import { action } from 'prunelle/server'
        export const timed = action(async () => 'timed', { protect: { minTime: 1500 } })
        export const trapped = action(async () => 'trapped', { protect: { honeypot: true } })
      `,
      'src/routes/static.tsx': `
        import { timed, trapped } from '../actions/forms'
        export const prerender = true
        export default function Static() {
          return <main><form action={timed} method="post"><button>Send</button></form><form action={trapped} method="post"><button>Trap</button></form></main>
        }
      `,
      'src/routes/news/_layout.tsx': `
        import type { JSX } from 'prunelle'
        import { timed } from '../../actions/forms'
        export default function Layout(props: { children: JSX.Element }) {
          return <div>{props.children}<form action={timed} method="post"><button>Subscribe</button></form></div>
        }
      `,
      'src/routes/news/index.tsx': `
        export const cache = '5m'
        export default function News() { return <main>News</main> }
      `,
      'src/routes/live.tsx': `
        import { timed } from '../actions/forms'
        export default function Live() {
          return <main><form action={timed} method="post"><button>Send</button></form></main>
        }
      `,
    })

    const routesDir = join(dir, 'src/routes')
    const routeFiles = walkRoutes(routesDir).sort()
    const graph = new ModuleGraph(dir)
    for (const f of routeFiles)
      graph.load(f)

    const result = await checkAppForms({ root: dir, routesDir, routeFiles, graph })
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toStartWith('src/routes/news/_layout.tsx:')
    expect(result.errors[0]).toContain('[action/min-time-frozen] Form bound to action "timed" uses protect.minTime on src/routes/news/index.tsx, which exports cache')
    expect(result.errors[0]).toContain(`every submit is refused ${MAX_FORM_AGE_MS / 3_600_000} h after the render`)
    expect(result.errors[1]).toStartWith('src/routes/static.tsx:')
    expect(result.errors[1]).toContain('[action/min-time-frozen] Form bound to action "timed" uses protect.minTime on src/routes/static.tsx, which exports prerender = true')
  })

  const timedFormApp = (): string => appWith({
    'src/actions/forms.ts': `
      import { action } from 'prunelle/server'
      export const timed = action(async () => 'timed', { protect: { minTime: 1500 } })
    `,
    'src/routes/index.tsx': `
      import { timed } from '../actions/forms'
      export default function Home() {
        return <main><form action={timed} method="post"><button>Send</button></form></main>
      }
    `,
    'src/routes/about.tsx': `
      export default function About() { return <main>About</main> }
    `,
  })

  it('renders a minTime form page at request time instead of auto-prerendering it', async () => {
    await using app = await testApp({ root: timedFormApp(), autoPrerender: true })
    const routes = app.manifest?.routes ?? []
    expect(routes.find(r => r.path === '/')?.prerender).toBe(false)
    expect(routes.find(r => r.path === '/')?.prerendered).toBeUndefined()
    expect(routes.find(r => r.path === '/about')?.prerendered).toEqual({ '/about': 'prerendered/about/index.html' })
    const token = async (): Promise<string | undefined> => /name="_pru_ts" value="([^"]+)"/.exec(await (await app.get('/')).text())?.[1]
    const first = await token()
    await Bun.sleep(5)
    expect(await token()).not.toBe(first)
  })

  it('refuses a static export of a page holding a minTime form', async () => {
    const { build } = await import('../src/build/index')
    await expect(build({ root: timedFormApp(), static: true, minify: false })).rejects.toThrow('prunelle build --static: "/" renders a form whose action uses protect.minTime')
  })
})
