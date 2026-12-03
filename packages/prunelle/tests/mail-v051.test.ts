import type { SentMail, SmtpOptions } from '../../plugin-mail/src/index'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJobs } from '../../plugin-jobs/src/index'
import {
  buildMimeMessage,
  createMailer,
  Email,
  Link,
  postmark,
  renderMail,
  resend,
  smtp,
  Text,
  transportFromUrl,
} from '../../plugin-mail/src/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

function sampleMail(id = 'mail-v051-1'): SentMail {
  return {
    id,
    from: 'sender@example.test',
    to: ['recipient@example.test'],
    subject: 'Security hardening test',
    text: 'Hello',
    sentAt: new Date().toISOString(),
  }
}

interface MockServerOptions {
  hostname?: string
  ehloLines?: string[]
  starttlsReply?: string
  /** Never answer QUIT, as a server that stalls after accepting the data. */
  silentQuit?: boolean
  /** Waits this long before the greeting. */
  greetingDelayMs?: number
  /** Sends this many 1 KiB lines outside any reply, a few ms apart, before the greeting. */
  strayLines?: number
}

function startSmtpServer(options: MockServerOptions = {}): {
  port: number
  commands: string[]
  messages: string[]
  /** The most connections open at once so far. */
  peak: () => number
  stop: () => void
} {
  let live = 0
  let peak = 0
  const commands: string[] = []
  const messages: string[] = []
  const ehloLines = options.ehloLines ?? ['250-mock.local', '250 AUTH PLAIN']

  interface State {
    buf: string
    inData: boolean
  }

  const server = Bun.listen<State>({
    hostname: options.hostname ?? '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        socket.data = { buf: '', inData: false }
        peak = Math.max(peak, ++live)
        if (options.strayLines !== undefined) {
          let sent = 0
          const tick = (): void => {
            if (sent++ < options.strayLines!) {
              socket.write(`${'x'.repeat(1000)}\r\n`)
              setTimeout(tick, 3)
            }
            else {
              socket.write('220 mock.local ESMTP ready\r\n')
            }
          }
          tick()
        }
        else if (options.greetingDelayMs !== undefined)
          setTimeout(() => socket.write('220 mock.local ESMTP ready\r\n'), options.greetingDelayMs)
        else
          socket.write('220 mock.local ESMTP ready\r\n')
      },
      close() {
        live--
      },
      data(socket, chunk) {
        const state = socket.data
        state.buf += new TextDecoder().decode(chunk)

        for (;;) {
          if (state.inData) {
            const endIdx = state.buf.indexOf('\r\n.\r\n')
            if (endIdx === -1)
              break
            messages.push(state.buf.slice(0, endIdx + 2))
            state.buf = state.buf.slice(endIdx + 5)
            state.inData = false
            socket.write('250 2.0.0 OK\r\n')
            continue
          }
          const nl = state.buf.indexOf('\r\n')
          if (nl === -1)
            break
          const line = state.buf.slice(0, nl)
          state.buf = state.buf.slice(nl + 2)
          commands.push(line)

          const upper = line.toUpperCase()
          if (upper.startsWith('EHLO ')) {
            socket.write(`${ehloLines.join('\r\n')}\r\n`)
          }
          else if (upper === 'STARTTLS') {
            socket.write(options.starttlsReply ?? '220 2.0.0 Ready to start TLS\r\n')
          }
          else if (upper.startsWith('AUTH PLAIN ')) {
            socket.write('235 2.7.0 Authentication successful\r\n')
          }
          else if (upper.startsWith('MAIL FROM:') || upper.startsWith('RCPT TO:')) {
            socket.write('250 2.1.0 OK\r\n')
          }
          else if (upper === 'DATA') {
            state.inData = true
            socket.write('354 Start mail input\r\n')
          }
          else if (upper === 'QUIT' && options.silentQuit === true) {
            // no reply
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
    commands,
    messages,
    peak: () => peak,
    stop: () => server.stop(true),
  }
}

describe('@prunellejs/mail v0.5.1 (#60)', () => {
  describe('STARTTLS response injection (RFC 3207 §4.2)', () => {
    it('rejects pipelined plaintext SMTP responses buffered after STARTTLS 220', async () => {
      const server = startSmtpServer({
        ehloLines: ['250-mock.local', '250-STARTTLS', '250 AUTH PLAIN'],
        starttlsReply: '220 2.0.0 Ready\r\n250-forged.local\r\n250 AUTH PLAIN\r\n',
      })
      try {
        const transport = smtp({ host: '127.0.0.1', port: server.port, user: 'alice', pass: 'secret', timeoutMs: 2_000 })
        await expect(transport.send(sampleMail())).rejects.toThrow('RFC 3207')
        expect(server.commands).toEqual(['EHLO example.test', 'STARTTLS'])
      }
      finally {
        server.stop()
      }
    })

    it('rejects partial plaintext bytes buffered after STARTTLS 220', async () => {
      const server = startSmtpServer({
        ehloLines: ['250-mock.local', '250-STARTTLS', '250 AUTH PLAIN'],
        starttlsReply: '220 2.0.0 Ready\r\n250-partial',
      })
      try {
        const transport = smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000 })
        await expect(transport.send(sampleMail())).rejects.toThrow('RFC 3207')
        expect(server.commands).toEqual(['EHLO example.test', 'STARTTLS'])
      }
      finally {
        server.stop()
      }
    })

    it('rejects unparseable trailing plaintext lines buffered after STARTTLS 220', async () => {
      const server = startSmtpServer({
        ehloLines: ['250-mock.local', '250-STARTTLS', '250 AUTH PLAIN'],
        starttlsReply: '220 2.0.0 Ready\r\nINJECTED\r\n',
      })
      try {
        const transport = smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000 })
        await expect(transport.send(sampleMail())).rejects.toThrow('RFC 3207')
        expect(server.commands).toEqual(['EHLO example.test', 'STARTTLS'])
      }
      finally {
        server.stop()
      }
    })
  })

  describe('plaintext credential downgrade protection', () => {
    it('refuses to send AUTH over plaintext to a non-loopback host when STARTTLS is disabled', async () => {
      const server = startSmtpServer({ hostname: '127.0.0.2' })
      try {
        const transport = smtp({
          host: '127.0.0.2',
          port: server.port,
          user: 'alice',
          pass: 'top-secret',
          disableStartTls: true,
          timeoutMs: 2_000,
        })
        await expect(transport.send(sampleMail())).rejects.toThrow('refusing to send AUTH credentials over an unencrypted connection')
        expect(server.commands).toEqual(['EHLO example.test'])
      }
      finally {
        server.stop()
      }
    })

    it('refuses plaintext AUTH via MAIL_URL on non-loopback host unless allowInsecureAuth=true', async () => {
      const server = startSmtpServer({ hostname: '127.0.0.2' })
      try {
        const tlsDisabledUrl = transportFromUrl(`smtp://alice:top-secret@127.0.0.2:${server.port}?tls=false`)
        await expect(tlsDisabledUrl.send(sampleMail())).rejects.toThrow('refusing to send AUTH credentials')
        expect(server.commands.some(c => c.startsWith('AUTH'))).toBe(false)

        const explicitInsecureUrl = transportFromUrl(`smtp://alice:top-secret@127.0.0.2:${server.port}?tls=false&allowInsecureAuth=true`)
        await explicitInsecureUrl.send(sampleMail())
        expect(server.commands.some(c => c.startsWith('AUTH PLAIN '))).toBe(true)
      }
      finally {
        server.stop()
      }
    })

    it('allows plaintext AUTH on a non-loopback host with allowInsecureAuth: true, but not with requireTls: false or ?tls=opportunistic (#319)', async () => {
      const server = startSmtpServer({ hostname: '127.0.0.2' })
      try {
        const withAllow = smtp({
          host: '127.0.0.2',
          port: server.port,
          user: 'alice',
          pass: 'secret',
          allowInsecureAuth: true,
        })
        await withAllow.send(sampleMail('m1'))

        const withRequireFalse = smtp({
          host: '127.0.0.2',
          port: server.port,
          user: 'bob',
          pass: 'secret',
          requireTls: false,
        })
        await expect(withRequireFalse.send(sampleMail('m2'))).rejects.toThrow('refusing to send AUTH credentials')
        const opportunistic = transportFromUrl(`smtp://carol:secret@127.0.0.2:${server.port}?tls=opportunistic`)
        await expect(opportunistic.send(sampleMail('m3'))).rejects.toThrow('refusing to send AUTH credentials')

        expect(server.commands.filter(c => c.startsWith('AUTH PLAIN '))).toHaveLength(1)
      }
      finally {
        server.stop()
      }
    })

    it('rejects contradictory requireTls: true with disableStartTls: true', () => {
      expect(() => smtp({
        host: 'smtp.example.test',
        requireTls: true,
        disableStartTls: true,
      })).toThrow(RangeError)
    })
  })

  // 127.0.0.2 is a remote host to isLoopbackHost while Linux still routes it to loopback.
  describe('TLS required by default on a remote host', () => {
    async function sendTo(host: string, options: Partial<SmtpOptions> = {}): Promise<string[]> {
      const server = startSmtpServer({ hostname: host })
      try {
        await smtp({ host, port: server.port, timeoutMs: 2_000, ...options }).send(sampleMail())
        return server.commands
      }
      finally {
        server.stop()
      }
    }

    async function sendToUrl(query: string, host = '127.0.0.2'): Promise<string[]> {
      const server = startSmtpServer({ hostname: host })
      try {
        await transportFromUrl(`smtp://${host}:${server.port}${query}`).send(sampleMail())
        return server.commands
      }
      finally {
        server.stop()
      }
    }

    it('refuses to send a mail in plaintext to a remote host that does not offer STARTTLS', async () => {
      await expect(sendTo('127.0.0.2')).rejects.toThrow('server does not advertise STARTTLS')
    })

    it('stops before MAIL FROM when TLS is missing', async () => {
      const server = startSmtpServer({ hostname: '127.0.0.2' })
      try {
        await expect(smtp({ host: '127.0.0.2', port: server.port, timeoutMs: 2_000 }).send(sampleMail())).rejects.toThrow()
        expect(server.commands).toEqual(['EHLO example.test'])
      }
      finally {
        server.stop()
      }
    })

    it.each([
      ['a loopback host', '127.0.0.1', {}],
      ['requireTls: false', '127.0.0.2', { requireTls: false }],
      ['disableStartTls: true', '127.0.0.2', { disableStartTls: true }],
    ])('sends in plaintext with %s', async (_label, host, options) => {
      expect(await sendTo(host, options)).toContain('DATA')
    })

    it.each([
      ['?tls=opportunistic'],
      ['?tls=false'],
    ])('sends in plaintext with MAIL_URL %s', async (query) => {
      expect(await sendToUrl(query)).toContain('DATA')
    })

    it('refuses a plaintext send through a MAIL_URL with no tls parameter', async () => {
      await expect(sendToUrl('')).rejects.toThrow('server does not advertise STARTTLS')
    })

    it('requires TLS on a loopback host with MAIL_URL ?tls=true', async () => {
      await expect(sendToUrl('?tls=true', '127.0.0.1')).rejects.toThrow('server does not advertise STARTTLS')
    })

    it('names the opt-out in the error', async () => {
      await expect(sendTo('127.0.0.2')).rejects.toThrow('`requireTls: false` (MAIL_URL `?tls=opportunistic`)')
    })

    it('rejects an unknown MAIL_URL tls value', () => {
      expect(() => transportFromUrl('smtp://smtp.example.test?tls=yes')).toThrow('invalid tls value "yes"')
    })

    it('rejects Object.prototype property names as MAIL_URL tls values (#220)', () => {
      expect(() => transportFromUrl('smtp://smtp.example.test?tls=toString')).toThrow(RangeError)
      expect(() => transportFromUrl('smtp://smtp.example.test?tls=constructor')).toThrow(RangeError)
      expect(() => transportFromUrl('smtp://smtp.example.test?tls=__proto__')).toThrow(RangeError)
    })
  })

  describe('connect() timeout socket leak and unhandled rejection prevention', () => {
    it('closes a late-resolving socket when connect() times out', async () => {
      const originalConnect = Bun.connect
      let ended = false
      let resolveConnect: ((sock: unknown) => void) | undefined

      const mockConnect = (() => new Promise((resolve) => {
        resolveConnect = resolve
      })) as unknown as typeof Bun.connect

      Bun.connect = mockConnect
      try {
        const transport = smtp({ host: '127.0.0.1', port: 2525, timeoutMs: 25 })
        await expect(transport.send(sampleMail())).rejects.toThrow('connect timed out')

        resolveConnect!({
          end() {
            ended = true
          },
        })
        await Bun.sleep(10)
        expect(ended).toBe(true)
      }
      finally {
        Bun.connect = originalConnect
      }
    })

    it('does not trigger an unhandled rejection when connect() fails after timeout', async () => {
      const originalConnect = Bun.connect
      let rejectConnect: ((err: Error) => void) | undefined
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason)
      }

      process.on('unhandledRejection', onUnhandled)
      Bun.connect = (() => new Promise((_resolve, reject) => {
        rejectConnect = reject
      })) as unknown as typeof Bun.connect

      try {
        const transport = smtp({ host: '127.0.0.1', port: 2525, timeoutMs: 25 })
        await expect(transport.send(sampleMail())).rejects.toThrow('connect timed out')

        rejectConnect!(new Error('late ECONNREFUSED'))
        await Bun.sleep(20)
        expect(unhandled).toEqual([])
      }
      finally {
        Bun.connect = originalConnect
        process.off('unhandledRejection', onUnhandled)
      }
    })
  })

  describe('ehloHost validation', () => {
    it('rejects CR/LF, NUL, whitespace, angle brackets, and empty ehloHost', () => {
      const badHosts = [
        '',
        'mail.example.test\r\nMAIL FROM:<evil@example.test>',
        'mail.example.test\nQUIT',
        'mail.example.test\0',
        'mail example.test',
        ' mail.example.test',
        'mail.example.test\t',
        '<mail.example.test>',
      ]

      for (const ehloHost of badHosts) {
        expect(() => smtp({ host: '127.0.0.1', ehloHost })).toThrow(RangeError)
        expect(() => buildMimeMessage(sampleMail(), ehloHost)).toThrow(RangeError)
      }
      expect(() => transportFromUrl('smtp://127.0.0.1:2525?ehloHost=bad%20host')).toThrow(RangeError)
      expect(() => transportFromUrl('smtp://127.0.0.1:2525?ehloHost=bad%0D%0Ahost')).toThrow(RangeError)
    })
  })

  describe('HTTP transport retries on transient network and timeout errors', () => {
    it('retries resend() when the first request times out', async () => {
      let attempts = 0
      const server = Bun.serve({
        port: 0,
        async fetch() {
          attempts++
          if (attempts === 1)
            await Bun.sleep(200)
          return new Response('{}', { status: 200 })
        },
      })

      try {
        const transport = resend({
          apiKey: 're_test_key',
          endpoint: `http://127.0.0.1:${server.port}/emails`,
          timeoutMs: 50,
          retries: 1,
        })
        await transport.send(sampleMail())
        expect(attempts).toBe(2)
      }
      finally {
        server.stop(true)
      }
    })

    it('does not retry postmark() when the server drops the TCP connection, since it may have sent the mail', async () => {
      let attempts = 0
      const server = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
          data(socket) {
            attempts++
            if (attempts === 1) {
              socket.terminate()
              return
            }
            socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}')
            socket.end()
          },
          error() {},
        },
      })

      try {
        const transport = postmark({
          serverToken: 'pm_test_token',
          endpoint: `http://127.0.0.1:${server.port}/email`,
          timeoutMs: 2_000,
          retries: 1,
        })
        await expect(transport.send(sampleMail())).rejects.toThrow()
        expect(attempts).toBe(1)
      }
      finally {
        server.stop(true)
      }
    })

    it('does not retry ERR_INVALID_URL and rethrows after exhausting retries on transient failure', async () => {
      const bad = resend({ apiKey: 're_test', endpoint: 'not-a-valid-url', retries: 2 })
      const start = performance.now()
      await expect(bad.send(sampleMail())).rejects.toThrow()
      expect(performance.now() - start).toBeLessThan(400)

      let attempts = 0
      const slow = Bun.serve({
        port: 0,
        async fetch() {
          attempts++
          await Bun.sleep(150)
          return new Response('{}', { status: 200 })
        },
      })
      try {
        const timedOut = resend({
          apiKey: 're_test',
          endpoint: `http://127.0.0.1:${slow.port}/emails`,
          timeoutMs: 30,
          retries: 1,
        })
        await expect(timedOut.send(sampleMail())).rejects.toThrow()
        expect(attempts).toBe(2)
      }
      finally {
        slow.stop(true)
      }
    })
  })

  describe('/_pru/mail preview route gating', () => {
    it('does not mount /_pru/mail on a built server with NODE_ENV=development, while still mounting under dev: true and NODE_ENV=test', async () => {
      const dir = makeTemp('prunelle-mail-gating-')
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')

      const builtDevEnvMail = createMailer({
        from: 'App <noreply@example.test>',
        transport: { async send() {} },
      })
      const builtDevEnvApp = await testApp({
        root: dir,
        plugins: [builtDevEnvMail],
        dev: false,
        nodeEnv: 'development',
      })
      try {
        expect((await builtDevEnvApp.get('/_pru/mail')).status).toBe(404)
        expect((await builtDevEnvApp.get('/_pru/mail.json')).status).toBe(404)
        const prevEnv = process.env.NODE_ENV
        process.env.NODE_ENV = 'development'
        try {
          await builtDevEnvMail.send({ to: 'ada@example.test', subject: 'Secret link', text: 'token=xyz' })
          expect(builtDevEnvMail.outbox).toEqual([])
        }
        finally {
          if (prevEnv === undefined)
            delete process.env.NODE_ENV
          else
            process.env.NODE_ENV = prevEnv
        }
      }
      finally {
        await builtDevEnvApp.app.dispose?.()
      }

      const devModeMail = createMailer({
        from: 'App <noreply@example.test>',
        optional: true,
      })
      const devModeApp = await testApp({
        root: dir,
        plugins: [devModeMail],
        dev: true,
        nodeEnv: 'development',
      })
      try {
        expect((await devModeApp.get('/_pru/mail')).status).toBe(200)
        expect((await devModeApp.get('/_pru/mail.json')).status).toBe(200)
      }
      finally {
        await devModeApp.app.dispose?.()
      }

      const testEnvMail = createMailer({
        from: 'App <noreply@example.test>',
        optional: true,
      })
      const testEnvApp = await testApp({
        root: dir,
        plugins: [testEnvMail],
        dev: false,
        nodeEnv: 'test',
      })
      try {
        expect((await testEnvApp.get('/_pru/mail')).status).toBe(200)
        expect((await testEnvApp.get('/_pru/mail.json')).status).toBe(200)
      }
      finally {
        await testEnvApp.app.dispose?.()
      }
    })
  })
})

