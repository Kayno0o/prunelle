// Low-level SMTP socket framing, RFC 5321 multi-line reply parser, STARTTLS upgrade, and timeouts.

import type { Socket, SocketHandler, TLSOptions } from 'bun'
import { MailDeliveryError } from './types'

export interface SmtpResponse {
  code: number
  lines: string[]
}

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

export function smtpReplyError(message: string, code: number): Error {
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

export class SmtpConnection {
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
  private onCloseCallback: (() => void) | undefined

  constructor(private readonly timeoutMs: number) {}

  isClosed(): boolean {
    return this.closed || this.socket === undefined
  }

  /** True when the socket is open with no fatal error and no unsolicited buffered data/replies (e.g. server-sent 421). */
  isHealthy(): boolean {
    return !this.closed
      && this.socket !== undefined
      && this.fatalError === undefined
      && this.responses.length === 0
      && this.rawBuffer.length === 0
      && this.multiCode === undefined
  }

  setOnClose(cb: (() => void) | undefined): void {
    this.onCloseCallback = cb
  }

  private notifyClosed(): void {
    const cb = this.onCloseCallback
    this.onCloseCallback = undefined
    cb?.()
  }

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
        this.notifyClosed()
      },
      connectError: (_socket, error) => {
        if (gen !== this.generation)
          return
        this.fail(error instanceof Error ? error : new Error(String(error)))
        this.notifyClosed()
      },
      close: () => {
        if (gen !== this.generation)
          return
        this.closed = true
        this.fail(new Error('@prunellejs/mail (smtp): connection closed unexpectedly'))
        this.notifyClosed()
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
        // Close a late-resolving socket and absorb late rejections so none become unhandled.
        void connectPromise.then(
          (sock) => {
            sock.end()
          },
          () => {
            this.closed = true
          },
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
    this.onCloseCallback = undefined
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
