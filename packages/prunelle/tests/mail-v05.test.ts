import type { JobsEnqueueOptions, JobsQueueOptions, JobsService } from '../src/plugins/index'
import type { SentMail } from '../../plugin-mail/src/index'
import { describe, expect, it } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  Button,
  createMailer,
  Divider,
  dotStuffSmtpData,
  Email,
  Footer,
  Heading,
  htmlToText,
  Link,
  postmark,
  renderMail,
  Section,
  smtp,
  Text,
  transportFromUrl,
} from '../../plugin-mail/src/index'
import { definePlugin, JOBS_SERVICE } from '../src/plugins/index'
import { testApp } from '../src/test/index'
import { linkWorkspacePackages, useTempFixtures } from './helpers/fixtures'

const { makeTemp, minimalApp } = useTempFixtures()

interface MockSmtpTranscript {
  commands: string[]
  rawData: string
  unstuffedData: string
}

/** Lightweight local TCP mock SMTP server using `Bun.listen` for end-to-end protocol verification. */
function startMockSmtpServer(options: { authLine?: string } = {}): {
  port: number
  transcripts: MockSmtpTranscript[]
  stop: () => void
} {
  const authLine = options.authLine ?? '250-AUTH PLAIN LOGIN'
  const transcripts: MockSmtpTranscript[] = []

  interface ConnState {
    buf: string
    inData: boolean
    dataBuf: string
    authStep: 0 | 1 | 2
    transcript: MockSmtpTranscript
  }

  const server = Bun.listen<ConnState>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        const transcript: MockSmtpTranscript = { commands: [], rawData: '', unstuffedData: '' }
        transcripts.push(transcript)
        socket.data = { buf: '', inData: false, dataBuf: '', authStep: 0, transcript }
        socket.write('220 mock.smtp.local ESMTP ready\r\n')
      },
      data(socket, chunk) {
        const state = socket.data
        state.buf += new TextDecoder().decode(chunk)

        for (;;) {
          if (state.inData) {
            const endIdx = state.buf.indexOf('\r\n.\r\n')
            if (endIdx === -1)
              break
            const raw = state.buf.slice(0, endIdx + 2)
            state.buf = state.buf.slice(endIdx + 5)
            state.inData = false
            state.transcript.rawData = raw
            state.transcript.unstuffedData = raw.replace(/(^|\r\n)\.\./g, '$1.')
            socket.write('250 2.0.0 OK queued\r\n')
            continue
          }

          const nl = state.buf.indexOf('\r\n')
          if (nl === -1)
            break
          const line = state.buf.slice(0, nl)
          state.buf = state.buf.slice(nl + 2)
          state.transcript.commands.push(line)

          if (state.authStep === 1) {
            state.authStep = 2
            socket.write('334 UGFzc3dvcmQ6\r\n')
            continue
          }
          if (state.authStep === 2) {
            state.authStep = 0
            socket.write('235 2.7.0 Authentication successful\r\n')
            continue
          }

          const upper = line.toUpperCase()
          if (upper.startsWith('EHLO '))
            socket.write(`250-mock.smtp.local\r\n${authLine}\r\n250 8BITMIME\r\n`)
          else if (upper.startsWith('AUTH PLAIN '))
            socket.write('235 2.7.0 Authentication successful\r\n')
          else if (upper === 'AUTH LOGIN') {
            state.authStep = 1
            socket.write('334 VXNlcm5hbWU6\r\n')
          }
          else if (upper.startsWith('MAIL FROM:') || upper.startsWith('RCPT TO:'))
            socket.write('250 2.1.0 OK\r\n')
          else if (upper === 'DATA') {
            state.inData = true
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n')
          }
          else if (upper === 'QUIT') {
            socket.write('221 2.0.0 Bye\r\n')
            socket.end()
          }
          else {
            socket.write('500 Unrecognized command\r\n')
          }
        }
      },
      error() {},
    },
  })

  return {
    port: server.port,
    transcripts,
    stop: () => server.stop(true),
  }
}

