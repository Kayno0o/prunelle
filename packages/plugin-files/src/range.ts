// One `Range: bytes=a-b` of a served file. Several ranges, another unit and a malformed header are ignored, as RFC 9110 allows, and the whole file is sent.

const RANGE_RE = /^bytes=(\d*)-(\d*)$/

export type ByteRange = { start: number, end: number } | 'unsatisfiable'

/** The inclusive byte range a `Range` header asks of a file of `size` bytes, or undefined when the file is to be sent whole. */
export function parseByteRange(header: string | null, size: number): ByteRange | undefined {
  const match = header === null ? null : RANGE_RE.exec(header.trim())
  if (match === null)
    return undefined
  const [, first = '', last = ''] = match
  if (first === '') {
    // `bytes=-n`: the last n bytes.
    if (last === '')
      return undefined
    const count = Number(last)
    return count === 0 || size === 0 ? 'unsatisfiable' : { start: Math.max(0, size - count), end: size - 1 }
  }
  const start = Number(first)
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1)
  if (last !== '' && Number(last) < start)
    return undefined
  return start >= size ? 'unsatisfiable' : { start, end }
}
