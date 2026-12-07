// What prunelle dev adds to the app's answers: the reload script and its event stream, the build-error overlay, and the script's injection into streamed HTML.

import { wantsJson } from '../server/http'
import { withCspHashes } from '../server/security'
import { REGION_HEADER } from '../server/region'
import { cspSha256 } from '../ssr/navigation'
import { OPEN_EDITOR_SUBPATH } from './open-editor'

// The badge that names the app's type errors in the corner of a dev page, flat and tinted like the rest of the dev surfaces.
const TYPES_BADGE_CSS = 'position:fixed;left:1rem;bottom:1rem;z-index:2147483647;max-width:min(40rem,calc(100vw - 2rem));padding:6px 10px;border:1px solid #f1c4c4;border-radius:6px;background:#fdf0f0;color:#8a1c1c;font:13px/1.4 Inter,"Segoe UI",Roboto,sans-serif'

export function makeDevReloadAssets(assetPrefix: string): { script: string, hash: string, eventsPath: string, openEditorPath: string } {
  const prefix = assetPrefix.replace(/\/$/, '')
  const eventsPath = `${prefix}/dev-events`
  const openEditorPath = `${prefix}/${OPEN_EDITOR_SUBPATH}`
  const js = `(()=>{const stem=u=>u.replace(/-[a-z0-9]+\\.css$/i,'');const s=new EventSource(${JSON.stringify(eventsPath)});s.onmessage=(e)=>{if(e.data.startsWith('types:')){const t=JSON.parse(e.data.slice(6));let b=document.getElementById('pru-dev-types');if(t.count===0){b?.remove();return;}if(!b){b=document.createElement('div');b.id='pru-dev-types';b.style.cssText=${JSON.stringify(TYPES_BADGE_CSS)};document.body.append(b);}b.textContent=(t.count===1?'1 type error':t.count+' type errors')+' \\u00b7 '+t.first;return;}if(e.data.startsWith('island:')){const m=JSON.parse(e.data.slice(7));Promise.all([...document.querySelectorAll('pru-island[c]')].filter(i=>m[i.getAttribute('c')]).map(async i=>i._h(m[i.getAttribute('c')]))).catch(()=>location.reload());return;}if(e.data.startsWith('css:')){const urls=JSON.parse(e.data.slice(4));const byStem=new Map();for(const u of urls){const k=stem(u);byStem.set(k,byStem.has(k)?null:u);}const old=[...document.querySelectorAll('link[rel="stylesheet"][href^=${JSON.stringify(`${prefix}/`)}]')];if(old.length===0){location.reload();return;}const next=[];for(const o of old){const m=byStem.get(stem(o.getAttribute('href')||''));if(m===null){location.reload();return;}if(m)next.push(m);}if(next.length===0){location.reload();return;}let left=next.length;for(const u of next){const l=document.createElement('link');l.rel='stylesheet';l.href=u;const done=()=>{if(--left===0)for(const o of old)o.remove();};l.onload=done;l.onerror=done;document.head.appendChild(l);}}else{location.reload();}};document.addEventListener('click',e=>{if(!e.altKey||e.ctrlKey||e.metaKey||e.button!==0)return;const t=e.target instanceof Element?e.target.closest('[data-pru-src]'):null;if(!t)return;e.preventDefault();e.stopImmediatePropagation();fetch(${JSON.stringify(openEditorPath)},{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({src:t.getAttribute('data-pru-src')})}).catch(()=>{});},true);})();`
  const hash = cspSha256(js)
  return { script: `<script>${js}</script>`, hash, eventsPath, openEditorPath }
}

const SSE_CONNECTED = new TextEncoder().encode(': connected\n\n')