describe('@prunellejs/mail v0.5 (#14)', () => {
  describe('email components and renderMail()', () => {
    it('renders Email + Section + Heading + Text + Button + Link + Divider + Footer with Outlook MSO, dark mode, and clean plain text', async () => {
      const node = Email({
        lang: 'fr',
        title: 'Bienvenue',
        preview: 'Confirmez votre compte',
        children: [
          Heading({ children: 'Bonjour Ada <script>x</script>' }),
          Section({
            children: [
              Text({ children: ['Cliquez sur ', Link({ href: 'https://example.test/docs', children: 'la documentation' }), ' ou ci-dessous.'] }),
              Button({ href: 'https://example.test/verify?t=1&b=2', children: 'Confirmer mon email' }),
            ],
          }),
          Heading({ as: 'h2', children: 'Besoin d\'aide ?' }),
          Text({ muted: true, children: 'Répondez simplement à ce message.' }),
          Divider(),
          Footer({ children: 'Acme SAS — Paris' }),
        ],
      })

      const { html, text } = await renderMail(node)

      // Document structure, Outlook MSO, dark mode
      expect(html).toContain('<!DOCTYPE html>')
      expect(html).toContain('lang="fr"')
      expect(html).toContain('xmlns:v="urn:schemas-microsoft-com:vml"')
      expect(html).toContain('xmlns:o="urn:schemas-microsoft-com:office:office"')
      expect(html).toContain('<meta name="color-scheme" content="light dark">')
      expect(html).toContain('<meta name="supported-color-schemes" content="light dark">')
      expect(html).toContain('<!--[if gte mso 9]><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->')
      expect(html).toContain('@media (prefers-color-scheme: dark)')
      expect(html).toContain('max-width:600px')
      expect(html).toContain('<!--[if mso]><v:roundrect')
      expect(html).toContain('class="pru-email-btn"')

      // XSS escaped in HTML
      expect(html).not.toContain('<script>x</script>')
      expect(html).toContain('&lt;script&gt;x&lt;/script&gt;')

      // Clean plain text: excludes hidden preheader, includes CTA once with URL, includes divider & footer
      expect(text).not.toContain('Confirmez votre compte')
      expect(text).toContain('Bonjour Ada <script>x</script>')
      expect(text).toContain('la documentation (https://example.test/docs)')
      expect(text).toContain('Confirmer mon email (https://example.test/verify?t=1&b=2)')
      expect(text.split('Confirmer mon email').length - 1).toBe(1)
      expect(text).toContain('---')
      expect(text).toContain('Acme SAS — Paris')
    })

    it('refuses unsafe javascript: URLs in Button and Link', () => {
      expect(() => Button({ href: 'javascript:alert(1)', children: 'Bad' })).toThrow(RangeError)
      expect(() => Link({ href: 'data:text/html,<script>alert(1)</script>', children: 'Bad' })).toThrow(RangeError)
    })

    it('mail.send({ body }) populates both html and text, respects explicit text override, and supports async components', async () => {
      const delivered: SentMail[] = []
      const mailer = createMailer({
        from: 'App <noreply@example.test>',
        transport: {
          async send(m) {
            delivered.push(m)
          },
        },
      })

      async function AsyncInvite(props: { name: string }) {
        await Promise.resolve()
        return Email({
          children: [
            Heading({ children: `Welcome ${props.name}` }),
            Text({ children: 'You are invited.' }),
          ],
        })
      }

      const first = await mailer.send({
        to: 'ada@example.test',
        subject: 'Invite',
        body: AsyncInvite({ name: 'Ada' }),
      })
      expect(first.html).toContain('Welcome Ada')
      expect(first.text).toBe('Welcome Ada\n\nYou are invited.')
      expect(delivered).toHaveLength(1)

      const second = await mailer.send({
        to: 'ada@example.test',
        subject: 'Custom text',
        body: () => Email({ children: Text({ children: 'HTML body' }) }),
        text: 'Explicit plain text override',
      })
      expect(second.html).toContain('HTML body')
      expect(second.text).toBe('Explicit plain text override')
      expect(htmlToText('<p>Hello<br>World</p><ul><li>One</li><li>Two</li></ul>')).toBe('Hello\nWorld\n\n- One\n- Two')
    })

    it('renders compiled TSX email components inside a built Prunelle app', async () => {
      const dir = makeTemp('prunelle-mail-tsx-')
      linkWorkspacePackages(dir)
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      mkdirSync(join(dir, 'src/emails'), { recursive: true })

      writeFileSync(join(dir, 'src/emails/welcome.tsx'), `
        import { Button, Email, Footer, Heading, Section, Text } from '@prunellejs/mail'

        export function WelcomeEmail({ name, url }: { name: string, url: string }) {
          return (
            <Email lang="en" preview="Welcome to Prunelle">
              <Heading>Welcome, {name}!</Heading>
              <Section>
                <Text>Your workspace is ready to go.</Text>
                <p>Built with <strong>compiled TSX</strong>.</p>
                <Button href={url}>Open dashboard</Button>
              </Section>
              <Footer>Prunelle Mail</Footer>
            </Email>
          )
        }
      `)

      writeFileSync(join(dir, 'src/mail.tsx'), `
        import { createMailer } from '@prunellejs/mail'
        import { WelcomeEmail } from './emails/welcome'

        export const mail = createMailer({
          from: 'Prunelle <noreply@example.test>',
          optional: true,
          previews: [
            {
              name: 'WelcomeEmail',
              subject: 'Welcome aboard!',
              props: { name: 'Grace', url: 'https://example.test/dashboard' },
              render: () => <WelcomeEmail name="Grace" url="https://example.test/dashboard" />,
            },
          ],
        })
      `)

      writeFileSync(join(dir, 'prunelle.config.ts'), `
        import { defineConfig } from 'prunelle/config'
        import { mail } from './src/mail'
        export default defineConfig({ plugins: [mail] })
      `)

      writeFileSync(join(dir, 'src/routes/index.tsx'), `
        export default function Home() { return <h1>Home</h1> }
      `)

      writeFileSync(join(dir, 'src/routes/send.tsx'), `
        import type { RequestContext } from 'prunelle/server'
        import { WelcomeEmail } from '../emails/welcome'
        import { mail } from '../mail'

        export async function GET(ctx: RequestContext) {
          const sent = await mail.send({
            to: 'ada@example.test',
            subject: 'Welcome Ada',
            body: <WelcomeEmail name="Ada" url="https://example.test/ada" />,
          })
          return ctx.json({ html: sent.html, text: sent.text })
        }
      `)

      const app = await testApp({ root: dir })
      try {
        const res = await app.get('/send')
        expect(res.status).toBe(200)
        const payload = await res.json() as { html: string, text: string }
        expect(payload.html).toContain('<!DOCTYPE html>')
        expect(payload.html).toContain('Welcome, Ada!')
        expect(payload.html).toContain('<strong>compiled TSX</strong>')
        expect(payload.html).toContain('<!--[if mso]><v:roundrect')
        expect(payload.text).toContain('Welcome, Ada!')
        expect(payload.text).toContain('Built with compiled TSX.')
        expect(payload.text).toContain('Open dashboard (https://example.test/ada)')
        expect(payload.text).toContain('Prunelle Mail')

        const outboxJson = await (await app.get('/_pru/mail.json')).json() as {
          count: number
          previews: Array<{ name: string, subject: string, html: string, text: string }>
        }
        expect(outboxJson.count).toBe(1)
        expect(outboxJson.previews).toHaveLength(1)
        expect(outboxJson.previews[0]!.name).toBe('WelcomeEmail')
        expect(outboxJson.previews[0]!.html).toContain('Welcome, Grace!')
        expect(outboxJson.previews[0]!.text).toContain('Open dashboard (https://example.test/dashboard)')
      }
      finally {
        await app.app.dispose?.()
      }
    })
  })

  describe('dev outbox template previews', () => {
    it('lists registered previews with sample props (HTML + text) in /_pru/mail and /_pru/mail.json, CSP-clean, and hides in production', async () => {
      const dir = minimalApp()

      function ResetPassword(props: { code: string }) {
        return Email({
          children: [
            Heading({ children: 'Reset your password' }),
            Text({ children: `Code: ${props.code}` }),
          ],
        })
      }

      const mail = createMailer({
        from: 'App <noreply@example.test>',
        optional: true,
        previews: [
          {
            name: 'Welcome',
            subject: 'Welcome!',
            render: () => Email({ children: Text({ children: 'Hello from option preview' }) }),
          },
        ],
      })
      mail.preview('ResetPassword', ResetPassword, { code: '842910' }, { subject: 'Password reset' })

      const app = await testApp({ root: dir, plugins: [mail] })
      try {
        const htmlRes = await app.get('/_pru/mail')
        expect(htmlRes.status).toBe(200)
        const html = await htmlRes.text()
        expect(html).toContain('Templates / Previews (2)')
        expect(html).toContain('Welcome')
        expect(html).toContain('ResetPassword')
        expect(html).toContain('Hello from option preview')
        expect(html).toContain('Code: 842910')
        expect(html).toContain('<iframe sandbox="" srcdoc="')
        // Must have zero inline style="..." attributes on the preview page chrome (CSP compliance)
        expect(html).not.toContain(' style="')

        const jsonRes = await app.get('/_pru/mail.json')
        const json = await jsonRes.json() as {
          count: number
          messages: SentMail[]
          previews: Array<{ name: string, subject: string, props?: Record<string, unknown>, html: string, text: string }>
        }
        expect(json.count).toBe(0)
        expect(json.previews).toHaveLength(2)
        expect(json.previews[1]!.name).toBe('ResetPassword')
        expect(json.previews[1]!.subject).toBe('Password reset')
        expect(json.previews[1]!.props).toEqual({ code: '842910' })
        expect(json.previews[1]!.text).toContain('Code: 842910')
      }
      finally {
        await app.app.dispose?.()
      }

      // Production never mounts /_pru/mail or /_pru/mail.json even with previews registered
      const prodApp = await testApp({ root: dir, plugins: [mail], nodeEnv: 'production' })
      try {
        expect((await prodApp.get('/_pru/mail')).status).toBe(404)
        expect((await prodApp.get('/_pru/mail.json')).status).toBe(404)
      }
      finally {
        await prodApp.app.dispose?.()
      }
    })
  })

  describe('MAIL_URL, SMTP (Bun.connect), and Postmark transports', () => {
    it('delivers mail over real TCP to a local Bun.listen SMTP server with EHLO, AUTH PLAIN, MAIL FROM, RCPT TO, dot-stuffing, multipart/alternative, and QUIT', async () => {
      const mock = startMockSmtpServer()
      const prevMailUrl = process.env.MAIL_URL
      try {
        process.env.MAIL_URL = `smtp://alice:s%40cret@127.0.0.1:${mock.port}?tls=false&idleTimeoutMs=0`
        const mailer = createMailer({ from: 'Sender <sender@example.test>' })

        expect(mailer.isConfigured()).toBe(true)
        expect(await mailer.requires!({ root: '/app', site: undefined, consentCategories: [] })).toEqual([])

        await mailer.send({
          to: ['Bob <bob@example.test>', 'carol@example.test'],
          replyTo: 'reply@example.test',
          subject: 'Hello SMTP',
          text: 'First line\n.leading dot line\n..double dot',
          html: '<p>First line</p><p>.leading dot html</p>',
        })

        expect(mock.transcripts).toHaveLength(1)
        const tr = mock.transcripts[0]!
        const expectedAuth = Buffer.from('\0alice\0s@cret', 'utf8').toString('base64')
        expect(tr.commands).toEqual([
          'EHLO example.test',
          `AUTH PLAIN ${expectedAuth}`,
          'MAIL FROM:<sender@example.test>',
          'RCPT TO:<bob@example.test>',
          'RCPT TO:<carol@example.test>',
          'DATA',
          'QUIT',
        ])
        expect(tr.rawData).toContain('Content-Type: multipart/alternative;')
        expect(tr.rawData).toContain('Content-Type: text/plain; charset=utf-8')
        expect(tr.rawData).toContain('Content-Type: text/html; charset=utf-8')
        expect(tr.rawData).toContain('Reply-To: reply@example.test')
        // Verify wire-level RFC 5321 dot-stuffing happened and unstuffs cleanly
        expect(tr.rawData).toContain('\r\n..leading dot line\r\n')
        expect(tr.rawData).toContain('\r\n...double dot\r\n')
        expect(tr.unstuffedData).toContain('\r\n.leading dot line\r\n')
        expect(tr.unstuffedData).toContain('\r\n..double dot\r\n')
        expect(dotStuffSmtpData('.first\n.second')).toBe('..first\r\n..second\r\n.\r\n')
      }
      finally {
        mock.stop()
        if (prevMailUrl === undefined)
          delete process.env.MAIL_URL
        else
          process.env.MAIL_URL = prevMailUrl
      }
    })

    it('falls back to AUTH LOGIN when the SMTP server only advertises LOGIN', async () => {
      const mock = startMockSmtpServer({ authLine: '250-AUTH LOGIN' })
      try {
        const transport = smtp({
          host: '127.0.0.1',
          port: mock.port,
          user: 'bob',
          pass: 'pw123',
        })
        await transport.send({
          id: 'login-test-1',
          from: 'a@example.test',
          to: ['b@example.test'],
          subject: 'Login test',
          text: 'Hello',
          sentAt: new Date().toISOString(),
        })
        await transport.close?.()
        const tr = mock.transcripts[0]!
        expect(tr.commands).toEqual([
          'EHLO example.test',
          'AUTH LOGIN',
          Buffer.from('bob', 'utf8').toString('base64'),
          Buffer.from('pw123', 'utf8').toString('base64'),
          'MAIL FROM:<a@example.test>',
          'RCPT TO:<b@example.test>',
          'DATA',
          'QUIT',
        ])
      }
      finally {
        mock.stop()
      }
    })

    it('parses MAIL_URL for resend://, postmark://, smtps:// and rejects invalid protocols', async () => {
      const received: Array<{ path: string, token: string | null, auth: string | null, body: Record<string, unknown> }> = []
      let postmarkAttempts = 0

      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url)
          const body = await req.json() as Record<string, unknown>
          received.push({
            path: url.pathname,
            token: req.headers.get('x-postmark-server-token'),
            auth: req.headers.get('authorization'),
            body,
          })
          if (url.pathname === '/email' && postmarkAttempts++ === 0)
            return new Response('slow down', { status: 429, headers: { 'retry-after': '0.01' } })
          if (url.pathname === '/email-422')
            return new Response('invalid recipient', { status: 422 })
          return new Response('{}', { status: 200 })
        },
      })

      try {
        // 1. postmark:// preserves uppercase/lowercase token and retries 429
        const pmTransport = transportFromUrl(`postmark://PM_CaseToken_99?endpoint=${encodeURIComponent(`http://127.0.0.1:${server.port}/email`)}`)
        await pmTransport.send({
          id: 'pm-1',
          from: 'App <a@example.test>',
          to: ['b@example.test', 'c@example.test'],
          replyTo: 'r@example.test',
          subject: 'Postmark Test',
          text: 'Plain',
          html: '<p>Plain</p>',
          sentAt: new Date().toISOString(),
        })
        expect(postmarkAttempts).toBe(2)
        expect(received[0]!.token).toBe('PM_CaseToken_99')
        expect(received[0]!.body).toEqual({
          From: 'App <a@example.test>',
          To: 'b@example.test, c@example.test',
          ReplyTo: 'r@example.test',
          Subject: 'Postmark Test',
          TextBody: 'Plain',
          HtmlBody: '<p>Plain</p>',
        })

        // 2. postmark() does not retry 422
        const pmRefused = postmark({ serverToken: 'tok', endpoint: `http://127.0.0.1:${server.port}/email-422` })
        await expect(pmRefused.send({
          id: 'pm-2',
          from: 'a@example.test',
          to: ['b@example.test'],
          subject: 'Fail',
          sentAt: new Date().toISOString(),
        })).rejects.toThrow('@prunellejs/mail (postmark): HTTP 422: invalid recipient')

        // 3. resend:// preserves case-sensitive key
        const rsTransport = transportFromUrl(`resend://re_MixedCase_Key123?endpoint=${encodeURIComponent(`http://127.0.0.1:${server.port}/emails`)}`)
        await rsTransport.send({
          id: 'rs-1',
          from: 'a@example.test',
          to: ['b@example.test'],
          subject: 'Resend URL Test',
          text: 'Hi',
          sentAt: new Date().toISOString(),
        })
        const last = received[received.length - 1]!
        expect(last.path).toBe('/emails')
        expect(last.auth).toBe('Bearer re_MixedCase_Key123')

        // 4. smtps:// parses cleanly (implicit TLS on port 465 by default)
        const smtpsTransport = transportFromUrl('smtps://user:pass@smtp.example.test')
        expect(typeof smtpsTransport.send).toBe('function')

        // 5. Unsupported protocol and invalid URL throw
        expect(() => transportFromUrl('ftp://mail.example.test')).toThrow(RangeError)
        expect(() => transportFromUrl('not a url')).toThrow(RangeError)
      }
      finally {
        server.stop(true)
      }
    })
  })

  describe('@prunellejs/jobs (JOBS_SERVICE) retry integration', () => {
    it('registers mail.deliver queue on JOBS_SERVICE and enqueues retries with key: record.id on transport failure', async () => {
      const dir = minimalApp()

      const queues = new Map<string, { handler: (data: unknown) => void | Promise<void>, options?: JobsQueueOptions | undefined }>()
      const enqueued: Array<{ name: string, data: unknown, options?: JobsEnqueueOptions | undefined }> = []

      const mockJobsService: JobsService = {
        queue(name, handler, options) {
          queues.set(name, { handler: handler as (data: unknown) => void | Promise<void>, options })
        },
        enqueue(name, data, options) {
          enqueued.push({ name, data, options })
        },
      }

      const mockJobsPlugin = definePlugin({
        name: '@prunellejs/jobs',
        server(api) {
          api.provide(JOBS_SERVICE, mockJobsService)
        },
      })

      let attempts = 0
      const delivered: SentMail[] = []
      const mail = createMailer({
        from: 'App <noreply@example.test>',
        retries: { attempts: 5, backoff: 'exponential' },
        transport: {
          async send(record) {
            attempts++
            if (attempts === 1)
              throw new Error('temporary SMTP disconnect')
            delivered.push(record)
          },
        },
      })

      // Register mail BEFORE @prunellejs/jobs on purpose to verify `after: ['@prunellejs/jobs']` ordering!
      const app = await testApp({ root: dir, plugins: [mail, mockJobsPlugin] })
      try {
        expect(queues.has('mail.deliver')).toBe(true)
        expect(queues.get('mail.deliver')!.options).toEqual({ attempts: 5, backoff: 'exponential' })

        const sent = await mail.send({
          to: 'ada@example.test',
          subject: 'Retry via jobs',
          body: Email({ children: Text({ children: 'Please retry me' }) }),
        })

        // First inline attempt failed -> enqueued durably with deduplication key = record.id
        expect(attempts).toBe(1)
        expect(delivered).toHaveLength(0)
        expect(enqueued).toHaveLength(1)
        expect(enqueued[0]!.name).toBe('mail.deliver')
        expect(enqueued[0]!.options).toEqual({ key: sent.id })

        // Executing the queued handler retries delivery and succeeds
        await queues.get('mail.deliver')!.handler(enqueued[0]!.data)
        expect(attempts).toBe(2)
        expect(delivered).toHaveLength(1)
        expect(delivered[0]!.id).toBe(sent.id)
      }
      finally {
        await app.app.dispose?.()
      }
    })

    it('enqueues upfront without inline transport attempt when asyncQueue: true', async () => {
      const dir = minimalApp()

      const enqueued: Array<{ name: string, data: SentMail, options?: JobsEnqueueOptions | undefined }> = []
      let inlineCalls = 0
      const mockJobsPlugin = definePlugin({
        name: 'custom-jobs',
        server(api) {
          api.provide(JOBS_SERVICE, {
            queue() {},
            enqueue(name, data, options) {
              enqueued.push({ name, data: data as SentMail, options })
            },
          })
        },
      })

      const mail = createMailer({
        from: 'App <noreply@example.test>',
        asyncQueue: true,
        transport: {
          async send() {
            inlineCalls++
          },
        },
      })

      const app = await testApp({ root: dir, plugins: [mockJobsPlugin, mail] })
      try {
        const sent = await mail.send({ to: 'ada@example.test', subject: 'Queued', text: 'Async' })
        expect(inlineCalls).toBe(0)
        expect(enqueued).toHaveLength(1)
        expect(enqueued[0]!.name).toBe('mail.deliver')
        expect(enqueued[0]!.options).toEqual({ key: sent.id })
      }
      finally {
        await app.app.dispose?.()
      }
    })
  })
})

