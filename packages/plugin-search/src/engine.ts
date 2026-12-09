// Browser-safe diacritic-insensitive search, scoring, excerpt generation, and match highlighting engine.

import type { HighlightSegment, SearchHit, SearchIndex, SearchIndexDocument, SearchQueryOptions } from './types'
import { scoreBodies } from './inverted'
import type { Stemmer } from './normalize'
import { extractTokens, hasNonAscii, normalizeChar, normalizeText, stemLegacy, stemmerFor, tokenize, WHITESPACE_RE } from './normalize'

export { normalizeText, tokenize }

// A term is looked up in the whole vocabulary, so a query is cut here before it reaches the index.
const MAX_QUERY_LENGTH = 128
const MAX_QUERY_TERMS = 8
const HTML_ESC_RE = /[&<>"']/g
const WORD_CHAR_RE = /[\p{L}\p{N}]/u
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
  stemSet: Set<string>
}

interface PreparedDoc {
  doc: SearchIndexDocument
  localeLower: string
  url: PreparedField
  title: PreparedField
  headings: PreparedField
  tags: PreparedField
}

interface PreparedIndex {
  index: SearchIndex
  stem: Stemmer
  documentsRef: readonly unknown[]
  length: number
  docs: PreparedDoc[]
}

const EMPTY_FIELD: PreparedField = {
  norm: '',
  tokenSet: new Set<string>(),
  stemSet: new Set<string>(),
}

const preparedIndexCache = new WeakMap<SearchIndex, PreparedIndex>()

function prepareField(text: string | undefined, stemToken: Stemmer): PreparedField {
  if (text === undefined || text.length === 0)
    return EMPTY_FIELD
  const norm = normalizeText(text)
  if (norm.length === 0)
    return EMPTY_FIELD
  const tokenSet = new Set(extractTokens(norm))
  const stemSet = new Set<string>()
  for (const tok of tokenSet)
    stemSet.add(stemToken(tok))
  return { norm, tokenSet, stemSet }
}

function getPrepared(index: SearchIndex): PreparedIndex {
  const cached = preparedIndexCache.get(index)
  if (cached !== undefined && cached.documentsRef === index.documents && cached.length === index.documents.length)
    return cached
  const stem = stemmerFor(index.locale)
  const prepared: PreparedIndex = {
    index,
    stem,
    documentsRef: index.documents,
    length: index.documents.length,
    docs: index.documents.map(doc => ({
      doc,
      localeLower: doc.locale.toLowerCase(),
      url: prepareField(doc.url, stem),
      title: prepareField(doc.title, stem),
      headings: prepareField(doc.headings.length > 0 ? doc.headings.join(' ') : undefined, stem),
      tags: prepareField(doc.tags !== undefined && doc.tags.length > 0 ? doc.tags.join(' ') : undefined, stem),
    })),
  }
  preparedIndexCache.set(index, prepared)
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

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR_RE.test(ch)
}

function pushSpan(map: NormalizedMap, spans: Span[], idx: number, len: number): void {
  const start = map.origStart[idx]
  const end = map.origEnd[idx + len - 1]
  if (start !== undefined && end !== undefined && end > start)
    spans.push({ start, end })
}

function findDirectTermSpans(map: NormalizedMap, term: string, spans: Span[]): number {
  const before = spans.length
  const wholeWordOnly = term.length < 3
  let from = 0
  while (from < map.norm.length) {
    const idx = map.norm.indexOf(term, from)
    if (idx === -1)
      break
    const atStart = !isWordChar(map.norm[idx - 1])
    const atEnd = !wholeWordOnly || !isWordChar(map.norm[idx + term.length])
    if (atStart && atEnd) {
      pushSpan(map, spans, idx, term.length)
      from = idx + term.length
    }
    else {
      from = idx + 1
    }
  }
  return spans.length - before
}

function findStemSpans(map: NormalizedMap, stem: string, spans: Span[], stemToken: Stemmer): void {
  let from = 0
  while (from < map.norm.length) {
    const idx = map.norm.indexOf(stem, from)
    if (idx === -1)
      break
    if (!isWordChar(map.norm[idx - 1])) {
      let endIdx = idx + stem.length
      while (endIdx < map.norm.length && isWordChar(map.norm[endIdx]))
        endIdx++
      if (stemToken(map.norm.slice(idx, endIdx)) === stem) {
        pushSpan(map, spans, idx, endIdx - idx)
        from = endIdx
        continue
      }
    }
    from = idx + 1
  }
}

