// Browser-safe text folding, French elision stripping, and per-language stemming shared by the index builder and the query engine.

const COMBINING_MARKS_RE = /[̀-ͯ]/g
const TOKEN_RE = /[\p{L}\p{N}]+/gu
const ASCII_TOKEN_RE = /[a-z0-9]+/g
// Strip French elision prefixes (l', d', qu', c', s', n', j', m', t' with straight or curly apostrophe) at word starts.
const FR_ELISION_RE = /(?<![\p{L}\p{N}])(?:qu|[cdjlmnst])['\u2019](?=[\p{L}\p{N}])/giu
export const WHITESPACE_RE = /\s+/g
const LIGATURE_RE = /[æÆœŒßøØłŁđĐ]/g
const DOUBLED_CONSONANT_RE = /([bdfglmnprt])\1$/
const ES_AFTER_SIBILANT_RE = /(?:ch|sh|x|ss|zz|us|is|as|os)es$/
const KEEP_S_RE = /(?:ss|us|is|as|os)$/
const CONSONANT_IES_RE = /[^aeiouy]ies$/
const CONSONANT_Y_RE = /[^aeiouy]y$/
const CONSONANT_IE_RE = /[^aeiouy]ie$/
const VOWEL_RE = /[aeiouy]/
const LOCALE_SEPARATOR_RE = /[-_]/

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

/** The alphanumeric runs of already normalized text (French elision prefixes stripped), repeats kept. */
export function extractTokens(norm: string): string[] {
  if (norm.length === 0)
    return []
  const cleaned = norm.includes('\'') || norm.includes('\u2019')
    ? norm.replace(FR_ELISION_RE, '')
    : norm
  const re = hasNonAscii(cleaned) ? TOKEN_RE : ASCII_TOKEN_RE
  return cleaned.match(re) ?? []
}

export type Stemmer = (word: string) => string

const keepWord: Stemmer = word => word

/** The stemmer for a locale such as `fr` or `en-GB`: French and English have one, any other language is left unstemmed. */
export function stemmerFor(locale: string | undefined): Stemmer {
  const lang = locale?.trim().toLowerCase().split(LOCALE_SEPARATOR_RE, 1)[0]
  if (lang === 'fr')
    return stemFrench
  if (lang === 'en')
    return stemEnglish
  return keepWord
}

// Each stemmer returns a prefix of `word` (at least 3 chars for words >= 4 chars), so every token sharing a stem lives in one contiguous prefix range of the sorted vocabulary.
function stemFrench(word: string): string {
  if (word.length < 4)
    return word
  let s = word
  if (s.length >= 5 && s.endsWith('eaux'))
    return s.slice(0, -1)
  if (s.length >= 5 && s.endsWith('aux'))
    return s.slice(0, -2)
  if (s.endsWith('eux') || s.endsWith('oux'))
    return s.slice(0, -1)
  if (s.endsWith('s') && !KEEP_S_RE.test(s))
    s = s.slice(0, -1)
  if (s.length >= 5 && s.endsWith('al'))
    return s.slice(0, -1)
  if (s.length >= 6 && s.endsWith('ee'))
    return s.slice(0, -2)
  if (s.length >= 5 && s.endsWith('er'))
    return s.slice(0, -2)
  if (s.length >= 5 && s.endsWith('e'))
    return s.slice(0, -1)
  return s
}

// Plurals, -ing, -ed and a final -e: light on purpose, so `server` and `header` stay whole.
function stemEnglish(word: string): string {
  if (word.length < 4)
    return word
  let s = word
  if (s.length >= 6 && CONSONANT_IES_RE.test(s))
    return s.slice(0, -3)
  if (s.length >= 5 && ES_AFTER_SIBILANT_RE.test(s))
    s = s.slice(0, -2)
  else if (s.endsWith('s') && !KEEP_S_RE.test(s))
    s = s.slice(0, -1)
  if (s.length >= 4 && CONSONANT_Y_RE.test(s))
    return s.slice(0, -1)
  if (s.length >= 5 && CONSONANT_IE_RE.test(s))
    return s.slice(0, -2)
  if (s.length >= 6 && s.endsWith('ing') && VOWEL_RE.test(s.slice(0, -3)))
    s = undouble(s.slice(0, -3))
  else if (s.length >= 5 && s.endsWith('ed'))
    s = undouble(s.slice(0, -2))
  if (s.length >= 5 && s.endsWith('e'))
    return s.slice(0, -1)
  return s
}

/** The French and English rules together, as every text was stemmed before the stemmer followed the index language: what the highlight helpers use when no locale is passed, so an app's own results UI keeps marking inflected forms. */
export function stemLegacy(word: string): string {
  if (word.length < 4)
    return word
  let s = word
  if (s.length >= 5 && s.endsWith('eaux'))
    return s.slice(0, -1)
  if (s.length >= 5 && s.endsWith('aux'))
    return s.slice(0, -2)
  if (s.endsWith('eux') || s.endsWith('oux'))
    return s.slice(0, -1)
  if (s.length >= 6 && CONSONANT_IES_RE.test(s))
    return s.slice(0, -3)
  if (s.length >= 5 && ES_AFTER_SIBILANT_RE.test(s))
    s = s.slice(0, -2)
  else if (s.endsWith('s') && !KEEP_S_RE.test(s))
    s = s.slice(0, -1)
  if (s.length >= 5 && s.endsWith('al'))
    return s.slice(0, -1)
  if (s.length >= 4 && CONSONANT_Y_RE.test(s))
    return s.slice(0, -1)
  if (s.length >= 5 && CONSONANT_IE_RE.test(s))
    return s.slice(0, -2)
  if (s.length >= 6 && s.endsWith('ing'))
    s = undouble(s.slice(0, -3))
  else if (s.length >= 5 && s.endsWith('ed'))
    s = undouble(s.slice(0, -2))
  if (s.length >= 6 && s.endsWith('ee'))
    return s.slice(0, -2)
  if (s.length >= 5 && (s.endsWith('er') || s.endsWith('e')))
    return s.slice(0, s.endsWith('er') ? -2 : -1)
  return s
}

function undouble(stem: string): string {
  return stem.length >= 4 && DOUBLED_CONSONANT_RE.test(stem) ? stem.slice(0, -1) : stem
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
