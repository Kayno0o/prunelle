// Self-contained Markdown preview renderer and strict HTML allowlist sanitizer for @prunellejs/cms.

import { escAttr } from 'prunelle/server'

const STRIP_BLOCK_RE = /<(script|style|iframe|object|embed|applet|noscript|template|svg|math|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi
const STRIP_VOID_DANGEROUS_RE = /<(script|style|iframe|object|embed|applet|noscript|template|svg|math|form|base|link|meta)\b[^>]*\/?>/gi
const COMMENT_RE = /<!--[\s\S]*?-->/g

const SAFE_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr', 'blockquote', 'pre', 'code',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'a', 'img', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'ins',
  'sup', 'sub', 'kbd', 'mark', 'abbr', 'small', 'time',
  'details', 'summary', 'figure', 'figcaption', 'div', 'span', 'input',
])

const ALLOWED_ATTRS_BY_TAG: Readonly<Record<string, ReadonlySet<string>>> = {
  a: new Set(['href', 'title', 'rel', 'target']),
  img: new Set(['src', 'alt', 'title', 'width', 'height']),
  th: new Set(['colspan', 'rowspan', 'scope', 'align']),
  td: new Set(['colspan', 'rowspan', 'align']),
  ol: new Set(['start', 'reversed']),
  li: new Set(['value']),
  details: new Set(['open']),
  time: new Set(['datetime']),
  input: new Set(['type', 'checked', 'disabled']),
  code: new Set(['class']),
  pre: new Set(['class']),
}

const URL_PROTOCOL_OK = /^(?:https?:|mailto:|tel:|#|\/|\.)/i
const SAFE_DATA_IMG = /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=\s]+$/i
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i

function isUrlAllowed(raw: string): boolean {
  const decoded = raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d: string) => String.fromCodePoint(Number.parseInt(d, 10)))
    .replace(/[\u0000-\u0020\u007F]+/g, '')
    .trim()
  if (decoded === '')
    return true
  if (URL_PROTOCOL_OK.test(decoded) || SAFE_DATA_IMG.test(decoded))
    return true
  return !SCHEME_PREFIX.test(decoded)
}

const ATTR_PAIR_RE = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g

function filterTagAttributes(tag: string, rawAttrs: string): string {
  const allowed = ALLOWED_ATTRS_BY_TAG[tag]
  if (allowed === undefined || rawAttrs.trim() === '')
    return ''

  const kept: string[] = []
  ATTR_PAIR_RE.lastIndex = 0
  let match = ATTR_PAIR_RE.exec(rawAttrs)
  while (match !== null) {
    const attrName = match[1]!.toLowerCase()
    const attrVal = match[2] ?? match[3] ?? match[4] ?? null
    if (allowed.has(attrName)) {
      if (tag === 'input' && attrName === 'type' && attrVal?.toLowerCase() !== 'checkbox') {
        match = ATTR_PAIR_RE.exec(rawAttrs)
        continue
      }
      if ((attrName === 'href' || attrName === 'src') && attrVal !== null && !isUrlAllowed(attrVal)) {
        match = ATTR_PAIR_RE.exec(rawAttrs)
        continue
      }
      kept.push(attrVal === null ? attrName : `${attrName}="${escAttr(attrVal)}"`)
    }
    match = ATTR_PAIR_RE.exec(rawAttrs)
  }

  if (tag === 'input') {
    if (!kept.some(entry => entry.startsWith('type=')))
      return ''
    if (!kept.includes('disabled'))
      kept.push('disabled')
  }

  return kept.length > 0 ? ` ${kept.join(' ')}` : ''
}

/** Sanitizes HTML rendered from Markdown using a strict element and attribute allowlist. */
export function sanitizePreviewHtml(html: string): string {
  const withoutDangerous = html
    .replace(COMMENT_RE, '')
    .replace(STRIP_BLOCK_RE, '')
    .replace(STRIP_VOID_DANGEROUS_RE, '')

  return withoutDangerous.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(\s[^>]*?)?(\/?)>/g, (_whole, slash: string, rawTag: string, rawAttrs: string | undefined, selfClose: string) => {
    const tag = rawTag.toLowerCase()
    if (!SAFE_TAGS.has(tag))
      return ''
    if (slash === '/')
      return `</${tag}>`
    const attrs = filterTagAttributes(tag, rawAttrs ?? '')
    if (tag === 'input' && attrs === '')
      return ''
    return `<${tag}${attrs}${selfClose === '/' ? ' /' : ''}>`
  })
}

/** Renders Markdown to sanitized HTML using Bun's native Zig Markdown engine. */
export function renderMarkdownPreview(markdown: string): string {
  if (markdown.trim() === '')
    return ''
  const rawHtml = Bun.markdown.html(markdown, {
    tables: true,
    strikethrough: true,
    tasklists: true,
    autolinks: true,
  })
  return sanitizePreviewHtml(rawHtml)
}
