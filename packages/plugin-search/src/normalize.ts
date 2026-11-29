// Browser-safe text folding shared by the index builder and the query engine: lowercase, no diacritics, Latin ligatures spelled out.

const COMBINING_MARKS_RE = /[̀-ͯ]/g
const TOKEN_RE = /[\p{L}\p{N}]+/gu
const ASCII_TOKEN_RE = /[a-z0-9]+/g
export const WHITESPACE_RE = /\s+/g
const LIGATURE_RE = /[æÆœŒßøØłŁđĐ]/g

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

export function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7F)
      return true
  }
  return false
}

export function normalizeChar(ch: string): string {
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

/** The alphanumeric runs of already normalized text, repeats kept. */
export function extractTokens(norm: string): string[] {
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
