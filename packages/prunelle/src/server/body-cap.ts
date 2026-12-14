import { cancelQuietly } from './discard'
import { wantsJson } from './http'

/** Thrown by a capped body once a reader takes more than its cap, answered with a 413. */
export class BodyTooLargeError extends Error {
  constructor() {
    super('prunelle: the request body is larger than maxRequestBodySize')
  }
}

/** The 413 for a body past its cap, or the 400 for one whose upload broke off. */
export function bodyRefusal(request: Request, aborted = false): Response {
  const status = aborted ? 400 : 413
  const message = aborted ? 'Bad Request' : 'Payload Too Large'
  return wantsJson(request)
    ? Response.json({ ok: false, status, error: message }, { status })
    : new Response(message, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
}

// Unlike enforceRequestBodyLimit, nothing is read here: a 404 or 405 answered without reading the body never pulls it, and a handler that reads past the cap gets BodyTooLargeError.
export function capRequestBody(request: Request, maxBytes: number): Request | undefined {
  if (Number(request.headers.get('content-length')) > maxBytes)
    return undefined
  const body = request.body
  if (body === null || request.method === 'GET' || request.method === 'HEAD')
    return request
  const headers = new Headers(request.headers)
  // Taken on the first read only: Bun marks a body used as soon as a reader is taken.
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let total = 0
  const capped = new ReadableStream<Uint8Array>({
    async pull(controller) {
      reader ??= body.getReader()
      const read = await reader.read()
      if (read.done) {
        controller.close()
        return
      }
      total += read.value.byteLength
      if (total > maxBytes) {
        await cancelQuietly(reader)
        controller.error(new BodyTooLargeError())
        return
      }
      controller.enqueue(read.value)
    },
    cancel: reason => (reader ?? body).cancel(reason),
  }, { highWaterMark: 0 })
  return new Request(request.url, { method: request.method, headers, body: capped, signal: request.signal })
}
