// RFC 5322 / RFC 2047 / RFC 2045 MIME message formatting and RFC 5321 DATA dot-stuffing.

import type { MailAttachment, SentMail } from './types'
import { assertNoHeaderInjection, attachmentToBase64, validateAttachments, validateHeaders } from './types'

const NON_ASCII_RE = /[^\x20-\x7E]/
const WHITESPACE_OR_ANGLE_RE = /[\s<>]/

// An encoded word is at most 75 characters; 42 bytes make 56 base64 chars + 12 wrapper chars = 68, fitting after `Reply-To: ` within 78.
const ENCODED_WORD_MAX_BYTES = 42
const HEADER_LINE_MAX = 78
const QP_LINE_MAX = 76
const HEADER_TOKEN_RE = /([ \t]*)([^ \t]+)/g
const ANGLE_ADDRESS_RE = /^\s*(.*?)\s*(<[^<>]+>)\s*$/
const QUOTED_NAME_RE = /^"(.*)"$/
const DOMAIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/

export function validateEhloHost(value: string): string {
  assertNoHeaderInjection(value, 'ehloHost')
  if (value.length === 0 || WHITESPACE_OR_ANGLE_RE.test(value))
    throw new RangeError('@prunellejs/mail (smtp): `ehloHost` must be a non-empty hostname without whitespace or angle brackets')
  return value
}

/** The ASCII domain of a `From` value (`Name <a@b.test>` or `a@b.test`), or `undefined` when it has none. */
export function mailDomain(from: string): string | undefined {
  const bare = ANGLE_ADDRESS_RE.exec(from)?.[2]?.slice(1, -1) ?? from
  const domain = bare.slice(bare.lastIndexOf('@') + 1).trim()
  return bare.includes('@') && DOMAIN_RE.test(domain) ? domain : undefined
}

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
  if (value.length === 0)
    return `${name}:`
  const rest = ` ${value}`
  const lines: string[] = []
  let line = `${name}:`
  let hasToken = false
  let lastIndex = 0
  for (const match of rest.matchAll(HEADER_TOKEN_RE)) {
    const ws = match[1]!
    const token = match[2]!
    lastIndex = match.index! + match[0]!.length
    if (hasToken && ws.length > 0 && line.length + ws.length + token.length > HEADER_LINE_MAX) {
      lines.push(line)
      line = `${ws}${token}`
    }
    else {
      line += `${ws}${token}`
    }
    hasToken = true
  }
  if (lastIndex < rest.length)
    line += rest.slice(lastIndex)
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

function normalizeCrlf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')
}

/** RFC 2045 quoted-printable: 7-bit, lines of at most 76 characters with soft breaks, so the body needs neither 8BITMIME nor a line under 998. */
function encodeQuotedPrintable(text: string): string {
  return normalizeCrlf(text).split('\r\n').map(quotedPrintableLine).join('\r\n')
}

/** Applies RFC 5321 §4.5.2 dot-stuffing and appends the terminating `\r\n.\r\n`. */
export function dotStuffSmtpData(rawMessage: string): string {
  const normalized = normalizeCrlf(rawMessage)
  const stuffed = normalized.replace(/(^|\r\n)\./g, '$1..')
  return stuffed.endsWith('\r\n') ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`
}

const ATTR_CHAR_RE = /^[A-Za-z0-9!#$&+\-.^_`|~]$/

function formatRfc5322Date(sentAt: string): string {
  return new Date(sentAt).toUTCString().replace(/GMT$/, '+0000')
}

function encodeRfc2231(value: string): string {
  const bytes = Buffer.from(value, 'utf8')
  let out = ''
  for (const byte of bytes) {
    const ch = String.fromCharCode(byte)
    out += ATTR_CHAR_RE.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return out
}

function formatFilenameParams(paramName: 'name' | 'filename', filename: string): string {
  if (!NON_ASCII_RE.test(filename)) {
    const escaped = filename.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    return `${paramName}="${escaped}"`
  }
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, '_').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `${paramName}="${asciiFallback}"; ${paramName}*=UTF-8''${encodeRfc2231(filename)}`
}

