// Browser-safe diacritic-insensitive search, scoring, excerpt generation, and match highlighting engine.

import type { HighlightSegment, LegacySearchIndex, SearchHit, SearchIndex, SearchIndexDocument, SearchQueryOptions } from './types'
import { buildTerms, scoreBodies, toIndexDocument } from './inverted'
import { extractTokens, hasNonAscii, normalizeChar, normalizeText, tokenize, WHITESPACE_RE } from './normalize'

export { normalizeText, tokenize }

// A term is looked up in the whole vocabulary, so a query is cut here before it reaches the index.
const MAX_QUERY_LENGTH = 128
const MAX_QUERY_TERMS = 8
const HTML_ESC_RE = /[&<>"']/g
const HTML_ESC_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\'': '&#39;',
}

interface FieldWeights {
  readonly exact: number
  readonly prefix: number
  readonly sub: number
}

const TITLE_WEIGHTS: FieldWeights = { exact: 24, prefix: 16, sub: 9 }
const HEADINGS_WEIGHTS: FieldWeights = { exact: 12, prefix: 8, sub: 4 }
const TAGS_WEIGHTS: FieldWeights = { exact: 9, prefix: 6, sub: 3 }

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
  tokenSet: Set<string>
}

interface PreparedDoc {
  doc: SearchIndexDocument
  localeLower: string
  urlNorm: string
  title: PreparedField
  headings: PreparedField
  tags: PreparedField
}

interface PreparedIndex {
  index: SearchIndex
  documentsRef: readonly unknown[]
  length: number
  docs: PreparedDoc[]
}

const EMPTY_FIELD: PreparedField = {
  norm: '',
  tokenSet: new Set<string>(),
}

const preparedIndexCache = new WeakMap<SearchIndex | LegacySearchIndex, PreparedIndex>()

function prepareField(text: string | undefined): PreparedField {
  if (text === undefined || text.length === 0)
    return EMPTY_FIELD
  const norm = normalizeText(text)
  if (norm.length === 0)
    return EMPTY_FIELD
  return { norm, tokenSet: new Set(extractTokens(norm)) }
}

/** The index in the current format: a version 1 index (page bodies) is inverted the first time it is queried. */
function getPrepared(source: SearchIndex | LegacySearchIndex): PreparedIndex {
  const cached = preparedIndexCache.get(source)
  if (cached !== undefined && cached.documentsRef === source.documents && cached.length === source.documents.length)
    return cached
  const index: SearchIndex = source.version === 2
    ? source
    : { version: 2, locale: source.locale, documents: source.documents.map(doc => toIndexDocument(doc)), ...buildTerms(source.documents) }
  const prepared: PreparedIndex = {
    index,
    documentsRef: source.documents,
    length: source.documents.length,
    docs: index.documents.map(doc => ({
      doc,
      localeLower: doc.locale.toLowerCase(),
      urlNorm: normalizeText(doc.url),
      title: prepareField(doc.title),
      headings: prepareField(doc.headings.length > 0 ? doc.headings.join(' ') : undefined),
      tags: prepareField(doc.tags !== undefined && doc.tags.length > 0 ? doc.tags.join(' ') : undefined),
    })),
  }
  preparedIndexCache.set(source, prepared)
  return prepared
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

function scorePreparedDocument(
  prepared: PreparedDoc,
  bodyScores: readonly Float64Array[],
  docId: number,
  terms: readonly string[],
  normPhrase: string,
): { score: number, matchedTerms: string[] } | undefined {
  let total = 0
  const matchedTerms: string[] = []

  for (let t = 0; t < terms.length; t++) {
    const term = terms[t]!
    const termScore = scoreFieldForTerm(prepared.title, term, TITLE_WEIGHTS)
      + scoreFieldForTerm(prepared.headings, term, HEADINGS_WEIGHTS)
      + scoreFieldForTerm(prepared.tags, term, TAGS_WEIGHTS)
      + bodyScores[t]![docId]!
      + (prepared.urlNorm.includes(term) ? 2 : 0)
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

function resolveLocaleFilter(docs: readonly PreparedDoc[], rawLocale: string | undefined): string | undefined {
  const lower = rawLocale?.trim().toLowerCase()
  if (!lower)
    return undefined
  const dash = lower.indexOf('-')
  if (dash <= 0)
    return lower
  for (const doc of docs) {
    if (doc.localeLower === lower)
      return lower
  }
  return lower.slice(0, dash)
}

/** Queries a `SearchIndex` with diacritic-insensitive prefix+token matching and title > heading > body ranking, reading the first 8 distinct terms of the query's first 128 characters. A body is matched through the index's vocabulary, so a result shows the lead of the page, not the sentence around the match. */
export function queryIndex(source: SearchIndex | LegacySearchIndex, query: string, options?: SearchQueryOptions): SearchHit[] {
  const terms = queryTerms(query)
  if (terms.length === 0)
    return []
  const normPhrase = terms.join(' ')
  const limit = options?.limit ?? 20
  const excerptLength = options?.excerptLength ?? 180

  const { index, docs } = getPrepared(source)
  const localeFilter = resolveLocaleFilter(docs, options?.locale)
  const bodyScores = terms.map(term => scoreBodies(index, term, docs.length))
  const candidates: Array<{ doc: SearchIndexDocument, score: number, matchedTerms: string[] }> = []
  for (let docId = 0; docId < docs.length; docId++) {
    const prepared = docs[docId]!
    if (localeFilter !== undefined && prepared.localeLower !== localeFilter)
      continue
    const scored = scorePreparedDocument(prepared, bodyScores, docId, terms, normPhrase)
    if (scored === undefined)
      continue
    candidates.push({ doc: prepared.doc, score: scored.score, matchedTerms: scored.matchedTerms })
  }

  candidates.sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title) || a.doc.url.localeCompare(b.doc.url))
  const top = limit > 0 ? candidates.slice(0, limit) : candidates
  return top.map(({ doc, score, matchedTerms }) => ({
    url: doc.url,
    title: doc.title,
    excerpt: buildExcerpt(doc.excerpt, terms, excerptLength),
    score,
    headings: doc.headings,
    locale: doc.locale,
    matchedTerms,
  }))
}
