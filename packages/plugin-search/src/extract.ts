// Build-time & server-side HTML/Markdown document extraction and per-locale index assembly.

import type { ContentCollectionEntrySummary } from 'prunelle/config'
import type { BuildSearchIndexOptions, SearchDocument, SearchIndex } from './types'
import { buildTerms, toIndexDocument } from './inverted'

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])

const STRIP_WHOLE_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'nav', 'footer'])
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'aside',
  'header',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ul',
  'ol',
  'dt',
  'dd',
  'tr',
  'td',
  'th',
  'blockquote',
  'pre',
  'br',
  'hr',
  'figcaption',
])

// A tag's attributes: a quoted value may hold a `>`. Neither a bare character nor a quoted value crosses a `<`, so a tag with no end costs one scan to the next `<`, never one to the end of the page.
const ATTRS = String.raw`(?:[^<>"']|"[^"<]*"|'[^'<]*')*`
const TAG_RE = new RegExp(String.raw`<(\/?)([a-z][a-z0-9:-]*)([\s/]${ATTRS})?>`, 'gi')
const HTML_OPEN_RE = new RegExp(String.raw`<html\b${ATTRS}>`, 'i')
const HTML_LANG_RE = new RegExp(String.raw`<html\b${ATTRS}\blang\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))`, 'i')
const TITLE_OPEN_RE = new RegExp(String.raw`<title\b${ATTRS}>`, 'i')
const TITLE_CLOSE_RE = /<\/title>/gi
const META_TAG_RE = new RegExp(String.raw`<meta\b${ATTRS}>`, 'gi')
const HEADING_OPEN_RE = new RegExp(String.raw`<h([1-3])\b${ATTRS}>`, 'gi')
const HEADING_CLOSE_RES: Record<string, RegExp> = { 1: /<\/h1>/gi, 2: /<\/h2>/gi, 3: /<\/h3>/gi }
const MAIN_OPEN_RE = new RegExp(String.raw`<main\b${ATTRS}>`, 'i')
const BODY_OPEN_RE = new RegExp(String.raw`<body\b${ATTRS}>`, 'i')
const DATA_SEARCH_IGNORE_RE = /(?:^|\s)data-search-ignore(?:\s*=|[\s/>]|$)/i
const WHITESPACE_RE = /\s+/g
const NUMERIC_ENTITY_RE = /&#(?:x([0-9a-f]+)|(\d+));/gi
const NAMED_ENTITY_RE = /&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash|hellip|rsquo|lsquo|rdquo|ldquo);/gi
const NAMED_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': '\'',
  '&nbsp;': ' ',
  '&ndash;': '–',
  '&mdash;': '—',
  '&hellip;': '…',
  '&rsquo;': '’',
  '&lsquo;': '‘',
  '&rdquo;': '”',
  '&ldquo;': '“',
}

const MD_HEADING_RE = /^#{1,3}[ \t]/
const MD_HEADING_MARKS_RE = /^#+/
const MD_FENCE_RE = /^(`{3,}|~{3,})/
const MD_IMAGE_RE = /!\[([^[\]]*)\]\([^()]*\)/g
const MD_LINK_RE = /\[([^[\]]+)\]\([^()]*\)/g
const MD_INLINE_RE = /[`*_~]/g
const MD_QUOTE_RE = /^\s*>\s?/gm
const MD_LIST_RE = /^\s*(?:[-*+]|\d+\.)\s+/gm
const MD_HTML_TAG_RE = /<[^<>]+>/g

/** Decodes common named and numeric HTML entities. */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(NAMED_ENTITY_RE, entity => NAMED_ENTITIES[entity.toLowerCase()] ?? entity)
    .replace(NUMERIC_ENTITY_RE, (_m, hex: string | undefined, dec: string | undefined) => {
      const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? '0', 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : ''
    })
}

function readAttr(tag: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  const match = re.exec(tag)
  if (match === null)
    return undefined
  return decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '')
}

function hasMetaNoindex(html: string): boolean {
  META_TAG_RE.lastIndex = 0
  for (let m = META_TAG_RE.exec(html); m !== null; m = META_TAG_RE.exec(html)) {
    const tag = m[0]
    const name = readAttr(tag, 'name')?.toLowerCase()
    if (name === 'robots' || name === 'googlebot') {
      const content = readAttr(tag, 'content')?.toLowerCase() ?? ''
      if (content.includes('noindex'))
        return true
    }
  }
  return false
}

function extractMetaDescription(html: string): string | undefined {
  META_TAG_RE.lastIndex = 0
  for (let m = META_TAG_RE.exec(html); m !== null; m = META_TAG_RE.exec(html)) {
    const tag = m[0]
    if (readAttr(tag, 'name')?.toLowerCase() === 'description') {
      const content = readAttr(tag, 'content')?.replace(WHITESPACE_RE, ' ').trim()
      if (content)
        return content
    }
  }
  return undefined
}

