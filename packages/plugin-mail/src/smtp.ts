// Zero-dependency SMTP / SMTPS / STARTTLS transport built directly on `Bun.connect` sockets.
// Implements RFC 5321 multi-line response parsing, EHLO, STARTTLS, AUTH PLAIN / LOGIN, RSET connection reuse, MAIL FROM, RCPT TO, DATA dot-stuffing, MIME multipart/alternative, and QUIT.

import type { TLSOptions } from 'bun'
import type { SmtpResponse } from './smtp-connection'
import type { MailTransport, SentMail } from './types'
import { isLoopbackHost } from 'prunelle/server'
import { buildMimeMessage, dotStuffSmtpData, mailDomain, validateEhloHost } from './mime'
import { SmtpConnection, smtpReplyError } from './smtp-connection'
import { extractEmailAddress, MailDeliveryUnknownError } from './types'

export { buildMimeMessage, dotStuffSmtpData } from './mime'
export { isCertificateError } from './smtp-connection'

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
  /** Longest one `send()` may take in all, connection to `DATA` acceptance, in milliseconds (default `60_000`). */
  deadlineMs?: number | undefined
  /** Connections open at once; further sends wait for one to become free (default `4`). */
  maxConnections?: number | undefined
  /** How long an idle SMTP connection stays open for reuse via `RSET` before sending `QUIT` and closing (default `30_000`; `0` closes after every mail). */
  idleTimeoutMs?: number | undefined
}

const DEFAULT_SMTP_TIMEOUT_MS = 15_000
const DEFAULT_SMTP_DEADLINE_MS = 60_000
const DEFAULT_SMTP_CONNECTIONS = 4
const DEFAULT_SMTP_IDLE_TIMEOUT_MS = 30_000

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
function createConnectionLimit(max: number): { acquire: () => Promise<void>, release: () => void, active: () => number } {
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
    active: () => active,
  }
}

async function quitAndClose(conn: SmtpConnection): Promise<void> {
  if (conn.isClosed()) {
    conn.close()
    return
  }
  try {
    await conn.writeAll('QUIT\r\n')
    await conn.readResponse()
  }
  catch {
    // The mail was already accepted or the connection was idle: close without failing the caller.
    conn.close()
    return
  }
  conn.close()
}

interface IdleConnectionEntry {
  conn: SmtpConnection
  ehloHost: string
  timer: ReturnType<typeof setTimeout>
}

interface SendDeadlineState {
  conn: SmtpConnection | undefined
  aborted: Error | undefined
}

interface ResolvedSmtpConfig {
  host: string
  port: number
  secure: boolean
  requireTls: boolean
  disableStartTls: boolean
  allowInsecureAuth: boolean
  user: string | undefined
  pass: string | undefined
  timeoutMs: number
  tlsConfig: TLSOptions
}

async function openAuthenticatedConnection(
  cfg: ResolvedSmtpConfig,
  ehloHost: string,
  deadlineState: SendDeadlineState,
): Promise<SmtpConnection> {
  if (deadlineState.aborted !== undefined)
    throw deadlineState.aborted
  const conn = new SmtpConnection(cfg.timeoutMs)
  deadlineState.conn = conn
  try {
    await conn.connect(cfg.host, cfg.port, cfg.secure ? cfg.tlsConfig : false)
    const greeting = await conn.readResponse()
    if (greeting.code !== 220)
      throw smtpReplyError(`@prunellejs/mail (smtp): unexpected greeting ${greeting.code} ${greeting.lines.join(' ')}`, greeting.code)

    let caps = await negotiateEhlo(conn, ehloHost)

    let encrypted = cfg.secure
    if (!cfg.secure && !cfg.disableStartTls) {
      if (caps.starttls) {
        await conn.command('STARTTLS', [220])
        await conn.upgradeTls(cfg.tlsConfig)
        encrypted = true
        caps = await negotiateEhlo(conn, ehloHost)
      }
      else if (cfg.requireTls) {
        throw new Error('@prunellejs/mail (smtp): server does not advertise STARTTLS, so the mail would leave unencrypted: enable STARTTLS on the server, or set `requireTls: false` (MAIL_URL `?tls=opportunistic`) to send it in plaintext')
      }
    }

    if (cfg.user !== undefined || cfg.pass !== undefined) {
      if (!encrypted && !isLoopbackHost(cfg.host) && !cfg.allowInsecureAuth)
        throw new Error('@prunellejs/mail (smtp): refusing to send AUTH credentials over an unencrypted connection, as the server did not upgrade via STARTTLS: enable STARTTLS on the server, or set `allowInsecureAuth: true` (MAIL_URL `?allowInsecureAuth=true`) to send the password in clear')
      await authenticateSmtp(conn, caps.authMethods, cfg.user ?? '', cfg.pass ?? '')
    }
    return conn
  }
  catch (err) {
    conn.close()
    throw err
  }
}

