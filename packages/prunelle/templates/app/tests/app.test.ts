import type { TestApp } from 'prunelle/test'
import { beforeAll, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { testApp } from 'prunelle/test'

const root = resolve(import.meta.dir, '..')
// A file the app and this test both open, so a user the test creates can sign in to the app.
process.env.DATABASE ??= join(mkdtempSync(join(tmpdir(), '__APP_NAME__-')), 'app.db')
const { auth } = await import('../src/auth')

describe('__APP_NAME__', () => {
  let app: TestApp

  beforeAll(async () => {
    app = await testApp({ root })
  })

  it('renders the home and login pages', async () => {
    const home = await app.get('/')
    expect(home.status).toBe(200)
    expect(await home.text()).toContain('Welcome to __APP_NAME__')

    const login = await app.get('/login')
    expect(login.status).toBe(200)
    const loginHtml = await login.text()
    expect(loginHtml).toContain('/auth/signin')
    expect(loginHtml).toContain('href="/privacy"')

    const privacy = await app.get('/privacy')
    expect(privacy.status).toBe(200)
    expect(await privacy.text()).toContain('<td><code>pru_session</code></td><td>Keeps you signed in.</td><td>Essential</td><td>30 days</td>')
    expect(app.errors).toEqual([])
  })

  it('shows a failed sign-in on the login page, not as JSON', async () => {
    const res = await app.submit('/auth/signin', { email: 'nobody@example.com', password: 'wrong-password-123' }, { referer: 'http://localhost/login' })
    expect(res.status).toBe(303)
    const page = await (await app.get(res.headers.get('location')!)).text()
    expect(page).toContain('role="alert"')
    expect(page).toContain('Invalid email or password')
  })

  it('lets a signed-in user write notes, download them with their data and delete them with their account', async () => {
    const credentials = { email: 'ada@example.com', password: 'correct-horse-battery' }
    await auth.createUser({ ...credentials, emailVerified: true })
    const fromLogin = { referer: 'http://localhost/login' }
    const fromDashboard = { referer: 'http://localhost/dashboard' }
    expect((await app.submit('/auth/signin', { ...credentials, redirect: '/dashboard' }, fromLogin)).headers.get('location')).toBe('/dashboard')

    const dashboard = await (await app.get('/dashboard')).text()
    expect(dashboard).toContain('href="/auth/me/export"')
    expect(dashboard).toContain('action="/auth/me/delete"')
    const refused = await (await app.get('/dashboard?error=account.reauth-required')).text()
    expect(refused).toContain('Sign in again to confirm it is you')
    expect(refused).toContain('<a href="/login">Sign in</a>')

    const { addNote } = await app.import('src/actions/notes.ts') as typeof import('../src/actions/notes')
    expect((await app.submit(addNote, { body: 'Buy milk' }, fromDashboard)).headers.get('location')).toBe('/dashboard')
    expect(await (await app.get('/dashboard')).text()).toContain('<li>Buy milk</li>')

    const dump = await app.get('/auth/me/export', fromDashboard)
    expect(dump.status).toBe(200)
    const exported = await dump.json() as { user: { email: string }, data: { notes: { body: string }[] } }
    expect(exported.user.email).toBe('ada@example.com')
    expect(exported.data.notes.map(note => note.body)).toEqual(['Buy milk'])

    const deleted = await app.submit('/auth/me/delete', { confirm: 'on', redirect: '/' }, fromDashboard)
    expect(deleted.headers.get('location')).toBe('/')
    const database = new Database(process.env.DATABASE)
    expect(database.query('select count(*) as n from notes').get()).toEqual({ n: 0 })
    database.close()
    expect((await app.get('/dashboard')).status).toBe(302)
    expect((await app.submit('/auth/signin', credentials, fromLogin)).headers.get('location')).toBe('/login?error=signin.invalid-credentials')
  })

  it('redirects unauthenticated requests from /dashboard to /login', async () => {
    const res = await app.get('/dashboard')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login?next=%2Fdashboard')
  })
})
