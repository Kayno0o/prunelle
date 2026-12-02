// Loaded by an action stub only to send a FormData holding a `File` for a `useAction` form, because `fetch` reports no upload progress: a page that never uploads ships none of it.

/** Posts `body` with XMLHttpRequest, calling `onProgress` with the fraction sent (0 to 1), and answers as `fetch` would. */
export function upload(url: string, headers: Record<string, string>, body: FormData, onProgress: (fraction: number) => void): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    xhr.responseType = 'arraybuffer'
    for (const name in headers)
      xhr.setRequestHeader(name, headers[name]!)
    xhr.upload.onprogress = e => e.lengthComputable && onProgress(e.loaded / e.total)
    xhr.onerror = xhr.ontimeout = xhr.onabort = () => reject(new Error('Network error'))
    xhr.onload = () => {
      const res = new Response(xhr.status === 204 || xhr.status === 205 ? null : xhr.response as ArrayBuffer, { status: xhr.status, statusText: xhr.statusText })
      for (const line of xhr.getAllResponseHeaders().trim().split(/\r?\n/)) {
        const at = line.indexOf(':')
        if (at > 0)
          res.headers.append(line.slice(0, at), line.slice(at + 1).trim())
      }
      resolve(res)
    }
    xhr.send(body)
  })
}