function headerBlock(message: string): string {
  return message.slice(0, message.indexOf('\r\n\r\n')).replace(/\r\n(?=[ \t])/g, '')
}

function decodeQuotedPrintable(body: string): string {
  const bytes = body.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
  return Buffer.from(bytes, 'latin1').toString('utf8')
}

function longestLine(text: string): number {
  return Math.max(...text.split('\r\n').map(line => line.length))
}

describe('#227 smtp messages respect the line, header and encoding limits', () => {
  const base: SentMail = { ...sampleMail('mail-227'), sentAt: '2026-01-01T00:00:00.000Z' }

  it('sends bodies as 7-bit quoted-printable that decodes back, with lines of at most 76 characters', () => {
    const html = `<p>Café ☕ 😀 ${'é'.repeat(3_000)} </p>`
    const message = buildMimeMessage({ ...base, text: 'Café ☕ \nplain', html })
    expect(message).toContain('Content-Transfer-Encoding: quoted-printable')
    expect(message).not.toContain('8bit')
    expect(message).toMatch(/^[\x00-\x7F]*$/)
    expect(longestLine(message)).toBeLessThanOrEqual(76)
    expect(message).toContain('Caf=C3=A9 =E2=98=95=20\r\nplain')
    const htmlPart = message.slice(message.indexOf('Content-Type: text/html'), message.lastIndexOf('\r\n--'))
    expect(decodeQuotedPrintable(htmlPart.slice(htmlPart.indexOf('\r\n\r\n') + 4).trimEnd())).toBe(html)
  })

  it('encodes the equals sign and keeps a line of exactly 76 characters whole', () => {
    const body = (text: string): string => buildMimeMessage({ ...base, text }).split('\r\n\r\n')[1]!
    expect(body('a=b')).toBe('a=3Db\r\n')
    expect(body('a'.repeat(76))).toBe(`${'a'.repeat(76)}\r\n`)
    expect(body('a'.repeat(77))).toBe(`${'a'.repeat(75)}=\r\naa\r\n`)
  })

  it('sends an Email component page without a line past 76 characters', async () => {
    const { html, text } = await renderMail(Email({ title: 'Bonjour', children: Text({ children: 'Voilà un texte accentué' }) }))
    expect(longestLine(html)).toBeGreaterThan(998)
    const server = startSmtpServer()
    try {
      await smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000 }).send({ ...base, html, text })
      const sent = server.messages[0]!
      expect(longestLine(sent)).toBeLessThanOrEqual(76)
    }
    finally {
      server.stop()
    }
  })

  it('folds long headers at 78 characters without losing a recipient', () => {
    const to = Array.from({ length: 10 }, (_, i) => `Recipient Number ${i} <recipient${i}@example.test>`)
    const raw = buildMimeMessage({ ...base, to, subject: 'word '.repeat(40).trim() })
    expect(longestLine(raw.slice(0, raw.indexOf('\r\n\r\n')))).toBeLessThanOrEqual(78)
    expect(headerBlock(raw)).toContain(`To: ${to.join(', ')}`)
    expect(headerBlock(raw)).toContain(`Subject: ${'word '.repeat(40).trim()}`)
  })

  it('encodes a non-ASCII display name as an encoded word and leaves a plain quoted name alone', () => {
    const raw = headerBlock(buildMimeMessage({
      ...base,
      from: '"Zoë \\"Z\\" Müller" <zoe@example.test>',
      to: ['"Doe, John" <john@example.test>', 'Zoë <zoe2@example.test>'],
      replyTo: 'Zoë <reply@example.test>',
    }))
    expect(raw).toContain('From: =?UTF-8?B?Wm/DqyAiWiIgTcO8bGxlcg==?= <zoe@example.test>')
    expect(raw).toContain('To: "Doe, John" <john@example.test>, =?UTF-8?B?Wm/Dqw==?= <zoe2@example.test>')
    expect(raw).toContain('Reply-To: =?UTF-8?B?Wm/Dqw==?= <reply@example.test>')
  })

  it('splits a long subject into encoded words of at most 75 characters that each decode to whole characters', () => {
    const subject = `${'é'.repeat(70)}${'😀'.repeat(60)}`
    const raw = buildMimeMessage({ ...base, subject })
    const unfolded = headerBlock(raw)
    const words = [...unfolded.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)]
    expect(words.length).toBeGreaterThan(2)
    expect(raw.slice(0, raw.indexOf('\r\n\r\n')).split('\r\n').every(line => line.length <= 78)).toBe(true)
    for (const word of words)
      expect(word[0]!.length).toBeLessThanOrEqual(75)
    const decoded = words.map(word => new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(word[1]!, 'base64'))).join('')
    expect(decoded).toBe(subject)
  })

  it('counts the mail as sent when QUIT gets no answer after the data was accepted', async () => {
    const server = startSmtpServer({ silentQuit: true })
    try {
      await smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 300 }).send(base)
      expect(server.commands.at(-1)).toBe('QUIT')
      expect(server.messages).toHaveLength(1)
    }
    finally {
      server.stop()
    }
  })
})

