// Shared types, errors, and address/header utilities for @prunellejs/mail.

import type { JobsQueueOptions, PrunellePlugin } from 'prunelle/config'
import type { PrunelleChild } from 'prunelle/jsx-runtime'

export type MailAddress = string | { name: string, address: string }

/** JSX/TSX element, compiled Html, async component result, or lazy render function accepted by `mail.send({ body })` and `renderMail()`. */
export type MailBody =
  | PrunelleChild
  | Promise<PrunelleChild>
  | (() => PrunelleChild | Promise<PrunelleChild>)

export interface RenderedMail {
  html: string
  text: string
}

export interface MailAttachment {
  filename: string
  contentType: string
  content: Uint8Array | string
}

export interface MailMessage {
  from?: MailAddress | undefined
  to?: MailAddress | MailAddress[] | undefined
  cc?: MailAddress | MailAddress[] | undefined
  bcc?: MailAddress | MailAddress[] | undefined
  replyTo?: MailAddress | undefined
  subject: string
  /** Rendered into both `html` and a clean plain-text `text` fallback unless overridden by explicit `html`/`text`. */
  body?: MailBody | undefined
  text?: string | undefined
  html?: string | undefined
  /** Additional custom headers (e.g. `List-Unsubscribe`, `X-Entity-Ref-ID`). */
  headers?: Record<string, string> | undefined
  attachments?: readonly MailAttachment[] | undefined
}

export interface SentMail {
  id: string
  from: string
  to: string[]
  cc?: string[] | undefined
  bcc?: string[] | undefined
  replyTo?: string | undefined
  subject: string
  text?: string | undefined
  html?: string | undefined
  headers?: Record<string, string> | undefined
  attachments?: MailAttachment[] | undefined
  sentAt: string
}

export interface MailSendOptions {
  /** `false`: try once and throw, because the caller (the `@prunellejs/jobs` queue) retries with its own backoff. Left out, a transport may retry inline a few times. */
  retry?: false | undefined
}

export interface MailTransport {
  send(mail: SentMail, options?: MailSendOptions): Promise<void>
  /** Closes any pooled/idle transport resources (invoked on server shutdown). */
  close?(): void | Promise<void>
}

export interface MailPreviewEntry {
  name: string
  subject?: string | undefined
  props?: Record<string, unknown> | undefined
  render: () => MailBody
}

export interface RenderedMailPreview {
  name: string
  subject: string
  props?: Record<string, unknown> | undefined
  html?: string | undefined
  text?: string | undefined
  error?: string | undefined
}

export interface MailPreviewOptions {
  /** Dev outbox preview route (default: '/_pru/mail'). */
  previewRoute?: string | undefined
  /** Turns the outbox preview off; it is only ever mounted under `prunelle dev` or `NODE_ENV=test`, never in production or built servers outside test. */
  preview?: false | undefined
  /** Sample templates listed in the dev outbox (`/_pru/mail` and `/_pru/mail.json`) for live preview. */
  previews?: readonly MailPreviewEntry[] | undefined
}

export interface MailRetryOptions extends JobsQueueOptions {
  /** Queue name registered on `@prunellejs/jobs` (default `'mail.deliver'`). */
  queue?: string | undefined
}

export interface MailerOptions extends MailPreviewOptions {
  from?: MailAddress | undefined
  to?: MailAddress | MailAddress[] | undefined
  transport?: MailTransport | undefined
  /** When true, missing transport in production drops mail instead of throwing MailNotConfiguredError; dev/test always uses outbox. */
  optional?: boolean | undefined
  /** Retry configuration passed to `@prunellejs/jobs` when registered (default `{ attempts: 3, backoff: 'exponential' }`). */
  retries?: MailRetryOptions | undefined
  /** When true and `@prunellejs/jobs` is registered, `send()` enqueues delivery asynchronously upfront instead of trying inline first. */
  asyncQueue?: boolean | undefined
}

export interface MailPreviewRegisterOptions {
  subject?: string | undefined
}

/** The plugin `prunelle.config.ts` registers for the dev outbox preview, and the handle routes and actions send with. */
export interface Mailer extends PrunellePlugin {
  readonly outbox: SentMail[]
  isConfigured(): boolean
  clearOutbox(): void
  send(message: MailMessage): Promise<SentMail>
  preview(entry: MailPreviewEntry): void
  preview(name: string, render: () => MailBody, options?: MailPreviewRegisterOptions): void
  preview<P extends Record<string, unknown>>(
    name: string,
    component: (props: P) => PrunelleChild | Promise<PrunelleChild>,
    sampleProps: P,
    options?: MailPreviewRegisterOptions,
  ): void
}

export class MailNotConfiguredError extends Error {
  constructor(message = '@prunellejs/mail: no transport configured (set MAIL_URL, RESEND_API_KEY, or pass transport)') {
    super(message)
    this.name = 'MailNotConfiguredError'
  }
}

/** A transport throws this when the provider may have sent the mail (a timeout, or a 5xx after the request went out): `retryable: false` makes the queue fail the job at once instead of sending the mail twice. */
export class MailDeliveryUnknownError extends Error {
  readonly retryable = false
  readonly mailId: string

