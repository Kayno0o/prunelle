// Browser-safe diacritic-insensitive search, scoring, excerpt generation, and match highlighting engine.

import type { HighlightSegment, SearchDocument, SearchHit, SearchIndex, SearchQueryOptions } from './types'

const COMBINING_MARKS_RE = /[\u0300-\u036f]/g
const TOKEN_RE = /[\p{L}\p{N}]+/gu
const ASCII_TOKEN_RE = /[a-z0-9]+/g
const WHITESPACE_RE = /\s+/g
// Scoring scans every document once per term, so a query is cut here before it reaches the index.
const MAX_QUERY_LENGTH = 128
const MAX_QUERY_TERMS = 8
const LIGATURE_RE = /[æÆœŒßøØłŁđĐ]/g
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

interface FieldWeights {
  readonly exact: number
  readonly prefix: number
  readonly sub: number
  readonly repeatCap?: number | undefined
}

const TITLE_WEIGHTS: FieldWeights = { exact: 24, prefix: 16, sub: 9 }
const HEADINGS_WEIGHTS: FieldWeights = { exact: 12, prefix: 8, sub: 4 }
const TAGS_WEIGHTS: FieldWeights = { exact: 9, prefix: 6, sub: 3 }
const BODY_WEIGHTS: FieldWeights = { exact: 3, prefix: 2, sub: 1, repeatCap: 2 }

interface NormalizedMap {
  norm: string
  origStart: number[]
  origEnd: number[]
}

interface Span {
  start: number
  end: number
}

interface PreparedField {
  norm: string
  tokens: string[]
  tokenSet: Set<string>
  tokenCounts?: Map<string, number> | undefined
}

interface PreparedDoc {
  doc: SearchDocument
  localeLower: string
  urlNorm: string
  title: PreparedField
  description: PreparedField
  headings: PreparedField
  tags: PreparedField
  body: PreparedField
}

interface PreparedIndex {
  documentsRef: readonly SearchDocument[]
  length: number
  docs: PreparedDoc[]
}

const EMPTY_FIELD: PreparedField = {
  norm: '',
  tokens: [],
  tokenSet: new Set<string>(),
}

const preparedIndexCache = new WeakMap<SearchIndex, PreparedIndex>()

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7F)
      return true
  }
  return false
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
  if (!hasNonAscii(text))
    return text.toLowerCase().replace(WHITESPACE_RE, ' ').trim()
  return text
    .replace(LIGATURE_RE, ch => LIGATURE_MAP[ch]!)
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .toLowerCase()
    .replace(WHITESPACE_RE, ' ')
    .trim()
}

function extractTokens(norm: string): string[] {
  if (norm.length === 0)
    return []
  const re = hasNonAscii(norm) ? TOKEN_RE : ASCII_TOKEN_RE
  return norm.match(re) ?? []
}

