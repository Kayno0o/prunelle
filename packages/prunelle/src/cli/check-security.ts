// `prunelle check` warnings about what weakens an app's defences: dotfiles under public/, and the security opt-outs in its config.

import type { Node } from 'oxc-parser'
import type { ComplianceConfig } from '../compiler/compliance'
import type { SecurityHeadersOptions } from '../server/security'
import { relative } from 'node:path'
import { parseSync } from 'oxc-parser'
import { isHiddenPublicPath, walkAllFiles } from '../build/files'
import { walk } from '../compiler/ast'
import { isIgnoredAt, isRuleIgnored, parsePrunelleIgnores } from '../compiler/compliance'
import { formatDiagnostic, unwrapTsExpr } from '../compiler/shared'
import { resolveCspPolicy } from '../server/security'

/** One warning per dotfile in `public/` (other than `.well-known`): the build leaves it out, so it is either dead weight or a secret about to be committed. */
export function publicDotfileWarnings(publicDir: string, root: string): string[] {
  return walkAllFiles(publicDir)
    .map(abs => ({ abs, rel: relative(publicDir, abs) }))
    .filter(file => isHiddenPublicPath(file.rel))
    .sort((a, b) => a.rel.localeCompare(b.rel))
    .map(file => formatDiagnostic(`${relative(root, file.abs)}:1:1`, `[security/public-dotfile] "${file.rel}" is in public/ but the build does not copy dotfiles, so it is never served: delete it, or move it out of public/ (only .well-known/ is kept).`, 'warning'))
}

const EXTERNAL_URL_PREFIX_RE = /^(?:https?:)?\/\//i

function isResponseObject(node: Node): boolean {
  const expr = unwrapTsExpr(node)
  if (expr.type === 'Identifier')
    return expr.name === 'Response'
  return expr.type === 'MemberExpression'
    && !expr.computed
    && expr.object.type === 'Identifier'
    && expr.object.name === 'globalThis'
    && expr.property.type === 'Identifier'
    && expr.property.name === 'Response'
}

function leadingStringLiteral(node: Node): string | undefined {
  const expr = unwrapTsExpr(node)
  if (expr.type === 'Literal' && typeof expr.value === 'string')
    return expr.value
  if (expr.type === 'TemplateLiteral')
    return expr.quasis[0]?.value.cooked ?? expr.quasis[0]?.value.raw ?? ''
  return undefined
}

function allowsExternalRedirect(arg: Node | undefined): boolean {
  if (arg === undefined || arg.type === 'SpreadElement')
    return false
  const expr = unwrapTsExpr(arg)
  if (expr.type !== 'ObjectExpression')
    return true
  let external: boolean | undefined
  for (const prop of expr.properties) {
    if (prop.type === 'SpreadElement') {
      external = true
      continue
    }
    const key = !prop.computed && prop.key.type === 'Identifier'
      ? prop.key.name
      : prop.key.type === 'Literal' && typeof prop.key.value === 'string'
        ? prop.key.value
        : undefined
    if (key !== 'external')
      continue
    const val = unwrapTsExpr(prop.value)
    const definitelyNotTrue = (val.type === 'Literal' && val.value !== true)
      || (val.type === 'Identifier' && val.name === 'undefined')
    external = !definitelyNotTrue
  }
  return external === true
}

/** One warning per `ctx.redirect("https://other.site/…")` that lacks `{ external: true }`: since 0.x it throws at runtime. */
export function externalRedirectWarnings(files: readonly string[], read: (file: string) => string, locate: (file: string, offset: number) => string): string[] {
  const warnings: string[] = []
  for (const file of files) {
    const code = read(file)
    if (!code.includes('.redirect('))
      continue
    const lang = file.endsWith('.tsx') || file.endsWith('.jsx') ? 'tsx' : 'ts'
    const parsed = parseSync(file, code, { lang, sourceType: 'module' })
    walk(parsed.program, (node) => {
      if (node.type !== 'CallExpression')
        return
      const callee = unwrapTsExpr(node.callee)
      if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier' || callee.property.name !== 'redirect')
        return
      if (isResponseObject(callee.object))
        return
      const first = node.arguments[0]
      if (first === undefined || first.type === 'SpreadElement')
        return
      const prefix = leadingStringLiteral(first)
      if (prefix === undefined || !EXTERNAL_URL_PREFIX_RE.test(prefix))
        return
      if (!allowsExternalRedirect(node.arguments[2]))
        warnings.push(formatDiagnostic(locate(file, callee.object.end), '[security/external-redirect] ctx.redirect() to another site throws unless the app passes { external: true } as its third argument: add `{ external: true }` if the address is the app\'s own, and never pass one read from the request.', 'warning'))
    })
  }
  return warnings
}