/** Removes ignored subtrees (`<script>`, `<style>`, `<nav>`, `<footer>`, `[data-search-ignore]`) respecting nesting. */
function stripIgnoredElements(html: string): string {
  const withoutComments = stripComments(html)
  TAG_RE.lastIndex = 0
  let out = ''
  let lastIndex = 0
  let skipTag: string | undefined
  let skipDepth = 0

  for (let m = TAG_RE.exec(withoutComments); m !== null; m = TAG_RE.exec(withoutComments)) {
    const isClose = m[1] === '/'
    const tag = m[2]!.toLowerCase()
    const attrs = m[3] ?? ''
    const isSelfClosing = attrs.trimEnd().endsWith('/') || VOID_ELEMENTS.has(tag)

    if (skipTag !== undefined) {
      if (!isClose && tag === skipTag && !isSelfClosing) {
        skipDepth++
      }
      else if (isClose && tag === skipTag) {
        skipDepth--
        if (skipDepth <= 0) {
          skipTag = undefined
          skipDepth = 0
          lastIndex = m.index + m[0].length
        }
      }
      continue
    }

    if (!isClose && (STRIP_WHOLE_TAGS.has(tag) || DATA_SEARCH_IGNORE_RE.test(attrs))) {
      out += withoutComments.slice(lastIndex, m.index)
      out += ' '
      if (isSelfClosing) {
        lastIndex = m.index + m[0].length
      }
      else {
        skipTag = tag
        skipDepth = 1
      }
    }
  }

  if (skipTag === undefined)
    out += withoutComments.slice(lastIndex)
  return out
}

function extractBalancedSection(html: string, tagName: 'main' | 'body', openRe: RegExp): string | undefined {
  openRe.lastIndex = 0
  const open = openRe.exec(html)
  if (open === null)
    return undefined
  const contentStart = open.index + open[0].length
  const closeRe = new RegExp(String.raw`<(\/?)${tagName}\b${ATTRS}>`, 'gi')
  closeRe.lastIndex = contentStart
  let depth = 1
  for (let m = closeRe.exec(html); m !== null; m = closeRe.exec(html)) {
    depth += m[1] === '/' ? -1 : 1
    if (depth === 0)
      return html.slice(contentStart, m.index)
  }
  return html.slice(contentStart)
}

function htmlToPlainText(fragment: string): string {
  const spaced = fragment.replace(TAG_RE, (_m, _close: string, tag: string) =>
    BLOCK_TAGS.has(tag.toLowerCase()) ? ' ' : '')
  return decodeHtmlEntities(spaced).replace(WHITESPACE_RE, ' ').trim()
}

// An opener with no closer stops the search for its kind: no later opener of that kind has one either.
function stripComments(html: string): string {
  let out = ''
  let from = 0
  for (let open = html.indexOf('<!--'); open !== -1; open = html.indexOf('<!--', from)) {
    const close = html.indexOf('-->', open + 4)
    if (close === -1)
      break
    out += `${html.slice(from, open)} `
    from = close + 3
  }
  return out + html.slice(from)
}

function indexFrom(html: string, re: RegExp, from: number): RegExpExecArray | null {
  re.lastIndex = from
  return re.exec(html)
}

function extractTitle(html: string): string {
  const open = TITLE_OPEN_RE.exec(html)
  if (open === null)
    return ''
  const from = open.index + open[0].length
  const close = indexFrom(html, TITLE_CLOSE_RE, from)
  return close === null ? '' : htmlToPlainText(html.slice(from, close.index))
}

function extractHeadings(fragment: string): string[] {
  const headings: string[] = []
  const unclosed = new Set<string>()
  HEADING_OPEN_RE.lastIndex = 0
  for (let m = HEADING_OPEN_RE.exec(fragment); m !== null; m = HEADING_OPEN_RE.exec(fragment)) {
    const level = m[1]!
    if (unclosed.has(level))
      continue
    const from = m.index + m[0].length
    const close = indexFrom(fragment, HEADING_CLOSE_RES[level]!, from)
    if (close === null) {
      unclosed.add(level)
      continue
    }
    const text = htmlToPlainText(fragment.slice(from, close.index))
    if (text.length > 0 && !headings.includes(text))
      headings.push(text)
    HEADING_OPEN_RE.lastIndex = close.index + close[0].length
  }
  return headings
}