/** Splits text into unique normalized alphanumeric Unicode tokens. */
export function tokenize(text: string): string[] {
  const matches = extractTokens(normalizeText(text))
  if (matches.length === 0)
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

function prepareField(text: string | undefined, countRepeats = false): PreparedField {
  if (text === undefined || text.length === 0)
    return EMPTY_FIELD
  const norm = normalizeText(text)
  if (norm.length === 0)
    return EMPTY_FIELD
  const tokens = extractTokens(norm)
  if (tokens.length === 0)
    return { norm, tokens: [], tokenSet: EMPTY_FIELD.tokenSet }
  if (countRepeats) {
    const tokenCounts = new Map<string, number>()
    for (const tok of tokens)
      tokenCounts.set(tok, (tokenCounts.get(tok) ?? 0) + 1)
    return { norm, tokens, tokenSet: new Set(tokenCounts.keys()), tokenCounts }
  }
  return { norm, tokens, tokenSet: new Set(tokens) }
}

function getPreparedDocs(index: SearchIndex): readonly PreparedDoc[] {
  const cached = preparedIndexCache.get(index)
  if (cached !== undefined && cached.documentsRef === index.documents && cached.length === index.documents.length)
    return cached.docs

  const docs: PreparedDoc[] = Array.from({ length: index.documents.length })
  for (let i = 0; i < index.documents.length; i++) {
    const doc = index.documents[i]!
    docs[i] = {
      doc,
      localeLower: doc.locale.toLowerCase(),
      urlNorm: normalizeText(doc.url),
      title: prepareField(doc.title),
      description: prepareField(doc.description),
      headings: prepareField(doc.headings.length > 0 ? doc.headings.join(' ') : undefined),
      tags: prepareField(doc.tags !== undefined && doc.tags.length > 0 ? doc.tags.join(' ') : undefined),
      body: prepareField(doc.body, true),
    }
  }
  preparedIndexCache.set(index, {
    documentsRef: index.documents,
    length: index.documents.length,
    docs,
  })
  return docs
}

function buildNormalizedMap(text: string): NormalizedMap {
  if (!hasNonAscii(text)) {
    const len = text.length
    const origStart = Array.from<number>({ length: len })
    const origEnd = Array.from<number>({ length: len })
    for (let i = 0; i < len; i++) {
      origStart[i] = i
      origEnd[i] = i + 1
    }
    return { norm: text.toLowerCase(), origStart, origEnd }
  }

  let norm = ''
  const origStart: number[] = []
  const origEnd: number[] = []
  let i = 0
  while (i < text.length) {
    const code = text.charCodeAt(i)
    if (code <= 0x7F) {
      norm += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : text[i]!
      origStart.push(i)
      origEnd.push(i + 1)
      i++
      continue
    }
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
  const terms = queryTerms(query)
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
  field: PreparedField,
  term: string,
  weights: FieldWeights,
): number {
  if (field.norm.length === 0)
    return 0
  if (weights.repeatCap === undefined) {
    if (field.tokenSet.has(term))
      return weights.exact
    if (!field.norm.includes(term))
      return 0
    for (const tok of field.tokenSet) {
      if (tok.startsWith(term))
        return weights.prefix
    }
    return weights.sub
  }
  if (!field.norm.includes(term))
    return 0
  let best = 0
  let hits = 0
  if (field.tokenCounts !== undefined) {
    for (const [tok, count] of field.tokenCounts) {
      if (tok === term) {
        best = weights.exact
        hits += count
      }
      else if (tok.startsWith(term)) {
        if (best < weights.prefix)
          best = weights.prefix
        hits += count
      }
    }
  }
  if (best === 0)
    best = weights.sub
  if (best > 0 && hits > 1)
    best += Math.min(weights.repeatCap, (hits - 1) * 0.4)
  return best
}

function scorePreparedDocument(
  prepared: PreparedDoc,
  terms: readonly string[],
  normPhrase: string,
): { score: number, matchedTerms: string[] } | undefined {
  let total = 0
  const matchedTerms: string[] = []

  for (const term of terms) {
    const sTitle = scoreFieldForTerm(prepared.title, term, TITLE_WEIGHTS)
    const sHeadings = scoreFieldForTerm(prepared.headings, term, HEADINGS_WEIGHTS)
    const sTags = scoreFieldForTerm(prepared.tags, term, TAGS_WEIGHTS)
    const sBody = scoreFieldForTerm(prepared.body, term, BODY_WEIGHTS)
    const sUrl = prepared.urlNorm.includes(term) ? 2 : 0
    const termScore = sTitle + sHeadings + sTags + sBody + sUrl
    if (termScore === 0)
      return undefined
    total += termScore
    matchedTerms.push(term)
  }

  if (prepared.title.norm === normPhrase)
    total += 25
  else if (normPhrase.length > 0 && prepared.title.norm.includes(normPhrase))
    total += 12
  if (terms.length > 1 && prepared.headings.norm.includes(normPhrase))
    total += 6
  if (terms.length > 1 && prepared.body.norm.includes(normPhrase))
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

function queryTerms(query: string): string[] {
  return tokenize(query.slice(0, MAX_QUERY_LENGTH)).slice(0, MAX_QUERY_TERMS)
}

/** Queries a `SearchIndex` with diacritic-insensitive prefix+token matching and title > heading > body ranking, reading the first 8 distinct terms of the query's first 128 characters. */
export function queryIndex(index: SearchIndex, query: string, options?: SearchQueryOptions): SearchHit[] {
  const terms = queryTerms(query)
  if (terms.length === 0)
    return []
  const normPhrase = terms.join(' ')
  const limit = options?.limit ?? 20
  const excerptLength = options?.excerptLength ?? 180
  const localeFilter = options?.locale?.toLowerCase()

  const preparedDocs = getPreparedDocs(index)
  const candidates: Array<{ doc: SearchDocument, score: number, matchedTerms: string[] }> = []
  for (const prepared of preparedDocs) {
    if (localeFilter !== undefined && prepared.localeLower !== localeFilter)
      continue
    const scored = scorePreparedDocument(prepared, terms, normPhrase)
    if (scored === undefined)
      continue
    candidates.push({
      doc: prepared.doc,
      score: scored.score,
      matchedTerms: scored.matchedTerms,
    })
  }

  candidates.sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title) || a.doc.url.localeCompare(b.doc.url))
  const top = limit > 0 ? candidates.slice(0, limit) : candidates
  return top.map(({ doc, score, matchedTerms }) => {
    const excerptSource = doc.body.length > 0 ? doc.body : (doc.description ?? doc.headings.join(' — '))
    return {
      url: doc.url,
      title: doc.title,
      excerpt: buildExcerpt(excerptSource, terms, excerptLength),
      score,
      headings: doc.headings,
      locale: doc.locale,
      matchedTerms,
    }
  })
}
