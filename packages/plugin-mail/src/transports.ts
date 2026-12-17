// Built-in HTTP transports (Resend, Postmark) and `MAIL_URL` transport parser (`smtp://`, `smtps://`, `resend://`, `postmark://`).

import type { MailSendOptions, MailTransport, SentMail } from './types'
import { smtp } from './smtp'
import { attachmentToBase64, MailDeliveryError, MailDeliveryUnknownError, MailNotConfiguredError, validateAttachments, validateHeaders } from './types'

const DEFAULT_HTTP_TIMEOUT_MS = 10_000
const DEFAULT_RETRY_BASE_MS = 500
// A provider's error body lands in the thrown message and so in logs: enough to name the cause, not to copy a mail or a token back.
const ERROR_BODY_MAX_CHARS = 200

export interface ResendOptions {
  apiKey?: string | undefined
  endpoint?: string | undefined
  timeoutMs?: number | undefined
  retries?: number | undefined
  retryBaseMs?: number | undefined
}

export interface PostmarkOptions {
  serverToken?: string | undefined
  endpoint?: string | undefined
  timeoutMs?: number | undefined
  retries?: number | undefined
  retryBaseMs?: number | undefined
  messageStream?: string | undefined
}

/** The wait before retry `attempt` (0-based): the answer's `retry-after` when it gives one, else `baseMs` (default 0.5 s) doubling, never past 5 s. */
function retryDelayMs(res: Response | undefined, attempt: number, baseMs = DEFAULT_RETRY_BASE_MS): number {
  const seconds = res !== undefined ? Number(res.headers.get('retry-after')) : Number.NaN
  return Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : baseMs * 2 ** attempt, 5_000)
}

function isRetryableFetchError(error: unknown): boolean {
  if (error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ERR_INVALID_URL')
    return false
  return true
}

async function sendJsonWithRetry(params: {
  provider: string
  mailId: string
  endpoint: string
  headers: Record<string, string>
  body: string
  timeoutMs: number
  retries: number
  retryBaseMs: number
  /** Whether the provider drops a repeated send (an idempotency key); without it only a 429, which sent nothing, is retried. */
  idempotent: boolean
}): Promise<void> {
  const { provider, mailId, endpoint, headers, body, timeoutMs, retries, retryBaseMs, idempotent } = params
  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body,
        ...(timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      })
    }
    catch (error) {
      if (!idempotent && isRetryableFetchError(error))
        throw new MailDeliveryUnknownError(provider, mailId, error instanceof Error ? error.message : String(error))
      if (!idempotent || !isRetryableFetchError(error) || attempt >= retries)
        throw error
      await Bun.sleep(retryDelayMs(undefined, attempt, retryBaseMs))
      continue
    }
    if (res.ok)
      return
    const text = (await res.text()).slice(0, ERROR_BODY_MAX_CHARS)
    if (!idempotent && (res.status >= 500 || res.status === 408))
      throw new MailDeliveryUnknownError(provider, mailId, `HTTP ${res.status}: ${text}`)
    const isPermanentClientError = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
    const retryable = res.status === 429 || (idempotent && res.status >= 500)
    if (!retryable || attempt >= retries) {
      const message = `@prunellejs/mail (${provider}): HTTP ${res.status}: ${text}`
      throw isPermanentClientError
        ? new MailDeliveryError(message, { retryable: false, statusCode: res.status })
        : new Error(message)
    }
    await Bun.sleep(retryDelayMs(res, attempt, retryBaseMs))
  }
}

