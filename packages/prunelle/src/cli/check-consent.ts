// `prunelle check` warnings about the cookies an app sets: a banner nobody can reopen, a cookie set before the visitor chose, and one `<CookieTable>` cannot describe.

import type { Argument, ObjectExpression } from 'oxc-parser'
import type { ComplianceConfig } from '../compiler/compliance'
import { parseSync } from 'oxc-parser'
import { walk } from '../compiler/ast'
import { isIgnoredAt, isRuleIgnored, parsePrunelleIgnores } from '../compiler/compliance'
import { isCookieSet, mergeCookies, scanCookieSets, unreadableFields } from '../compiler/cookie-inventory'
import { formatDiagnostic } from '../compiler/shared'

type Read = (file: string) => string
type Locate = (file: string, offset: number) => string

/** The start offset of each `<name>` element in a file, read from its syntax tree so a comment or a string naming it does not count. */
function elementStarts(file: string, code: string, name: string): number[] {
  if (!code.includes(name))
    return []
  const starts: number[] = []
  walk(parseSync(file, code, { lang: file.endsWith('x') ? 'tsx' : 'ts' }).program, (node): undefined => {
    if (node.type === 'JSXOpeningElement' && node.name.type === 'JSXIdentifier' && node.name.name === name)
      starts.push(node.start)
    return undefined
  })
  return starts
}

/** The warnings about the app's cookies: those about its `consent` config only when it has one. */
export function cookieWarnings(consentConfigured: boolean, files: readonly string[], read: Read, locate: Locate, compliance?: ComplianceConfig | undefined): string[] {
  const consent = consentConfigured ? [...consentPreferencesWarnings(files, read, locate, compliance), ...cookieCategoryWarnings(files, read, locate, compliance)] : []
  return [...consent, ...cookiePurposeWarnings(files, read, locate, compliance)]
}

/** One warning at the first `<ConsentBanner>` when no file renders `<ConsentPreferences>`: the banner is gone once the visitor chose, so nothing lets them change it. */
export function consentPreferencesWarnings(files: readonly string[], read: Read, locate: Locate, compliance?: ComplianceConfig | undefined): string[] {
  if (isRuleIgnored('rgpd/consent-preferences', compliance))
    return []
  const sources = files.map(file => ({ file, code: read(file) }))
  if (sources.some(({ file, code }) => elementStarts(file, code, 'ConsentPreferences').length > 0))
    return []
  for (const { file, code } of sources) {
    const ignores = parsePrunelleIgnores(code)
    for (const start of elementStarts(file, code, 'ConsentBanner')) {
      if (!isIgnoredAt(ignores, 'rgpd/consent-preferences', start))
        return [formatDiagnostic(locate(file, start), '[rgpd/consent-preferences] <ConsentBanner> asks for consent but no page renders <ConsentPreferences>, so a visitor cannot change or withdraw their choice afterwards, and the CNIL asks withdrawing to be as easy as consenting: add <ConsentPreferences /> to the cookie policy page and link it from the footer.', 'warning')]
    }
  }
  return []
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

/** A warning at each cookie whose name, purpose, category or lifetime cannot be read from the source, so `<CookieTable>` cannot list it whole. */
export function cookiePurposeWarnings(files: readonly string[], read: Read, locate: Locate, compliance?: ComplianceConfig | undefined): string[] {
  if (isRuleIgnored('rgpd/cookie-purpose', compliance))
    return []
  const sources = files.map(file => ({ file, code: read(file) }))
  const ignoresOf = new Map(sources.map(({ file, code }) => [file, parsePrunelleIgnores(code)]))
  const warnings: string[] = []
  for (const cookie of mergeCookies(sources.flatMap(({ file, code }) => scanCookieSets(file, code)))) {
    const missing = unreadableFields(cookie)
    if (missing.length === 0 || isIgnoredAt(ignoresOf.get(cookie.file)!, 'rgpd/cookie-purpose', cookie.start))
      continue
    warnings.push(formatDiagnostic(locate(cookie.file, cookie.start), `[rgpd/cookie-purpose] prunelle cannot read the ${missing.join(' and ')} of ${cookie.name === undefined ? 'a cookie' : `cookie "${cookie.name}"`}, which a cookie policy must give, so <CookieTable> shows [to fill in] in its place: write it as a literal in the options of cookies.set, such as { purpose: 'Keeps the chosen theme.', maxAge: 31536000 }.`, 'warning'))
  }
  return warnings
}
