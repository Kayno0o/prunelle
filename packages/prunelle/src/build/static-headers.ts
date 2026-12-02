// What a `--static` export tells the host that serves it: a `_headers` file (Netlify, Cloudflare Pages) and `prunelle.caddy` / `prunelle.nginx.conf` snippets, each carrying the security headers and the `_redirects` rules.

import type { SecurityHeadersOptions } from '../server/security'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSecurityHeaderEntries, resolveHstsValue, withoutCspReports } from '../server/security'

export const CADDY_SNIPPET = 'prunelle.caddy'
export const NGINX_SNIPPET = 'prunelle.nginx.conf'

// A page carries its own script and style policy as a `<meta>` tag with the hashes of that page, so the headers keep only the directives a `<meta>` tag cannot set or a page never varies.
const HEADER_CSP_DIRECTIVES = new Set(['frame-ancestors', 'base-uri', 'form-action', 'object-src', 'report-uri', 'sandbox'])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const WHITESPACE_RE = /\s+/
const DYNAMIC_PATH_RE = /[*:]/
const FORCE_MARK_RE = /!$/
const UNSAFE_REDIRECT_TOKEN_RE = /[\s;{}'"$\\]/

export interface StaticRedirect {
  from: string
  to: string
  status: number
}

function isSafeRedirect(rule: StaticRedirect): boolean {
  return REDIRECT_STATUSES.has(rule.status)
    && rule.from !== ''
    && rule.to !== ''
    && !rule.from.startsWith('#')
    && !rule.to.startsWith('#')
    && !DYNAMIC_PATH_RE.test(rule.from)
    && !UNSAFE_REDIRECT_TOKEN_RE.test(rule.from)
    && !UNSAFE_REDIRECT_TOKEN_RE.test(rule.to)
}

/** The `from to [status]` lines of a `_redirects` file that a snippet can state: an exact 3xx redirect, no splat, placeholder, or config-breaking character. */
export function parseRedirects(text: string): StaticRedirect[] {
  const rules: StaticRedirect[] = []
  for (const line of text.split('\n')) {
    const fields = line.trim().split(WHITESPACE_RE)
    const [from, to, status = '301'] = fields
    const code = Number(status.replace(FORCE_MARK_RE, ''))
    if (from === undefined || to === undefined)
      continue
    const rule: StaticRedirect = { from, to, status: code }
    if (isSafeRedirect(rule))
      rules.push(rule)
  }
  return rules
}

function headerEntries(security: SecurityHeadersOptions | false | undefined): [string, string][] {
  const entries: [string, string][] = []
  for (const [name, value] of buildSecurityHeaderEntries(withoutCspReports(security))) {
    if (name !== 'content-security-policy') {
      entries.push([name, value])
      continue
    }
    const kept = value.split(';').map(part => part.trim()).filter(part => HEADER_CSP_DIRECTIVES.has(part.split(WHITESPACE_RE)[0]!.toLowerCase()))
    if (kept.length > 0)
      entries.push([name, kept.join('; ')])
  }
  const hsts = resolveHstsValue(security)
  if (hsts !== undefined && security !== false)
    entries.push(['strict-transport-security', hsts])
  return entries
}

function titleCase(name: string): string {
  return name.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join('-')
}

const quote = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

export function netlifyHeaders(security: SecurityHeadersOptions | false | undefined): string {
  const lines = headerEntries(security).map(([name, value]) => `  ${titleCase(name)}: ${value}`)
  return lines.length === 0 ? '' : `/*\n${lines.join('\n')}\n`
}

export function caddySnippet(security: SecurityHeadersOptions | false | undefined, redirects: readonly StaticRedirect[]): string {
  const lines = ['# Written by `prunelle build --static`. Inside a site block: `import /path/to/dist/prunelle.caddy`.']
  const entries = headerEntries(security)
  if (entries.length > 0)
    lines.push('header {', ...entries.map(([name, value]) => `\t${titleCase(name)} ${quote(value)}`), '}')
  for (const rule of redirects) {
    if (isSafeRedirect(rule))
      lines.push(`redir ${rule.from} ${rule.to} ${rule.status}`)
  }
  return `${lines.join('\n')}\n`
}

export function nginxSnippet(security: SecurityHeadersOptions | false | undefined, redirects: readonly StaticRedirect[]): string {
  const lines = ['# Written by `prunelle build --static`. Inside a server block: `include /path/to/dist/prunelle.nginx.conf;`.', '# A location block that sets its own add_header drops these: repeat the include there.']
  for (const [name, value] of headerEntries(security))
    lines.push(`add_header ${titleCase(name)} ${quote(value)} always;`)
  for (const rule of redirects) {
    if (isSafeRedirect(rule))
      lines.push(`location = ${rule.from} { return ${rule.status} ${rule.to}; }`)
  }
  return `${lines.join('\n')}\n`
}

/** Writes the header files into the stage; a `_headers` or snippet the app ships in `public/` is left as it is. */
export function writeStaticHostFiles(stageDir: string, security: SecurityHeadersOptions | false | undefined): void {
  const redirectsFile = join(stageDir, '_redirects')
  const redirects = existsSync(redirectsFile) ? parseRedirects(readFileSync(redirectsFile, 'utf8')) : []
  const files: [string, string][] = [['_headers', netlifyHeaders(security)], [CADDY_SNIPPET, caddySnippet(security, redirects)], [NGINX_SNIPPET, nginxSnippet(security, redirects)]]
  for (const [name, text] of files) {
    if (text !== '' && !existsSync(join(stageDir, name)))
      writeFileSync(join(stageDir, name), text)
  }
}