// Fetch directives whose `'unsafe-inline'` lets an injected script or stylesheet run; `style-src-attr` is left out, as the default policy allows `style=""` attributes.
const INLINE_CODE_DIRECTIVES = new Set(['default-src', 'script-src', 'script-src-elem', 'style-src', 'style-src-elem'])

/** One warning for each way `security` in `prunelle.config.ts` turns a default defence off: all headers, the CSP, or `'unsafe-inline'` in it. */
export function securityConfigWarnings(security: SecurityHeadersOptions | false | undefined): string[] {
  const at = 'prunelle.config.ts:1:1'
  if (security === false)
    return [formatDiagnostic(at, '[security/headers-off] security: false sends no CSP, HSTS, nosniff, frame, referrer, permissions, opener or resource policy header: drop it, and relax only the one header an integration needs (`security: { frameOptions: false }`).', 'warning')]
  if (security?.csp === false)
    return [formatDiagnostic(at, '[security/csp-off] security.csp is false, so no page carries a Content-Security-Policy: drop it, or extend the default with `security: { csp: { \'img-src\': [\'https://cdn.example\'] } }`.', 'warning')]
  const csp = resolveCspPolicy(security)
  const loose = (csp ?? '').split(';')
    .map(part => part.trim().split(/\s+/))
    .filter(([name, ...tokens]) => INLINE_CODE_DIRECTIVES.has(name!.toLowerCase()) && tokens.some(token => token.toLowerCase() === '\'unsafe-inline\''))
    .map(([name]) => name!.toLowerCase())
  return loose.length === 0
    ? []
    : [formatDiagnostic(at, `[security/unsafe-inline] the CSP allows 'unsafe-inline' in ${loose.join(', ')}, which lets an injected script or style run: remove it, since prunelle hashes its own inline scripts and styles, or add a hash of the inline one you need.`, 'warning')]
}

const CSRF_OFF_RE = /export\s+const\s+csrf\s*=\s*false\b/g

/** One warning per route file that exports `csrf = false`: it accepts a cross-site POST, so it must check a signature or a token itself. A route that does says so with `// prunelle-ignore security/csrf-off` above the export. */
export function csrfOffWarnings(files: readonly string[], read: (file: string) => string, locate: (file: string, offset: number) => string, compliance?: ComplianceConfig | undefined): string[] {
  if (isRuleIgnored('security/csrf-off', compliance))
    return []
  const warnings: string[] = []
  for (const file of files) {
    const code = read(file)
    const ignores = parsePrunelleIgnores(code)
    for (const match of code.matchAll(CSRF_OFF_RE)) {
      if (!isIgnoredAt(ignores, 'security/csrf-off', match.index))
        warnings.push(formatDiagnostic(locate(file, match.index), '[security/csrf-off] this route skips the cross-site request check, so any site can post to it: keep it only for a webhook or bearer-token API that verifies a signature or token itself, and say so with `// prunelle-ignore security/csrf-off` above the export; drop `export const csrf = false` for anything a browser form posts to.', 'warning'))
    }
  }
  return warnings
}

/** A warning when `trustProxy` is on and `site` is not: any `X-Forwarded-Host` then counts as the app's host, though a proxy that sets `Host` alone passes the client's one through. */
export function proxyWithoutSiteWarnings(trustProxy: boolean | number | undefined, site: string | undefined, compliance?: ComplianceConfig | undefined): string[] {
  if (trustProxy === undefined || trustProxy === false || trustProxy === 0 || site !== undefined || isRuleIgnored('security/proxy-no-site', compliance))
    return []
  return [formatDiagnostic('prunelle.config.ts:1:1', '[security/proxy-no-site] trustProxy is on but site is not set, so the origin check and ctx.redirect take any X-Forwarded-Host as this app\'s host, even one a client sent past a proxy that does not overwrite it: set site: \'https://your.domain\' in prunelle.config.ts, and list any other domain the app answers on in trustedOrigins.', 'warning')]
}
