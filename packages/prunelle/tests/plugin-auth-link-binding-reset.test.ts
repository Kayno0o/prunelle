import { expect, test } from 'bun:test'
import { createAuth, oauthProvider } from '../../plugin-auth/src/index'
import type { AuthMailPayload } from '../../plugin-auth/src/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { minimalApp } = useTempFixtures('prunelle-auth-link-binding-reset-')

const SECRET = 'link-binding-535-secret-at-least-32-bytes!'
const PASSWORD = 'strong-password-alice-123'
const NEW_PASSWORD = 'a-brand-new-password-1'
const JSON_HEADERS = { accept: 'application/json' }

async function setup() {
  const mails: AuthMailPayload[] = []
  const auth = createAuth({ secret: SECRET, site: 'http://localhost', rateLimit: false, sendMail: (mail) => { mails.push(mail) } })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
  const linkPath = (mail: AuthMailPayload): string => { const url = new URL(mail.url); return `${url.pathname}${url.search}` }
  const hasSession = (res: Response): boolean => res.headers.getSetCookie().some(cookie => cookie.startsWith('pru_session=') && !cookie.startsWith('pru_session=;'))
  return { auth, app, mails, linkPath, hasSession }
}

test('#535 a password reset link opened in the browser that asked for it shows the reset form as before', async () => {
  const { auth, app, mails, linkPath } = await setup()
  try {
    await app.post('/auth/forgot-password', { email: 'alice@example.com' }, JSON_HEADERS)
    const path = linkPath(mails.at(-1)!)
    const page = await (await app.get(path)).text()
    expect(page).not.toContain('another browser')
    expect(page).toContain('type="password"')
    const token = new URL(`http://localhost${path}`).searchParams.get('token')!
    expect((await app.post('/auth/reset-password', { token, password: NEW_PASSWORD }, JSON_HEADERS)).status).toBe(200)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a reset link an attacker asked for, opened in a victim\'s browser, names the account and signs nobody in without confirmation', async () => {
  const { auth, app, mails, linkPath, hasSession } = await setup()
  try {
    await auth.createUser({ email: 'attacker@example.com', password: PASSWORD, emailVerified: true })
    await app.post('/auth/forgot-password', { email: 'attacker@example.com' }, JSON_HEADERS)
    const path = linkPath(mails.at(-1)!)
    const token = new URL(`http://localhost${path}`).searchParams.get('token')!
    app.clearCookies()

    const page = await (await app.get(path)).text()
    expect(page).toContain('attacker@example.com')
    expect(page).toContain('another browser')
    expect(page).not.toContain('type="password"')

    const unconfirmed = await app.post('/auth/reset-password', { token, password: NEW_PASSWORD }, JSON_HEADERS)
    expect(unconfirmed.status).toBe(409)
    expect(await unconfirmed.json()).toMatchObject({ code: 'link.other-browser', email: 'attacker@example.com' })
    expect(hasSession(unconfirmed)).toBe(false)

    // The page's own button leads to the reset form, still without signing in.
    const form = await app.fetch('/auth/reset-password', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, confirm: 'other-browser' }).toString() })
    expect(await form.text()).toContain('type="password"')
    expect(hasSession(form)).toBe(false)

    const confirmed = await app.post('/auth/reset-password', { token, password: NEW_PASSWORD, confirm: 'other-browser' }, JSON_HEADERS)
    expect(confirmed.status).toBe(200)
    expect(hasSession(confirmed)).toBe(true)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a spent reset link opened from another browser gets the plain page on GET and a 400 on POST', async () => {
  const { auth, app, mails, linkPath, hasSession } = await setup()
  try {
    await app.post('/auth/forgot-password', { email: 'alice@example.com' }, JSON_HEADERS)
    const path = linkPath(mails.at(-1)!)
    const token = new URL(`http://localhost${path}`).searchParams.get('token')!
    expect((await app.post('/auth/reset-password', { token, password: NEW_PASSWORD }, JSON_HEADERS)).status).toBe(200)
    app.clearCookies()

    const page = await (await app.get(path)).text()
    expect(page).not.toContain('another browser')
    expect(page).not.toContain('alice@example.com')
    const spent = await app.post('/auth/reset-password', { token, password: 'another-new-password-2' }, JSON_HEADERS)
    expect(spent.status).toBe(400)
    expect(hasSession(spent)).toBe(false)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 the verification link mailed after an OAuth sign-up is bound to the browser that signed up', async () => {
  const mails: AuthMailPayload[] = []
  const provider = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === '/token')
        return Response.json({ access_token: 'tok' })
      return Response.json({ id: 'u-1', email: 'carol@example.com', emailVerified: false })
    },
  })
  const origin = `http://127.0.0.1:${provider.port}`
  const auth = createAuth({
    secret: SECRET,
    site: 'http://localhost',
    requireEmailVerification: true,
    rateLimit: false,
    providers: [oauthProvider({
      id: 'mock',
      clientId: 'cid',
      clientSecret: 'csec',
      authorizeUrl: `${origin}/auth`,
      tokenUrl: `${origin}/token`,
      scopes: ['email'],
      fetchProfile: async () => (await fetch(`${origin}/user`)).json() as Promise<{ id: string, email: string, emailVerified: boolean }>,
    })],
    sendMail: (mail) => { mails.push(mail) },
  })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  const cookiesOf = (res: Response): string[] => res.headers.getSetCookie().map(c => c.split(';')[0]!).filter(c => !c.endsWith('='))
  const postJson = (path: string, body: object): Promise<Response> => app.fetch(path, { method: 'POST', headers: { ...JSON_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  try {
    const start = await app.fetch('/auth/oauth/mock?redirect=/welcome')
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!
    const callback = await app.fetch(`/auth/oauth/mock/callback?code=c1&state=${state}`, { headers: { cookie: cookiesOf(start).join('; ') } })
    expect(callback.status).toBe(302)
    const url = new URL(mails.at(-1)!.url)
    const path = `${url.pathname}${url.search}`

    expect(await (await app.fetch(path)).text()).not.toContain('another browser')
    app.clearCookies()
    const elsewhere = await (await app.fetch(path)).text()
    expect(elsewhere).toContain('carol@example.com')
    expect(elsewhere).toContain('another browser')
    const token = url.searchParams.get('token')!
    expect((await postJson('/auth/verify-email', { token })).status).toBe(409)
    expect((await postJson('/auth/verify-email', { token, confirm: 'other-browser' })).status).toBe(200)
  }
  finally {
    await app.dispose()
    auth.dispose()
    provider.stop(true)
  }
})
