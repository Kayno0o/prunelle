import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJobs } from '../../plugin-jobs/src/index'
import { createMailer, MailDeliveryError, MailDeliveryUnknownError, postmark, resend, smtp } from '../../plugin-mail/src/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

async function appWith(plugins: Parameters<typeof testApp>[0]['plugins']): Promise<Awaited<ReturnType<typeof testApp>>> {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-mail-unknown-'))
  tempDirs.push(dir)
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
  return testApp({ root: dir, plugins })
}

describe('a mail that may have been sent is not retried (#321)', () => {
  it('postmark() throws MailDeliveryUnknownError on a 5xx and on a timeout, a plain error on a 4xx', async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname
        if (path === '/slow')
          await Bun.sleep(300)
        return new Response('nope', { status: path === '/bad' ? 422 : 503 })
      },
    })
    try {
      const mail = { id: 'm-1', from: 'a@example.test', to: ['b@example.test'], subject: 'S', text: 't', sentAt: new Date().toISOString() }
      const at = (path: string) => postmark({ serverToken: 't', endpoint: `http://127.0.0.1:${server.port}${path}`, timeoutMs: 50 })
      expect(await at('/down').send(mail).catch((e: unknown) => e)).toBeInstanceOf(MailDeliveryUnknownError)
      expect(await at('/slow').send(mail).catch((e: unknown) => e)).toBeInstanceOf(MailDeliveryUnknownError)
      const bad = await at('/bad').send(mail).catch((e: unknown) => e)
      expect(bad).toBeInstanceOf(Error)
      expect(bad).not.toBeInstanceOf(MailDeliveryUnknownError)
    }
    finally {
      server.stop(true)
    }
  })

  it('the queue fails the job after one attempt and logs the mail id alone, instead of retrying it', async () => {
    let sends = 0
    const mail = createMailer({
      from: 'App <noreply@example.test>',
      asyncQueue: true,
      transport: {
        async send(record) {
          sends++
          throw new MailDeliveryUnknownError('postmark', record.id, 'timed out')
        },
      },
    })
    const jobs = createJobs({ autoStart: false, backoffBaseMs: 1 })
    const app = await appWith([jobs, mail])
    const log = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const record = await mail.send({ to: 'ada@example.test', subject: 'Reset your password', text: 'x' })
      await jobs.drain({ includeDelayed: true })
      await jobs.drain({ includeDelayed: true })
      expect(sends).toBe(1)
      const [job] = await jobs.list({ queue: 'mail.deliver' })
      expect(job?.status).toBe('failed')
      expect(job?.attempts).toBe(1)
      expect(job?.lastError).toContain('may have been sent')
      const lines = log.mock.calls.map(call => String(call[0]))
      expect(lines.some(line => line.includes(record.id) && line.includes('not be retried'))).toBe(true)
      expect(lines.some(line => line.includes('Reset your password') || line.includes('@example.test'))).toBe(false)
    }
    finally {
      log.mockRestore()
      await app.app.dispose?.()
    }
  })

  it('send() does not enqueue a retry after an inline unknown outcome, and still retries a plain failure', async () => {
    let unknown = true
    const mail = createMailer({
      from: 'App <noreply@example.test>',
      transport: {
        async send(record) {
          if (unknown)
            throw new MailDeliveryUnknownError('postmark', record.id, 'HTTP 503')
          throw new Error('connection refused')
        },
      },
    })
    const jobs = createJobs({ autoStart: false })
    const app = await appWith([jobs, mail])
    try {
      await expect(mail.send({ to: 'ada@example.test', subject: 'S', text: 'x' })).rejects.toBeInstanceOf(MailDeliveryUnknownError)
      expect(await jobs.list({ queue: 'mail.deliver' })).toHaveLength(0)
      unknown = false
      await mail.send({ to: 'ada@example.test', subject: 'S', text: 'x' })
      expect(await jobs.list({ queue: 'mail.deliver' })).toHaveLength(1)
    }
    finally {
      await app.app.dispose?.()
    }
  })
})