describe('mail hardening (#269)', () => {
  it('buildMimeMessage refuses a line break in an address, the subject or the id, so no header can be added', () => {
    const inject = 'a@example.test\r\nBcc: victim@example.test'
    for (const patch of [{ replyTo: inject }, { from: inject }, { to: [inject] }, { subject: 'Hi\nBcc: victim@example.test' }, { id: 'x\r\nBcc: victim@example.test' }])
      expect(() => buildMimeMessage({ ...sampleMail(), ...patch })).toThrow('must not contain')
  })

  it('<Link> refuses a tab inside a scheme, a protocol-relative URL and a backslash, and keeps https, mailto, paths and anchors', () => {
    for (const href of ['java\tscript:alert(1)', 'jav\nascript:alert(1)', '//evil.example', '/\t/evil.example', '/\\evil.example', '\\\\evil.example', 'javascript:alert(1)'])
      expect(() => Link({ href, children: 'x' })).toThrow('refused unsafe URL')
    for (const href of ['https://example.test/a?b=c d', 'mailto:a@example.test', '/account', '#top'])
      expect(() => Link({ href, children: 'x' })).not.toThrow()
  })

  it('smtp() drops a server whose reply grows past 64 KiB', async () => {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(socket) { socket.write(`220 ${'a'.repeat(200_000)}`) }, data() {}, error() {} } })
    try {
      const started = performance.now()
      await expect(smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 3000 }).send(sampleMail())).rejects.toThrow('reply passed')
      expect(performance.now() - started).toBeLessThan(2000)
    }
    finally {
      server.stop(true)
    }
  })

  it('smtp() ends a send that passes deadlineMs, however often the server answers in time', async () => {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(socket) { socket.write('220 hi\r\n') }, data() {}, error() {} } })
    try {
      await expect(smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 1500, deadlineMs: 150 }).send(sampleMail())).rejects.toThrow('deadline')
    }
    finally {
      server.stop(true)
    }
  })

  it('smtp() keeps at most maxConnections open, and still sends every mail', async () => {
    const server = startSmtpServer({ greetingDelayMs: 60 })
    try {
      const transport = smtp({ host: '127.0.0.1', port: server.port, maxConnections: 2 })
      await Promise.all([1, 2, 3, 4, 5].map(n => transport.send(sampleMail(`cap-${n}`))))
      expect(server.messages.length).toBe(5)
      expect(server.peak()).toBe(2)
    }
    finally {
      server.stop()
    }
  })

  it('postmark() retries a 429, which sent nothing, but throws a 503, which may have sent the mail; resend() retries both', async () => {
    const seen = { postmark429: 0, postmark503: 0, resend503: 0 }
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/p429')
          return seen.postmark429++ === 0 ? new Response('slow', { status: 429, headers: { 'retry-after': '0.01' } }) : new Response('{}')
        if (path === '/p503') {
          seen.postmark503++
          return new Response('down', { status: 503, headers: { 'retry-after': '0.01' } })
        }
        return seen.resend503++ === 0 ? new Response('down', { status: 503, headers: { 'retry-after': '0.01' } }) : new Response('{}')
      },
    })
    try {
      const at = (path: string): string => `http://127.0.0.1:${server.port}${path}`
      await postmark({ serverToken: 't', endpoint: at('/p429') }).send(sampleMail())
      await expect(postmark({ serverToken: 't', endpoint: at('/p503') }).send(sampleMail())).rejects.toThrow('HTTP 503')
      await resend({ apiKey: 'k', endpoint: at('/r503') }).send(sampleMail())
      expect(seen).toEqual({ postmark429: 2, postmark503: 1, resend503: 2 })
    }
    finally {
      server.stop(true)
    }
  })

  it('a provider error body is cut to 200 characters in the thrown message', async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response('x'.repeat(5000), { status: 422 }) })
    try {
      const err = await resend({ apiKey: 'k', endpoint: `http://127.0.0.1:${server.port}/emails` }).send(sampleMail()).catch((e: Error) => e)
      expect((err as Error).message.length).toBeLessThan(300)
    }
    finally {
      server.stop(true)
    }
  })

  it('a bad MAIL_URL does not put its credentials in the error', () => {
    for (const url of ['smtp://user:s3cr3tpass@[bad:587', 'resend://re_s3cr3tkey@@@:::bad host'])
      expect(() => transportFromUrl(url)).toThrow(/invalid MAIL_URL/)
    try {
      transportFromUrl('smtp://user:s3cr3tpass@[bad:587')
    }
    catch (err) {
      expect((err as Error).message).not.toContain('s3cr3tpass')
    }
  })
})