describe('#117 mail buttons fit their label and emails speak the app language', () => {
  const vmlWidth = (label: string): string => /v-text-anchor:middle;width:(\d+)px/.exec((Button({ href: 'https://example.test/', children: label }) as unknown as { __html: string }).__html)![1]!

  it('sizes the Outlook button from its visible label, 120px at least', () => {
    expect(vmlWidth('Go')).toBe('120')
    expect(vmlWidth('Confirmer mon adresse email maintenant')).toBe('371')
    expect(vmlWidth('Read the terms & conditions now')).toBe('312')
  })

  it('takes lang from prunelle.config.ts per mailer instance without clobbering parallel servers', async () => {
    const dir = minimalApp()
    const mailFr = createMailer({
      from: 'App <noreply@example.test>',
      optional: true,
      previews: [{ name: 'Hi', render: () => Email({ children: Text({ children: 'Bonjour' }) }) }],
    })
    const mailDe = createMailer({ from: 'App <noreply@example.test>', optional: true })

    // Standalone renderMail() defaults to en unless given an explicit { lang }.
    const before = await renderMail(Email({ children: Text({ children: 'Hi' }) }))
    expect(before.html).toContain('<html lang="en"')
    const explicitOpt = await renderMail(Email({ children: Text({ children: 'Bonjour' }) }), { lang: 'fr' })
    expect(explicitOpt.html).toContain('<html lang="fr"')

    const appFr = await testApp({ root: dir, plugins: [mailFr], lang: 'fr' })
    const appDe = await testApp({ root: dir, plugins: [mailDe], lang: 'de' })
    try {
      // Both eager JSX and lazy factories pick up their own server's lang concurrently.
      const [sentFrEager, sentFrLazy, sentDeEager, sentExplicitEn] = await Promise.all([
        mailFr.send({ to: 'a@example.test', subject: 'Fr eager', body: Email({ children: Text({ children: 'Bonjour' }) }) }),
        mailFr.send({ to: 'a@example.test', subject: 'Fr lazy', body: () => Email({ children: Text({ children: 'Bonjour' }) }) }),
        mailDe.send({ to: 'a@example.test', subject: 'De eager', body: Email({ children: Text({ children: 'Hallo' }) }) }),
        mailFr.send({ to: 'a@example.test', subject: 'Explicit en', body: Email({ lang: 'en', children: Text({ children: 'Hello' }) }) }),
      ])
      expect(sentFrEager.html).toContain('<html lang="fr"')
      expect(sentFrLazy.html).toContain('<html lang="fr"')
      expect(sentDeEager.html).toContain('<html lang="de"')
      expect(sentExplicitEn.html).toContain('<html lang="en"')

      // Dev previews also inherit their server's lang.
      const outboxJson = await (await appFr.get('/_pru/mail.json')).json() as { previews: Array<{ html: string }> }
      expect(outboxJson.previews[0]!.html).toContain('<html lang="fr"')

      // Disposing appDe must not clear mailFr's language.
      await appDe.app.dispose?.()
      const stillFr = await mailFr.send({ to: 'a@example.test', subject: 'Still Fr', body: Email({ children: Text({ children: 'Rebonjour' }) }) })
      expect(stillFr.html).toContain('<html lang="fr"')
    }
    finally {
      await appFr.app.dispose?.()
      await appDe.app.dispose?.()
    }
    const after = await mailFr.send({ to: 'a@example.test', subject: 'After', body: Email({ children: Text({ children: 'Hi' }) }) })
    expect(after.html).toContain('<html lang="en"')
  })
})