function wrapBase64(base64: string): string {
  if (base64.length <= QP_LINE_MAX)
    return base64
  const lines: string[] = []
  for (let i = 0; i < base64.length; i += QP_LINE_MAX)
    lines.push(base64.slice(i, i + QP_LINE_MAX))
  return lines.join('\r\n')
}

function buildBodyEntity(mail: SentMail, altBoundary: string): { headers: string[], body: string } {
  const hasText = mail.text !== undefined
  const hasHtml = mail.html !== undefined
  if (hasText && hasHtml) {
    return {
      headers: [`Content-Type: multipart/alternative; boundary="${altBoundary}"`],
      body: [
        `--${altBoundary}`,
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        encodeQuotedPrintable(mail.text!),
        `--${altBoundary}`,
        'Content-Type: text/html; charset=utf-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        encodeQuotedPrintable(mail.html!),
        `--${altBoundary}--`,
      ].join('\r\n'),
    }
  }
  if (hasHtml) {
    return {
      headers: ['Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable'],
      body: encodeQuotedPrintable(mail.html!),
    }
  }
  return {
    headers: ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable'],
    body: encodeQuotedPrintable(mail.text ?? ''),
  }
}

function buildAttachmentPart(attachment: MailAttachment): string {
  return [
    foldHeader('Content-Type', `${attachment.contentType}; ${formatFilenameParams('name', attachment.filename)}`),
    foldHeader('Content-Disposition', `attachment; ${formatFilenameParams('filename', attachment.filename)}`),
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(attachmentToBase64(attachment.content)),
  ].join('\r\n')
}

/** Builds an RFC 5322 + MIME message (using `multipart/alternative` for text+HTML and `multipart/mixed` when attachments are present; `bcc` is never emitted in MIME headers). */
export function buildMimeMessage(mail: SentMail, domain?: string): string {
  const safeDomain = validateEhloHost(domain ?? mailDomain(mail.from) ?? 'localhost')
  for (const [label, value] of [
    ['from', mail.from],
    ['replyTo', mail.replyTo ?? ''],
    ['subject', mail.subject],
    ['id', mail.id],
    ...mail.to.map(to => ['to', to] as const),
    ...(mail.cc ?? []).map(cc => ['cc', cc] as const),
  ] as const)
    assertNoHeaderInjection(value, label)

  const customHeaders = validateHeaders(mail.headers)
  const attachments = validateAttachments(mail.attachments)
  const headers = [
    foldHeader('From', encodeAddressHeader(mail.from)),
    foldHeader('To', mail.to.map(encodeAddressHeader).join(', ')),
    ...(mail.cc !== undefined && mail.cc.length > 0 ? [foldHeader('Cc', mail.cc.map(encodeAddressHeader).join(', '))] : []),
    ...(mail.replyTo !== undefined ? [foldHeader('Reply-To', encodeAddressHeader(mail.replyTo))] : []),
    foldHeader('Subject', encodeRfc2047(mail.subject)),
    `Date: ${formatRfc5322Date(mail.sentAt)}`,
    `Message-ID: <${mail.id}@${safeDomain}>`,
    'MIME-Version: 1.0',
    ...(customHeaders !== undefined ? Object.entries(customHeaders).map(([name, value]) => foldHeader(name, encodeRfc2047(value))) : []),
  ]

  const safeId = mail.id.replace(/[^A-Za-z0-9]/g, '') || '0'
  if (attachments !== undefined && attachments.length > 0) {
    const mixedBoundary = `----=_PruMixed_${safeId}`
    const bodyEntity = buildBodyEntity(mail, `----=_PruAlt_${safeId}`)
    headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`)
    return [
      headers.join('\r\n'),
      '',
      `--${mixedBoundary}`,
      bodyEntity.headers.join('\r\n'),
      '',
      bodyEntity.body,
      ...attachments.flatMap(attachment => [`--${mixedBoundary}`, buildAttachmentPart(attachment)]),
      `--${mixedBoundary}--`,
      '',
    ].join('\r\n')
  }

  const bodyEntity = buildBodyEntity(mail, `----=_PruMail_${safeId}`)
  headers.push(...bodyEntity.headers)
  return `${headers.join('\r\n')}\r\n\r\n${bodyEntity.body}\r\n`
}