describe('smtp reply cap, connect deadline, and header folding (#292)', () => {
  it('drops a server that packs >100 replies into a single <64 KiB chunk', async () => {
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.write(`220 hi\r\n${'250 ok\r\n'.repeat(500)}`)
        },
        data() {},
        error() {},
      },
    })
    try {
      await expect(smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000 }).send(sampleMail())).rejects.toThrow('more than 100 replies')
    }
    finally {
      server.stop(true)
    }
  })

  it('drops a server that queues multiple <64 KiB replies past 64 KiB total', async () => {
    const reply20K = `${'250-'.padEnd(1020, 'a')}\r\n`.repeat(20) + '250 end\r\n'
    let sent = false
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.write('220 hi\r\n')
        },
        data(socket) {
          if (sent)
            return
          sent = true
          // Send 5 separate 20 KiB replies: 1 answers EHLO, 4 remain queued (80 KiB > 64 KiB).
          for (let i = 0; i < 5; i++)
            socket.write(reply20K)
        },
        error() {},
      },
    })
    try {
      await expect(smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000 }).send(sampleMail())).rejects.toThrow('reply passed')
    }
    finally {
      server.stop(true)
    }
  })

  it('keeps a server that sends 64 KiB of lines outside any reply, as long as each reply stays small', async () => {
    const server = startSmtpServer({ strayLines: 80 })
    try {
      await smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000 }).send(sampleMail())
      expect(server.messages.length).toBe(1)
    }
    finally {
      server.stop()
    }
  })

  it('counts reply bytes in UTF-8 wire bytes rather than UTF-16 code units', async () => {
    // 18_000 4-byte emoji = 72_000 UTF-8 bytes (> 64 KiB) but only 36_000 UTF-16 code units (< 64 KiB).
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.write(`220 ${'😀'.repeat(18_000)}\r\n`)
        },
        data() {},
        error() {},
      },
    })
    try {
      await expect(smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000 }).send(sampleMail())).rejects.toThrow('reply passed')
    }
    finally {
      server.stop(true)
    }
  })

  it('aborts a stalled connect() when deadlineMs < timeoutMs and closes a late socket without unhandled rejections', async () => {
    const originalConnect = Bun.connect
    let ended = false
    let resolveConnect: ((sock: unknown) => void) | undefined
    let rejectConnect: ((err: Error) => void) | undefined
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }

    process.on('unhandledRejection', onUnhandled)
    try {
      Bun.connect = (() => new Promise((resolve) => {
        resolveConnect = resolve
      })) as unknown as typeof Bun.connect
      const started = performance.now()
      const t1 = smtp({ host: '127.0.0.1', port: 2525, timeoutMs: 1_500, deadlineMs: 40 })
      await expect(t1.send(sampleMail())).rejects.toThrow('deadline')
      expect(performance.now() - started).toBeLessThan(500)

      resolveConnect!({
        end() {
          ended = true
        },
      })
      await Bun.sleep(10)
      expect(ended).toBe(true)

      Bun.connect = (() => new Promise((_resolve, reject) => {
        rejectConnect = reject
      })) as unknown as typeof Bun.connect
      const t2 = smtp({ host: '127.0.0.1', port: 2525, timeoutMs: 1_500, deadlineMs: 40 })
      await expect(t2.send(sampleMail())).rejects.toThrow('deadline')

      rejectConnect!(new Error('late ECONNREFUSED'))
      await Bun.sleep(20)
      expect(unhandled).toEqual([])
    }
    finally {
      Bun.connect = originalConnect
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('foldHeader never emits whitespace-only continuation lines or empty first header lines', () => {
    const base: SentMail = { ...sampleMail('mail-292'), sentAt: '2026-01-01T00:00:00.000Z' }

    const consecSpaces = `${'a'.repeat(69)}  ${'b'.repeat(78)}`
    const rawConsec = buildMimeMessage({ ...base, subject: consecSpaces })
    const headersConsec = rawConsec.slice(0, rawConsec.indexOf('\r\n\r\n')).split('\r\n')
    expect(headersConsec.some(line => /^[ \t]*$/.test(line))).toBe(false)
    expect(headerBlock(rawConsec)).toContain(`Subject: ${consecSpaces}`)

    const trailingSpace = `${'a'.repeat(69)} `
    const rawTrailing = buildMimeMessage({ ...base, subject: trailingSpace })
    const headersTrailing = rawTrailing.slice(0, rawTrailing.indexOf('\r\n\r\n')).split('\r\n')
    expect(headersTrailing.some(line => /^[ \t]*$/.test(line))).toBe(false)
    expect(headerBlock(rawTrailing)).toContain(`Subject: ${trailingSpace}`)

    const nonAscii = 'é'.repeat(25)
    const rawNonAscii = buildMimeMessage({ ...base, subject: nonAscii })
    const headerTextNonAscii = rawNonAscii.slice(0, rawNonAscii.indexOf('\r\n\r\n'))
    expect(headerTextNonAscii).not.toContain('Subject:\r\n')
    expect(headerTextNonAscii.split('\r\n').every(line => line.length <= 78)).toBe(true)
    const words = [...headerBlock(rawNonAscii).matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)]
    const decoded = words.map(word => new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(word[1]!, 'base64'))).join('')
    expect(decoded).toBe(nonAscii)

    const longToken = `https://example.test/${'x'.repeat(80)}`
    const rawLong = buildMimeMessage({ ...base, subject: longToken })
    expect(rawLong).not.toContain('Subject:\r\n')
    expect(headerBlock(rawLong)).toContain(`Subject: ${longToken}`)
  })
})