describe('#189 htmlToText / renderMail text-part fidelity', () => {
  it('preserves angle brackets and literal entities without double-decoding in Link and Button labels', async () => {
    const linkAngle = await renderMail(Link({ href: 'https://x.test', children: 'if a < b and c > d' }))
    expect(linkAngle.text).toBe('if a < b and c > d (https://x.test)')

    const linkEntity = await renderMail(Link({ href: 'https://x.test/?a=1&b=2', children: 'Tom &amp; Jerry' }))
    expect(linkEntity.text).toBe('Tom &amp; Jerry (https://x.test/?a=1&b=2)')

    const btnAngle = await renderMail(Button({ href: 'https://x.test/go', children: 'if a < b and c > d' }))
    expect(btnAngle.text).toBe('if a < b and c > d (https://x.test/go)')

    const btnEntity = await renderMail(Button({ href: 'https://x.test/go', children: 'Tom &amp; Jerry $&' }))
    expect(btnEntity.text).toBe('Tom &amp; Jerry $& (https://x.test/go)')
  })

  it('separates table cells, keeps image alt text, and preserves <pre> whitespace and indentation', () => {
    expect(htmlToText('<table><tr><td>A</td><td>B</td></tr></table>')).toBe('A B')
    expect(htmlToText('<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Book</td><td>3</td></tr></table>')).toBe('Item Qty\nBook 3')

    expect(htmlToText('<img alt="Acme logo"> Hello')).toBe('Acme logo Hello')
    expect(htmlToText('<img alt="a < b and c > d" src="/x.png"> Hello')).toBe('a < b and c > d Hello')
    expect(htmlToText('<img alt="Tom &amp;amp; Jerry">')).toBe('Tom &amp; Jerry')
    expect(htmlToText('<img alt="" src="/spacer.gif"> Hello')).toBe('Hello')
    expect(htmlToText('<a href="https://acme.test"><img alt="Acme logo" src="/logo.png"></a>')).toBe('Acme logo (https://acme.test)')

    expect(htmlToText('<pre>code   x\n  y</pre>')).toBe('code   x\n  y')
    expect(htmlToText('<p>Before</p><pre><code>  if (a &lt; b &amp;&amp; c &gt; d)\n    return 1</code></pre><p>After</p>')).toBe(
      'Before\n\n  if (a < b && c > d)\n    return 1\n\nAfter',
    )
  })
})

