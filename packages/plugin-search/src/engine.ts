// Browser-safe diacritic-insensitive search, scoring, excerpt generation, and match highlighting engine.

import type { HighlightSegment, SearchDocument, SearchHit, SearchIndex, SearchQueryOptions } from './types'

const COMBINING_MARKS_RE = /[\u0300-\u036f]/g
const TOKEN_RE = /[\p{L}\p{N}]+/gu
const WHITESPACE_RE = /\s+/g
const HTML_ESC_RE = /[&<>"']/g
const HTML_ESC_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\'': '&#39;',
}

const LIGATURE_MAP: Record<string, string> = {
  æ: 'ae',
  Æ: 'ae',
  œ: 'oe',
  Œ: 'oe',
  ß: 'ss',
  ø: 'o',
  Ø: 'o',
  ł: 'l',
  Ł: 'l',
  đ: 'd',
  Đ: 'd',
}

interface NormalizedMap {
  norm: string
  origStart: number[]
  origEnd: number[]
}

interface Span {
  start: number
  end: number
}

function normalizeChar(ch: string): string {
  const lig = LIGATURE_MAP[ch]
  if (lig !== undefined)
    return lig
  return ch.normalize('NFD').replace(COMBINING_MARKS_RE, '').toLowerCase()
}

/** Lowercases text, folds diacritics & common Latin ligatures, and collapses whitespace. */
export function normalizeText(text: string): string {
  if (text.length === 0)
    return ''
  let out = ''
  let i = 0
  while (i < text.length) {
    const cp = text.codePointAt(i)!
    const ch = String.fromCodePoint(cp)
    out += normalizeChar(ch)
    i += ch.length
  }
  return out.replace(WHITESPACE_RE, ' ').trim()
}

/** Splits text into unique normalized alphanumeric Unicode tokens. */
export function tokenize(text: string): string[] {
  const norm = normalizeText(text)
  if (norm.length === 0)
    return []
  const matches = norm.match(TOKEN_RE)
  if (matches === null)
    return []
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const tok of matches) {
    if (!seen.has(tok)) {
      seen.add(tok)
      tokens.push(tok)
    }
  }
  return tokens
}

function fieldTokens(text: string): string[] {
  const norm = normalizeText(text)
  if (norm.length === 0)
    return []
  return norm.match(TOKEN_RE) ?? []
}

function buildNormalizedMap(text: string): NormalizedMap {
  let norm = ''
  const origStart: number[] = []
  const origEnd: number[] = []
  let i = 0
  while (i < text.length) {
    const cp = text.codePointAt(i)!
    const ch = String.fromCodePoint(cp)
    const step = ch.length
    const folded = normalizeChar(ch)
    if (folded.length === 0) {
      if (origEnd.length > 0)
        origEnd[origEnd.length - 1] = i + step
    }
    else {
      for (let k = 0; k < folded.length; k++) {
        norm += folded[k]!
        origStart.push(i)
        origEnd.push(i + step)
      }
    }
    i += step
  }
  return { norm, origStart, origEnd }
}

function findTermSpans(map: NormalizedMap, terms: readonly string[]): Span[] {
  const spans: Span[] = []
  for (const term of terms) {
    if (term.length === 0)
      continue
    let from = 0
    while (from < map.norm.length) {
      const idx = map.norm.indexOf(term, from)
      if (idx === -1)
        break
      const start = map.origStart[idx]
      const end = map.origEnd[idx + term.length - 1]
      if (start !== undefined && end !== undefined && end > start)
        spans.push({ start, end })
      from = idx + term.length
    }
  }
  if (spans.length <= 1)
    return spans
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Span[] = [spans[0]!]
  for (let i = 1; i < spans.length; i++) {
    const cur = spans[i]!
    const prev = merged[merged.length - 1]!
    if (cur.start <= prev.end) {
      if (cur.end > prev.end)
        prev.end = cur.end
    }
    else {
      merged.push({ start: cur.start, end: cur.end })
    }
  }
  return merged
}

/** Splits `text` into diacritic-preserving matched/unmatched segments for `query`. */
export function highlightMatches(text: string, query: string): HighlightSegment[] {
  if (text.length === 0)
    return []
  const terms = tokenize(query)
  if (terms.length === 0)
    return [{ text, match: false }]
  const map = buildNormalizedMap(text)
  const spans = findTermSpans(map, terms)
  if (spans.length === 0)
    return [{ text, match: false }]

  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.start > cursor)
      segments.push({ text: text.slice(cursor, span.start), match: false })
    segments.push({ text: text.slice(span.start, span.end), match: true })
    cursor = span.end
  }
  if (cursor < text.length)
    segments.push({ text: text.slice(cursor), match: false })
  return segments
}

function escapeHtml(text: string): string {
  return text.replace(HTML_ESC_RE, ch => HTML_ESC_MAP[ch]!)
}

/** Returns HTML-escaped text with query matches wrapped in `<mark>...</mark>`. */
export function renderHighlightedHtml(text: string, query: string): string {
  const segments = highlightMatches(text, query)
  let out = ''
  for (const seg of segments)
    out += seg.match ? `<mark>${escapeHtml(seg.text)}</mark>` : escapeHtml(seg.text)
  return out
}

