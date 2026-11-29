// The CSS text of a style object, shared by the server and the browser so both render the same declarations.

// Properties that take a bare number; any other number gets `px`.
const UNITLESS = new Set([
  'animation-iteration-count', 'aspect-ratio', 'border-image-outset', 'border-image-slice', 'border-image-width',
  'column-count', 'columns', 'fill-opacity', 'flex', 'flex-grow', 'flex-shrink', 'flood-opacity', 'font-weight',
  'grid-area', 'grid-column', 'grid-column-end', 'grid-column-start', 'grid-row', 'grid-row-end', 'grid-row-start',
  'line-clamp', '-webkit-line-clamp', 'line-height', 'opacity', 'order', 'orphans', 'scale', 'stop-opacity',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'stroke-opacity', 'stroke-width', 'tab-size',
  'widows', 'z-index', 'zoom',
])
const UPPER = /[A-Z]/g
const MS_PREFIX = /^ms[A-Z]/

// `backgroundColor` becomes `background-color` and `msTransform` `-ms-transform`; a custom property keeps its case.
function cssName(key: string): string {
  if (key.startsWith('--'))
    return key
  const name = key.replace(UPPER, c => `-${c.toLowerCase()}`)
  return MS_PREFIX.test(key) ? `-${name}` : name
}

const PROPERTY_NAME = /^-{0,2}[a-z][\w-]*$/i

// Whether `value` stays one declaration value: a `;`, `{` or `}` outside quotes and parentheses, a comment, a raw newline, or a quote or parenthesis left open would end it and let the rest add declarations.
function isOneValue(value: string): boolean {
  let depth = 0
  let quote = ''
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!
    if (c === '\\')
      i++
    else if (c === '\n' || c === '\r' || c === '\f')
      return false
    else if (quote !== '')
      quote = c === quote ? '' : quote
    else if (c === '"' || c === '\'')
      quote = c
    else if (c === '/' && value[i + 1] === '*')
      return false
    else if (c === '(')
      depth++
    else if (c === ')' && --depth < 0)
      return false
    else if (depth === 0 && (c === ';' || c === '{' || c === '}'))
      return false
  }
  return quote === '' && depth === 0
}

/** The CSS text of a style object. A declaration that could not stay one is dropped, as a browser drops an invalid one: a key that is not a property name, a non-finite number, a string value `isOneValue` refuses. */
export function styleText(style: Record<string, unknown>): string {
  let out = ''
  for (const [key, value] of Object.entries(style)) {
    if (value == null || value === '' || value === false || !PROPERTY_NAME.test(key))
      continue
    if (typeof value === 'number' ? !Number.isFinite(value) : !isOneValue(String(value)))
      continue
    const name = cssName(key)
    const px = typeof value === 'number' && !name.startsWith('--') && !UNITLESS.has(name)
    out += `${name}:${value}${px ? 'px' : ''};`
  }
  return out
}