describe('retryability and SMTP post-DATA safety (#387)', () => {
  const sample = { id: 'm-387', from: 'a@example.test', to: ['b@example.test'], subject: 'S', text: 't', sentAt: '2026-01-01T00:00:00.000Z' }

  it('marks permanent HTTP 4xx (400, 401, 403, 422) as retryable: false, but leaves 408, 429, and Resend 5xx retryable', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const status = Number(new URL(req.url).pathname.slice(1))
        return new Response('err', { status })
      },
    })
    try {
      const urlFor = (code: number) => `http://127.0.0.1:${server.port}/${code}`
      for (const code of [400, 401, 403, 422]) {
        const rsErr = await resend({ apiKey: 'k', endpoint: urlFor(code), retries: 0 }).send(sample).catch((e: unknown) => e)
        expect(rsErr).toBeInstanceOf(MailDeliveryError)
        expect((rsErr as MailDeliveryError).retryable).toBe(false)
        expect((rsErr as MailDeliveryError).statusCode).toBe(code)

        const pmErr = await postmark({ serverToken: 't', endpoint: urlFor(code), retries: 0 }).send(sample).catch((e: unknown) => e)
        expect(pmErr).toBeInstanceOf(MailDeliveryError)
        expect((pmErr as MailDeliveryError).retryable).toBe(false)
        expect((pmErr as MailDeliveryError).statusCode).toBe(code)
      }

      for (const code of [408, 429, 503]) {
        const rsErr = await resend({ apiKey: 'k', endpoint: urlFor(code), retries: 0 }).send(sample).catch((e: unknown) => e)
        expect(rsErr).toBeInstanceOf(Error)
        expect((rsErr as { retryable?: unknown }).retryable).not.toBe(false)
      }
      for (const code of [408, 429]) {
        const pmErr = await postmark({ serverToken: 't', endpoint: urlFor(code), retries: 0 }).send(sample).catch((e: unknown) => e)
        expect(pmErr).toBeInstanceOf(Error)
        expect((pmErr as { retryable?: unknown }).retryable).not.toBe(false)
      }
    }
    finally {
      server.stop(true)
    }
  })

  it('marks permanent SMTP 5xx (535, 550, 554) as retryable: false, and leaves SMTP 4xx (451) retryable', async () => {
    function startFaultySmtp(behavior: 'auth535' | 'rcpt550' | 'data554' | 'rcpt451') {
      return Bun.listen<{ buf: string, inData: boolean }>({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
          open(socket) {
            socket.data = { buf: '', inData: false }
            socket.write('220 mock\r\n')
          },
          data(socket, chunk) {
            const state = socket.data
            state.buf += new TextDecoder().decode(chunk)
            for (;;) {
              if (state.inData) {
                const end = state.buf.indexOf('\r\n.\r\n')
                if (end === -1)
                  return
                state.buf = state.buf.slice(end + 5)
                state.inData = false
                socket.write(behavior === 'data554' ? '554 Message rejected\r\n' : '250 OK\r\n')
                continue
              }
              const nl = state.buf.indexOf('\r\n')
              if (nl === -1)
                return
              const line = state.buf.slice(0, nl)
              state.buf = state.buf.slice(nl + 2)
              if (line.startsWith('EHLO '))
                socket.write('250-mock\r\n250 AUTH PLAIN\r\n')
              else if (line.startsWith('AUTH '))
                socket.write(behavior === 'auth535' ? '535 5.7.8 Auth failed\r\n' : '235 OK\r\n')
              else if (line.startsWith('RCPT TO:'))
                socket.write(behavior === 'rcpt550' ? '550 5.1.1 User unknown\r\n' : behavior === 'rcpt451' ? '451 4.3.0 Try later\r\n' : '250 OK\r\n')
              else if (line === 'DATA') {
                state.inData = true
                socket.write('354 go\r\n')
              }
              else {
                socket.write('250 OK\r\n')
              }
            }
          },
          error() {},
        },
      })
    }

    for (const [behavior, expectedCode, isPermanent] of [
      ['auth535', 535, true],
      ['rcpt550', 550, true],
      ['data554', 554, true],
      ['rcpt451', 451, false],
    ] as const) {
      const server = startFaultySmtp(behavior)
      try {
        const transport = smtp({
          host: '127.0.0.1',
          port: server.port,
          ...(behavior === 'auth535' ? { user: 'u', pass: 'p' } : {}),
          timeoutMs: 2_000,
        })
        const err = await transport.send(sample).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(Error)
        expect((err as Error).message).toContain(String(expectedCode))
        if (isPermanent) {
          expect(err).toBeInstanceOf(MailDeliveryError)
          expect((err as MailDeliveryError).retryable).toBe(false)
        }
        else {
          expect((err as { retryable?: unknown }).retryable).not.toBe(false)
        }
      }
      finally {
        server.stop(true)
      }
    }
  })

  it('does not enqueue or retry permanent retryable: false failures via @prunellejs/jobs', async () => {
    let attempts = 0
    const inlineMail = createMailer({
      from: 'App <noreply@example.test>',
      transport: {
        async send() {
          throw new MailDeliveryError('HTTP 422: bad recipient', { retryable: false, statusCode: 422 })
        },
      },
    })
    const queuedMail = createMailer({
      from: 'App <noreply@example.test>',
      preview: false,
      asyncQueue: true,
      retries: { queue: 'mail.perm', attempts: 3 },
      transport: {
        async send() {
          attempts++
          throw new MailDeliveryError('SMTP 550: user unknown', { retryable: false, statusCode: 550 })
        },
      },
    })
    const jobs = createJobs({ autoStart: false, backoffBaseMs: 1 })
    const app = await appWith([jobs, inlineMail, { ...queuedMail, name: '@prunellejs/mail-2' }])
    try {
      await expect(inlineMail.send({ to: 'ada@example.test', subject: 'S', text: 'x' })).rejects.toBeInstanceOf(MailDeliveryError)
      expect(await jobs.list({ queue: 'mail.deliver' })).toHaveLength(0)

      await queuedMail.send({ to: 'ada@example.test', subject: 'S', text: 'x' })
      await jobs.drain({ includeDelayed: true })
      await jobs.drain({ includeDelayed: true })
      expect(attempts).toBe(1)
      const [job] = await jobs.list({ queue: 'mail.perm' })
      expect(job?.status).toBe('failed')
      expect(job?.attempts).toBe(1)
    }
    finally {
      await app.app.dispose?.()
    }
  })

  it('throws MailDeliveryUnknownError when SMTP drops or times out after DATA terminator, but not on disconnect before DATA', async () => {
    function startPostDataServer(mode: 'drop-after-dot' | 'timeout-after-dot' | 'drop-before-data') {
      return Bun.listen<{ buf: string, inData: boolean }>({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
          open(socket) {
            socket.data = { buf: '', inData: false }
            socket.write('220 mock\r\n')
          },
          data(socket, chunk) {
            const state = socket.data
            state.buf += new TextDecoder().decode(chunk)
            for (;;) {
              if (state.inData) {
                const end = state.buf.indexOf('\r\n.\r\n')
                if (end === -1)
                  return
                state.buf = state.buf.slice(end + 5)
                state.inData = false
                if (mode === 'drop-after-dot')
                  socket.terminate()
                // timeout-after-dot: stay silent so readResponse times out
                return
              }
              const nl = state.buf.indexOf('\r\n')
              if (nl === -1)
                return
              const line = state.buf.slice(0, nl)
              state.buf = state.buf.slice(nl + 2)
              if (line === 'DATA') {
                if (mode === 'drop-before-data') {
                  socket.terminate()
                  return
                }
                state.inData = true
                socket.write('354 go\r\n')
              }
              else {
                socket.write('250 OK\r\n')
              }
            }
          },
          error() {},
        },
      })
    }

    const dropAfter = startPostDataServer('drop-after-dot')
    const timeoutAfter = startPostDataServer('timeout-after-dot')
    const dropBefore = startPostDataServer('drop-before-data')
    try {
      const errDrop = await smtp({ host: '127.0.0.1', port: dropAfter.port, timeoutMs: 200 }).send(sample).catch((e: unknown) => e)
      expect(errDrop).toBeInstanceOf(MailDeliveryUnknownError)
      expect((errDrop as MailDeliveryUnknownError).retryable).toBe(false)

      const errTimeout = await smtp({ host: '127.0.0.1', port: timeoutAfter.port, timeoutMs: 80 }).send(sample).catch((e: unknown) => e)
      expect(errTimeout).toBeInstanceOf(MailDeliveryUnknownError)
      expect((errTimeout as MailDeliveryUnknownError).retryable).toBe(false)

      const errBefore = await smtp({ host: '127.0.0.1', port: dropBefore.port, timeoutMs: 200 }).send(sample).catch((e: unknown) => e)
      expect(errBefore).toBeInstanceOf(Error)
      expect(errBefore).not.toBeInstanceOf(MailDeliveryUnknownError)
    }
    finally {
      dropAfter.stop(true)
      timeoutAfter.stop(true)
      dropBefore.stop(true)
    }
  })
})