describe('#543 SMTP connection reuse', () => {
  interface PoolMockOptions {
    dropAfterDataOn?: number[]
    dropOnRsetCount?: number
  }

  function startPoolingSmtpServer(options: PoolMockOptions = {}) {
    let connections = 0
    let rsetDropsLeft = options.dropOnRsetCount ?? 0
    const transcripts: Array<{ commands: string[], messages: string[] }> = []

    interface State {
      connNum: number
      buf: string
      inData: boolean
      tr: { commands: string[], messages: string[] }
    }

    const server = Bun.listen<State>({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          const connNum = ++connections
          const tr = { commands: [] as string[], messages: [] as string[] }
          transcripts.push(tr)
          socket.data = { connNum, buf: '', inData: false, tr }
          socket.write('220 pool.smtp.local ESMTP ready\r\n')
        },
        data(socket, chunk) {
          const state = socket.data
          state.buf += new TextDecoder().decode(chunk)
          for (;;) {
            if (state.inData) {
              const endIdx = state.buf.indexOf('\r\n.\r\n')
              if (endIdx === -1)
                break
              state.tr.messages.push(state.buf.slice(0, endIdx + 2))
              state.buf = state.buf.slice(endIdx + 5)
              state.inData = false
              socket.write('250 2.0.0 OK queued\r\n')
              if (options.dropAfterDataOn?.includes(state.connNum)) {
                socket.end()
                return
              }
              continue
            }
            const nl = state.buf.indexOf('\r\n')
            if (nl === -1)
              break
            const line = state.buf.slice(0, nl)
            state.buf = state.buf.slice(nl + 2)
            state.tr.commands.push(line)
            const upper = line.toUpperCase()
            if (upper.startsWith('EHLO ')) {
              socket.write('250-pool.smtp.local\r\n250 AUTH PLAIN\r\n')
            }
            else if (upper.startsWith('AUTH PLAIN ')) {
              socket.write('235 2.7.0 OK\r\n')
            }
            else if (upper === 'RSET') {
              if (rsetDropsLeft > 0) {
                rsetDropsLeft--
                socket.end()
                return
              }
              socket.write('250 2.0.0 Reset\r\n')
            }
            else if (upper.startsWith('MAIL FROM:') || upper.startsWith('RCPT TO:')) {
              socket.write('250 2.1.0 OK\r\n')
            }
            else if (upper === 'DATA') {
              state.inData = true
              socket.write('354 Start mail input\r\n')
            }
            else if (upper === 'QUIT') {
              socket.write('221 2.0.0 Bye\r\n')
              socket.end()
            }
            else {
              socket.write('500 Unrecognized\r\n')
            }
          }
        },
        error() {},
      },
    })

    return {
      port: server.port,
      transcripts,
      connections: () => connections,
      stop: () => server.stop(true),
    }
  }

  const makeMail = (id: string, subject = `Subject ${id}`): SentMail => ({
    id,
    from: 'sender@example.test',
    to: ['dest@example.test'],
    subject,
    text: `Body for ${id}`,
    sentAt: new Date().toISOString(),
  })

  it('reuses 1 TCP connection across multiple mails with RSET and sends QUIT on close()', async () => {
    const mock = startPoolingSmtpServer()
    const transport = smtp({ host: '127.0.0.1', port: mock.port, user: 'u', pass: 'p' })
    try {
      await transport.send(makeMail('m1'))
      await transport.send(makeMail('m2'))
      await transport.send(makeMail('m3'))

      expect(mock.connections()).toBe(1)
      const tr = mock.transcripts[0]!
      expect(tr.messages).toHaveLength(3)
      expect(tr.commands.filter(c => c === 'RSET')).toHaveLength(2)
      expect(tr.commands.filter(c => c.startsWith('AUTH PLAIN '))).toHaveLength(1)

      await transport.close?.()
      expect(tr.commands.at(-1)).toBe('QUIT')
    }
    finally {
      await transport.close?.()
      mock.stop()
    }
  })

  it('reconnects cleanly once when the server closes an idle connection or drops on RSET', async () => {
    const dropAfter = startPoolingSmtpServer({ dropAfterDataOn: [1] })
    const t1 = smtp({ host: '127.0.0.1', port: dropAfter.port })
    try {
      await t1.send(makeMail('d1'))
      await Bun.sleep(10)
      await t1.send(makeMail('d2'))
      expect(dropAfter.connections()).toBe(2)
      expect(dropAfter.transcripts.flatMap(t => t.messages)).toHaveLength(2)
    }
    finally {
      await t1.close?.()
      dropAfter.stop()
    }

    const dropRset = startPoolingSmtpServer({ dropOnRsetCount: 1 })
    const t2 = smtp({ host: '127.0.0.1', port: dropRset.port })
    try {
      await t2.send(makeMail('r1'))
      await t2.send(makeMail('r2'))
      expect(dropRset.connections()).toBe(2)
      expect(dropRset.transcripts[0]!.commands).toContain('RSET')
      expect(dropRset.transcripts.flatMap(t => t.messages)).toHaveLength(2)
    }
    finally {
      await t2.close?.()
      dropRset.stop()
    }
  })

  it('serializes concurrent sends on maxConnections: 1 and closes idle connections on timeout or server shutdown', async () => {
    const mock = startPoolingSmtpServer()
    const transport = smtp({ host: '127.0.0.1', port: mock.port, maxConnections: 1, idleTimeoutMs: 60 })
    try {
      await Promise.all(['c1', 'c2', 'c3', 'c4'].map(id => transport.send(makeMail(id))))
      expect(mock.connections()).toBe(1)
      const bodies = mock.transcripts[0]!.messages
      expect(bodies).toHaveLength(4)
      for (const id of ['c1', 'c2', 'c3', 'c4'])
        expect(bodies.some(b => b.includes(`Body for ${id}`))).toBe(true)

      await Bun.sleep(110)
      expect(mock.transcripts[0]!.commands.at(-1)).toBe('QUIT')

      await transport.send(makeMail('c5'))
      expect(mock.connections()).toBe(2)
    }
    finally {
      await transport.close?.()
      mock.stop()
    }

    // Server shutdown closes pooled SMTP connections via onShutdown.
    const shutdownMock = startPoolingSmtpServer()
    const mailer = createMailer({
      from: 'sender@example.test',
      transport: smtp({ host: '127.0.0.1', port: shutdownMock.port, idleTimeoutMs: 30_000 }),
    })
    const app = await testApp({ root: minimalApp(), plugins: [mailer] })
    try {
      await mailer.send({ to: 'dest@example.test', subject: 'Shutdown test', text: 'hi' })
      expect(shutdownMock.transcripts[0]!.commands.at(-1)).toBe('DATA')
      await app.app.dispose?.()
      expect(shutdownMock.transcripts[0]!.commands.at(-1)).toBe('QUIT')
    }
    finally {
      shutdownMock.stop()
    }
  })
})
