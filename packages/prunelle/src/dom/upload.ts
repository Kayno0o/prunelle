// Loaded by an action stub only when a `useAction` form's `progress` is read, to send a FormData holding a `File` because `fetch` reports no upload progress: a page that never reads it ships none of it.

/** Posts a FormData holding a `File` with XMLHttpRequest, calling `onProgress` with the fraction sent (0 to 1), then 0 once it answers, and answers as `fetch` would; any other body goes through `fetch`. */
export function upload(url: string, init: RequestInit, onProgress: (fraction: number) => void): Promise<Response> {
  const body = init.body
  if (!(body instanceof FormData) || ![...body.values()].some(v => typeof v != 'string'))
    return fetch(url, init)
  const headers = init.headers as Record<string, string>
  return new Promise<Response>((resolve, reject) => {
    const signal = init.signal
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => xhr.abort()
    const end = <T>(settle: (value: T) => void, value: T) => {
      signal?.removeEventListener('abort', onAbort)
      onProgress(0)
      settle(value)
    }
    const xhr = new XMLHttpRequest()
    signal?.addEventListener('abort', onAbort, { once: true })
    xhr.open('POST', url)
    xhr.responseType = 'arraybuffer'
    for (const name in headers)
      xhr.setRequestHeader(name, headers[name]!)
    xhr.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total)
    xhr.onerror = xhr.ontimeout = () => end(reject, new Error('Network error'))
    xhr.onabort = () => end(reject, signal?.aborted ? (signal.reason ?? new DOMException('Aborted', 'AbortError')) : new Error('Network error'))
    xhr.onload = () => {
      // XHR follows redirects without telling: an answer from another URL is one, which `fetch` with `redirect: 'manual'` refuses.
      if (xhr.responseURL && xhr.responseURL !== new URL(url, location.href).href)
        return end(reject, new Error('Unexpected redirect'))
      const res = new Response([204, 205, 304].includes(xhr.status) ? null : xhr.response as ArrayBuffer, { status: xhr.status, statusText: xhr.statusText })
      for (const line of xhr.getAllResponseHeaders().trim().split(/\r?\n/)) {
        const at = line.indexOf(':')
        if (at > 0)
          res.headers.append(line.slice(0, at), line.slice(at + 1).trim())
      }
      end(resolve, res)
    }
    xhr.send(body)
  })
}
