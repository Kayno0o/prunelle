import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJobs } from '../../plugin-jobs/src/index'
import { createMailer, MailDeliveryUnknownError, postmark } from '../../plugin-mail/src/index'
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
