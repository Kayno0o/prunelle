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

/** The bytes `start` to `end` (inclusive) of a streamed body, read no further than `end`: the rest of the source is cancelled, so a range near the start of a large file costs only what precedes it. */
export function sliceStream(source: ReadableStream<Uint8Array>, start: number, end: number): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  let at = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          return
        }
        const from = Math.max(start - at, 0)
        const to = Math.min(end + 1 - at, value.byteLength)
        at += value.byteLength
        if (from < to)
          controller.enqueue(value.subarray(from, to))
        if (at > end) {
          controller.close()
          await reader.cancel()
          return
        }
        if (from < to)
          return
      }
    },
    async cancel(reason) {
      await reader.cancel(reason)
    },
  })
}
