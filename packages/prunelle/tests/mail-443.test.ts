import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJobs } from '../../plugin-jobs/src/index'
import { createMailer, Email, MailDeliveryUnknownError, MailNotConfiguredError, postmark, resend, Text } from '../../plugin-mail/src/index'
import { isCertificateError } from '../../plugin-mail/src/smtp'
import { definePlugin } from '../src/plugins/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('mail correctness (#437, #443)', () => {
  it('postmark() treats an HTTP 408 as a mail that may have been sent', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('timeout', { status: 408 }) })
    try {
      const mail = { id: 'm-408', from: 'a@example.test', to: ['b@example.test'], subject: 'S', text: 't', sentAt: new Date().toISOString() }
      const error = await postmark({ serverToken: 't', endpoint: `http://127.0.0.1:${server.port}/`, retries: 0 }).send(mail).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(MailDeliveryUnknownError)
    }
    finally {
      server.stop(true)
    }
  })

  it('accepts only certificate errors under rejectUnauthorized: false', () => {
    const coded = (code: string) => Object.assign(new Error(code), { code })
    expect(isCertificateError(coded('DEPTH_ZERO_SELF_SIGNED_CERT'))).toBe(true)
    expect(isCertificateError(coded('CERT_HAS_EXPIRED'))).toBe(true)
    expect(isCertificateError(coded('ERR_TLS_CERT_ALTNAME_INVALID'))).toBe(true)
    expect(isCertificateError(coded('ECONNRESET'))).toBe(false)
    expect(isCertificateError(coded('ERR_SSL_PROTOCOL_ERROR'))).toBe(false)
    expect(isCertificateError(new Error('no code'))).toBe(false)
    expect(isCertificateError(null)).toBe(false)
  })

  describe('retries are the job queue\'s alone when @prunellejs/jobs is present', () => {
    async function requestsFor(status: number, withJobs: boolean): Promise<number> {
      let requests = 0
      const server = Bun.serve({ port: 0, fetch: () => { requests++; return new Response('nope', { status }) } })
      const dir = mkdtempSync(join(tmpdir(), 'prunelle-mail-retry-'))
      tempDirs.push(dir)
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
      const mailer = createMailer({
        from: 'App <noreply@example.test>',
        transport: resend({ apiKey: 'k', endpoint: `http://127.0.0.1:${server.port}/`, retryBaseMs: 1 }),
      })
      const jobs = createJobs({ autoStart: false })
      const app = await testApp({ root: dir, plugins: withJobs ? [jobs, mailer] : [mailer] })
      try {
        await mailer.send({ to: 'b@example.test', subject: 'S', text: 't' }).catch(() => undefined)
        if (withJobs)
          await jobs.drain({ includeDelayed: true })
        return requests
      }
      finally {
        await app.app.dispose?.()
        server.stop(true)
      }
    }

    it('tries once inline and once per job attempt, not three times inside each', async () => {
      expect(await requestsFor(503, true)).toBe(4)
    })

    it('keeps its small inline retry without jobs', async () => {
      expect(await requestsFor(503, false)).toBe(3)
    })

    it('never retries a permanent 4xx', async () => {
      expect(await requestsFor(422, true)).toBe(1)
    })
  })

  it('forgets the server flags on shutdown', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-mail-443-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    const mail = createMailer({ from: 'App <noreply@example.test>' })
    const app = await testApp({ root: dir, plugins: [mail] })
    await mail.send({ to: 'b@example.test', subject: 'S', text: 't' })
    await app.app.dispose?.()
    const env = process.env.NODE_ENV
    process.env.NODE_ENV = 'development'
    try {
      // A leaked dev flag would let a send with no transport succeed silently outside dev and test.
      expect(await mail.send({ to: 'b@example.test', subject: 'S', text: 't' }).catch((e: unknown) => e)).toBeInstanceOf(MailNotConfiguredError)
    }
    finally {
      if (env === undefined)
        delete process.env.NODE_ENV
      else
        process.env.NODE_ENV = env
    }
  })

  it('isolates siteHost, serverLang, and jobs across concurrent servers sharing one mailer (#543)', async () => {
    const sharedMail = createMailer()
    const makeRoutePlugin = () => definePlugin({
      name: 'test-send-route',
      server(api) {
        api.route('GET', '/send-test', async (ctx) => {
          const sent = await sharedMail.send({
            to: 'dest@example.test',
            subject: 'Context check',
            body: Email({ children: Text({ children: 'Hello' }) }),
          })
          return ctx.json({ from: sent.from, html: sent.html })
        })
      },
    })

    const dir = mkdtempSync(join(tmpdir(), 'prunelle-mail-543-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')

    const appA = await testApp({
      root: dir,
      site: 'https://alpha.test',
      lang: 'fr',
      plugins: [sharedMail, makeRoutePlugin()],
    })
    const appB = await testApp({
      root: dir,
      site: 'https://beta.test',
      lang: 'de',
      plugins: [sharedMail, makeRoutePlugin()],
    })

    try {
      const resA = await (await appA.get('/send-test')).json() as { from: string, html: string }
      expect(resA.from).toBe('noreply@alpha.test')
      expect(resA.html).toContain('<html lang="fr"')

      const resB = await (await appB.get('/send-test')).json() as { from: string, html: string }
      expect(resB.from).toBe('noreply@beta.test')
      expect(resB.html).toContain('<html lang="de"')

      // Shutting down B must not clear A's per-server context.
      await appB.app.dispose?.()
      const resAAfter = await (await appA.get('/send-test')).json() as { from: string, html: string }
      expect(resAAfter.from).toBe('noreply@alpha.test')
      expect(resAAfter.html).toContain('<html lang="fr"')
    }
    finally {
      await appA.app.dispose?.()
      await appB.app.dispose?.()
    }
  })
})
