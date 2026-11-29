// Zero-dependency SMTP / SMTPS / STARTTLS transport built directly on `Bun.connect` sockets.
// Implements RFC 5321 multi-line response parsing, EHLO, STARTTLS, AUTH PLAIN / LOGIN, MAIL FROM, RCPT TO, DATA dot-stuffing, MIME multipart/alternative, and QUIT.

import type { Socket, SocketHandler, TLSOptions } from 'bun'
import type { MailTransport, SentMail } from './types'
import { isLoopbackHost } from 'prunelle/internal/server'
import { assertNoHeaderInjection, extractEmailAddress } from './types'

export interface SmtpOptions {
  host: string
  port?: number | undefined
  /** Implicit TLS (`smtps://`, typically port 465). Defaults to `true` when `port === 465`, else `false`. */
  secure?: boolean | undefined
  /** Require the STARTTLS upgrade on a plaintext connection, failing when the server does not offer it. Defaults to `true`, except on a loopback host or with `allowInsecureAuth`; `false` sends in plaintext when STARTTLS is missing. */
  requireTls?: boolean | undefined
  /** Disable automatic STARTTLS even when the server advertises it. */
  disableStartTls?: boolean | undefined
  /** Allow sending SMTP AUTH credentials over an unencrypted non-loopback connection (default `false`). */
  allowInsecureAuth?: boolean | undefined
  /** Verify the server TLS certificate (default `true`). */
  rejectUnauthorized?: boolean | undefined
  user?: string | undefined
  pass?: string | undefined
  /** Hostname announced in `EHLO` (default `'localhost'`). */
  ehloHost?: string | undefined
  /** Socket read/connect timeout in milliseconds (default `15_000`). */
  timeoutMs?: number | undefined
  /** Longest one `send()` may take in all, connection to `QUIT`, in milliseconds (default `60_000`). */
  deadlineMs?: number | undefined
  /** Connections open at once; further sends wait for one to close (default `4`). */
  maxConnections?: number | undefined
}

interface SmtpResponse {
  code: number
  lines: string[]
}

const DEFAULT_SMTP_TIMEOUT_MS = 15_000
const DEFAULT_SMTP_DEADLINE_MS = 60_000
const DEFAULT_SMTP_CONNECTIONS = 4
// A server's reply is a few lines: 64 KiB, or 100 replies nobody asked for, is a server that is not speaking SMTP.
const MAX_REPLY_BYTES = 64 * 1024
const MAX_QUEUED_REPLIES = 100
const SMTP_LINE_RE = /^(\d{3})([ -])(.*)$/
const NON_ASCII_RE = /[^\x20-\x7E]/
const WHITESPACE_OR_ANGLE_RE = /[\s<>]/

function validateEhloHost(value: string): string {
  assertNoHeaderInjection(value, 'ehloHost')
  if (value.length === 0 || WHITESPACE_OR_ANGLE_RE.test(value))
    throw new RangeError('@prunellejs/mail (smtp): `ehloHost` must be a non-empty hostname without whitespace or angle brackets')
  return value
}

// An encoded word is at most 75 characters: 45 bytes of text make 60 base64 characters plus the 12 of `=?UTF-8?B?` and `?=`.
const ENCODED_WORD_MAX_BYTES = 45
const HEADER_LINE_MAX = 78
const QP_LINE_MAX = 76
const ANGLE_ADDRESS_RE = /^\s*(.*?)\s*(<[^<>]+>)\s*$/
const QUOTED_NAME_RE = /^"(.*)"$/

/** Splits non-ASCII text into space-separated RFC 2047 encoded words, never cutting a UTF-8 sequence. */
function encodeRfc2047(value: string): string {
  if (!NON_ASCII_RE.test(value))
    return value
  const words: string[] = []
  let chunk = ''
  let chunkBytes = 0
  for (const char of value) {
    const bytes = Buffer.byteLength(char, 'utf8')
    if (chunkBytes + bytes > ENCODED_WORD_MAX_BYTES) {
      words.push(chunk)
      chunk = ''
      chunkBytes = 0
    }
    chunk += char
    chunkBytes += bytes
  }
  words.push(chunk)
  return words.map(word => `=?UTF-8?B?${Buffer.from(word, 'utf8').toString('base64')}?=`).join(' ')
}