export function renderErrorOverlay(errText: string, reloadScript: string): string {
  const escaped = Bun.escapeHTML(errText)
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Prunelle Dev Error</title><style>body{margin:0;min-height:100vh;background:#0d1117;color:#e6edf3;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;display:grid;place-items:center;padding:2rem}main{max-width:56rem;width:100%;background:#161b22;border:1px solid #f85149;border-radius:10px;padding:1.5rem 2rem;box-shadow:0 16px 48px rgba(0,0,0,.45)}h1{margin:0 0 1rem;color:#ff7b72;font-size:1.15rem}pre{margin:0;white-space:pre-wrap;word-break:break-word;line-height:1.5;font-size:.9rem;color:#ffa198}p{margin:1rem 0 0;font-size:.8rem;color:#8b949e}</style></head><body><main><h1>Prunelle Dev Build Error</h1><pre>${escaped}</pre><p>Save a fix to auto-reload.</p></main>${reloadScript}</body></html>`
}

export function shouldInjectReload(request: Request, res: Response, ct: string): boolean {
  return ct.includes('text/html')
    && request.method !== 'HEAD'
    && res.body !== null
    && !res.headers.has('content-encoding')
    && !request.headers.has(REGION_HEADER)
    && !res.headers.has(REGION_HEADER)
}

// Injects the dev reload script into an HTML response while preserving streaming (<Suspense>).
export function injectReloadStream(body: ReadableStream<Uint8Array>, reloadScript: string): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let injected = false
  let tail = ''
  const KEEP = 16 // enough to span a split `</body>` tag across chunk boundaries

  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (injected) {
        controller.enqueue(chunk)
        return
      }
      const text = tail + decoder.decode(chunk, { stream: true })
      const idx = text.indexOf('</body>')
      if (idx !== -1) {
        injected = true
        tail = ''
        controller.enqueue(encoder.encode(`${text.slice(0, idx)}${reloadScript}${text.slice(idx)}`))
        return
      }
      if (text.length > KEEP) {
        let split = text.length - KEEP
        // A cut between the halves of an emoji would encode each half as U+FFFD.
        if (text.charCodeAt(split) >= 0xDC00 && text.charCodeAt(split) <= 0xDFFF)
          split--
        controller.enqueue(encoder.encode(text.slice(0, split)))
        tail = text.slice(split)
      }
      else {
        tail = text
      }
    },
    flush(controller) {
      const rest = tail + decoder.decode()
      if (injected) {
        if (rest.length > 0)
          controller.enqueue(encoder.encode(rest))
        return
      }
      const idx = rest.indexOf('</body>')
      if (idx !== -1)
        controller.enqueue(encoder.encode(`${rest.slice(0, idx)}${reloadScript}${rest.slice(idx)}`))
      else
        controller.enqueue(encoder.encode(rest + reloadScript))
    },
  }))
}

/** The reload script's event stream: `controller` joins `clients` until the browser goes away. */
function reloadEvents(request: Request, clients: Set<ReadableStreamDefaultController<Uint8Array>>, replay: Uint8Array | undefined): Response {
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
  let open = true
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller
      clients.add(controller)
      controller.enqueue(SSE_CONNECTED)
      if (replay !== undefined)
        controller.enqueue(replay)
      request.signal.addEventListener('abort', () => {
        clients.delete(controller)
        if (open) {
          open = false
          controller.close()
        }
      }, { once: true })
    },
    cancel() {
      open = false
      if (ctrl !== undefined)
        clients.delete(ctrl)
    },
  })
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    },
  })
}

/** The answer to every request while the build is broken: JSON or text when the client asks for it, else the overlay. */
export function buildErrorResponse(request: Request, error: string, reloadScript: string): Response {
  if (wantsJson(request))
    return Response.json({ ok: false, status: 500, error }, { status: 500 })
  if ((request.headers.get('accept') ?? '').startsWith('text/plain'))
    return new Response(error, { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  return new Response(renderErrorOverlay(error, reloadScript), {
    status: 500,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

/** An HTML answer with the reload script before `</body>` and its hash in the CSP; any other answer as it is. */
export function withReloadScript(request: Request, res: Response, assets: { script: string, hash: string }): Response {
  if (!shouldInjectReload(request, res, res.headers.get('content-type') ?? ''))
    return res
  const headers = new Headers(res.headers)
  headers.delete('content-length')
  const existingCsp = headers.get('content-security-policy')
  if (existingCsp !== null)
    headers.set('content-security-policy', withCspHashes(existingCsp, { scriptHashes: [assets.hash] }))
  return new Response(injectReloadStream(res.body!, assets.script), { status: res.status, headers })
}

/** The browsers' reload streams: `broadcast` reaches each, and a ping every 15 s keeps idle ones open. */
export function createReloadHub() {
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const encoder = new TextEncoder()
  const push = (chunk: Uint8Array): void => {
    for (const c of clients) {
      try {
        c.enqueue(chunk)
      }
      catch {
        clients.delete(c)
      }
    }
  }
  const ping = encoder.encode(': ping\n\n')
  const pinger = setInterval(() => push(ping), 15_000)
  // The last type-error state, sent to a page that connects after it, such as one reloaded by the rebuild that started the typecheck.
  let types: Uint8Array | undefined
  return {
    events: (request: Request): Response => reloadEvents(request, clients, types),
    broadcast: (payload: string): void => {
      const chunk = encoder.encode(`data: ${payload}\n\n`)
      if (payload.startsWith('types:'))
        types = chunk
      push(chunk)
    },
    close: (): void => clearInterval(pinger),
  }
}
