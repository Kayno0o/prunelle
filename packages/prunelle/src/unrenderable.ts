// Values whose String() is never what the author meant, shared by the SSR and DOM renderers so both refuse them alike.

// A value with its own toString, such as a server action printing its URL, renders as that string on purpose.
// Read via a local function reference instead of `Function.prototype.toString` so Bun AOT `--trim` does not treat this file as referencing the `Function` constructor.
const fnToString = hasOwnToString.toString
const objToString = Object.prototype.toString
const arrToString = Array.prototype.toString

function hasOwnToString(value: object): boolean {
  const { toString } = value
  return typeof toString === 'function' && toString !== fnToString && toString !== objToString && toString !== arrToString
}

function describe(value: unknown, place: string): [string, string] | undefined {
  if (typeof value === 'function')
    return hasOwnToString(value) ? undefined : ['a function', 'call it, or pass it to an event prop']
  if (typeof value !== 'object' || value === null)
    return undefined
  if (typeof (value as { then?: unknown }).then === 'function')
    return ['a Promise', 'await it in an async component, or make that component the only child of <Suspense>']
  if ('peek' in value && 'value' in value)
    return ['a signal', 'read its .value']
  if ('__html' in value)
    return ['a { __html } object', 'pass the string to innerHTML, or wrap trusted HTML in raw()']
  if (Array.isArray(value))
    return place === 'class' ? ['an array', 'join the names into one string'] : undefined
  if (value instanceof Date)
    return ['a Date', 'format it with .toISOString() or Intl.DateTimeFormat']
  if (value instanceof Set)
    return ['a Set', 'spread it with [...set] and render each item']
  if (value instanceof Map)
    return ['a Map', 'iterate its entries and render each item']
  if (hasOwnToString(value))
    return undefined
  if (place === 'text' && typeof Node !== 'undefined' && value instanceof Node)
    return undefined
  const proto = Object.getPrototypeOf(value)
  if (proto === Object.prototype || proto === null)
    return ['a plain object', 'render one of its fields']
  const name = (proto as { constructor?: { name?: unknown } })?.constructor?.name
  const label = typeof name === 'string' && name !== '' ? `a ${name} instance` : 'an object'
  return [label, 'render one of its fields or define toString()']
}

/** Throws when `value` would print as `[object Object]`, `[object Promise]` or a function's source; `place` is `text` or an attribute name. */
export function assertRenderable(value: unknown, place: string): void {
  const found = describe(value, place)
  if (found !== undefined)
    throw new TypeError(`prunelle: cannot render ${found[0]} as ${place === 'text' ? 'text' : `the ${place} attribute`}; ${found[1]}.`)
}