/** Encodes the display name of `Name <addr>` when it is not ASCII; anything else is returned as it is. */
function encodeAddressHeader(address: string): string {
  const match = ANGLE_ADDRESS_RE.exec(address)
  if (match === null || !NON_ASCII_RE.test(match[1]!))
    return address
  const name = match[1]!.replace(QUOTED_NAME_RE, '$1').replace(/\\(.)/g, '$1')
  return `${encodeRfc2047(name)} ${match[2]!}`
}

/** Folds a header at whitespace so no line passes 78 characters (RFC 5322 §2.2.3); a token longer than that stays whole. */
function foldHeader(name: string, value: string): string {
  const lines: string[] = []
  let line = `${name}:`
  for (const token of value.split(' ')) {
    if (line.length + 1 + token.length > HEADER_LINE_MAX) {
      lines.push(line)
      line = ` ${token}`
    }
    else {
      line += ` ${token}`
    }
  }
  lines.push(line)
  return lines.join('\r\n')
}

function quotedPrintableLine(line: string): string {
  const bytes = Buffer.from(line, 'utf8')
  const out: string[] = []
  let current = ''
  for (const [i, byte] of bytes.entries()) {
    const isLast = i === bytes.length - 1
    const literal = (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && !isLast)
    const token = literal ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
    const fits = isLast ? current.length + token.length <= QP_LINE_MAX : current.length + token.length < QP_LINE_MAX
    if (!fits) {
      out.push(`${current}=`)
      current = ''
    }
    current += token
  }
  out.push(current)
  return out.join('\r\n')
}

/** RFC 2045 quoted-printable: 7-bit, lines of at most 76 characters with soft breaks, so the body needs neither 8BITMIME nor a line under 998. */
function encodeQuotedPrintable(text: string): string {
  return normalizeCrlf(text).split('\r\n').map(quotedPrintableLine).join('\r\n')
}

function normalizeCrlf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')
}