function scoreFieldForTerm(
  normText: string,
  tokens: readonly string[],
  term: string,
  weights: { exact: number, prefix: number, sub: number, repeatCap?: number | undefined },
): number {
  if (normText.length === 0)
    return 0
  let best = 0
  let hits = 0
  for (const tok of tokens) {
    if (tok === term) {
      best = Math.max(best, weights.exact)
      hits++
    }
    else if (tok.startsWith(term)) {
      best = Math.max(best, weights.prefix)
      hits++
    }
  }
  if (best === 0 && normText.includes(term))
    best = weights.sub
  if (best > 0 && hits > 1 && weights.repeatCap !== undefined)
    best += Math.min(weights.repeatCap, (hits - 1) * 0.4)
  return best
}

function scoreDocument(doc: SearchDocument, terms: readonly string[], normPhrase: string): { score: number, matchedTerms: string[] } | undefined {
  const titleNorm = normalizeText(doc.title)
  const titleTokens = fieldTokens(doc.title)
  const headingsJoined = doc.headings.join(' ')
  const headingsNorm = normalizeText(headingsJoined)
  const headingsTokens = fieldTokens(headingsJoined)
  const tagsJoined = doc.tags !== undefined ? doc.tags.join(' ') : ''
  const tagsNorm = normalizeText(tagsJoined)
  const tagsTokens = fieldTokens(tagsJoined)
  const bodyNorm = normalizeText(doc.body)
  const bodyTokens = fieldTokens(doc.body)
  const urlNorm = normalizeText(doc.url)

  let total = 0
  const matchedTerms: string[] = []

  for (const term of terms) {
    const sTitle = scoreFieldForTerm(titleNorm, titleTokens, term, { exact: 24, prefix: 16, sub: 9 })
    const sHeadings = scoreFieldForTerm(headingsNorm, headingsTokens, term, { exact: 12, prefix: 8, sub: 4 })
    const sTags = scoreFieldForTerm(tagsNorm, tagsTokens, term, { exact: 9, prefix: 6, sub: 3 })
    const sBody = scoreFieldForTerm(bodyNorm, bodyTokens, term, { exact: 3, prefix: 2, sub: 1, repeatCap: 2 })
    const sUrl = urlNorm.includes(term) ? 2 : 0
    const termScore = sTitle + sHeadings + sTags + sBody + sUrl
    if (termScore === 0)
      return undefined
    total += termScore
    matchedTerms.push(term)
  }

  if (titleNorm === normPhrase)
    total += 25
  else if (normPhrase.length > 0 && titleNorm.includes(normPhrase))
    total += 12
  if (terms.length > 1 && headingsNorm.includes(normPhrase))
    total += 6
  if (terms.length > 1 && bodyNorm.includes(normPhrase))
    total += 3

  return { score: Math.round(total * 100) / 100, matchedTerms }
}

function snapStart(text: string, idx: number): number {
  if (idx <= 0)
    return 0
  const space = text.indexOf(' ', idx)
  return space !== -1 && space - idx < 20 ? space + 1 : idx
}

function snapEnd(text: string, idx: number): number {
  if (idx >= text.length)
    return text.length
  const space = text.lastIndexOf(' ', idx)
  return space !== -1 && idx - space < 20 ? space : idx
}

/** Extracts a concise snippet around the earliest match of `terms` in `body`. */
export function buildExcerpt(body: string, terms: readonly string[], maxLength = 180): string {
  const clean = body.replace(WHITESPACE_RE, ' ').trim()
  if (clean.length === 0)
    return ''
  if (clean.length <= maxLength)
    return clean

  const map = buildNormalizedMap(clean)
  let firstMatch = -1
  for (const term of terms) {
    const pos = map.norm.indexOf(term)
    if (pos !== -1) {
      const origPos = map.origStart[pos] ?? 0
      if (firstMatch === -1 || origPos < firstMatch)
        firstMatch = origPos
    }
  }

  if (firstMatch === -1 || firstMatch < Math.floor(maxLength * 0.45)) {
    const end = snapEnd(clean, maxLength)
    return `${clean.slice(0, end).trimEnd()}…`
  }

  const rawStart = Math.max(0, firstMatch - Math.floor(maxLength * 0.35))
  const start = snapStart(clean, rawStart)
  const end = snapEnd(clean, Math.min(clean.length, start + maxLength))
  const prefix = start > 0 ? '…' : ''
  const suffix = end < clean.length ? '…' : ''
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`
}

/** Queries a `SearchIndex` with diacritic-insensitive prefix+token matching and title > heading > body ranking. */
export function queryIndex(index: SearchIndex, query: string, options?: SearchQueryOptions): SearchHit[] {
  const terms = tokenize(query)
  if (terms.length === 0)
    return []
  const normPhrase = terms.join(' ')
  const limit = options?.limit ?? 20
  const excerptLength = options?.excerptLength ?? 180
  const localeFilter = options?.locale?.toLowerCase()

  const hits: SearchHit[] = []
  for (const doc of index.documents) {
    if (localeFilter !== undefined && doc.locale.toLowerCase() !== localeFilter)
      continue
    const scored = scoreDocument(doc, terms, normPhrase)
    if (scored === undefined)
      continue
    const excerptSource = doc.body.length > 0 ? doc.body : (doc.description ?? doc.headings.join(' — '))
    hits.push({
      url: doc.url,
      title: doc.title,
      excerpt: buildExcerpt(excerptSource, terms, excerptLength),
      score: scored.score,
      headings: doc.headings,
      locale: doc.locale,
      matchedTerms: scored.matchedTerms,
    })
  }

  hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title) || a.url.localeCompare(b.url))
  return limit > 0 ? hits.slice(0, limit) : hits
}