/** Zero-dependency Resend HTTP transport using native fetch(); a 429 or 5xx answer is retried `retries` times (default 2) under the mail's id as idempotency key, so a retry never sends twice. */
export function resend(options: ResendOptions = {}): MailTransport {
  const endpoint = options.endpoint ?? 'https://api.resend.com/emails'
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  const retries = options.retries ?? 2
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
  return {
    async send(mail: SentMail, sendOptions?: MailSendOptions) {
      const apiKey = options.apiKey ?? process.env.RESEND_API_KEY
      if (!apiKey)
        throw new MailNotConfiguredError('RESEND_API_KEY is not set')
      const customHeaders = validateHeaders(mail.headers)
      const attachments = validateAttachments(mail.attachments)
      const body = JSON.stringify({
        from: mail.from,
        to: mail.to,
        ...(mail.cc !== undefined && mail.cc.length > 0 ? { cc: mail.cc } : {}),
        ...(mail.bcc !== undefined && mail.bcc.length > 0 ? { bcc: mail.bcc } : {}),
        reply_to: mail.replyTo,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        ...(customHeaders !== undefined ? { headers: customHeaders } : {}),
        ...(attachments !== undefined && attachments.length > 0
          ? {
              attachments: attachments.map(a => ({
                filename: a.filename,
                content: attachmentToBase64(a.content),
                content_type: a.contentType,
              })),
            }
          : {}),
      })
      await sendJsonWithRetry({
        provider: 'resend',
        mailId: mail.id,
        endpoint,
        headers: {
          'authorization': `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'idempotency-key': mail.id,
        },
        body,
        timeoutMs,
        retries: sendOptions?.retry === false ? 0 : retries,
        retryBaseMs,
        idempotent: true,
      })
    },
  }
}

/** Zero-dependency Postmark HTTP transport using native fetch(). Postmark documents no idempotency key, so only a 429 answer, which sent nothing, is retried `retries` times (default 2): a 5xx or a timeout may have sent the mail, and is thrown instead of risking a second one. */
export function postmark(options: PostmarkOptions = {}): MailTransport {
  const endpoint = options.endpoint ?? 'https://api.postmarkapp.com/email'
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  const retries = options.retries ?? 2
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
  return {
    async send(mail: SentMail, sendOptions?: MailSendOptions) {
      const serverToken = options.serverToken ?? process.env.POSTMARK_SERVER_TOKEN
      if (!serverToken)
        throw new MailNotConfiguredError('POSTMARK_SERVER_TOKEN is not set')
      const customHeaders = validateHeaders(mail.headers)
      const attachments = validateAttachments(mail.attachments)
      const body = JSON.stringify({
        From: mail.from,
        To: mail.to.join(', '),
        ...(mail.cc !== undefined && mail.cc.length > 0 ? { Cc: mail.cc.join(', ') } : {}),
        ...(mail.bcc !== undefined && mail.bcc.length > 0 ? { Bcc: mail.bcc.join(', ') } : {}),
        ...(mail.replyTo !== undefined ? { ReplyTo: mail.replyTo } : {}),
        Subject: mail.subject,
        ...(mail.text !== undefined ? { TextBody: mail.text } : {}),
        ...(mail.html !== undefined ? { HtmlBody: mail.html } : {}),
        ...(customHeaders !== undefined ? { Headers: Object.entries(customHeaders).map(([Name, Value]) => ({ Name, Value })) } : {}),
        ...(attachments !== undefined && attachments.length > 0
          ? {
              Attachments: attachments.map(a => ({
                Name: a.filename,
                Content: attachmentToBase64(a.content),
                ContentType: a.contentType,
              })),
            }
          : {}),
        ...(options.messageStream !== undefined ? { MessageStream: options.messageStream } : {}),
      })
      await sendJsonWithRetry({
        provider: 'postmark',
        mailId: mail.id,
        endpoint,
        headers: {
          'accept': 'application/json',
          'content-type': 'application/json',
          'x-postmark-server-token': serverToken,
        },
        body,
        timeoutMs,
        retries: sendOptions?.retry === false ? 0 : retries,
        retryBaseMs,
        idempotent: false,
      })
    },
  }
}

function parseOptionalNumber(raw: string | null, label: string): number | undefined {
  if (raw === null || raw === '')
    return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0)
    throw new RangeError(`@prunellejs/mail: invalid ${label} "${raw}" in MAIL_URL`)
  return num
}

/** Extracts a case-preserving credential and optional custom endpoint from `resend://<key>` or `resend://:<key>@host/path`. */
function parseApiUrl(
  rawUrl: string,
  parsed: URL,
  scheme: string,
  defaultHost: string,
  defaultPath: string,
): { token: string, endpoint: string | undefined, timeoutMs: number | undefined, retries: number | undefined } {
  const afterScheme = rawUrl.slice(`${scheme}//`.length)
  const endIdx = afterScheme.search(/[/?#]/)
  const authority = endIdx === -1 ? afterScheme : afterScheme.slice(0, endIdx)
  const queryEndpoint = parsed.searchParams.get('endpoint') ?? undefined
  const timeoutMs = parseOptionalNumber(parsed.searchParams.get('timeoutMs'), 'timeoutMs')
  const retries = parseOptionalNumber(parsed.searchParams.get('retries'), 'retries')

  let token: string
  let endpoint = queryEndpoint

  if (authority.includes('@')) {
    token = decodeURIComponent(parsed.password || parsed.username)
    if (endpoint === undefined && parsed.hostname.length > 0 && (parsed.hostname !== defaultHost || parsed.port !== '' || (parsed.pathname !== '' && parsed.pathname !== '/'))) {
      const proto = parsed.searchParams.get('insecure') === 'true' ? 'http:' : 'https:'
      const path = parsed.pathname === '' || parsed.pathname === '/' ? defaultPath : parsed.pathname
      endpoint = `${proto}//${parsed.host}${path}`
    }
  }
  else {
    token = decodeURIComponent(authority)
  }

  if (token.length === 0)
    throw new RangeError(`@prunellejs/mail: ${scheme}// URL is missing its API key / token`)

  return { token, endpoint, timeoutMs, retries }
}

const TLS_PARAM_MODES: Readonly<Record<string, { requireTls: boolean | undefined, disableStartTls: boolean }>> = {
  true: { requireTls: true, disableStartTls: false },
  1: { requireTls: true, disableStartTls: false },
  opportunistic: { requireTls: false, disableStartTls: false },
  false: { requireTls: undefined, disableStartTls: true },
  0: { requireTls: undefined, disableStartTls: true },
}

function parseTlsParam(value: string | null): { requireTls: boolean | undefined, disableStartTls: boolean } {
  if (value === null)
    return { requireTls: undefined, disableStartTls: false }
  if (!Object.hasOwn(TLS_PARAM_MODES, value))
    throw new RangeError(`@prunellejs/mail: invalid tls value "${value}" in MAIL_URL: use true, opportunistic or false`)
  return TLS_PARAM_MODES[value]!
}

/** Builds a `MailTransport` from a `MAIL_URL` connection string (`smtp://`, `smtps://`, `resend://`, or `postmark://`). */
export function transportFromUrl(url: string): MailTransport {
  const trimmed = url.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    // Never echo the value: it holds the password or the API key.
    throw new RangeError('@prunellejs/mail: invalid MAIL_URL (not echoed, it holds credentials): expected smtp://user:pass@host:587, smtps://, resend://<key> or postmark://<token>')
  }

  const protocol = parsed.protocol.toLowerCase()

  if (protocol === 'smtp:' || protocol === 'smtps:') {
    const secure = protocol === 'smtps:'
    const host = parsed.hostname
    if (host.length === 0)
      throw new RangeError(`@prunellejs/mail: ${protocol}// URL is missing a hostname`)
    const port = parsed.port !== '' ? Number(parsed.port) : (secure ? 465 : 587)
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new RangeError(`@prunellejs/mail: invalid SMTP port "${parsed.port}" in MAIL_URL`)
    const tlsParam = parsed.searchParams.get('tls') ?? parsed.searchParams.get('starttls')
    const { requireTls, disableStartTls } = parseTlsParam(tlsParam)
    const insecureAuthParam = parsed.searchParams.get('allowInsecureAuth')
    const allowInsecureAuth = insecureAuthParam === 'true' || insecureAuthParam === '1' ? true : undefined
    const rejectUnauthorized = parsed.searchParams.get('rejectUnauthorized') !== 'false'
    const user = parsed.username !== '' ? decodeURIComponent(parsed.username) : undefined
    const pass = parsed.password !== '' ? decodeURIComponent(parsed.password) : undefined
    const ehloHost = parsed.searchParams.get('ehloHost') ?? undefined
    const timeoutMs = parseOptionalNumber(parsed.searchParams.get('timeoutMs'), 'timeoutMs')
    const idleTimeoutMs = parseOptionalNumber(parsed.searchParams.get('idleTimeoutMs'), 'idleTimeoutMs')
    return smtp({ host, port, secure, requireTls, disableStartTls, allowInsecureAuth, rejectUnauthorized, user, pass, ehloHost, timeoutMs, idleTimeoutMs })
  }

  if (protocol === 'resend:') {
    const { token, endpoint, timeoutMs, retries } = parseApiUrl(trimmed, parsed, 'resend:', 'api.resend.com', '/emails')
    return resend({ apiKey: token, endpoint, timeoutMs, retries })
  }

  if (protocol === 'postmark:') {
    const { token, endpoint, timeoutMs, retries } = parseApiUrl(trimmed, parsed, 'postmark:', 'api.postmarkapp.com', '/email')
    const messageStream = parsed.searchParams.get('stream') ?? parsed.searchParams.get('messageStream') ?? undefined
    return postmark({ serverToken: token, endpoint, timeoutMs, retries, messageStream })
  }

  throw new RangeError(`@prunellejs/mail: unsupported MAIL_URL protocol "${parsed.protocol}" (expected smtp:, smtps:, resend:, or postmark:)`)
}
