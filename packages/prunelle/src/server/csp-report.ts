// The endpoint `security.cspReports` adds: each CSP violation report a browser sends reaches `onError` as a `csp` error.

import type { PluginRouteOptions } from '../plugins/types'
import type { NotifyError } from './errors'
import type { RequestContext } from './http'
import { enforceRequestBodyLimit } from './http'
import { CSP_REPORT_PATH } from './security'

/** One violation, read from either format a browser sends. */
export interface CspViolation {
  directive: string
  blockedUrl: string
  page: string
  sourceFile?: string
  line?: number
}

type Register = (method: string, path: string, handler: (ctx: RequestContext) => Response | Promise<Response>, options?: PluginRouteOptions) => void

// A report holds one violation of a few hundred bytes; a `report-to` batch holds a handful.
const MAX_REPORT_BYTES = 16 * 1024
const REPORT_RATE_LIMIT = { max: 30, windowMs: 60_000 }
// An extension's own scripts and images trip the page's CSP on every visit, and nothing the app changes stops them.
const EXTENSION_URL_RE = /^(?:chrome|moz|safari(?:-web)?|ms-browser)-extension:/

const MAX_LOGGED_CHARS = 200

/** A report field fit for a log line: control characters and the Unicode line separators (U+0085, U+2028, U+2029) become spaces, so a newline cannot forge a line, and a long value is cut. */
const loggable = (value: string): string => {
  const flat = value.replace(/[\x00-\x1F\x7F\x85\u2028\u2029]/g, ' ')
  return flat.length > MAX_LOGGED_CHARS ? `${flat.slice(0, MAX_LOGGED_CHARS)}...` : flat
}

const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined

function violation(directive: unknown, blockedUrl: unknown, page: unknown, sourceFile: unknown, line: unknown): CspViolation | undefined {
  const fields = { directive: text(directive), blockedUrl: text(blockedUrl), page: text(page) }
  if (fields.directive === undefined || fields.page === undefined)
    return undefined
  const found: CspViolation = { directive: fields.directive, blockedUrl: fields.blockedUrl ?? 'inline', page: fields.page }
  const file = text(sourceFile)
  if (file !== undefined)
    found.sourceFile = file
  if (typeof line === 'number' && line > 0)
    found.line = line
  return found
}

type Fields = Record<string, unknown>
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null

/** The violations in a report body: `report-uri`'s `{ "csp-report": {...} }` or `report-to`'s array, whose other report types are skipped. Undefined when the body is neither. */
export function parseCspReports(body: unknown): CspViolation[] | undefined {
  if (Array.isArray(body)) {
    return body.flatMap((report) => {
      if (!isObject(report) || report.type !== 'csp-violation' || !isObject(report.body))
        return []
      const b = report.body
      return violation(b.effectiveDirective, b.blockedURL, b.documentURL, b.sourceFile, b.lineNumber) ?? []
    })
  }
  if (!isObject(body) || !isObject(body['csp-report']))
    return undefined
  const r = body['csp-report']
  const found = violation(r['effective-directive'], r['blocked-uri'], r['document-uri'], r['source-file'], r['line-number'])
  return found === undefined ? [] : [found]
}

const fromExtension = (v: CspViolation): boolean => EXTENSION_URL_RE.test(v.blockedUrl) || EXTENSION_URL_RE.test(v.sourceFile ?? '')

export function registerCspReportRoute(register: Register, notifyError: NotifyError): void {
  // A report changes nothing on the server, so it skips the cross-site check, which a page with an opaque origin (a sandboxed frame) would fail with `Origin: null`.
  register('POST', CSP_REPORT_PATH, async (ctx) => {
    const limited = await enforceRequestBodyLimit(ctx.request, MAX_REPORT_BYTES)
    if (!limited.ok)
      return new Response(null, { status: limited.aborted === true ? 400 : 413 })
    const violations = parseCspReports(await limited.request.json().catch(() => undefined))
    if (violations === undefined)
      return new Response(null, { status: 400 })
    for (const v of violations) {
      if (fromExtension(v))
        continue
      const safe: CspViolation = { ...v, directive: loggable(v.directive), blockedUrl: loggable(v.blockedUrl), page: loggable(v.page) }
      if (v.sourceFile !== undefined)
        safe.sourceFile = loggable(v.sourceFile)
      notifyError(new Error(`CSP violation: ${safe.directive} blocked ${safe.blockedUrl} on ${safe.page}`, { cause: safe }), ctx.request, 'csp', ctx.requestId)
    }
    return new Response(null, { status: 204 })
  }, { csrf: false, rateLimit: REPORT_RATE_LIMIT })
}
