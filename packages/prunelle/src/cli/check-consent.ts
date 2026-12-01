// `prunelle check` warnings about how an app with `consent` configured uses it: a banner nobody can reopen, and a cookie set before the visitor chose.

import type { Argument, Expression, ObjectExpression } from 'oxc-parser'
import type { ComplianceConfig } from '../compiler/compliance'
import { parseSync } from 'oxc-parser'
import { walk } from '../compiler/ast'
import { isIgnoredAt, isRuleIgnored, parsePrunelleIgnores } from '../compiler/compliance'
import { formatDiagnostic, unwrapTsExpr } from '../compiler/shared'

type Read = (file: string) => string
type Locate = (file: string, offset: number) => string

const BANNER_RE = /<ConsentBanner\b/g
const PREFERENCES_RE = /<ConsentPreferences\b/

/** The warnings about how the app uses its `consent` config: none when it has no `consent`. */
export function consentUseWarnings(consentConfigured: boolean, files: readonly string[], read: Read, locate: Locate, compliance?: ComplianceConfig | undefined): string[] {
  return consentConfigured ? [...consentPreferencesWarnings(files, read, locate, compliance), ...cookieCategoryWarnings(files, read, locate, compliance)] : []
}

/** One warning at the first `<ConsentBanner>` when no file renders `<ConsentPreferences>`: the banner is gone once the visitor chose, so nothing lets them change it. */
export function consentPreferencesWarnings(files: readonly string[], read: Read, locate: Locate, compliance?: ComplianceConfig | undefined): string[] {
  if (isRuleIgnored('rgpd/consent-preferences', compliance))
    return []
  const sources = files.map(file => ({ file, code: read(file) }))
  if (sources.some(({ code }) => PREFERENCES_RE.test(code)))
    return []
  for (const { file, code } of sources) {
    const ignores = parsePrunelleIgnores(code)
    for (const match of code.matchAll(BANNER_RE)) {
      if (!isIgnoredAt(ignores, 'rgpd/consent-preferences', match.index))
        return [formatDiagnostic(locate(file, match.index), '[rgpd/consent-preferences] <ConsentBanner> asks for consent but no page renders <ConsentPreferences>, so a visitor cannot change or withdraw their choice afterwards, and the CNIL asks withdrawing to be as easy as consenting: add <ConsentPreferences /> to the cookie policy page and link it from the footer.', 'warning')]
    }
  }
  return []
}

// `ctx.cookies.set(...)` and `cookies.set(...)`, but not `map.set(...)`.
function isCookieSet(callee: Expression): boolean {
  const member = unwrapTsExpr(callee)
  if (member.type !== 'MemberExpression' || member.computed || member.property.type !== 'Identifier' || member.property.name !== 'set')
    return false
  const owner = unwrapTsExpr(member.object)
  if (owner.type === 'Identifier')
    return owner.name === 'cookies'
  return owner.type === 'MemberExpression' && !owner.computed && owner.property.type === 'Identifier' && owner.property.name === 'cookies'
}

function hasCategory(options: ObjectExpression): boolean {
  return options.properties.some((prop) => {
    if (prop.type !== 'Property' || prop.computed)
      return false
    return (prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? prop.key.value : undefined) === 'category'
  })
}

// Options held in a variable or spread into the object cannot be read, so they may hold the category.
function lacksCategory(options: Argument | undefined): boolean {
  if (options === undefined)
    return true
  return options.type === 'ObjectExpression' && options.properties.every(prop => prop.type === 'Property') && !hasCategory(options)
}

/** A warning at each cookie set with no `category` while `consent` is configured: it counts as essential, so it is set before the visitor chose. */
export function cookieCategoryWarnings(files: readonly string[], read: Read, locate: Locate, compliance?: ComplianceConfig | undefined): string[] {
  if (isRuleIgnored('rgpd/cookie-category', compliance))
    return []
  const warnings: string[] = []
  for (const file of files) {
    const code = read(file)
    if (!code.includes('cookies'))
      continue
    const ignores = parsePrunelleIgnores(code)
    if (ignores.fileRules.has('rgpd/cookie-category'))
      continue
    walk(parseSync(file, code, { lang: file.endsWith('x') ? 'tsx' : 'ts' }).program, (node): undefined => {
      if (node.type !== 'CallExpression' || !isCookieSet(node.callee) || !lacksCategory(node.arguments[2]) || isIgnoredAt(ignores, 'rgpd/cookie-category', node.start))
        return undefined
      const name = node.arguments[0]
      const literal = name?.type === 'Literal' && typeof name.value === 'string' ? name.value : undefined
      warnings.push(formatDiagnostic(locate(file, node.start), `[rgpd/cookie-category] ${literal === undefined ? 'a cookie' : `cookie "${literal}"`} is set without a category while consent is configured, so it is set before the visitor chose anything: pass { category: 'essential' } when the site cannot work without it, or its consent category (such as 'analytics') so it waits for the visitor's consent.`, 'warning'))
      return undefined
    })
  }
  return warnings
}
