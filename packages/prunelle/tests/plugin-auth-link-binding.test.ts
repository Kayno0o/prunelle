import { expect, test } from 'bun:test'
import { createAuth, memoryAuthStore } from '../../plugin-auth/src/index'
import type { AuthMailPayload } from '../../plugin-auth/src/index'
import { testApp } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const { minimalApp } = useTempFixtures('prunelle-auth-link-binding-')

const SECRET = 'link-binding-535-secret-at-least-32-bytes!'
const PASSWORD = 'strong-password-alice-123'
const JSON_HEADERS = { accept: 'application/json' }

async function setup(requireEmailVerification = false) {
  const mails: AuthMailPayload[] = []
  const auth = createAuth({ secret: SECRET, site: 'http://localhost', requireEmailVerification, rateLimit: false, sendMail: (mail) => { mails.push(mail) } })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
  const linkPath = (mail: AuthMailPayload): string => { const url = new URL(mail.url); return `${url.pathname}${url.search}` }
  const hasSession = (res: Response): boolean => res.headers.getSetCookie().some(cookie => cookie.startsWith('pru_session=') && !cookie.startsWith('pru_session=;'))
  return { auth, app, mails, linkPath, hasSession }
}

test('#557 a magic-link request with no mailer sets no link cookie, which the declared cookies leave out', async () => {
  const auth = createAuth({ secret: SECRET, site: 'http://localhost', requireEmailVerification: false, rateLimit: false })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  try {
    const res = await app.post('/auth/magic-link', { email: 'alice@example.com' }, JSON_HEADERS)
    expect(res.headers.getSetCookie().some(cookie => cookie.startsWith('pru_session_link='))).toBe(false)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a magic link opened in the browser that asked for it signs in as before', async () => {
  const { auth, app, mails, linkPath, hasSession } = await setup()
  try {
    await app.post('/auth/magic-link', { email: 'alice@example.com' }, JSON_HEADERS)
    const path = linkPath(mails.at(-1)!)
    const page = await (await app.get(path)).text()
    expect(page).not.toContain('another browser')
    const token = new URL(`http://localhost${path}`).searchParams.get('token')!
    expect(hasSession(await app.post('/auth/magic-link/verify', { token }, JSON_HEADERS))).toBe(true)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a magic link opened in another browser names the account and signs in only once confirmed, and is not spent by the page', async () => {
  const { auth, app, mails, linkPath, hasSession } = await setup()
  try {
    await app.post('/auth/magic-link', { email: 'alice@example.com' }, JSON_HEADERS)
    const path = linkPath(mails.at(-1)!)
    const token = new URL(`http://localhost${path}`).searchParams.get('token')!
    app.clearCookies()

    const page = await (await app.get(path)).text()
    expect(page).toContain('alice@example.com')
    expect(page).toContain('another browser')

    const unconfirmed = await app.post('/auth/magic-link/verify', { token }, JSON_HEADERS)
    expect(unconfirmed.status).toBe(409)
    expect(await unconfirmed.json()).toMatchObject({ code: 'link.other-browser', email: 'alice@example.com' })
    expect(hasSession(unconfirmed)).toBe(false)

    const confirmed = await app.post('/auth/magic-link/verify', { token, confirm: 'other-browser' }, JSON_HEADERS)
    expect(confirmed.status).toBe(200)
    expect(hasSession(confirmed)).toBe(true)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a link an attacker asked for, sent to a victim, shows the attacker\'s address and opens no session without the victim\'s confirmation', async () => {
  const { auth, app, mails, linkPath, hasSession } = await setup()
  try {
    await auth.createUser({ email: 'attacker@example.com', password: PASSWORD, emailVerified: true })
    await app.post('/auth/magic-link', { email: 'attacker@example.com' }, JSON_HEADERS)
    const path = linkPath(mails.at(-1)!)
    app.clearCookies()
    // The victim's browser follows the attacker's link.
    const page = await (await app.get(path)).text()
    expect(page).toContain('attacker@example.com')
    const token = new URL(`http://localhost${path}`).searchParams.get('token')!
    expect(hasSession(await app.post('/auth/magic-link/verify', { token }))).toBe(false)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a verification link is bound the same way', async () => {
  const { auth, app, mails, linkPath, hasSession } = await setup(true)
  try {
    await app.post('/auth/signup', { email: 'bob@example.com', password: PASSWORD }, JSON_HEADERS)
    // The mail goes out after the answer.
    await Bun.sleep(50)
    const path = linkPath(mails.at(-1)!)
    const token = new URL(`http://localhost${path}`).searchParams.get('token')!
    app.clearCookies()
    expect(await (await app.get(path)).text()).toContain('bob@example.com')
    const unconfirmed = await app.post('/auth/verify-email', { token }, JSON_HEADERS)
    expect(unconfirmed.status).toBe(409)
    expect(hasSession(await app.post('/auth/verify-email', { token, confirm: 'other-browser' }, JSON_HEADERS))).toBe(true)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a link made without a request, or by 0.11, has no browser to be bound to and works anywhere', async () => {
  const { auth, app, hasSession } = await setup()
  try {
    const url = await auth.sendMagicLink('alice@example.com', 'http://localhost')
    const token = new URL(url).searchParams.get('token')!
    expect(hasSession(await app.post('/auth/magic-link/verify', { token }, JSON_HEADERS))).toBe(true)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a spent link opened from another browser gets the plain page on GET and a 400 on POST', async () => {
  const { auth, app, mails, linkPath, hasSession } = await setup()
  try {
    await app.post('/auth/magic-link', { email: 'alice@example.com' }, JSON_HEADERS)
    const path = linkPath(mails.at(-1)!)
    const token = new URL(`http://localhost${path}`).searchParams.get('token')!
    expect(hasSession(await app.post('/auth/magic-link/verify', { token }, JSON_HEADERS))).toBe(true)
    app.clearCookies()

    const page = await (await app.get(path)).text()
    expect(page).not.toContain('another browser')
    expect(page).not.toContain('alice@example.com')
    const spent = await app.post('/auth/magic-link/verify', { token }, JSON_HEADERS)
    expect(spent.status).toBe(400)
    expect(hasSession(spent)).toBe(false)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 an expired link opened from another browser gets the plain page on GET and a 400 on POST', async () => {
  const mails: AuthMailPayload[] = []
  const auth = createAuth({ secret: SECRET, site: 'http://localhost', tokenTtlSeconds: 1, rateLimit: false, sendMail: (mail) => { mails.push(mail) } })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  try {
    await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
    await app.post('/auth/magic-link', { email: 'alice@example.com' }, JSON_HEADERS)
    const url = new URL(mails.at(-1)!.url)
    const path = `${url.pathname}${url.search}`
    app.clearCookies()
    await Bun.sleep(1_100)

    const page = await (await app.get(path)).text()
    expect(page).not.toContain('another browser')
    expect((await app.post('/auth/magic-link/verify', { token: url.searchParams.get('token')! }, JSON_HEADERS)).status).toBe(400)
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})

test('#535 a store without hasToken still shows the other-browser page, for any link', async () => {
  const mails: AuthMailPayload[] = []
  const store = memoryAuthStore()
  delete store.hasToken
  const auth = createAuth({ secret: SECRET, site: 'http://localhost', store, rateLimit: false, sendMail: (mail) => { mails.push(mail) } })
  const app = await testApp({ root: minimalApp(), plugins: [auth] })
  try {
    await auth.createUser({ email: 'alice@example.com', password: PASSWORD, emailVerified: true })
    await app.post('/auth/magic-link', { email: 'alice@example.com' }, JSON_HEADERS)
    const url = new URL(mails.at(-1)!.url)
    const path = `${url.pathname}${url.search}`
    app.clearCookies()
    expect(await (await app.get(path)).text()).toContain('another browser')
    await app.post('/auth/magic-link/verify', { token: url.searchParams.get('token')!, confirm: 'other-browser' }, JSON_HEADERS)
    expect(await (await app.get(path)).text()).toContain('another browser')
  }
  finally {
    await app.dispose()
    auth.dispose()
  }
})
