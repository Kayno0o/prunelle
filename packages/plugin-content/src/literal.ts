// Safe JSON5-literal parser for embedded Markdown component props, backed by Bun.JSON5.parse.
// Strips prototype-pollution keys recursively and accepts top-level `undefined`.

interface BunWithJson5 {
  readonly JSON5: {
    parse(text: string): unknown
  }
}

const json5Parse = (Bun as typeof Bun & BunWithJson5).JSON5.parse
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const IDENT_PART = /[A-Za-z0-9_$]/

function skipWsAndComments(src: string, start: number): number {
  let i = start
  const len = src.length
  while (i < len) {
    const ch = src[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < len && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end === -1)
        throw new SyntaxError('Unterminated block comment')
      i = end + 2
      continue
    }
    break
  }
  return i
}

function isUndefinedLiteral(src: string): boolean {
  const start = skipWsAndComments(src, 0)
  if (!src.startsWith('undefined', start))
    return false
  const after = start + 'undefined'.length
  if (after < src.length && IDENT_PART.test(src[after]!))
    return false
  return skipWsAndComments(src, after) === src.length
}

function sanitizeLiteral(value: unknown): unknown {
  if (value === null || typeof value !== 'object')
    return value
  if (Array.isArray(value))
    return value.map(sanitizeLiteral)
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (!FORBIDDEN_KEYS.has(key))
      out[key] = sanitizeLiteral(entry)
  }
  return out
}

export function parseLiteralValue(src: string): unknown {
  if (isUndefinedLiteral(src))
    return undefined
  return sanitizeLiteral(json5Parse(src))
}