describe('SMTP protocol, MIME extensions, and env auto-detection (#387)', () => {
  it('rejects untrusted TLS certs on implicit TLS (smtps:// / secure: true) and delivers when trusted/opted-out', async () => {
    // Self-signed EC P-256 test certificate for CN=localhost (valid 100 years, no openssl binary required in CI).
    const key = [
      '-----BEGIN PRIVATE KEY-----',
      'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQglp0orumuXDK6YSUw',
      'egN8cuO/EMu/TAiQhjYpCkfyyiehRANCAAS6a1Ol7owFZyFYAkrVqbVKW6rPD/iZ',
      '/tN4e5Y1VmJpsylii9FoiqlUxztz9TqWBBPGJDuKulhaYKNVNl7wmoc7',
      '-----END PRIVATE KEY-----',
    ].join('\n')
    const cert = [
      '-----BEGIN CERTIFICATE-----',
      'MIIBXjCCAQSgAwIBAgIUHec1gyGgb3V6pHDvVvUqQffcLycwCgYIKoZIzj0EAwIw',
      'FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIwMzEyMDgzM1oYDzIxMjYxMTA5',
      'MTIwODMzWjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO',
      'PQMBBwNCAAS6a1Ol7owFZyFYAkrVqbVKW6rPD/iZ/tN4e5Y1VmJpsylii9FoiqlU',
      'xztz9TqWBBPGJDuKulhaYKNVNl7wmoc7ozIwMDAdBgNVHQ4EFgQUuIgPA+JOjGIp',
      '3eOLy4hTS/ZjZ5MwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBFAiEA',
      'vtsVp5bAB9rymSZnPuTZXv/bHpsRVoObBBdLONxg2nQCIEkuaKAYXM0ab1JR3Crq',
      'Y2D7OMsL0J2yZCVgOq6JpKQg',
      '-----END CERTIFICATE-----',
    ].join('\n')
    const received: string[] = []

    const server = Bun.listen<{ buf: string, inData: boolean }>({
      hostname: '127.0.0.1',
      port: 0,
      tls: { key, cert },
      socket: {
        open(socket) {
          socket.data = { buf: '', inData: false }
          socket.write('220 smtps.local ready\r\n')
        },
        data(socket, chunk) {
          const state = socket.data
          state.buf += new TextDecoder().decode(chunk)
          for (;;) {
            if (state.inData) {
              const end = state.buf.indexOf('\r\n.\r\n')
              if (end === -1)
                return
              received.push(state.buf.slice(0, end + 2))
              state.buf = state.buf.slice(end + 5)
              state.inData = false
              socket.write('250 OK\r\n')
              continue
            }
            const nl = state.buf.indexOf('\r\n')
            if (nl === -1)
              return
            const line = state.buf.slice(0, nl)
            state.buf = state.buf.slice(nl + 2)
            if (line === 'DATA') {
              state.inData = true
              socket.write('354 go\r\n')
            }
            else if (line === 'QUIT') {
              socket.write('221 bye\r\n')
              socket.end()
            }
            else {
              socket.write('250 OK\r\n')
            }
          }
        },
        error() {},
      },
    })

    try {
      const strict = smtp({ host: '127.0.0.1', port: server.port, secure: true, timeoutMs: 2_000 })
      const err = await strict.send(sampleMail('smtps-reject')).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).not.toContain('connection closed unexpectedly')
      expect((err as Error).message.toLowerCase()).toMatch(/cert|tls|self signed/)
      expect(received).toHaveLength(0)

      const allowed = smtp({ host: '127.0.0.1', port: server.port, secure: true, rejectUnauthorized: false, timeoutMs: 2_000 })
      await allowed.send(sampleMail('smtps-ok'))
      expect(received).toHaveLength(1)
    }
    finally {
      server.stop(true)
    }
  })

  it('accepts RFC 5321 bare 3-digit SMTP replies without trailing space or text', async () => {
    const received: string[] = []
    const server = Bun.listen<{ buf: string, inData: boolean }>({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open(socket) {
          socket.data = { buf: '', inData: false }
          socket.write('220\r\n')
        },
        data(socket, chunk) {
          const state = socket.data
          state.buf += new TextDecoder().decode(chunk)
          for (;;) {
            if (state.inData) {
              const end = state.buf.indexOf('\r\n.\r\n')
              if (end === -1)
                return
              received.push(state.buf.slice(0, end + 2))
              state.buf = state.buf.slice(end + 5)
              state.inData = false
              socket.write('250\r\n')
              continue
            }
            const nl = state.buf.indexOf('\r\n')
            if (nl === -1)
              return
            const line = state.buf.slice(0, nl)
            state.buf = state.buf.slice(nl + 2)
            if (line.startsWith('EHLO '))
              socket.write('250-bare.local\r\n250\r\n')
            else if (line === 'DATA') {
              state.inData = true
              socket.write('354\r\n')
            }
            else if (line === 'QUIT') {
              socket.write('221\r\n')
              socket.end()
            }
            else {
              socket.write('250\r\n')
            }
          }
        },
        error() {},
      },
    })
    try {
      await smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000 }).send(sampleMail('bare-reply'))
      expect(received).toHaveLength(1)
    }
    finally {
      server.stop(true)
    }
  })

  it('emits +0000 instead of obsolete GMT in the RFC 5322 Date header', () => {
    const raw = buildMimeMessage({ ...sampleMail('date-387'), sentAt: '2026-01-01T00:00:00.000Z' })
    expect(raw).toContain('Date: Thu, 01 Jan 2026 00:00:00 +0000\r\n')
    expect(raw).not.toContain('Date: Thu, 01 Jan 2026 00:00:00 GMT')
  })

  it('supports cc, bcc, custom headers, and attachments across MIME, SMTP, Resend, and Postmark', async () => {
    const pdfBytes = new Uint8Array(120).map((_, i) => i % 256)
    const expectedPdfB64 = Buffer.from(pdfBytes).toString('base64')
    const csvText = 'name,total\nada,42\n'
    const expectedCsvB64 = Buffer.from(csvText, 'utf8').toString('base64')

    const richMail: SentMail = {
      id: 'rich-387',
      from: 'App <sender@example.test>',
      to: ['Alice <alice@example.test>'],
      cc: ['Bob <bob@example.test>'],
      bcc: ['Secret <secret@example.test>', 'alice@example.test'],
      subject: 'Invoice',
      text: 'See attached.',
      html: '<p>See attached.</p>',
      headers: {
        'List-Unsubscribe': '<https://example.test/unsub>',
        'X-Campaign': 'Été 2026',
      },
      attachments: [
        { filename: 'Facture été.pdf', contentType: 'application/pdf', content: pdfBytes },
        { filename: 'report.csv', contentType: 'text/csv', content: csvText },
      ],
      sentAt: '2026-01-01T00:00:00.000Z',
    }

    // 1. MIME structure: Cc present, Bcc NEVER present, custom headers present, multipart/mixed + base64 wrapped <= 76
    const mime = buildMimeMessage(richMail)
    const headers = headerBlock(mime)
    expect(headers).toContain('Cc: Bob <bob@example.test>')
    expect(mime).not.toContain('Bcc:')
    expect(mime).not.toContain('secret@example.test')
    expect(headers).toContain('List-Unsubscribe: <https://example.test/unsub>')
    expect(headers).toContain('X-Campaign: =?UTF-8?B?w4l0w6kgMjAyNg==?=')
    expect(mime).toContain('Content-Type: multipart/mixed; boundary="----=_PruMixed_rich387"')
    expect(mime).toContain('Content-Type: multipart/alternative; boundary="----=_PruAlt_rich387"')
    expect(mime).toContain('filename*=UTF-8\'\'Facture%20%C3%A9t%C3%A9.pdf')
    expect(mime).toContain('Content-Disposition: attachment; filename="report.csv"')
    expect(mime).toContain('Content-Transfer-Encoding: base64')
    expect(mime.replace(/\r\n/g, '')).toContain(expectedPdfB64)
    expect(mime.replace(/\r\n/g, '')).toContain(expectedCsvB64)
    expect(longestLine(mime)).toBeLessThanOrEqual(78)

    // Header & attachment injection/validation rejections
    expect(() => buildMimeMessage({ ...richMail, headers: { 'X-Bad\r\nBcc': 'a@b.test' } })).toThrow('must not contain')
    expect(() => buildMimeMessage({ ...richMail, headers: { 'X-Ok': 'val\r\nInject: 1' } })).toThrow('must not contain')
    expect(() => buildMimeMessage({ ...richMail, headers: { 'Bad Name': '1' } })).toThrow(RangeError)
    expect(() => buildMimeMessage({ ...richMail, headers: { Bcc: 'leak@example.test' } })).toThrow(RangeError)
    expect(() => buildMimeMessage({ ...richMail, attachments: [{ filename: '../evil.txt', contentType: 'text/plain', content: 'x' }] })).toThrow(RangeError)
    expect(() => buildMimeMessage({ ...richMail, attachments: [{ filename: 'a.txt\r\nX: 1', contentType: 'text/plain', content: 'x' }] })).toThrow('must not contain')
    expect(() => buildMimeMessage({ ...richMail, attachments: [{ filename: 'a.txt', contentType: 'bad-type', content: 'x' }] })).toThrow(RangeError)

    // 2. SMTP sends RCPT TO for to + cc + bcc (deduped) without leaking Bcc into DATA
    const smtpServer = startSmtpServer()
    try {
      await smtp({ host: '127.0.0.1', port: smtpServer.port, timeoutMs: 2_000 }).send(richMail)
      expect(smtpServer.commands.filter(c => c.startsWith('RCPT TO:'))).toEqual([
        'RCPT TO:<alice@example.test>',
        'RCPT TO:<bob@example.test>',
        'RCPT TO:<secret@example.test>',
      ])
      expect(smtpServer.messages[0]).toContain('Cc: Bob <bob@example.test>')
      expect(smtpServer.messages[0]).not.toContain('secret@example.test')
    }
    finally {
      smtpServer.stop()
    }

    // 3. Resend and Postmark JSON payloads
    const payloads: Array<{ path: string, body: Record<string, unknown> }> = []
    const httpServer = Bun.serve({
      port: 0,
      async fetch(req) {
        payloads.push({ path: new URL(req.url).pathname, body: await req.json() as Record<string, unknown> })
        return new Response('{}', { status: 200 })
      },
    })
    try {
      await resend({ apiKey: 're_k', endpoint: `http://127.0.0.1:${httpServer.port}/resend` }).send(richMail)
      await postmark({ serverToken: 'pm_k', endpoint: `http://127.0.0.1:${httpServer.port}/postmark` }).send(richMail)

      expect(payloads[0]!.body).toMatchObject({
        from: 'App <sender@example.test>',
        to: ['Alice <alice@example.test>'],
        cc: ['Bob <bob@example.test>'],
        bcc: ['Secret <secret@example.test>', 'alice@example.test'],
        headers: {
          'List-Unsubscribe': '<https://example.test/unsub>',
          'X-Campaign': 'Été 2026',
        },
        attachments: [
          { filename: 'Facture été.pdf', content: expectedPdfB64, content_type: 'application/pdf' },
          { filename: 'report.csv', content: expectedCsvB64, content_type: 'text/csv' },
        ],
      })
      expect(payloads[1]!.body).toMatchObject({
        From: 'App <sender@example.test>',
        To: 'Alice <alice@example.test>',
        Cc: 'Bob <bob@example.test>',
        Bcc: 'Secret <secret@example.test>, alice@example.test',
        Headers: [
          { Name: 'List-Unsubscribe', Value: '<https://example.test/unsub>' },
          { Name: 'X-Campaign', Value: 'Été 2026' },
        ],
        Attachments: [
          { Name: 'Facture été.pdf', Content: expectedPdfB64, ContentType: 'application/pdf' },
          { Name: 'report.csv', Content: expectedCsvB64, ContentType: 'text/csv' },
        ],
      })
    }
    finally {
      httpServer.stop(true)
    }

    // 4. Dev outbox preview + @prunellejs/jobs binary attachment JSON round-trip
    const dir = makeTemp('prunelle-mail-rich-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    const delivered: SentMail[] = []
    const mailer = createMailer({
      from: 'App <sender@example.test>',
      asyncQueue: true,
      transport: {
        async send(m) {
          delivered.push(m)
        },
      },
    })
    const jobs = createJobs({ autoStart: false })
    const app = await testApp({ root: dir, plugins: [jobs, mailer] })
    try {
      await mailer.send({
        to: 'alice@example.test',
        cc: { name: 'Bob', address: 'bob@example.test' },
        bcc: 'secret@example.test',
        subject: 'With attachment',
        text: 'Hi',
        headers: { 'X-Trace': '42' },
        attachments: [{ filename: 'bin.dat', contentType: 'application/octet-stream', content: pdfBytes }],
      })
      await jobs.drain({ includeDelayed: true })
      expect(delivered).toHaveLength(1)
      expect(delivered[0]!.cc).toEqual(['Bob <bob@example.test>'])
      expect(delivered[0]!.bcc).toEqual(['secret@example.test'])
      expect(delivered[0]!.attachments![0]!.content).toBeInstanceOf(Uint8Array)
      expect(Array.from(delivered[0]!.attachments![0]!.content as Uint8Array)).toEqual(Array.from(pdfBytes))

      const outboxHtml = await (await app.get('/_pru/mail')).text()
      expect(outboxHtml).toContain('Cc: Bob &lt;bob@example.test&gt;')
      expect(outboxHtml).toContain('Bcc: secret@example.test')
      expect(outboxHtml).toContain('Attachments: bin.dat')
      expect(outboxHtml).not.toContain(' style="')

      const outboxJson = await (await app.get('/_pru/mail.json')).json() as {
        messages: Array<{ attachments: Array<{ filename: string, content: string }> }>
      }
      expect(outboxJson.messages[0]!.attachments[0]!.content).toBe(expectedPdfB64)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('auto-detects POSTMARK_SERVER_TOKEN in createTransportResolver', async () => {
    const prevMailUrl = process.env.MAIL_URL
    const prevResend = process.env.RESEND_API_KEY
    const prevPostmark = process.env.POSTMARK_SERVER_TOKEN
    delete process.env.MAIL_URL
    delete process.env.RESEND_API_KEY
    process.env.POSTMARK_SERVER_TOKEN = 'pm_env_token_123'
    try {
      const mailer = createMailer({ from: 'App <noreply@example.test>' })
      expect(mailer.isConfigured()).toBe(true)
      expect(await mailer.requires!({ root: '/app', site: undefined, consentCategories: [] })).toEqual([])
    }
    finally {
      if (prevMailUrl === undefined)
        delete process.env.MAIL_URL
      else
        process.env.MAIL_URL = prevMailUrl
      if (prevResend === undefined)
        delete process.env.RESEND_API_KEY
      else
        process.env.RESEND_API_KEY = prevResend
      if (prevPostmark === undefined)
        delete process.env.POSTMARK_SERVER_TOKEN
      else
        process.env.POSTMARK_SERVER_TOKEN = prevPostmark
    }
  })
})
