// Renders JSX/TSX email bodies (compiled Prunelle Html or direct runtime components) to HTML + clean plain text.

import type { MailBody, RenderedMail } from './types'
import { esc, escAttr } from 'prunelle/server'
import { hasImplicitDefaultLang, withMailLang } from './components'

export interface RenderMailOptions {
  /** Default `<html lang>` applied to `<Email>` components that do not set `lang` explicitly. */
  lang?: string | undefined
}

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
const PRE_RE = /<pre\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/pre>/gi
const ANCHOR_RE = /<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a>/gi
const IMG_RE = /<img\b((?:[^>"']|"[^"]*"|'[^']*')*)\/?>/gi
const HREF_ATTR_RE = /(?:^|[\s/])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const ALT_ATTR_RE = /(?:^|[\s/])alt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const IMG_TAG_START_RE = /^<img(?:\s|\/|>)/i
const BR_TAG_RE = /^<br(?:\s|\/|>)/i
const HR_RE = /<hr\b[^>]*\/?>/gi
const BR_RE = /<br\b[^>]*\/?>/gi
const LIST_ITEM_RE = /<li\b[^>]*>/gi
const CELL_CLOSE_RE = /<\/(?:td|th)>/gi
const DOUBLE_BREAK_OPEN_RE = /<(?:h[1-6]|p|blockquote|ul|ol)\b[^>]*>/gi
const DOUBLE_BREAK_CLOSE_RE = /<\/(?:h[1-6]|p|blockquote|ul|ol|table|section|header|footer)>/gi
const SINGLE_BREAK_CLOSE_RE = /<\/(?:div|tr)>/gi
const TAG_RE = /<(?:[^>"']|"[^"]*"|'[^']*')+>/g
const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi
const MULTI_SPACE_RE = /[ \t\f\v]+/g
const MULTI_BLANK_LINE_RE = /\n{3,}/g

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof (value as { then?: unknown }).then === 'function'
}

const DEFAULT_HTML_LANG_PREFIX = '<!DOCTYPE html><html lang="en" '

async function resolveBodyToHtml(node: unknown, defaultLang?: string): Promise<string> {
  if (typeof node === 'function')
    return resolveBodyToHtml((node as () => unknown)(), defaultLang)
  if (isPromiseLike(node))
    return resolveBodyToHtml(await node, defaultLang)
  if (node == null || typeof node === 'boolean')
    return ''
  if (Array.isArray(node)) {
    let out = ''
    for (let i = 0; i < node.length; i++)
      out += await resolveBodyToHtml(node[i], defaultLang)
    return out
  }
  const html = esc(node)
  if (defaultLang !== undefined && hasImplicitDefaultLang(node) && html.startsWith(DEFAULT_HTML_LANG_PREFIX))
    return `<!DOCTYPE html><html lang="${escAttr(defaultLang)}" ${html.slice(DEFAULT_HTML_LANG_PREFIX.length)}`
  return html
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

function extractImgAlt(attrs: string): string {
  const match = ALT_ATTR_RE.exec(attrs)
  const rawAlt = match !== null ? (match[1] ?? match[2] ?? match[3] ?? '') : ''
  return decodeHtmlEntities(rawAlt).replace(MULTI_SPACE_RE, ' ').trim()
}

function extractTextFromFragment(fragment: string, preserveWhitespace: boolean): string {
  let out = ''
  let last = 0
  TAG_RE.lastIndex = 0
  for (let m = TAG_RE.exec(fragment); m !== null; m = TAG_RE.exec(fragment)) {
    if (m.index > last)
      out += decodeHtmlEntities(fragment.slice(last, m.index))
    const tag = m[0]
    if (IMG_TAG_START_RE.test(tag))
      out += extractImgAlt(tag.slice(4, -1))
    else if (BR_TAG_RE.test(tag))
      out += preserveWhitespace ? '\n' : ' '
    last = m.index + tag.length
  }
  if (last < fragment.length)
    out += decodeHtmlEntities(fragment.slice(last))
  return preserveWhitespace ? out : out.replace(MULTI_SPACE_RE, ' ').trim()
}

function createPlaceholders(source: string) {
  let sentinel = '\uE000'
  while (source.includes(sentinel))
    sentinel += '\uE000'
  const values: string[] = []
  return {
    add(value: string): string {
      const idx = values.length
      values.push(value)
      return `${sentinel}${idx}${sentinel}`
    },
    restore(text: string): string {
      if (values.length === 0)
        return text
      const re = new RegExp(`${sentinel}(\\d+)${sentinel}`, 'g')
      return text.replace(re, (_m, idx: string) => values[Number(idx)]!)
    },
  }
}

function formatAnchorText(attrs: string, inner: string): string {
  const hrefMatch = HREF_ATTR_RE.exec(attrs)
  const rawHref = hrefMatch !== null ? (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '') : ''
  const href = decodeHtmlEntities(rawHref).trim()
  const label = extractTextFromFragment(inner, false)
  if (href.length === 0)
    return label
  if (label.length === 0)
    return href
  const bareHref = href.startsWith('mailto:') ? href.slice('mailto:'.length) : href
  if (label === href || label === bareHref)
    return label
  return `${label} (${href})`
}

function formatPreText(inner: string): string {
  const decoded = extractTextFromFragment(inner, true).replace(/\r\n?/g, '\n')
  const stripped = decoded.startsWith('\n') ? decoded.slice(1) : decoded
  return stripped.replace(/\n+$/, '')
}

/** Converts email HTML into a clean, readable plain-text alternative part. */
export function htmlToText(html: string): string {
  const placeholders = createPlaceholders(html)

  let out = html
    .replace(DOCTYPE_RE, '')
    .replace(HEAD_BLOCK_RE, '')
    .replace(STYLE_OR_SCRIPT_RE, '')
    .replace(PREVIEW_BLOCK_RE, '')
    .replace(HTML_COMMENT_RE, '')
    .replace(PRE_RE, (_full, inner: string) => {
      const text = formatPreText(inner)
      return text.length > 0 ? `\n\n${placeholders.add(text)}\n\n` : ''
    })
    .replace(ANCHOR_RE, (_full, attrs: string, inner: string) => {
      const text = formatAnchorText(attrs, inner)
      return text.length > 0 ? placeholders.add(text) : ''
    })
    .replace(IMG_RE, (_full, attrs: string) => {
      const alt = extractImgAlt(attrs)
      return alt.length > 0 ? placeholders.add(alt) : ''
    })
    .replace(HR_RE, '\n\n---\n\n')
    .replace(BR_RE, '\n')
    .replace(LIST_ITEM_RE, '\n- ')
    .replace(CELL_CLOSE_RE, ' ')
    .replace(DOUBLE_BREAK_OPEN_RE, '\n\n')
    .replace(DOUBLE_BREAK_CLOSE_RE, '\n\n')
    .replace(SINGLE_BREAK_CLOSE_RE, '\n')
    .replace(TAG_RE, '')

  out = decodeHtmlEntities(out).replace(/\r\n?/g, '\n')

  const lines = out.split('\n').map(line => line.replace(MULTI_SPACE_RE, ' ').trim())
  const normalized = lines.join('\n').replace(MULTI_BLANK_LINE_RE, '\n\n').trim()
  return placeholders.restore(normalized)
}

/** Renders a JSX/TSX email component, compiled Html, or lazy factory to both `html` and `text`. */
export async function renderMail(body: MailBody, options?: RenderMailOptions): Promise<RenderedMail> {
  const lang = options?.lang
  const html = lang !== undefined
    ? await withMailLang(lang, () => resolveBodyToHtml(body, lang))
    : await resolveBodyToHtml(body)
  return { html, text: htmlToText(html) }
}
