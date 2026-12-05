// Request body, URL, event payload, and ETag helpers for @prunellejs/analytics endpoints.

import type { RequestContext } from 'prunelle/server'
import type { AnalyticsEventProps } from './types'
import { resolveCanonicalLocation } from './visitor'

const MAX_EVENT_NAME_LEN = 100
const MAX_PROP_KEYS = 30
const MAX_URL_LEN = 2000
const MAX_BODY_BYTES = 16 * 1024
const MAX_PROP_KEY_LEN = 64
const MAX_PROP_STR_LEN = 100
const UTF8_DECODER = new TextDecoder()

export type BodyFailure = { ok: false, status: 400 | 413, reason: string }
export type JsonBody = { ok: true, value: unknown } | BodyFailure

const TOO_LARGE: BodyFailure = { ok: false, status: 413, reason: `body over ${MAX_BODY_BYTES} bytes` }

// Keys outside `allowed` are dropped, never refused, so a client that sends more than the app lists still counts its event.
function sanitizeEventProps(raw: unknown, allowed: ReadonlySet<string>): AnalyticsEventProps | undefined | null {
  if (raw === undefined || raw === null)
    return undefined
  if (typeof raw !== 'object' || Array.isArray(raw))
    return null
  const out: AnalyticsEventProps = {}
  let count = 0
  let seen = 0
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (key === '' || key.length > MAX_PROP_KEY_LEN || ++seen > MAX_PROP_KEYS)
      return null
    if (!allowed.has(key))
      continue
    if (typeof v === 'string') {
      if (v.length > MAX_PROP_STR_LEN)
        return null
      out[key] = v
    }
    else if (typeof v === 'number' && Number.isFinite(v)) {
      out[key] = v
    }
    else if (typeof v === 'boolean') {
      out[key] = v
    }
    else {
      return null
    }
    count++
  }
  return count > 0 ? out : undefined
}

export function parseSameOriginCandidate(
  raw: unknown,
  baseOrigin: string,
  requestOrigin: string,
): URL | undefined {
  if (typeof raw !== 'string')
    return undefined
  const trimmed = raw.trim()
  if (trimmed === '')
    return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed, baseOrigin)
  }
  catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    return undefined
  if (parsed.origin !== baseOrigin && parsed.origin !== requestOrigin)
    return undefined
  return parsed
}

export function resolveBaseOrigin(site: string | undefined, requestOrigin: string): string {
  if (site !== undefined && site !== '' && URL.canParse(site)) {
    const parsed = new URL(site)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      return parsed.origin
  }
  return requestOrigin
}

function resolveEventLocation(
  rawUrl: unknown,
  rawPath: unknown,
  ctx: RequestContext,
  site: string | undefined,
  overrideHostname: string | undefined,
  includeQueryParams: readonly string[] | undefined,
): { url: string, path: string, hostname: string } {
  const requestOrigin = ctx.url.origin
  const baseOrigin = resolveBaseOrigin(site, requestOrigin)
  const targetUrl = parseSameOriginCandidate(rawUrl, baseOrigin, requestOrigin)
    ?? parseSameOriginCandidate(rawPath, baseOrigin, requestOrigin)
    ?? parseSameOriginCandidate(ctx.request.headers.get('referer'), baseOrigin, requestOrigin)
    ?? new URL('/', baseOrigin)
  return resolveCanonicalLocation(targetUrl, site, overrideHostname, includeQueryParams)
}

// Reads at most MAX_BODY_BYTES: a larger declared length is refused before reading, and a stream that outgrows it is cancelled.
export async function readBodyText(request: Request): Promise<string | BodyFailure> {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES)
    return TOO_LARGE
  if (request.body === null)
    return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        break
      size += value.byteLength
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined)
        return TOO_LARGE
      }
      chunks.push(value)
    }
  }
  catch {
    return { ok: false, status: 400, reason: 'unreadable body' }
  }
  if (chunks.length === 0)
    return ''
  return UTF8_DECODER.decode(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks))
}

export async function readJsonBody(request: Request): Promise<JsonBody> {
  const text = await readBodyText(request)
  if (typeof text !== 'string')
    return text
  if (text.trim() === '')
    return { ok: false, status: 400, reason: 'empty body' }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  }
  catch {
    return { ok: false, status: 400, reason: 'body is not JSON' }
  }
}

