// Serialize island props to JSON, using a fast plain-JSON check to skip JSON.stringify's JS replacer callback.

const RAW_HTML = Symbol.for('pru.html')

function isRawHtmlValue(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[RAW_HTML] === true && '__html' in value
}

function isPlainContainer(value: object, depth: number): boolean {
  if (depth > 32)
    return false
  const next = depth + 1
  if (Array.isArray(value)) {
    for (let i = 0, len = value.length; i < len; i++) {
      const el = value[i]
      if (typeof el === 'string' || typeof el === 'boolean' || el === null)
        continue
      if (typeof el === 'number') {
        if (el - el !== 0 || (el === 0 && 1 / el < 0))
          return false
        continue
      }
      if (typeof el !== 'object' || !isPlainContainer(el, next))
        return false
    }
    return true
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null)
    return false
  const rec = value as Record<PropertyKey, unknown>
  if (rec.__k !== undefined || rec[RAW_HTML] === true || (rec.peek !== undefined && 'value' in rec))
    return false
  for (const key in rec) {
    if (!Object.hasOwn(rec, key))
      continue
    const entry = rec[key]
    if (typeof entry === 'string' || typeof entry === 'boolean' || entry === null || entry === undefined)
      continue
    if (typeof entry === 'number') {
      if (entry - entry !== 0 || (entry === 0 && 1 / entry < 0))
        return false
      continue
    }
    if (typeof entry !== 'object' || !isPlainContainer(entry, next))
      return false
  }
  return true
}

export function serializeIslandProps(props: Record<string, unknown>): string {
  if (isPlainContainer(props, 0))
    return JSON.stringify(props)
  return JSON.stringify(props, function (this: Record<string, unknown>, key: string, value: unknown) {
    const orig = key !== '' && this != null && typeof this === 'object' ? this[key] : value
    if (orig === undefined)
      return Array.isArray(this) ? { __k: 'u', v: 0 } : value
    if (typeof orig === 'number') {
      if (!Number.isFinite(orig))
        return { __k: 'N', v: String(orig) }
      if (Object.is(orig, -0))
        return { __k: 'N', v: '-0' }
      return value
    }
    if (orig instanceof Date)
      return { __k: 'D', v: Number.isNaN(orig.getTime()) ? 'NaN' : orig.toISOString() }
    if (orig instanceof Set)
      return { __k: 'S', v: [...orig] }
    if (orig instanceof Map)
      return { __k: 'M', v: [...orig.entries()] }
    if (orig instanceof URL)
      return { __k: 'U', v: orig.href }
    if (orig instanceof RegExp)
      return { __k: 'R', v: [orig.source, orig.flags] }
    if (typeof orig === 'bigint')
      return { __k: 'B', v: orig.toString() }
    if (isRawHtmlValue(orig))
      throw new TypeError(`prunelle: island prop "${key}" is server-rendered JSX, which cannot reach the browser; pass it as children, or build it inside the island.`)
    if (typeof orig === 'function')
      throw new TypeError(`prunelle: island prop "${key}" is a function, which cannot reach the browser; define it inside the island, or import it there.`)
    if (typeof orig === 'object' && orig !== null && 'peek' in orig && 'value' in orig)
      throw new TypeError(`prunelle: island prop "${key}" is a signal; pass ${key}.value, or import the signal in the island from a shared module.`)
    if (typeof orig === 'object' && orig !== null && !Array.isArray(orig)) {
      const proto = Object.getPrototypeOf(orig) as { constructor?: { name?: string } } | null
      if (proto !== Object.prototype && proto !== null) {
        const typeName = proto?.constructor?.name || 'Object'
        const propName = key ? `"${key}"` : '(root)'
        throw new TypeError(`prunelle: island prop ${propName} (${typeName}) cannot be serialized to the browser; pass a plain object, array, primitive, Date, Map, Set, URL, RegExp, or BigInt.`)
      }
      if (Object.hasOwn(orig, '__k'))
        return { __k: 'O', v: Object.entries(orig).filter(([, x]) => x !== undefined) }
    }
    return value
  })
}