// CommonMark: a closing run of `#` counts only after a space, so `# C#` keeps its `#`.
function markdownHeadingText(line: string): string {
  const text = line.replace(MD_HEADING_MARKS_RE, '').trim()
  let end = text.length
  while (end > 0 && text[end - 1] === '#') end--
  if (end === text.length)
    return text
  return end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t' ? text.slice(0, end).trimEnd() : text
}

export function normalizeUrlPath(url: string): string {
  const cut = url.search(/[?#]/)
  const raw = (cut === -1 ? url : url.slice(0, cut)).trim()
  if (raw.length === 0 || raw === '/')
    return '/'
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  return withSlash.replace(/\/+$/, '') || '/'
}

export interface ExtractHtmlOptions {
  /** Fallback locale used when the page has no `<html lang>` attribute (defaults to `'en'`). */
  fallbackLocale?: string | undefined
  includeNoindex?: boolean | undefined
  maxBodyLength?: number | undefined
}

/** Extracts a `SearchDocument` from prerendered HTML, stripping scripts, styles, nav, footer, and `[data-search-ignore]`. */
export function extractHtmlDocument(html: string, url: string, options?: ExtractHtmlOptions): SearchDocument | undefined {
  const htmlTagMatch = HTML_OPEN_RE.exec(html)
  if (htmlTagMatch !== null && DATA_SEARCH_IGNORE_RE.test(htmlTagMatch[0]))
    return undefined

  // Comments and svg are gone from what is read for the head, so a commented-out `<title>` or `noindex`, or an svg's `<title>`, is not the page's.
  const stripped = stripIgnoredElements(html)
  if (options?.includeNoindex !== true && hasMetaNoindex(stripped))
    return undefined

  const langMatch = HTML_LANG_RE.exec(html)
  const detectedLang = (langMatch?.[1] ?? langMatch?.[2] ?? langMatch?.[3])?.trim()
  const fallback = options?.fallbackLocale?.trim()
  const locale = (detectedLang && detectedLang.length > 0 ? detectedLang : undefined)
    ?? (fallback && fallback.length > 0 ? fallback : undefined)
    ?? 'en'

  const rawTitle = extractTitle(stripped)
  const description = extractMetaDescription(stripped)

  const contentRegion = extractBalancedSection(stripped, 'main', MAIN_OPEN_RE)
    ?? extractBalancedSection(stripped, 'body', BODY_OPEN_RE)
    ?? stripped

  const headings = extractHeadings(contentRegion)
  const fullBody = htmlToPlainText(contentRegion)
  const maxBody = options?.maxBodyLength ?? 20_000
  const body = fullBody.length > maxBody ? fullBody.slice(0, maxBody) : fullBody
  const normalizedUrl = normalizeUrlPath(url)
  const title = rawTitle || headings[0] || normalizedUrl

  if (title.length === 0 && body.length === 0 && headings.length === 0)
    return undefined

  return {
    url: normalizedUrl,
    title,
    headings,
    body,
    locale,
    ...(description !== undefined ? { description } : {}),
  }
}

function readStringTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw))
    return undefined
  const tags = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
  return tags.length > 0 ? tags : undefined
}

