import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMailer, MailDeliveryUnknownError, MailNotConfiguredError, postmark } from '../../plugin-mail/src/index'
import { isCertificateError } from '../../plugin-mail/src/smtp'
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
})
