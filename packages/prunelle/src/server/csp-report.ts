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
  const dir = text(directive)
  const pg = text(page)
  if (dir === undefined || pg === undefined)
    return undefined
  const blocked = text(blockedUrl) ?? 'inline'
  const file = text(sourceFile)
  const validLine = typeof line === 'number' && line > 0 ? line : undefined
  if (file !== undefined && validLine !== undefined)
    return { directive: dir, blockedUrl: blocked, page: pg, sourceFile: file, line: validLine }
  if (file !== undefined)
    return { directive: dir, blockedUrl: blocked, page: pg, sourceFile: file }
  if (validLine !== undefined)
    return { directive: dir, blockedUrl: blocked, page: pg, line: validLine }
  return { directive: dir, blockedUrl: blocked, page: pg }
}

type Fields = Record<string, unknown>
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null

/** The violations in a report body: `report-uri`'s `{ "csp-report": {...} }` or `report-to`'s array, whose other report types are skipped. Undefined when the body is neither. */
export function parseCspReports(body: unknown): CspViolation[] | undefined {
  if (Array.isArray(body)) {
    const out: CspViolation[] = []
    for (const report of body) {
      if (!isObject(report) || report.type !== 'csp-violation' || !isObject(report.body))
        continue
      const b = report.body
      const found = violation(b.effectiveDirective, b.blockedURL, b.documentURL, b.sourceFile, b.lineNumber)
      if (found !== undefined)
        out.push(found)
    }
    return out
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
      const directive = loggable(v.directive)
      const blockedUrl = loggable(v.blockedUrl)
      const page = loggable(v.page)
      const safe: CspViolation = v.sourceFile !== undefined
        ? (v.line !== undefined ? { directive, blockedUrl, page, sourceFile: loggable(v.sourceFile), line: v.line } : { directive, blockedUrl, page, sourceFile: loggable(v.sourceFile) })
        : (v.line !== undefined ? { directive, blockedUrl, page, line: v.line } : { directive, blockedUrl, page })
      notifyError(new Error(`CSP violation: ${directive} blocked ${blockedUrl} on ${page}`, { cause: safe }), ctx.request, 'csp', ctx.requestId)
    }
    return new Response(null, { status: 204 })
  }, { csrf: false, rateLimit: REPORT_RATE_LIMIT })
}