  constructor(provider: string, mailId: string, reason: string) {
    super(`@prunellejs/mail (${provider}): mail ${mailId} may have been sent (${reason}), so it is not retried: check the provider's dashboard before sending it again`)
    this.name = 'MailDeliveryUnknownError'
    this.mailId = mailId
  }
}

/** Delivery error carrying an explicit `retryable` flag so `@prunellejs/jobs` and `mail.send()` do not retry permanent rejections (HTTP 4xx other than 408/429, SMTP 5xx). */
export class MailDeliveryError extends Error {
  readonly retryable: boolean
  readonly statusCode?: number | undefined

  constructor(message: string, options: { retryable: boolean, statusCode?: number | undefined }) {
    super(message)
    this.name = 'MailDeliveryError'
    this.retryable = options.retryable
    if (options.statusCode !== undefined)
      this.statusCode = options.statusCode
  }
}

export function isNonRetryableMailError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'retryable' in error && (error as { retryable?: unknown }).retryable === false
}

const CR_LF_OR_NUL_RE = /[\r\n\0]/
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/
const ANGLE_BRACKET_RE = /[<>]/
const NEEDS_DISPLAY_NAME_QUOTES_RE = /[^A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]/
const ANGLE_ADDR_RE = /<([^<>]+)>/
const HEADER_NAME_RE = /^[\x21-\x39\x3B-\x7E]+$/
const MIME_TYPE_RE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:\s*;\s*[^\r\n\0]+)?$/
const RESERVED_HEADER_NAMES = new Set(['bcc', 'content-type', 'content-transfer-encoding', 'mime-version'])

export function assertNoHeaderInjection(value: string, label: string): void {
  if (CR_LF_OR_NUL_RE.test(value))
    throw new RangeError(`@prunellejs/mail: ${label} must not contain CR, LF, or NUL characters`)
}

function escapeDisplayName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length === 0)
    return ''
  if (!NEEDS_DISPLAY_NAME_QUOTES_RE.test(trimmed))
    return trimmed
  return `"${trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

export function formatAddress(addr: MailAddress, label: string): string {
  if (typeof addr === 'string') {
    assertNoHeaderInjection(addr, label)
    return addr
  }
  assertNoHeaderInjection(addr.name, `${label} name`)
  assertNoHeaderInjection(addr.address, `${label} address`)
  const address = addr.address.trim()
  if (ANGLE_BRACKET_RE.test(address))
    throw new RangeError(`@prunellejs/mail: ${label} address must not contain angle brackets`)
  const displayName = escapeDisplayName(addr.name)
  return displayName.length > 0 ? `${displayName} <${address}>` : address
}

export function normalizeList(to: MailAddress | MailAddress[] | undefined, label: string): string[] {
  if (to === undefined)
    return []
  return Array.isArray(to) ? to.map(item => formatAddress(item, label)) : [formatAddress(to, label)]
}

/** Extracts the bare `local@domain` envelope address from `"Name <a@b>"` or `"a@b"`. */
export function extractEmailAddress(formatted: string): string {
  assertNoHeaderInjection(formatted, 'address')
  const match = ANGLE_ADDR_RE.exec(formatted)
  const bare = (match !== null ? match[1]! : formatted).trim()
  if (bare.length === 0 || ANGLE_BRACKET_RE.test(bare))
    throw new RangeError(`@prunellejs/mail: invalid email address "${formatted}"`)
  return bare
}

export function validateHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> | undefined {
  if (headers === undefined)
    return undefined
  const entries = Object.entries(headers)
  if (entries.length === 0)
    return undefined
  const out: Record<string, string> = {}
  for (const [name, value] of entries) {
    assertNoHeaderInjection(name, 'header name')
    if (!HEADER_NAME_RE.test(name))
      throw new RangeError(`@prunellejs/mail: invalid header name "${name}"`)
    if (RESERVED_HEADER_NAMES.has(name.toLowerCase()))
      throw new RangeError(`@prunellejs/mail: header "${name}" is managed by @prunellejs/mail and cannot be set in headers`)
    assertNoHeaderInjection(value, `header "${name}"`)
    out[name] = value
  }
  return out
}

export function validateAttachments(attachments: readonly MailAttachment[] | undefined): MailAttachment[] | undefined {
  if (attachments === undefined || attachments.length === 0)
    return undefined
  return attachments.map((attachment) => {
    assertNoHeaderInjection(attachment.filename, 'attachment filename')
    const filename = attachment.filename.trim()
    if (filename.length === 0 || CONTROL_CHAR_RE.test(filename) || filename.includes('/') || filename.includes('\\'))
      throw new RangeError(`@prunellejs/mail: invalid attachment filename "${attachment.filename}"`)
    assertNoHeaderInjection(attachment.contentType, 'attachment contentType')
    const contentType = attachment.contentType.trim()
    if (!MIME_TYPE_RE.test(contentType))
      throw new RangeError(`@prunellejs/mail: invalid attachment contentType "${attachment.contentType}"`)
    if (typeof attachment.content !== 'string' && !(attachment.content instanceof Uint8Array))
      throw new TypeError(`@prunellejs/mail: attachment "${filename}" content must be a Uint8Array or string`)
    return { filename, contentType, content: attachment.content }
  })
}

export function attachmentToBase64(content: Uint8Array | string): string {
  return (typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)).toString('base64')
}
