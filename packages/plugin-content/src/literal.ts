// Safe recursive-descent JSON5-literal parser for embedded Markdown component props.
// Supports objects (unquoted/quoted keys, trailing commas), arrays (trailing commas),
// single/double-quoted strings, numbers (sign, float, exponent, hex), booleans, null, undefined.
// Rejects all arbitrary JS expressions (calls, operators, identifiers, templates, etc.).

interface Cursor {
  readonly src: string
  i: number
}

const IDENT_PART = /[A-Za-z0-9_$]/

function skipWsAndComments(c: Cursor): void {
  const { src } = c
  const len = src.length
  while (c.i < len) {
    const ch = src[c.i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      c.i++
      continue
    }
    if (ch === '/' && src[c.i + 1] === '/') {
      c.i += 2
      while (c.i < len && src[c.i] !== '\n') c.i++
      continue
    }
    if (ch === '/' && src[c.i + 1] === '*') {
      c.i += 2
      const end = src.indexOf('*/', c.i)
      if (end === -1)
        throw new SyntaxError('Unterminated block comment')
      c.i = end + 2
      continue
    }
    break
  }
}

const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' }

function readHexEscape(c: Cursor): string {
  const hex = c.src.slice(c.i, c.i + 2)
  if (!/^[0-9a-fA-F]{2}$/.test(hex))
    throw new SyntaxError('Invalid hex escape')
  c.i += 2
  return String.fromCharCode(Number.parseInt(hex, 16))
}

function readUnicodeEscape(c: Cursor): string {
  const { src } = c
  if (src[c.i] === '{') {
    const close = src.indexOf('}', c.i + 1)
    if (close === -1)
      throw new SyntaxError('Unterminated unicode escape')
    const hex = src.slice(c.i + 1, close)
    if (!/^[0-9a-fA-F]+$/.test(hex))
      throw new SyntaxError('Invalid unicode escape')
    c.i = close + 1
    return String.fromCodePoint(Number.parseInt(hex, 16))
  }
  const hex = src.slice(c.i, c.i + 4)
  if (!/^[0-9a-fA-F]{4}$/.test(hex))
    throw new SyntaxError('Invalid unicode escape')
  c.i += 4
  return String.fromCharCode(Number.parseInt(hex, 16))
}

// The text one escape stands for, the cursor just past the backslash.
function readEscape(c: Cursor): string {
  if (c.i >= c.src.length)
    throw new SyntaxError('Unterminated string escape')
  const esc = c.src[c.i++]!
  if (esc === '\r') {
    if (c.src[c.i] === '\n')
      c.i++
    return ''
  }
  if (esc === 'x')
    return readHexEscape(c)
  if (esc === 'u')
    return readUnicodeEscape(c)
  return SIMPLE_ESCAPES[esc] ?? esc
}

function parseString(c: Cursor, quote: string): string {
  const { src } = c
  c.i++ // skip opening quote
  let out = ''
  while (c.i < src.length) {
    const ch = src[c.i]!
    if (ch === quote) {
      c.i++
      return out
    }
    if (ch === '\\') {
      c.i++
      out += readEscape(c)
      continue
    }
    if (ch === '\n' || ch === '\r')
      throw new SyntaxError('Unescaped newline in string')
    out += ch
    c.i++
  }
  throw new SyntaxError('Unterminated string literal')
}

function skipDigits(c: Cursor, digit: RegExp): boolean {
  const start = c.i
  while (c.i < c.src.length && digit.test(c.src[c.i]!)) c.i++
  return c.i > start
}

