// Browser-safe inverted index over page bodies: built once at build time, read by `queryIndex` without ever holding a body.

import type { SearchDocument, SearchIndexDocument, SearchIndexTerms } from './types'
import { extractTokens, normalizeText, WHITESPACE_RE } from './normalize'

/** A term seen more than this many times in one body counts as this many: the body score stops growing at 6 occurrences. */
const MAX_COUNT = 6
const DEFAULT_EXCERPT_STORE = 360

function leadOf(text: string, max: number): string {
  const clean = text.replace(WHITESPACE_RE, ' ').trim()
  if (clean.length <= max)
    return clean
  const space = clean.lastIndexOf(' ', max)
  return clean.slice(0, space > max * 0.6 ? space : max).trimEnd()
}

/** The text a result shows: the lead of the body, else the description, else the headings. */
export function excerptOf(doc: SearchDocument, max = DEFAULT_EXCERPT_STORE): string {
  const source = doc.body.length > 0 ? doc.body : (doc.description ?? doc.headings.join(' — '))
  return leadOf(source, max)
}

export function toIndexDocument(doc: SearchDocument, excerptStore?: number): SearchIndexDocument {
  return {
    url: doc.url,
    title: doc.title,
    headings: doc.headings,
    excerpt: excerptOf(doc, excerptStore),
    locale: doc.locale,
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    ...(doc.tags !== undefined ? { tags: doc.tags } : {}),
  }
}

/**
 * Sorted body vocabulary with, per term, one number per document that holds it:
 * `(gap from the previous document) * 6 + min(count, 6) - 1`, documents ascending.
 */
export function buildTerms(docs: readonly SearchDocument[]): SearchIndexTerms {
  const byTerm = new Map<string, number[]>()
  for (let docId = 0; docId < docs.length; docId++) {
    const counts = new Map<string, number>()
    for (const token of extractTokens(normalizeText(docs[docId]!.body)))
      counts.set(token, (counts.get(token) ?? 0) + 1)
    for (const [token, count] of counts) {
      const list = byTerm.get(token)
      if (list === undefined)
        byTerm.set(token, [docId, count])
      else
        list.push(docId, count)
    }
  }
  const terms = [...byTerm.keys()].sort()
  const postings = terms.map((term) => {
    const flat = byTerm.get(term)!
    const packed: number[] = []
    let previous = 0
    for (let i = 0; i < flat.length; i += 2) {
      packed.push((flat[i]! - previous) * MAX_COUNT + Math.min(flat[i + 1]!, MAX_COUNT) - 1)
      previous = flat[i]!
    }
    return packed
  })
  return { terms, postings }
}

/** How well `term` matches the body of each document: 3 for a token, 2 for a token prefix, 1 inside a token, plus 0.4 per further token hit up to 2; 0 where it does not occur. */
export function scoreBodies(index: SearchIndexTerms, term: string, docCount: number): Float64Array {
  const best = new Uint8Array(docCount)
  const hits = new Uint32Array(docCount)
  const { terms, postings } = index
  for (let k = 0; k < terms.length; k++) {
    const token = terms[k]!
    if (!token.includes(term))
      continue
    const grade = token === term ? 3 : token.startsWith(term) ? 2 : 1
    let docId = 0
    for (const packed of postings[k]!) {
      docId += Math.floor(packed / MAX_COUNT)
      if (grade > best[docId]!)
        best[docId] = grade
      if (grade > 1)
        hits[docId]! += (packed % MAX_COUNT) + 1
    }
  }
  const scores = new Float64Array(docCount)
  for (let d = 0; d < docCount; d++) {
    if (best[d] !== 0)
      scores[d] = best[d]! + (hits[d]! > 1 ? Math.min(2, (hits[d]! - 1) * 0.4) : 0)
  }
  return scores
}
