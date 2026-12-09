// Zero-dependency SMTP / SMTPS / STARTTLS transport built directly on `Bun.connect` sockets.
// Implements RFC 5321 multi-line response parsing, EHLO, STARTTLS, AUTH PLAIN / LOGIN, MAIL FROM, RCPT TO, DATA dot-stuffing, MIME multipart/alternative, and QUIT.

import type { Socket, SocketHandler, TLSOptions } from 'bun'
import type { MailTransport, SentMail } from './types'
import { isLoopbackHost } from 'prunelle/internal/server'
import { buildMimeMessage, dotStuffSmtpData, mailDomain, validateEhloHost } from './mime'
import { extractEmailAddress, MailDeliveryError, MailDeliveryUnknownError } from './types'

export { buildMimeMessage, dotStuffSmtpData } from './mime'

export interface SmtpOptions {
  host: string
  port?: number | undefined
  /** Implicit TLS (`smtps://`, typically port 465). Defaults to `true` when `port === 465`, else `false`. */
  secure?: boolean | undefined
  /** Require the STARTTLS upgrade on a plaintext connection, failing when the server does not offer it. Defaults to `true`, except on a loopback host or with `allowInsecureAuth`; `false` sends in plaintext when STARTTLS is missing. */
  requireTls?: boolean | undefined
  /** Disable automatic STARTTLS even when the server advertises it. */
  disableStartTls?: boolean | undefined
  /** Allow sending SMTP AUTH credentials over an unencrypted non-loopback connection (default `false`); `requireTls: false` alone does not. */
  allowInsecureAuth?: boolean | undefined
  /** Verify the server TLS certificate (default `true`). */
  rejectUnauthorized?: boolean | undefined
  user?: string | undefined
  pass?: string | undefined
  /** Hostname announced in `EHLO` and used in `Message-ID` (default: the domain of the mail's From address, else `'localhost'`). */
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
const SMTP_LINE_RE = /^(\d{3})(?:([ -])(.*))?$/

// OpenSSL certificate verification codes (and Node's hostname one): a protocol or network failure carries a `code` too, and must still fail.
const CERTIFICATE_ERROR_CODE_RE = /^(?:UNABLE_TO_(?:GET_ISSUER_CERT|GET_ISSUER_CERT_LOCALLY|VERIFY_LEAF_SIGNATURE|GET_CRL|DECODE_ISSUER_PUBLIC_KEY|DECRYPT_CERT_SIGNATURE)|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_[A-Z_]+|HOSTNAME_MISMATCH|ERR_TLS_CERT_ALTNAME_INVALID|INVALID_(?:CA|PURPOSE)|PATH_LENGTH_EXCEEDED|CRL_[A-Z_]+|KEYUSAGE_NO_[A-Z_]+|ERROR_IN_CERT_[A-Z_]+)$/

/** True for a failed certificate check, the only TLS error `rejectUnauthorized: false` accepts. */
export function isCertificateError(error: Error | null | undefined): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && CERTIFICATE_ERROR_CODE_RE.test(code)
}