export function parseEventPayload(
  raw: unknown,
  ctx: RequestContext,
  site: string | undefined,
  overrideHostname: string | undefined,
  includeQueryParams: readonly string[] | undefined,
  allowedProps: ReadonlySet<string>,
): { name: string, url: string, path: string, hostname: string, props?: AnalyticsEventProps | undefined } | string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    return 'payload is not an object'
  const obj = raw as Record<string, unknown>
  if (typeof obj.name !== 'string')
    return 'name is not a string'
  const name = obj.name.trim()
  if (name === '' || name.length > MAX_EVENT_NAME_LEN)
    return `name is empty or over ${MAX_EVENT_NAME_LEN} characters`
  if ([obj.url, obj.path].some(v => typeof v === 'string' && v.length > MAX_URL_LEN))
    return `url or path over ${MAX_URL_LEN} characters`
  const props = sanitizeEventProps(obj.props, allowedProps)
  if (props === null)
    return `props invalid or past the caps (${MAX_PROP_KEYS} keys, ${MAX_PROP_KEY_LEN} character keys, ${MAX_PROP_STR_LEN} character strings)`
  const loc = resolveEventLocation(obj.url, obj.path, ctx, site, overrideHostname, includeQueryParams)
  return {
    name,
    ...loc,
    ...(props !== undefined ? { props } : {}),
  }
}

export interface ParsedViewPayload {
  url: URL
  hasReferrer: boolean
  referrer?: string | undefined
}

// The body is either the page path and query (as `@prunellejs/spa` sends it) or a JSON `{ path, referrer }` beacon from a prerendered page.
export function parseViewPath(raw: string, origin: string): URL | undefined {
  if (raw.length > MAX_URL_LEN || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\') || !URL.canParse(raw, origin))
    return undefined
  const url = new URL(raw, origin)
  return url.origin === origin ? url : undefined
}

export function parseViewPayload(raw: string, origin: string): ParsedViewPayload | undefined {
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed) as unknown
    }
    catch {
      return undefined
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      return undefined
    const obj = parsed as Record<string, unknown>
    if (typeof obj.path !== 'string')
      return undefined
    const url = parseViewPath(obj.path.trim(), origin)
    if (url === undefined)
      return undefined
    if ('referrer' in obj && obj.referrer !== undefined) {
      if (typeof obj.referrer !== 'string' || obj.referrer.length > MAX_URL_LEN)
        return undefined
      return { url, hasReferrer: true, referrer: obj.referrer }
    }
    return { url, hasReferrer: false }
  }
  const url = parseViewPath(trimmed, origin)
  return url === undefined ? undefined : { url, hasReferrer: false }
}

function isOptInParam(action: string | null | undefined, opt: string | null | undefined): boolean {
  return action === 'opt-in' || opt === 'in'
}

export async function parseOptOutAction(ctx: RequestContext): Promise<'opt-in' | 'opt-out' | BodyFailure> {
  if (ctx.request.method === 'DELETE')
    return 'opt-in'
  if (isOptInParam(ctx.url.searchParams.get('_action'), ctx.url.searchParams.get('opt')))
    return 'opt-in'
  const ct = (ctx.request.headers.get('content-type') ?? '').toLowerCase()
  if (ct.includes('multipart/form-data')) {
    if (Number(ctx.request.headers.get('content-length')) > MAX_BODY_BYTES)
      return TOO_LARGE
    try {
      const form = await ctx.request.formData()
      const action = form.get('_action')
      const opt = form.get('opt')
      return isOptInParam(typeof action === 'string' ? action : null, typeof opt === 'string' ? opt : null) ? 'opt-in' : 'opt-out'
    }
    catch {
      return 'opt-out'
    }
  }
  const body = await readBodyText(ctx.request)
  if (typeof body !== 'string')
    return body
  const trimmed = body.trim()
  if (trimmed === '')
    return 'opt-out'
  if (ct.includes('application/json')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        const action = typeof obj._action === 'string' ? obj._action : null
        const opt = typeof obj.opt === 'string' ? obj.opt : null
        return isOptInParam(action, opt) ? 'opt-in' : 'opt-out'
      }
    }
    catch {
      return 'opt-out'
    }
    return 'opt-out'
  }
  const params = new URLSearchParams(trimmed)
  return isOptInParam(params.get('_action'), params.get('opt')) ? 'opt-in' : 'opt-out'
}

export function etagMatches(header: string | null, etag: string): boolean {
  if (header === null)
    return false
  const trimmed = header.trim()
  if (trimmed === '*')
    return true
  const stripWeak = (v: string) => (v.startsWith('W/') || v.startsWith('w/') ? v.slice(2) : v)
  const target = stripWeak(etag)
  return trimmed.split(',').some(part => stripWeak(part.trim()) === target)
}
