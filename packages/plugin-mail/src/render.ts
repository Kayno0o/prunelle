// Renders JSX/TSX email bodies (compiled Prunelle Html or direct runtime components) to HTML + clean plain text.

import type { MailBody, RenderedMail } from './types'
import { esc } from 'prunelle/server'

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
  nbsp: ' ',
  ndash: '-',
  mdash: '--',
  hellip: '...',
  copy: '(c)',
  reg: '(R)',
  trade: '(TM)',
  bull: '*',
  middot: '*',
  zwnj: '',
  zwj: '',
}

const DOCTYPE_RE = /<!DOCTYPE[^>]*>/gi
const HEAD_BLOCK_RE = /<head\b[^>]*>[\s\S]*?<\/head>/gi
const STYLE_OR_SCRIPT_RE = /<(style|script|title)\b[^>]*>[\s\S]*?<\/\1>/gi
const PREVIEW_BLOCK_RE = /<div\b[^>]*\bdata-pru-preview\b[^>]*>[\s\S]*?<\/div>/gi
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g
const ANCHOR_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
const HREF_ATTR_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const HR_RE = /<hr\b[^>]*\/?>/gi
const BR_RE = /<br\b[^>]*\/?>/gi
const LIST_ITEM_RE = /<li\b[^>]*>/gi
const DOUBLE_BREAK_OPEN_RE = /<(?:h[1-6]|p|blockquote|ul|ol)\b[^>]*>/gi
const DOUBLE_BREAK_CLOSE_RE = /<\/(?:h[1-6]|p|blockquote|ul|ol|table|section|header|footer)>/gi
const SINGLE_BREAK_CLOSE_RE = /<\/(?:div|tr)>/gi
const TAG_RE = /<[^>]+>/g
const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi
const MULTI_SPACE_RE = /[ \t\f\v]+/g
const MULTI_BLANK_LINE_RE = /\n{3,}/g

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof (value as { then?: unknown }).then === 'function'
}

async function resolveBodyToHtml(node: unknown): Promise<string> {
  if (typeof node === 'function')
    return resolveBodyToHtml((node as () => unknown)())
  if (isPromiseLike(node))
    return resolveBodyToHtml(await node)
  if (node == null || typeof node === 'boolean')
    return ''
  if (Array.isArray(node)) {
    let out = ''
    for (let i = 0; i < node.length; i++)
      out += await resolveBodyToHtml(node[i])
    return out
  }
  return esc(node)
}

export function decodeHtmlEntities(text: string): string {
  return text.replace(ENTITY_RE, (full, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const cp = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : full
    }
    if (body.startsWith('#')) {
      const cp = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : full
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full
  })
}

function replaceAnchorWithText(_full: string, attrs: string, inner: string): string {
  const hrefMatch = HREF_ATTR_RE.exec(attrs)
  const rawHref = hrefMatch !== null ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '') : ''
  const href = decodeHtmlEntities(rawHref).trim()
  const label = decodeHtmlEntities(inner.replace(TAG_RE, '')).replace(MULTI_SPACE_RE, ' ').trim()
  if (href.length === 0)
    return label
  if (label.length === 0)
    return href
  const bareHref = href.startsWith('mailto:') ? href.slice('mailto:'.length) : href
  if (label === href || label === bareHref)
    return label
  return `${label} (${href})`
}

/** Converts email HTML into a clean, readable plain-text alternative part. */
export function htmlToText(html: string): string {
  let out = html
    .replace(DOCTYPE_RE, '')
    .replace(HEAD_BLOCK_RE, '')
    .replace(STYLE_OR_SCRIPT_RE, '')
    .replace(PREVIEW_BLOCK_RE, '')
    .replace(HTML_COMMENT_RE, '')
    .replace(ANCHOR_RE, replaceAnchorWithText)
    .replace(HR_RE, '\n\n---\n\n')
    .replace(BR_RE, '\n')
    .replace(LIST_ITEM_RE, '\n- ')
    .replace(DOUBLE_BREAK_OPEN_RE, '\n\n')
    .replace(DOUBLE_BREAK_CLOSE_RE, '\n\n')
    .replace(SINGLE_BREAK_CLOSE_RE, '\n')
    .replace(TAG_RE, '')

  out = decodeHtmlEntities(out).replace(/\r\n?/g, '\n')

  const lines = out.split('\n').map(line => line.replace(MULTI_SPACE_RE, ' ').trim())
  return lines.join('\n').replace(MULTI_BLANK_LINE_RE, '\n\n').trim()
}

/** Renders a JSX/TSX email component, compiled Html, or lazy factory to both `html` and `text`. */
export async function renderMail(body: MailBody): Promise<RenderedMail> {
  const html = await resolveBodyToHtml(body)
  return { html, text: htmlToText(html) }
}