async function transmitMail(
  conn: SmtpConnection,
  mailId: string,
  envelopeFrom: string,
  envelopeTo: readonly string[],
  message: string,
): Promise<void> {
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
    throw new MailDeliveryUnknownError('smtp', mailId, err instanceof Error ? err.message : String(err))
  }
  if (dataRes.code !== 250)
    throw smtpReplyError(`@prunellejs/mail (smtp): DATA rejected with ${dataRes.code} ${dataRes.lines.join(' ')}`, dataRes.code)
}

/** Zero-dependency SMTP/SMTPS/STARTTLS transport backed directly by `Bun.connect`, with idle connection reuse via `RSET`. */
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
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SMTP_IDLE_TIMEOUT_MS
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0)
    throw new RangeError('@prunellejs/mail (smtp): `idleTimeoutMs` must be 0 or a positive number')
  const maxConnections = Math.max(1, options.maxConnections ?? DEFAULT_SMTP_CONNECTIONS)
  const connections = createConnectionLimit(maxConnections)
  const cfg: ResolvedSmtpConfig = {
    host,
    port,
    secure,
    requireTls,
    disableStartTls: options.disableStartTls === true,
    allowInsecureAuth: options.allowInsecureAuth === true,
    user: options.user,
    pass: options.pass,
    timeoutMs,
    tlsConfig: {
      serverName: host,
      rejectUnauthorized: options.rejectUnauthorized ?? true,
    },
  }

  const idlePool: IdleConnectionEntry[] = []
  let closeGeneration = 0

  function removeIdleEntry(entry: IdleConnectionEntry): boolean {
    const idx = idlePool.indexOf(entry)
    if (idx === -1)
      return false
    idlePool.splice(idx, 1)
    clearTimeout(entry.timer)
    entry.conn.setOnClose(undefined)
    return true
  }

  function parkConnection(conn: SmtpConnection, ehloHost: string): void {
    const entry: IdleConnectionEntry = {
      conn,
      ehloHost,
      timer: setTimeout(() => {
        if (removeIdleEntry(entry))
          void quitAndClose(entry.conn)
      }, idleTimeoutMs),
    }
    entry.timer.unref?.()
    conn.setOnClose(() => {
      if (removeIdleEntry(entry))
        entry.conn.close()
    })
    idlePool.push(entry)
  }

  function popMatchingIdle(ehloHost: string): SmtpConnection | undefined {
    for (let i = idlePool.length - 1; i >= 0; i--) {
      const entry = idlePool[i]!
      if (!entry.conn.isHealthy()) {
        removeIdleEntry(entry)
        entry.conn.close()
        continue
      }
      if (entry.ehloHost === ehloHost) {
        removeIdleEntry(entry)
        return entry.conn
      }
    }
    return undefined
  }

  async function checkoutConnection(ehloHost: string, deadlineState: SendDeadlineState): Promise<SmtpConnection> {
    const pooled = popMatchingIdle(ehloHost)
    if (pooled !== undefined) {
      deadlineState.conn = pooled
      try {
        await pooled.command('RSET', [250])
        return pooled
      }
      catch {
        // Stale or server-closed idle socket before MAIL FROM: close it and reconnect once.
        pooled.close()
        deadlineState.conn = undefined
        if (deadlineState.aborted !== undefined)
          throw deadlineState.aborted
      }
    }
    // Keep total open sockets (in-flight + idle) within `maxConnections` before opening a fresh socket.
    while (connections.active() + idlePool.length > maxConnections) {
      const oldest = idlePool[0]
      if (oldest === undefined)
        break
      removeIdleEntry(oldest)
      await quitAndClose(oldest.conn)
    }
    return openAuthenticatedConnection(cfg, ehloHost, deadlineState)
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
      const gen = closeGeneration
      const deadlineState: SendDeadlineState = { conn: undefined, aborted: undefined }
      const deadline = setTimeout(() => {
        const err = new Error(`@prunellejs/mail (smtp): the send passed its ${deadlineMs}ms deadline`)
        deadlineState.aborted = err
        deadlineState.conn?.abort(err)
      }, deadlineMs)

      let conn: SmtpConnection | undefined
      let keepAlive = false
      try {
        conn = await checkoutConnection(ehloHost, deadlineState)
        await transmitMail(conn, mail.id, envelopeFrom, envelopeTo, message)
        clearTimeout(deadline)
        if (idleTimeoutMs > 0 && gen === closeGeneration && conn.isHealthy()) {
          parkConnection(conn, ehloHost)
          keepAlive = true
        }
        else {
          await quitAndClose(conn)
        }
      }
      finally {
        clearTimeout(deadline)
        if (!keepAlive && conn !== undefined)
          conn.close()
        connections.release()
      }
    },

    async close(): Promise<void> {
      closeGeneration++
      const drained = idlePool.splice(0, idlePool.length)
      for (const entry of drained) {
        clearTimeout(entry.timer)
        entry.conn.setOnClose(undefined)
      }
      await Promise.all(drained.map(entry => quitAndClose(entry.conn)))
    },
  }
}
