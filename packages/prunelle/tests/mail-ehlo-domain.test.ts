import type { SentMail } from '../../plugin-mail/src/index'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildMimeMessage, createMailer, smtp } from '../../plugin-mail/src/index'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

function mail(from: string): SentMail {
  return { id: 'm-1', from, to: ['to@example.test'], subject: 'Hi', text: 'x', sentAt: '2026-01-01T00:00:00.000Z' }
}

function messageId(raw: string): string | undefined {
  return /^Message-ID: <(.*)>$/m.exec(raw)?.[1]
}

async function ehloOf(from: string, options: { ehloHost?: string } = {}): Promise<string> {
  const commands: string[] = []
  const server = Bun.listen<{ buf: string, data: boolean }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        socket.data = { buf: '', data: false }
        socket.write('220 mock ESMTP\r\n')
      },
      data(socket, chunk) {
        const state = socket.data
        state.buf += new TextDecoder().decode(chunk)
        for (;;) {
          if (state.data) {
            const end = state.buf.indexOf('\r\n.\r\n')
            if (end === -1)
              return
            state.buf = state.buf.slice(end + 5)
            state.data = false
            socket.write('250 OK\r\n')
            continue
          }
          const nl = state.buf.indexOf('\r\n')
          if (nl === -1)
            return
          const line = state.buf.slice(0, nl)
          state.buf = state.buf.slice(nl + 2)
          commands.push(line)
          if (line.startsWith('EHLO '))
            socket.write('250 mock\r\n')
          else if (line === 'DATA') {
            state.data = true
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
    await smtp({ host: '127.0.0.1', port: server.port, timeoutMs: 2_000, ...options }).send(mail(from))
    return commands[0]!
  }
  finally {
    server.stop(true)
  }
}

describe('EHLO and Message-ID name the sender domain, not localhost (#321)', () => {
  it('smtp() announces the domain of the From address, and ehloHost still wins', async () => {
    expect(await ehloOf('App <noreply@news.example.test>')).toBe('EHLO news.example.test')
    expect(await ehloOf('noreply@news.example.test')).toBe('EHLO news.example.test')
    expect(await ehloOf('noreply@news.example.test', { ehloHost: 'mx.example.test' })).toBe('EHLO mx.example.test')
    expect(await ehloOf('noreply')).toBe('EHLO localhost')
  })

  it('Message-ID uses the From domain, an explicit domain, or localhost when there is none', () => {
    expect(messageId(buildMimeMessage(mail('App <noreply@news.example.test>')))).toBe('m-1@news.example.test')
    expect(messageId(buildMimeMessage(mail('noreply@news.example.test'), 'mx.example.test'))).toBe('m-1@mx.example.test')
    expect(messageId(buildMimeMessage(mail('noreply')))).toBe('m-1@localhost')
  })

  it('the mailer sends from noreply@<site host> when no sender is set, and localhost without a site', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-mail-site-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <h1>Hi</h1> }\n')
    writeFileSync(join(dir, 'prunelle.config.ts'), 'export default { site: \'https://shop.example.test\' }\n')
    const withSite = createMailer({ to: 'ada@example.test' })
    const app = await testApp({ root: dir, plugins: [withSite] })
    try {
      expect((await withSite.send({ subject: 'S', text: 'x' })).from).toBe('noreply@shop.example.test')
    }
    finally {
      await app.app.dispose?.()
    }
    expect((await createMailer({ to: 'ada@example.test', optional: true }).send({ subject: 'S', text: 'x' })).from).toBe('noreply@localhost')
  })
})