/** Extracts a `SearchDocument` from a `@prunellejs/content` collection entry summary. */
export function extractMarkdownDocument(
  entry: ContentCollectionEntrySummary,
  url: string,
  locale: string,
  maxBodyLength = 20_000,
): SearchDocument | undefined {
  if (entry.data.draft === true || entry.data.search === false || entry.data.noindex === true)
    return undefined

  const headings: string[] = []
  const bodyLines: string[] = []
  let inFence = false
  let fenceChar = ''

  for (const line of entry.body.split(/\r?\n/)) {
    const fence = MD_FENCE_RE.exec(line.trim())
    if (fence !== null) {
      const ch = fence[1]![0]!
      if (!inFence) {
        inFence = true
        fenceChar = ch
      }
      else if (ch === fenceChar) {
        inFence = false
        fenceChar = ''
      }
      continue
    }
    if (!inFence) {
      const trimmed = line.trim()
      if (MD_HEADING_RE.test(trimmed)) {
        const text = markdownHeadingText(trimmed)
          .replace(MD_IMAGE_RE, '$1')
          .replace(MD_LINK_RE, '$1')
          .replace(MD_INLINE_RE, '')
          .replace(MD_HTML_TAG_RE, '')
          .replace(WHITESPACE_RE, ' ')
          .trim()
        if (text.length > 0 && !headings.includes(text))
          headings.push(text)
        bodyLines.push(text)
        continue
      }
    }
    bodyLines.push(line)
  }

  const plainBody = bodyLines
    .join('\n')
    .replace(MD_IMAGE_RE, '$1')
    .replace(MD_LINK_RE, '$1')
    .replace(MD_QUOTE_RE, '')
    .replace(MD_LIST_RE, '')
    .replace(MD_HTML_TAG_RE, ' ')
    .replace(MD_INLINE_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim()

  const body = plainBody.length > maxBodyLength ? plainBody.slice(0, maxBodyLength) : plainBody
  const rawTitle = typeof entry.data.title === 'string' ? entry.data.title.trim() : ''
  const title = rawTitle || headings[0] || entry.slug
  const description = typeof entry.data.description === 'string' && entry.data.description.trim().length > 0
    ? entry.data.description.trim()
    : undefined
  const tags = readStringTags(entry.data.tags)

  return {
    url: normalizeUrlPath(url),
    title,
    headings,
    body,
    locale,
    ...(description !== undefined ? { description } : {}),
    ...(tags !== undefined ? { tags } : {}),
  }
}

function mergeDocuments(existing: SearchDocument, incoming: SearchDocument): SearchDocument {
  const mergedHeadings = [...existing.headings]
  for (const h of incoming.headings) {
    if (!mergedHeadings.includes(h))
      mergedHeadings.push(h)
  }
  const mergedTags = existing.tags !== undefined || incoming.tags !== undefined
    ? [...new Set([...(existing.tags ?? []), ...(incoming.tags ?? [])])]
    : undefined

  return {
    url: existing.url,
    title: existing.title.length >= incoming.title.length && existing.title !== existing.url ? existing.title : incoming.title,
    headings: mergedHeadings,
    body: existing.body.length >= incoming.body.length ? existing.body : incoming.body,
    locale: existing.locale,
    ...((existing.description ?? incoming.description) !== undefined ? { description: existing.description ?? incoming.description } : {}),
    ...(mergedTags !== undefined && mergedTags.length > 0 ? { tags: mergedTags } : {}),
  }
}

/** Deduplicates, normalizes, and packs `documents` into a single `SearchIndex`. */
export function buildSearchIndex(documents: readonly SearchDocument[], options?: BuildSearchIndexOptions): SearchIndex {
  const maxBody = options?.maxBodyLength ?? 20_000
  const byUrl = new Map<string, SearchDocument>()

  for (const doc of documents) {
    const url = normalizeUrlPath(doc.url)
    const normalized: SearchDocument = {
      url,
      title: doc.title.replace(WHITESPACE_RE, ' ').trim() || url,
      headings: doc.headings.map(h => h.replace(WHITESPACE_RE, ' ').trim()).filter(Boolean),
      body: doc.body.length > maxBody ? doc.body.slice(0, maxBody) : doc.body,
      locale: doc.locale.trim() || options?.locale || 'en',
      ...(doc.description !== undefined ? { description: doc.description } : {}),
      ...(doc.tags !== undefined && doc.tags.length > 0 ? { tags: doc.tags } : {}),
    }
    const existing = byUrl.get(url)
    byUrl.set(url, existing !== undefined ? mergeDocuments(existing, normalized) : normalized)
  }

  const sorted = [...byUrl.values()].sort((a, b) => a.url.localeCompare(b.url))
  const excerptStore = (options?.excerptLength ?? 180) * 2
  return {
    version: 2,
    locale: options?.locale ?? sorted[0]?.locale ?? 'en',
    ...(options?.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {}),
    documents: sorted.map(doc => toIndexDocument(doc, excerptStore)),
    ...buildTerms(sorted),
  }
}

/** Splits documents by locale and builds one `SearchIndex` per locale. */
export function buildLocaleIndexes(
  documents: readonly SearchDocument[],
  options?: { locales?: readonly string[] | undefined, defaultLocale?: string | undefined, maxBodyLength?: number | undefined, excerptLength?: number | undefined, generatedAt?: string | undefined },
): Map<string, SearchIndex> {
  const defaultLocale = options?.defaultLocale ?? 'en'
  const grouped = new Map<string, SearchDocument[]>()

  for (const loc of options?.locales ?? [])
    grouped.set(loc, [])

  for (const doc of documents) {
    const loc = doc.locale.trim() || defaultLocale
    let bucket = grouped.get(loc)
    if (bucket === undefined) {
      bucket = []
      grouped.set(loc, bucket)
    }
    bucket.push({ ...doc, locale: loc })
  }

  if (grouped.size === 0)
    grouped.set(defaultLocale, [])

  const generatedAt = options?.generatedAt
  const indexes = new Map<string, SearchIndex>()
  for (const [locale, docs] of grouped) {
    indexes.set(locale, buildSearchIndex(docs, {
      locale,
      maxBodyLength: options?.maxBodyLength,
      excerptLength: options?.excerptLength,
      generatedAt,
    }))
  }
  return indexes
}