function findTermSpans(map: NormalizedMap, terms: readonly string[], stemToken: Stemmer): Span[] {
  const spans: Span[] = []
  for (const term of terms) {
    if (term.length === 0)
      continue
    const matched = findDirectTermSpans(map, term, spans)
    if (matched === 0 && term.length >= 3) {
      const stem = stemToken(term)
      if (stem !== term)
        findStemSpans(map, stem, spans, stemToken)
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

/** Splits `text` into diacritic-preserving matched/unmatched segments for `query`; a `locale` of French or English marks the inflected forms by that language's rules, any other only the word itself, and no `locale` marks them by the French and English rules together. */
export function highlightMatches(text: string, query: string, locale?: string): HighlightSegment[] {
  if (text.length === 0)
    return []
  const terms = queryTerms(query)
  if (terms.length === 0)
    return [{ text, match: false }]
  const map = buildNormalizedMap(text)
  const spans = findTermSpans(map, terms, locale === undefined ? stemLegacy : stemmerFor(locale))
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
export function renderHighlightedHtml(text: string, query: string, locale?: string): string {
  const segments = highlightMatches(text, query, locale)
  let out = ''
  for (const seg of segments)
    out += seg.match ? `<mark>${escapeHtml(seg.text)}</mark>` : escapeHtml(seg.text)
  return out
}

function scoreFieldForTerm(
  field: PreparedField,
  term: string,
  stem: string,
  weights: FieldWeights,
): number {
  if (field.norm.length === 0)
    return 0
  if (field.tokenSet.has(term))
    return weights.exact
  if (term.length < 3)
    return 0
  for (const tok of field.tokenSet) {
    if (tok.startsWith(term))
      return weights.prefix
  }
  return field.stemSet.has(stem) ? weights.sub : 0
}

function matchesUrlTerm(field: PreparedField, term: string, stem: string): boolean {
  if (field.tokenSet.has(term))
    return true
  if (term.length < 3)
    return false
  for (const tok of field.tokenSet) {
    if (tok.startsWith(term))
      return true
  }
  return field.stemSet.has(stem)
}

function scorePreparedDocument(
  prepared: PreparedDoc,
  bodyScores: readonly Float64Array[],
  docId: number,
  terms: readonly string[],
  stems: readonly string[],
  normPhrase: string,
): { score: number, matchedTerms: string[] } | undefined {
  let total = 0
  const matchedTerms: string[] = []

  for (let t = 0; t < terms.length; t++) {
    const term = terms[t]!
    const stem = stems[t]!
    const termScore = scoreFieldForTerm(prepared.title, term, stem, TITLE_WEIGHTS)
      + scoreFieldForTerm(prepared.headings, term, stem, HEADINGS_WEIGHTS)
      + scoreFieldForTerm(prepared.tags, term, stem, TAGS_WEIGHTS)
      + bodyScores[t]![docId]!
      + (matchesUrlTerm(prepared.url, term, stem) ? 2 : 0)
    if (termScore === 0)
      return undefined
    total += termScore
    matchedTerms.push(term)
  }

  if (prepared.title.norm === normPhrase)
    total += 25
  else if (normPhrase.length >= 3 && prepared.title.norm.includes(normPhrase))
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
export function buildExcerpt(body: string, terms: readonly string[], maxLength = 180, stemToken: Stemmer = stemLegacy): string {
  const clean = body.replace(WHITESPACE_RE, ' ').trim()
  if (clean.length === 0)
    return ''
  if (clean.length <= maxLength)
    return clean

  const map = buildNormalizedMap(clean)
  let firstMatch = -1
  for (const term of terms) {
    let pos = map.norm.indexOf(term)
    if (pos === -1 && term.length >= 3) {
      const stem = stemToken(term)
      if (stem !== term)
        pos = map.norm.indexOf(stem)
    }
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
export function queryIndex(source: SearchIndex, query: string, options?: SearchQueryOptions): SearchHit[] {
  const terms = queryTerms(query)
  if (terms.length === 0)
    return []
  const normPhrase = terms.join(' ')
  const limit = options?.limit ?? 20
  const excerptLength = options?.excerptLength ?? 180

  const { index, docs, stem: stemToken } = getPrepared(source)
  const localeFilter = resolveLocaleFilter(docs, options?.locale)
  const stems = terms.map(term => term.length >= 3 ? stemToken(term) : term)
  const bodyScores = terms.map(term => scoreBodies(index, term, docs.length, stemToken))
  const candidates: Array<{ doc: SearchIndexDocument, score: number, matchedTerms: string[] }> = []
  for (let docId = 0; docId < docs.length; docId++) {
    const prepared = docs[docId]!
    if (localeFilter !== undefined && prepared.localeLower !== localeFilter)
      continue
    const scored = scorePreparedDocument(prepared, bodyScores, docId, terms, stems, normPhrase)
    if (scored === undefined)
      continue
    candidates.push({ doc: prepared.doc, score: scored.score, matchedTerms: scored.matchedTerms })
  }

  candidates.sort((a, b) => b.score - a.score || a.doc.title.localeCompare(b.doc.title) || a.doc.url.localeCompare(b.doc.url))
  const top = limit > 0 ? candidates.slice(0, limit) : candidates
  return top.map(({ doc, score, matchedTerms }) => ({
    url: doc.url,
    title: doc.title,
    excerpt: buildExcerpt(doc.excerpt, terms, excerptLength, stemToken),
    score,
    headings: doc.headings,
    locale: doc.locale,
    matchedTerms,
  }))
}
