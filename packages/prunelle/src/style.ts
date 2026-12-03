// The CSS text of a style object, shared by the server and the browser so both render the same declarations.

// Properties that take a bare number; any other number gets `px`.
const UNITLESS = /* @__PURE__ */ new Set([
  'animation-iteration-count', 'aspect-ratio', 'border-image-outset', 'border-image-slice', 'border-image-width',
  'box-flex', 'box-flex-group', 'box-ordinal-group', 'column-count', 'columns', 'fill-opacity', 'flex',
  'flex-grow', 'flex-negative', 'flex-order', 'flex-positive', 'flex-shrink', 'flood-opacity', 'font-weight',
  'grid-area', 'grid-column', 'grid-column-end', 'grid-column-span', 'grid-column-start', 'grid-row',
  'grid-row-end', 'grid-row-span', 'grid-row-start', 'line-clamp', 'line-height', 'opacity', 'order', 'orphans',
  'scale', 'stop-opacity', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'stroke-opacity',
  'stroke-width', 'tab-size', 'widows', 'z-index', 'zoom',
])
const UPPER = /[A-Z]/g
const MS_PREFIX = /^ms[A-Z]/
const VENDOR = /^-(?:webkit|moz|ms|o)-/

// `backgroundColor` becomes `background-color` and `msTransform` `-ms-transform`; a custom property keeps its case.
function cssName(key: string): string {
  if (key.startsWith('--'))
    return key
  const name = key.replace(UPPER, c => `-${c.toLowerCase()}`)
  return MS_PREFIX.test(key) ? `-${name}` : name
}

const PROPERTY_NAME = /^(?:--[\w-\u00A0-\uFFFF]+|-?[a-z][\w-]*)$/i

const NL = /[\n\r\f]/
const URL_FN = /(?:^|[^\w-])url$/i
// After `url(`, either a quoted string opener (group 1) or a valid unquoted `<url-token>` through `)` (disjoint branches: linear time).
const UNQUOTED_URL = /[ \t]*(?:(["'])|(?:\\[^\n\r\f]|[^"'(){}\u0000-\u0020\u007F\\])*[ \t]*\))/y

// Whether `value` stays one declaration value: a `;`, `{` or `}` outside quotes and parentheses, a comment, a raw newline, a trailing/newline escape, an unquoted bad-url, or a quote or parenthesis left open would end it and let the rest add declarations.
function isOneValue(value: string): boolean {
  let depth = 0
  let quote = ''
  let esc = false
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!
    if (c === '\\') {
      if (++i >= value.length || NL.test(value[i]!))
        return false
      esc = true
    }
    else if (NL.test(c)) {
      return false
    }
    else if (quote !== '') {
      quote = c === quote ? '' : quote
    }
    else if (c === '"' || c === '\'') {
      quote = c
      esc = false
    }
    else if (c === '/' && value[i + 1] === '*') {
      return false
    }
    else if (c === '(') {
      const checkUrl = esc || URL_FN.test(value.slice(0, i))
      esc = false
      if (checkUrl) {
        UNQUOTED_URL.lastIndex = i + 1
        const m = UNQUOTED_URL.exec(value)
        if (m === null || (m[1] === undefined && m[0].includes('/*')))
          return false
        if (m[1] === undefined) {
          i = UNQUOTED_URL.lastIndex - 1
          continue
        }
      }
      depth++
    }
    else if (c === ')' && --depth < 0) {
      return false
    }
    else if (depth === 0 && (c === ';' || c === '{' || c === '}')) {
      return false
    }
    else if (',);{}'.includes(c)) {
      esc = false
    }
  }
  return quote === '' && depth === 0
}

/** Iterates valid CSS property-value pairs of a style object, dropping any declaration that could not stay one. */
export function eachStyleProp(style: Record<string, unknown>, fn: (name: string, value: string) => void): void {
  for (const [key, value] of Object.entries(style)) {
    if (value == null || value === '' || value === false || !PROPERTY_NAME.test(key))
      continue
    if (typeof value === 'number' ? !Number.isFinite(value) : !isOneValue(String(value)))
      continue
    const name = cssName(key)
    const px = typeof value === 'number' && !name.startsWith('--') && !UNITLESS.has(name.replace(VENDOR, ''))
    fn(name, `${value}${px ? 'px' : ''}`)
  }
}

/** The CSS text of a style object. A declaration that could not stay one is dropped, as a browser drops an invalid one: a key that is not a property name, a non-finite number, a string value `isOneValue` refuses. */
export function styleText(style: Record<string, unknown>): string {
  let out = ''
  eachStyleProp(style, (name, value) => {
    out += `${name}:${value};`
  })
  return out
}