function smtpReplyError(message: string, code: number): Error {
  if (code >= 500 && code <= 599)
    return new MailDeliveryError(message, { retryable: false, statusCode: code })
  return new Error(message)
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

interface QueuedResponse {
  res: SmtpResponse
  bytes: number
}

const EMPTY_BYTES = new Uint8Array(0)

class SmtpConnection {
  private socket: Socket<undefined> | undefined
  private rawBuffer: Uint8Array = EMPTY_BYTES
  private multiCode: number | undefined
  private multiLines: string[] = []
  private readonly responses: QueuedResponse[] = []
  private unexpectedLines = 0
  private replyBytes = 0
  private currentReplyBytes = 0
  private generation = 0
  private pendingConnect: { reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> } | undefined
  private pendingRead: PendingRead | undefined
  private pendingDrain: PendingDrain | undefined
  private pendingHandshake: { resolve: () => void, reject: (err: Error) => void, timer: ReturnType<typeof setTimeout> } | undefined
  private fatalError: Error | undefined
  private rejectUnauthorized = true
  private closed = false
  private decoder = new TextDecoder()

  constructor(private readonly timeoutMs: number) {}

  private resetParser(): void {
    this.rawBuffer = EMPTY_BYTES
    this.multiCode = undefined
    this.multiLines = []
    this.responses.length = 0
    this.unexpectedLines = 0
    this.replyBytes = 0
    this.currentReplyBytes = 0
    this.decoder = new TextDecoder()
  }

  private makeHandler(gen: number): SocketHandler<undefined> {
    return {
      data: (_socket, chunk) => {
        if (gen !== this.generation)
          return
        this.onChunk(chunk)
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
        const certAuthErrorOnly = !this.rejectUnauthorized && isCertificateError(authorizationError)
        if (!success && !certAuthErrorOnly) {
          this.fail(authorizationError ?? new Error('@prunellejs/mail (smtp): TLS handshake failed'))
          return
        }
        const h = this.pendingHandshake
        if (h !== undefined) {
          this.pendingHandshake = undefined
          clearTimeout(h.timer)
          h.resolve()
        }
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

  private dropLimit(message: string): void {
    this.responses.length = 0
    this.replyBytes = 0
    this.currentReplyBytes = 0
    this.fail(new Error(message))
    this.close()
  }

  private onChunk(chunk: Uint8Array): void {
    this.replyBytes += chunk.byteLength
    if (this.replyBytes > MAX_REPLY_BYTES) {
      this.dropLimit(`@prunellejs/mail (smtp): the server's reply passed ${MAX_REPLY_BYTES} bytes, so the connection was dropped`)
      return
    }
    const data = this.rawBuffer.length === 0 ? chunk : Buffer.concat([this.rawBuffer, chunk])
    let offset = 0
    while (!this.closed) {
      const nl = data.indexOf(0x0a, offset)
      if (nl === -1)
        break
      const lineBytes = nl + 1 - offset
      const end = nl > offset && data[nl - 1] === 0x0d ? nl - 1 : nl
      const line = this.decoder.decode(data.subarray(offset, end))
      offset = nl + 1
      this.parseLine(line, lineBytes)
    }
    this.rawBuffer = this.closed || offset >= data.length ? EMPTY_BYTES : Uint8Array.from(data.subarray(offset))
  }

  private parseLine(line: string, lineBytes: number): void {
    const match = SMTP_LINE_RE.exec(line)
    if (match === null) {
      if (this.multiCode !== undefined) {
        this.currentReplyBytes += lineBytes
        this.multiLines.push(line)
      }
      else {
        this.unexpectedLines++
        // Not part of a reply, so it counts only while it is on the wire, not against the replies after it.
        this.replyBytes = Math.max(0, this.replyBytes - lineBytes)
      }
      return
    }
    const code = Number(match[1])
    const sep = match[2]
    const msg = match[3] ?? ''
    this.currentReplyBytes += lineBytes
    if (sep === '-') {
      this.multiCode = code
      this.multiLines.push(msg)
      return
    }
    const lines = this.multiCode === code ? [...this.multiLines, msg] : [msg]
    const bytes = this.currentReplyBytes
    this.multiCode = undefined
    this.multiLines = []
    this.currentReplyBytes = 0
    this.deliverResponse({ code, lines }, bytes)
  }

  private deliverResponse(res: SmtpResponse, bytes: number): void {
    const waiter = this.pendingRead
    if (waiter !== undefined) {
      this.replyBytes = Math.max(0, this.replyBytes - bytes)
      this.pendingRead = undefined
      clearTimeout(waiter.timer)
      waiter.resolve(res)
      return
    }
    if (this.responses.length >= MAX_QUEUED_REPLIES) {
      this.dropLimit(`@prunellejs/mail (smtp): the server queued more than ${MAX_QUEUED_REPLIES} replies, so the connection was dropped`)
      return
    }
    this.responses.push({ res, bytes })
  }

  private fail(err: Error): void {
    if (this.fatalError === undefined)
      this.fatalError = err
    for (const waiter of [this.pendingConnect, this.pendingRead, this.pendingDrain, this.pendingHandshake]) {
      if (waiter !== undefined) {
        clearTimeout(waiter.timer)
        waiter.reject(err)
      }
    }
    this.pendingConnect = undefined
    this.pendingRead = undefined
    this.pendingDrain = undefined
    this.pendingHandshake = undefined
  }

  async connect(host: string, port: number, tls: TLSOptions | false): Promise<void> {
    if (this.closed || this.fatalError !== undefined)
      throw this.fatalError ?? new Error('@prunellejs/mail (smtp): connection closed')
    let aborted = false
    const gen = this.generation
    this.rejectUnauthorized = tls === false ? true : tls.rejectUnauthorized !== false
    const handshakePromise = tls === false
      ? undefined
      : new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            aborted = true
            this.pendingHandshake = undefined
            reject(new Error(`@prunellejs/mail (smtp): TLS handshake timed out after ${this.timeoutMs}ms`))
          }, this.timeoutMs)
          this.pendingHandshake = { resolve, reject, timer }
        })
    const connectPromise = Bun.connect<undefined>({
      hostname: host,
      port,
      tls: tls === false ? false : tls,
      socket: this.makeHandler(gen),
    })
    const readyPromise = handshakePromise === undefined
      ? connectPromise
      : Promise.all([connectPromise, handshakePromise]).then(([sock]) => sock)
    const waiterPromise = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        aborted = true
        this.pendingConnect = undefined
        reject(new Error(`@prunellejs/mail (smtp): connect timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      this.pendingConnect = {
        reject: (err) => {
          aborted = true
          reject(err)
        },
        timer,
      }
    })
    try {
      const sock = await Promise.race([readyPromise, waiterPromise])
      if (this.closed) {
        sock.end()
        throw this.fatalError ?? new Error('@prunellejs/mail (smtp): connection closed')
      }
      this.socket = sock
    }
    catch (err) {
      if (aborted) {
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
      if (this.pendingConnect !== undefined) {
        clearTimeout(this.pendingConnect.timer)
        this.pendingConnect = undefined
      }
      if (this.pendingHandshake !== undefined) {
        clearTimeout(this.pendingHandshake.timer)
        this.pendingHandshake = undefined
      }
    }
  }

  async upgradeTls(tls: TLSOptions): Promise<void> {
    if (this.socket === undefined)
      throw new Error('@prunellejs/mail (smtp): socket is not connected')
    const hasBufferedPlaintext = this.rawBuffer.length > 0
      || this.responses.length > 0
      || this.multiCode !== undefined
      || this.multiLines.length > 0
      || this.unexpectedLines > 0
    this.resetParser()
    if (hasBufferedPlaintext)
      throw new Error('@prunellejs/mail (smtp): unexpected plaintext data received after STARTTLS (RFC 3207)')

    const nextGen = ++this.generation
    this.rejectUnauthorized = tls.rejectUnauthorized !== false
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
    if (this.responses.length > 0) {
      const next = this.responses.shift()!
      this.replyBytes = Math.max(0, this.replyBytes - next.bytes)
      return Promise.resolve(next.res)
    }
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
      throw smtpReplyError(`@prunellejs/mail (smtp): unexpected response ${res.code} ${res.lines.join(' ')}`, res.code)
    return res
  }

  /** Ends the send: whatever waits on this connection fails with `err`. */
  abort(err: Error): void {
    this.responses.length = 0
    this.fail(err)
    this.close()
  }

  close(): void {
    this.closed = true
    this.generation++
    for (const waiter of [this.pendingConnect, this.pendingRead, this.pendingDrain, this.pendingHandshake]) {
      if (waiter !== undefined)
        clearTimeout(waiter.timer)
    }
    this.pendingConnect = undefined
    this.pendingRead = undefined
    this.pendingDrain = undefined
    this.pendingHandshake = undefined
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
  throw smtpReplyError(`@prunellejs/mail (smtp): EHLO failed with ${res.code} ${res.lines.join(' ')}`, res.code)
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
  const configuredEhloHost = options.ehloHost === undefined ? undefined : validateEhloHost(options.ehloHost)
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
      const envelopeTo = [...new Set([
        ...mail.to,
        ...(mail.cc ?? []),
        ...(mail.bcc ?? []),
      ].map(extractEmailAddress))]
      const ehloHost = configuredEhloHost ?? mailDomain(mail.from) ?? 'localhost'
      const message = buildMimeMessage(mail, ehloHost)
      await connections.acquire()
      const conn = new SmtpConnection(timeoutMs)
      const deadline = setTimeout(() => conn.abort(new Error(`@prunellejs/mail (smtp): the send passed its ${deadlineMs}ms deadline`)), deadlineMs)

      try {
        await conn.connect(host, port, secure ? tlsConfig : false)
        const greeting = await conn.readResponse()
        if (greeting.code !== 220)
          throw smtpReplyError(`@prunellejs/mail (smtp): unexpected greeting ${greeting.code} ${greeting.lines.join(' ')}`, greeting.code)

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
          if (!encrypted && !isLoopbackHost(host) && options.allowInsecureAuth !== true)
            throw new Error('@prunellejs/mail (smtp): refusing to send AUTH credentials over an unencrypted connection, as the server did not upgrade via STARTTLS: enable STARTTLS on the server, or set `allowInsecureAuth: true` (MAIL_URL `?allowInsecureAuth=true`) to send the password in clear')
          await authenticateSmtp(conn, caps.authMethods, options.user ?? '', options.pass ?? '')
        }

        await conn.command(`MAIL FROM:<${envelopeFrom}>`, [250])
        for (const recipient of envelopeTo)
          await conn.command(`RCPT TO:<${recipient}>`, [250, 251])

        await conn.command('DATA', [354])
        await conn.writeAll(dotStuffSmtpData(message))
        let dataRes: SmtpResponse
        try {
          dataRes = await conn.readResponse()
        }
        catch (err) {
          // Once `\r\n.\r\n` has been written, a disconnect or timeout waiting for 250 means the server may already have queued the mail.
          throw new MailDeliveryUnknownError('smtp', mail.id, err instanceof Error ? err.message : String(err))
        }
        if (dataRes.code !== 250)
          throw smtpReplyError(`@prunellejs/mail (smtp): DATA rejected with ${dataRes.code} ${dataRes.lines.join(' ')}`, dataRes.code)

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
