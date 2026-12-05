// Browser speculation-rules prerender/prefetch activation beacon, Vary: Purpose/Sec-Purpose, and CSP script hashing.

const VIEW_HEADER = 'x-pru-view'
const VARY_PURPOSE_TOKENS = ['Purpose', 'Sec-Purpose'] as const
const UTF8 = new TextDecoder()
let zlib: Promise<typeof import('node:zlib')> | undefined

/** Tiny inline script injected only on browser speculation-rules prefetch/prerender HTML answers so activation counts one view. */
export function buildViewBeaconScript(endpoint: string): string {
  const ep = JSON.stringify(endpoint).replace(/</g, '\\u003c')
  return `(()=>{let s=()=>navigator.sendBeacon?.(${ep},JSON.stringify({path:location.pathname+location.search,referrer:document.referrer||""}));document.prerendering?document.addEventListener("prerenderingchange",s,{once:!0}):s()})()`
}

export function scriptCspHash(script: string): string {
  return `'sha256-${new Bun.CryptoHasher('sha256').update(script).digest('base64')}'`
}

function appendVary(headers: Headers, tokens: readonly string[]): void {
  const existing = headers.get('vary')
  if (existing === null || existing.trim() === '') {
    headers.set('vary', tokens.join(', '))
    return
  }
  const parts = existing.split(',').map(v => v.trim()).filter(Boolean)
  const seen = new Set(parts.map(v => v.toLowerCase()))
  if (seen.has('*'))
    return
  for (const token of tokens) {
    if (!seen.has(token.toLowerCase())) {
      parts.push(token)
      seen.add(token.toLowerCase())
    }
  }
  headers.set('vary', parts.join(', '))
}

function appendCspScriptHash(csp: string, hash: string): string {
  const entries = csp.split(';').map(s => s.trim()).filter(Boolean).map((raw) => {
    const [name, ...tokens] = raw.split(/\s+/)
    return { name: name!.toLowerCase(), tokens }
  })
  const byName = new Map(entries.map(e => [e.name, e.tokens]))
  const fallback = byName.get('default-src') ?? ["'self'"]
  const patch = (dir: string): void => {
    let tokens = byName.get(dir)
    if (tokens === undefined) {
      tokens = [...fallback]
      entries.push({ name: dir, tokens })
      byName.set(dir, tokens)
    }
    if (tokens.some(t => t.toLowerCase() === "'unsafe-inline'"))
      return
    const noneIdx = tokens.findIndex(t => t.toLowerCase() === "'none'")
    if (noneIdx !== -1)
      tokens.splice(noneIdx, 1)
    if (!tokens.includes(hash))
      tokens.push(hash)
  }
  patch('script-src')
  if (byName.has('script-src-elem'))
    patch('script-src-elem')
  return entries.map(e => (e.tokens.length > 0 ? `${e.name} ${e.tokens.join(' ')}` : e.name)).join('; ')
}

function mutateHeaders(res: Response, mutate: (headers: Headers) => void): Response {
  try {
    mutate(res.headers)
    return res
  }
  catch {
    const headers = new Headers(res.headers)
    mutate(headers)
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
  }
}

/** Appends `Vary: Purpose, Sec-Purpose` so shared caches do not mix plain answers with prefetch/prerender answers. */
export function withVaryPurpose(res: Response): Response {
  return mutateHeaders(res, headers => appendVary(headers, VARY_PURPOSE_TOKENS))
}

/** Marks a `@prunellejs/spa` prefetch answer with `x-pru-view` and `Vary: Purpose, Sec-Purpose` (0 B added to HTML). */
export function withViewHeader(res: Response, endpoint: string): Response {
  return mutateHeaders(res, (headers) => {
    headers.set(VIEW_HEADER, endpoint)
    appendVary(headers, VARY_PURPOSE_TOKENS)
  })
}

async function decodeHtmlBody(res: Response): Promise<string | undefined> {
  const enc = res.headers.get('content-encoding')?.trim().toLowerCase()
  if (enc === undefined || enc === '' || enc === 'identity')
    return res.text()
  if (enc !== 'gzip' && enc !== 'br' && enc !== 'deflate' && enc !== 'zstd')
    return undefined
  const buf = await res.bytes()
  if (enc === 'gzip')
    return UTF8.decode(Bun.gunzipSync(buf))
  if (enc === 'br') {
    const { brotliDecompressSync } = await (zlib ??= import('node:zlib'))
    return UTF8.decode(brotliDecompressSync(buf))
  }
  if (enc === 'deflate')
    return UTF8.decode(Bun.inflateSync(buf, { windowBits: 15 }))
  return UTF8.decode(Bun.zstdDecompressSync(buf))
}

function injectBeforeBodyClose(html: string, tag: string): string {
  const idx = html.toLowerCase().lastIndexOf('</body>')
  return idx === -1 ? `${html}${tag}` : `${html.slice(0, idx)}${tag}${html.slice(idx)}`
}

/** Marks a browser speculation-rules prefetch/prerender HTML answer with `x-pru-view`, `Vary: Purpose, Sec-Purpose`, and the activation beacon script + CSP hash. */
export async function withPrerenderBeacon(res: Response, endpoint: string, script: string, hash: string): Promise<Response> {
  if (res.body === null)
    return withViewHeader(res, endpoint)
  const html = await decodeHtmlBody(res)
  if (html === undefined)
    return withViewHeader(res, endpoint)
  const headers = new Headers(res.headers)
  headers.set(VIEW_HEADER, endpoint)
  appendVary(headers, VARY_PURPOSE_TOKENS)
  headers.delete('content-encoding')
  headers.delete('content-length')
  headers.delete('etag')
  const csp = headers.get('content-security-policy')
  if (csp !== null && csp.trim() !== '')
    headers.set('content-security-policy', appendCspScriptHash(csp, hash))
  const nextHtml = injectBeforeBodyClose(html, `<script>${script}</script>`)
  return new Response(nextHtml, { status: res.status, statusText: res.statusText, headers })
}