/** Applies RFC 5321 §4.5.2 dot-stuffing and appends the terminating `\r\n.\r\n`. */
export function dotStuffSmtpData(rawMessage: string): string {
  const normalized = normalizeCrlf(rawMessage)
  const stuffed = normalized.replace(/(^|\r\n)\./g, '$1..')
  return stuffed.endsWith('\r\n') ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`
}

/** Builds an RFC 5322 + MIME message (using `multipart/alternative` when both `text` and `html` are present). */
export function buildMimeMessage(mail: SentMail, domain = 'localhost'): string {
  const safeDomain = validateEhloHost(domain)
  for (const [label, value] of [['from', mail.from], ['replyTo', mail.replyTo ?? ''], ['subject', mail.subject], ['id', mail.id], ...mail.to.map(to => ['to', to] as const)] as const)
    assertNoHeaderInjection(value, label)
  const headers = [
    foldHeader('From', encodeAddressHeader(mail.from)),
    foldHeader('To', mail.to.map(encodeAddressHeader).join(', ')),
    ...(mail.replyTo !== undefined ? [foldHeader('Reply-To', encodeAddressHeader(mail.replyTo))] : []),
    foldHeader('Subject', encodeRfc2047(mail.subject)),
    `Date: ${new Date(mail.sentAt).toUTCString()}`,
    `Message-ID: <${mail.id}@${safeDomain}>`,
    'MIME-Version: 1.0',
  ]

  const hasText = mail.text !== undefined
  const hasHtml = mail.html !== undefined

  if (hasText && hasHtml) {
    const boundary = `----=_PruMail_${mail.id.replace(/[^A-Za-z0-9]/g, '')}`
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    return [
      headers.join('\r\n'),
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      encodeQuotedPrintable(mail.text!),
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      encodeQuotedPrintable(mail.html!),
      `--${boundary}--`,
      '',
    ].join('\r\n')
  }

  if (hasHtml) {
    headers.push('Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable')
    return `${headers.join('\r\n')}\r\n\r\n${encodeQuotedPrintable(mail.html!)}\r\n`
  }

  headers.push('Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable')
  return `${headers.join('\r\n')}\r\n\r\n${encodeQuotedPrintable(mail.text ?? '')}\r\n`
}

interface PendingRead {
  resolve: (res: SmtpResponse) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface PendingDrain {
  resolve: () => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

class SmtpConnection {
  private socket: Socket<undefined> | undefined
  private buffer = ''
  private multiCode: number | undefined
  private multiLines: string[] = []
  private readonly responses: SmtpResponse[] = []
  private unexpectedLines = 0
  private replyBytes = 0
  private generation = 0
  private pendingRead: PendingRead | undefined
  private pendingDrain: PendingDrain | undefined
  private pendingHandshake: { resolve: () => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> } | undefined
  private fatalError: Error | undefined
  private closed = false
  private decoder = new TextDecoder()

  constructor(private readonly timeoutMs: number) {}

  private resetParser(): void {
    this.buffer = ''
    this.multiCode = undefined
    this.multiLines = []
    this.responses.length = 0
    this.unexpectedLines = 0
    this.replyBytes = 0
    this.decoder = new TextDecoder()
  }

  private makeHandler(gen: number): SocketHandler<undefined> {
    return {
      data: (_socket, chunk) => {
        if (gen !== this.generation)
          return
        this.onChunk(this.decoder.decode(chunk, { stream: true }))
      },
      drain: () => {
        if (gen !== this.generation)
          return
        const d = this.pendingDrain
        if (d !== undefined) {
          this.pendingDrain = undefined
          clearTimeout(d.timer)
          d.resolve()
        }
      },
      handshake: (_socket, success, authorizationError) => {
        if (gen !== this.generation)
          return
        const h = this.pendingHandshake
        if (h === undefined)
          return
        this.pendingHandshake = undefined
        clearTimeout(h.timer)
        if (success)
          h.resolve()
        else
          h.reject(authorizationError ?? new Error('@prunellejs/mail (smtp): TLS handshake failed'))
      },
      error: (_socket, error) => {
        if (gen !== this.generation)
          return
        this.fail(error instanceof Error ? error : new Error(String(error)))
      },
      connectError: (_socket, error) => {
        if (gen !== this.generation)
          return
        this.fail(error instanceof Error ? error : new Error(String(error)))
      },
      close: () => {
        if (gen !== this.generation)
          return
        this.closed = true
        this.fail(new Error('@prunellejs/mail (smtp): connection closed unexpectedly'))
      },
    }
  }

  private onChunk(text: string): void {
    this.replyBytes += text.length
    if (this.replyBytes > MAX_REPLY_BYTES || this.responses.length > MAX_QUEUED_REPLIES) {
      this.fail(new Error(`@prunellejs/mail (smtp): the server's reply passed ${MAX_REPLY_BYTES} bytes, so the connection was dropped`))
      this.close()
      return
    }
    this.buffer += text
    for (;;) {
      const nl = this.buffer.indexOf('\n')
      if (nl === -1)
        break
      const line = this.buffer.slice(0, nl).replace(/\r$/, '')
      this.buffer = this.buffer.slice(nl + 1)
      this.parseLine(line)
    }
  }

  private parseLine(line: string): void {
    const match = SMTP_LINE_RE.exec(line)
    if (match === null) {
      if (this.multiCode !== undefined)
        this.multiLines.push(line)
      else
        this.unexpectedLines++
      return
    }
    const code = Number(match[1])
    const sep = match[2]
    const msg = match[3] ?? ''
    if (sep === '-') {
      this.multiCode = code
      this.multiLines.push(msg)
      return
    }
    const lines = this.multiCode === code ? [...this.multiLines, msg] : [msg]
    this.multiCode = undefined
    this.multiLines = []
    this.deliverResponse({ code, lines })
  }

  private deliverResponse(res: SmtpResponse): void {
    this.replyBytes = 0
    const waiter = this.pendingRead
    if (waiter !== undefined) {
      this.pendingRead = undefined
      clearTimeout(waiter.timer)
      waiter.resolve(res)
      return
    }
    this.responses.push(res)
  }

  private fail(err: Error): void {
    if (this.fatalError === undefined)
      this.fatalError = err
    const r = this.pendingRead
    if (r !== undefined) {
      this.pendingRead = undefined
      clearTimeout(r.timer)
      r.reject(err)
    }
    const d = this.pendingDrain
    if (d !== undefined) {
      this.pendingDrain = undefined
      clearTimeout(d.timer)
      d.reject(err)
    }
    const h = this.pendingHandshake
    if (h !== undefined) {
      this.pendingHandshake = undefined
      clearTimeout(h.timer)
      h.reject(err)
    }
  }

  async connect(host: string, port: number, tls: TLSOptions | false): Promise<void> {
    let timedOut = false
    const gen = this.generation
    const connectPromise = Bun.connect<undefined>({
      hostname: host,
      port,
      tls: tls === false ? false : tls,
      socket: this.makeHandler(gen),
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new Error(`@prunellejs/mail (smtp): connect timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
    })
    try {
      const sock = await Promise.race([connectPromise, timeoutPromise])
      if (this.closed) {
        sock.end()
        throw this.fatalError ?? new Error('@prunellejs/mail (smtp): connection closed')
      }
      this.socket = sock
    }
    catch (err) {
      if (timedOut) {
        this.generation++
        // Close a late-resolving socket and swallow late rejections so none become unhandled.
        void connectPromise.then(
          (sock) => {
            sock.end()
          },
          () => undefined,
        )
      }
      throw err
    }
    finally {
      if (timer !== undefined)
        clearTimeout(timer)
    }
  }

  async upgradeTls(tls: TLSOptions): Promise<void> {
    if (this.socket === undefined)
      throw new Error('@prunellejs/mail (smtp): socket is not connected')
    const trailingBytes = this.decoder.decode()
    const hasBufferedPlaintext = trailingBytes.length > 0
      || this.buffer.length > 0
      || this.responses.length > 0
      || this.multiCode !== undefined
      || this.multiLines.length > 0
      || this.unexpectedLines > 0
    this.resetParser()
    if (hasBufferedPlaintext)
      throw new Error('@prunellejs/mail (smtp): unexpected plaintext data received after STARTTLS (RFC 3207)')

    const nextGen = ++this.generation
    const handshakePromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingHandshake = undefined
        reject(new Error(`@prunellejs/mail (smtp): TLS handshake timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      this.pendingHandshake = { resolve, reject, timer }
    })
    const [, tlsSocket] = this.socket.upgradeTLS({ tls, socket: this.makeHandler(nextGen) })
    this.socket = tlsSocket
    await handshakePromise
  }

  readResponse(): Promise<SmtpResponse> {
    if (this.responses.length > 0)
      return Promise.resolve(this.responses.shift()!)
    if (this.fatalError !== undefined)
      return Promise.reject(this.fatalError)
    return new Promise<SmtpResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRead = undefined
        reject(new Error(`@prunellejs/mail (smtp): response timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      this.pendingRead = { resolve, reject, timer }
    })
  }

  async writeAll(data: string): Promise<void> {
    const socket = this.socket
    if (socket === undefined || this.closed)
      throw this.fatalError ?? new Error('@prunellejs/mail (smtp): socket is closed')
    this.unexpectedLines = 0
    let bytes = Buffer.from(data, 'utf8')
    while (bytes.length > 0) {
      const written = socket.write(bytes)
      if (written < 0)
        throw this.fatalError ?? new Error('@prunellejs/mail (smtp): socket write failed')
      if (written >= bytes.length)
        return
      bytes = bytes.subarray(written)
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingDrain = undefined
          reject(new Error(`@prunellejs/mail (smtp): write timed out after ${this.timeoutMs}ms`))
        }, this.timeoutMs)
        this.pendingDrain = { resolve, reject, timer }
      })
    }
  }

  async command(line: string, expectedCodes: readonly number[]): Promise<SmtpResponse> {
    await this.writeAll(`${line}\r\n`)
    const res = await this.readResponse()
    if (!expectedCodes.includes(res.code))
      throw new Error(`@prunellejs/mail (smtp): unexpected response ${res.code} ${res.lines.join(' ')}`)
    return res
  }

  /** Ends the send: whatever waits on this connection fails with `err`. */
  abort(err: Error): void {
    this.fail(err)
    this.close()
  }

  close(): void {
    this.closed = true
    this.generation++
    if (this.pendingRead !== undefined) {
      clearTimeout(this.pendingRead.timer)
      this.pendingRead = undefined
    }
    if (this.pendingDrain !== undefined) {
      clearTimeout(this.pendingDrain.timer)
      this.pendingDrain = undefined
    }
    if (this.pendingHandshake !== undefined) {
      clearTimeout(this.pendingHandshake.timer)
      this.pendingHandshake = undefined
    }
    if (this.socket !== undefined) {
      this.socket.end()
      this.socket = undefined
    }
  }
}

function parseCapabilities(lines: readonly string[]): { starttls: boolean, authMethods: Set<string> } {
  let starttls = false
  const authMethods = new Set<string>()
  for (let i = 1; i < lines.length; i++) {
    const upper = lines[i]!.trim().toUpperCase()
    if (upper === 'STARTTLS')
      starttls = true
    if (upper.startsWith('AUTH ') || upper.startsWith('AUTH=')) {
      const tokens = upper.slice(5).split(/\s+/)
      for (const token of tokens) {
        if (token.length > 0)
          authMethods.add(token)
      }
    }
  }
  return { starttls, authMethods }
}

async function negotiateEhlo(conn: SmtpConnection, ehloHost: string): Promise<{ starttls: boolean, authMethods: Set<string> }> {
  await conn.writeAll(`EHLO ${ehloHost}\r\n`)
  const res = await conn.readResponse()
  if (res.code === 250)
    return parseCapabilities(res.lines)
  if (res.code === 500 || res.code === 502) {
    await conn.command(`HELO ${ehloHost}`, [250])
    return { starttls: false, authMethods: new Set() }
  }
  throw new Error(`@prunellejs/mail (smtp): EHLO failed with ${res.code} ${res.lines.join(' ')}`)
}

async function authenticateSmtp(
  conn: SmtpConnection,
  authMethods: ReadonlySet<string>,
  user: string,
  pass: string,
): Promise<void> {
  if (authMethods.has('LOGIN') && !authMethods.has('PLAIN')) {
    await conn.command('AUTH LOGIN', [334])
    await conn.command(Buffer.from(user, 'utf8').toString('base64'), [334])
    await conn.command(Buffer.from(pass, 'utf8').toString('base64'), [235])
    return
  }
  const token = Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64')
  await conn.command(`AUTH PLAIN ${token}`, [235])
}

/** At most `max` holders at once; the next waits for `release()`, which hands its place on. */
function createConnectionLimit(max: number): { acquire: () => Promise<void>, release: () => void } {
  let active = 0
  const waiting: Array<() => void> = []
  return {
    async acquire() {
      if (active < max) {
        active++
        return
      }
      await new Promise<void>(resolve => waiting.push(resolve))
    },
    release() {
      const next = waiting.shift()
      if (next !== undefined)
        next()
      else
        active--
    },
  }
}

/** Zero-dependency SMTP/SMTPS/STARTTLS transport backed directly by `Bun.connect`. */
export function smtp(options: SmtpOptions): MailTransport {
  const host = options.host.trim()
  if (host.length === 0)
    throw new RangeError('@prunellejs/mail (smtp): `host` must be a non-empty hostname')
  const secure = options.secure ?? options.port === 465
  const port = options.port ?? (secure ? 465 : 587)
  const ehloHost = validateEhloHost(options.ehloHost ?? 'localhost')
  if (!secure && options.requireTls === true && options.disableStartTls === true)
    throw new RangeError('@prunellejs/mail (smtp): cannot set both `requireTls` and `disableStartTls`')
  const requireTls = options.requireTls ?? !(options.allowInsecureAuth === true || isLoopbackHost(host))
  const timeoutMs = options.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS
  const deadlineMs = options.deadlineMs ?? DEFAULT_SMTP_DEADLINE_MS
  const connections = createConnectionLimit(Math.max(1, options.maxConnections ?? DEFAULT_SMTP_CONNECTIONS))
  const tlsConfig: TLSOptions = {
    serverName: host,
    rejectUnauthorized: options.rejectUnauthorized ?? true,
  }

  return {
    async send(mail: SentMail): Promise<void> {
      const envelopeFrom = extractEmailAddress(mail.from)
      const envelopeTo = mail.to.map(extractEmailAddress)
      const message = buildMimeMessage(mail, ehloHost)
      await connections.acquire()
      const conn = new SmtpConnection(timeoutMs)
      const deadline = setTimeout(() => conn.abort(new Error(`@prunellejs/mail (smtp): the send passed its ${deadlineMs}ms deadline`)), deadlineMs)

      try {
        await conn.connect(host, port, secure ? tlsConfig : false)
        const greeting = await conn.readResponse()
        if (greeting.code !== 220)
          throw new Error(`@prunellejs/mail (smtp): unexpected greeting ${greeting.code} ${greeting.lines.join(' ')}`)

        let caps = await negotiateEhlo(conn, ehloHost)

        let encrypted = secure
        if (!secure && !options.disableStartTls) {
          if (caps.starttls) {
            await conn.command('STARTTLS', [220])
            await conn.upgradeTls(tlsConfig)
            encrypted = true
            caps = await negotiateEhlo(conn, ehloHost)
          }
          else if (requireTls) {
            throw new Error('@prunellejs/mail (smtp): server does not advertise STARTTLS, so the mail would leave unencrypted: enable STARTTLS on the server, or set `requireTls: false` (MAIL_URL `?tls=opportunistic`) to send it in plaintext')
          }
        }

        if (options.user !== undefined || options.pass !== undefined) {
          const allowPlaintextAuth = isLoopbackHost(host) || options.allowInsecureAuth === true || options.requireTls === false
          if (!encrypted && !allowPlaintextAuth)
            throw new Error('@prunellejs/mail (smtp): refusing to send AUTH credentials over an unencrypted connection; server did not upgrade via STARTTLS (set `allowInsecureAuth: true` or `requireTls: false` to override)')
          await authenticateSmtp(conn, caps.authMethods, options.user ?? '', options.pass ?? '')
        }

        await conn.command(`MAIL FROM:<${envelopeFrom}>`, [250])
        for (const recipient of envelopeTo)
          await conn.command(`RCPT TO:<${recipient}>`, [250, 251])

        await conn.command('DATA', [354])
        await conn.writeAll(dotStuffSmtpData(message))
        const dataRes = await conn.readResponse()
        if (dataRes.code !== 250)
          throw new Error(`@prunellejs/mail (smtp): DATA rejected with ${dataRes.code} ${dataRes.lines.join(' ')}`)

        // The server has accepted the mail: a QUIT that stalls, fails or gets no 221 must not make the caller retry and send it twice.
        await conn.writeAll('QUIT\r\n').then(() => conn.readResponse()).catch(() => undefined)
      }
      finally {
        clearTimeout(deadline)
        conn.close()
        connections.release()
      }
    },
  }
}