function parseNumber(c: Cursor): number {
  const { src } = c
  const start = c.i
  if (src[c.i] === '+' || src[c.i] === '-')
    c.i++
  if (src[c.i] === '0' && (src[c.i + 1] === 'x' || src[c.i + 1] === 'X')) {
    c.i += 2
    const hexStart = c.i
    if (!skipDigits(c, /[0-9a-fA-F]/))
      throw new SyntaxError('Invalid hex number')
    const sign = src[start] === '-' ? -1 : 1
    return sign * Number.parseInt(src.slice(hexStart, c.i), 16)
  }
  let hasDigits = skipDigits(c, /[0-9]/)
  if (src[c.i] === '.') {
    c.i++
    hasDigits = skipDigits(c, /[0-9]/) || hasDigits
  }
  if (!hasDigits)
    throw new SyntaxError('Invalid number')
  if (src[c.i] === 'e' || src[c.i] === 'E') {
    c.i++
    if (src[c.i] === '+' || src[c.i] === '-')
      c.i++
    if (!skipDigits(c, /[0-9]/))
      throw new SyntaxError('Invalid exponent')
  }
  const num = Number(src.slice(start, c.i))
  if (Number.isNaN(num))
    throw new SyntaxError('Invalid number')
  return num
}

function parseArray(c: Cursor): unknown[] {
  c.i++ // skip '['
  const arr: unknown[] = []
  while (true) {
    skipWsAndComments(c)
    if (c.i >= c.src.length)
      throw new SyntaxError('Unterminated array')
    if (c.src[c.i] === ']') {
      c.i++
      return arr
    }
    arr.push(parseValue(c))
    skipWsAndComments(c)
    if (c.src[c.i] === ',') {
      c.i++
      continue
    }
    if (c.src[c.i] === ']') {
      c.i++
      return arr
    }
    throw new SyntaxError('Expected "," or "]" in array')
  }
}

function parseObjectKey(c: Cursor): string {
  const ch = c.src[c.i]!
  if (ch === '"' || ch === '\'')
    return parseString(c, ch)
  if (!/[A-Za-z_$]/.test(ch))
    throw new SyntaxError('Expected object key')
  const keyStart = c.i
  while (c.i < c.src.length && IDENT_PART.test(c.src[c.i]!)) c.i++
  return c.src.slice(keyStart, c.i)
}

function parseObject(c: Cursor): Record<string, unknown> {
  c.i++ // skip '{'
  const obj: Record<string, unknown> = {}
  while (true) {
    skipWsAndComments(c)
    if (c.i >= c.src.length)
      throw new SyntaxError('Unterminated object')
    if (c.src[c.i] === '}') {
      c.i++
      return obj
    }
    const key = parseObjectKey(c)
    skipWsAndComments(c)
    if (c.src[c.i] !== ':')
      throw new SyntaxError('Expected ":" after object key')
    c.i++
    const val = parseValue(c)
    if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
      Object.defineProperty(obj, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    skipWsAndComments(c)
    if (c.src[c.i] === ',') {
      c.i++
      continue
    }
    if (c.src[c.i] === '}') {
      c.i++
      return obj
    }
    throw new SyntaxError('Expected "," or "}" in object')
  }
}

const KEYWORDS: readonly (readonly [string, unknown])[] = [['true', true], ['false', false], ['null', null], ['undefined', undefined]]

function parseValue(c: Cursor): unknown {
  skipWsAndComments(c)
  const { src } = c
  if (c.i >= src.length)
    throw new SyntaxError('Unexpected end of literal')
  const ch = src[c.i]!
  if (ch === '"' || ch === '\'')
    return parseString(c, ch)
  if (ch === '[')
    return parseArray(c)
  if (ch === '{')
    return parseObject(c)
  if (ch === '-' || ch === '+' || ch === '.' || (ch >= '0' && ch <= '9'))
    return parseNumber(c)
  for (const [word, value] of KEYWORDS) {
    if (src.startsWith(word, c.i) && !IDENT_PART.test(src[c.i + word.length] ?? '')) {
      c.i += word.length
      return value
    }
  }
  throw new SyntaxError(`Unsupported non-literal expression at offset ${c.i}`)
}

export function parseLiteralValue(src: string): unknown {
  const c: Cursor = { src, i: 0 }
  const value = parseValue(c)
  skipWsAndComments(c)
  if (c.i !== src.length)
    throw new SyntaxError(`Unexpected trailing token at offset ${c.i}`)
  return value
}
