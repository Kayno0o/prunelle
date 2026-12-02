// French web law compliance checks (RGAA, RGPD, LCEN): static TSX/CSS warnings and route-level checks with explicit silencing.

import type { JSXElement, Node, Program } from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import type { EcoJsxRule } from './compliance-eco'
import type { RgaaJsxRule, RgaaScope } from './compliance-rgaa'
import type { ContrastRule } from './compliance-contrast'
import type { RgaaPageRule } from './compliance-rgaa-pages'
import type { CompilerWarning } from './mistakes'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parseSync, visitorKeys } from 'oxc-parser'
import { relPosix, walkFiles } from '../build/files'
import { fileToRoutePath } from '../build/routes'
import { walk } from './ast'
import {
  attrTargetKey,
  checkRgaaComponent,
  checkRgaaElement,
  cloneRgaaScope,
  createRgaaScope,
  findAttr,
  hasNonEmptyAttr,
  INTERACTIVE_ANCESTORS,
  mergeRgaaScope,
  RGAA_JSX_RULES,
  staticStringValueOf,
} from './compliance-rgaa'
import { STATEMENT_PLACEHOLDER } from '../a11y/declaration'
import { checkEcoElement, ECO_JSX_RULES, largePublicFileWarnings } from './compliance-eco'
import { contrastFindings } from './compliance-contrast'
import { rendersNoText } from './compliance-empty'
import { rgaaPageFindings } from './compliance-rgaa-pages'
import { checkThirdPartyComponent, checkThirdPartyElement } from './compliance-third-party'
import { CSS_IMPORT_RE, CSS_URL_RE, parseOrigin, thirdPartyOrigin } from './compliance-urls'
import { formatDiagnostic, formatLoc, getLineStarts, isComponentTag, jsxTagName, lineIndexAtOffset, unwrapTsExpr } from './shared'

export type ComplianceRule =
  | RgaaJsxRule
  | RgaaPageRule
  | ContrastRule
  | EcoJsxRule
  | 'rgesn/large-public-file'
  | 'rgesn/declaration'
  | 'rgesn/island-by-value'
  | 'rgpd/third-party-url'
  | 'rgpd/consent-retention'
  | 'rgpd/consent-preferences'
  | 'rgpd/cookie-category'
  | 'rgpd/cookie-purpose'
  | 'rgpd/privacy-notice'
  | 'lcen/legal-notice'
  | 'rgaa/document-lang'
  | 'rgaa/accessibility-statement'
  | 'security/csrf-off'
  | 'security/proxy-no-site'
  | 'security/html-sink'
  | FormWarningRule

/** The warnings of the form-vs-action check (`cli/check-forms.ts`), silenced like the compliance rules. */
export type FormWarningRule = 'action/unguarded-public-form' | 'form/invalid-option' | 'form/schema-unsupported' | 'form/unchecked'

export interface ComplianceConfig {
  /** Compliance rules to silence across the app. */
  ignore?: readonly ComplianceRule[] | undefined
  /** Set `true` for French public-sector sites (RGAA requires an accessibility statement page). */
  publicBody?: boolean | undefined
  /** Custom route path for the legal notice page, or `false` to silence `lcen/legal-notice`. */
  legalNotice?: string | false | undefined
  /** Custom route path for the privacy notice page, or `false` to silence `rgpd/privacy-notice`. */
  privacyNotice?: string | false | undefined
}

const COMPLIANCE_RULES = new Set<ComplianceRule>([
  ...RGAA_JSX_RULES,
  ...ECO_JSX_RULES,
  'rgesn/large-public-file',
  'rgesn/declaration',
  'rgesn/island-by-value',
  'rgpd/third-party-url',
  'rgpd/consent-retention',
  'rgpd/consent-preferences',
  'rgpd/cookie-category',
  'rgpd/cookie-purpose',
  'rgpd/privacy-notice',
  'lcen/legal-notice',
  'rgaa/document-lang',
  'rgaa/accessibility-statement',
  'rgaa/skip-link',
  'rgaa/page-title',
  'rgaa/contrast',
  'security/csrf-off',
  'security/proxy-no-site',
  'security/html-sink',
  'action/unguarded-public-form',
  'form/invalid-option',
  'form/schema-unsupported',
  'form/unchecked',
])

// The CNIL recommends keeping a cookie choice, consent or refusal, 6 months before asking again.
const CNIL_CHOICE_MAX_AGE = 15_552_000
const INLINE_MAP_METHODS = new Set(['map', 'flatMap'])
const DEFAULT_LEGAL_PATHS = new Set(['/mentions-legales', '/legal', '/legal-notice', '/imprint', '/impressum'])
const DEFAULT_PRIVACY_PATHS = new Set(['/privacy', '/privacy-policy', '/confidentialite', '/politique-de-confidentialite', '/donnees-personnelles', '/datenschutz'])
// A component named Label (or ui.Label) wraps its control like <label>.
const LABEL_COMPONENT_RE = /(?:^|\.)Label$/
// `<input>` type/name values that collect an email address or a phone number.
const PERSONAL_DATA_TYPES = new Set(['email', 'tel'])
const PERSONAL_DATA_NAMES = new Set(['email', 'phone', 'tel'])
const ACCESSIBILITY_PATHS = new Set(['/accessibilite', '/accessibility', '/declaration-accessibilite', '/accessibility-statement'])
const ECO_DECLARATION_PATHS = new Set(['/ecoconception', '/declaration-ecoconception', '/eco-design'])
// The markers in front of every detail the publisher must supply: `[to fill in` in the `prunelle new` notices, `[à compléter` in the pages `prunelle a11y`, `prunelle eco` and `prunelle rgpd` draft.
const TEMPLATE_PLACEHOLDER = /\[to fill in/g
const DRAFT_PLACEHOLDER = new RegExp(STATEMENT_PLACEHOLDER.replace('[', '\\['), 'g')

interface NoticeDetails { rule: ComplianceRule, page: string, law: string, marker: RegExp }
const LEGAL_NOTICE_DETAILS: NoticeDetails = { rule: 'lcen/legal-notice', page: 'legal notice', law: 'French law (LCEN art. 1-1) requires the publisher\'s identity, address and phone, the publication director and the host\'s name, address and phone', marker: TEMPLATE_PLACEHOLDER }
const PRIVACY_NOTICE_DETAILS: NoticeDetails = { rule: 'rgpd/privacy-notice', page: 'privacy notice', law: 'the RGPD (art. 13) requires the controller\'s identity and contact, the purposes and legal basis, the retention periods, the recipients and the rights of the people concerned', marker: new RegExp(`${TEMPLATE_PLACEHOLDER.source}|${DRAFT_PLACEHOLDER.source}`, 'g') }
const ECO_DECLARATION_DETAILS: NoticeDetails = { rule: 'rgesn/declaration', page: 'eco-design declaration', law: 'the RGESN 2024 asks it to name the service, the evaluating entity and a contact, the minimum hardware profile and the planned actions, and to justify each criterion', marker: DRAFT_PLACEHOLDER }
const STATEMENT_DETAILS: NoticeDetails = { rule: 'rgaa/accessibility-statement', page: 'accessibility statement', law: 'the RGAA requires it to name the publisher, the site it covers and the pages audited, and to give a contact for accessibility feedback', marker: DRAFT_PLACEHOLDER }
const LOCALE_PREFIX_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?|:[a-z_]\w*(?:=[^/]+)?\??|\[\[?[^\]]+\]\]?)(\/.+)$/i

const LINE_IGNORE_RE = /(?:^|[\s{;(,])\/\/\s*prunelle-ignore(-file)?[ \t]+([^\r\n]+)/g
const BLOCK_IGNORE_RE = /\/\*\s*prunelle-ignore(-file)?\s+([\s\S]*?)\*\//g
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g

interface IgnoreMap {
  lineStarts: readonly number[]
  fileRules: Set<ComplianceRule>
  lineRules: Map<number, Set<ComplianceRule>>
}

function extractRules(text: string): ComplianceRule[] {
  const out: ComplianceRule[] = []
  for (const token of text.trim().split(/[\s,]+/)) {
    if (COMPLIANCE_RULES.has(token as ComplianceRule))
      out.push(token as ComplianceRule)
  }
  return out
}

export function parsePrunelleIgnores(code: string): IgnoreMap {
  const lineStarts = getLineStarts(code)
  const fileRules = new Set<ComplianceRule>()
  const lineRules = new Map<number, Set<ComplianceRule>>()

  const record = (isFile: boolean, start: number, end: number, rawRules: string): void => {
    const rules = extractRules(rawRules)
    if (rules.length === 0)
      return
    if (isFile) {
      for (const r of rules)
        fileRules.add(r)
      return
    }
    const startLine = lineIndexAtOffset(lineStarts, start) + 1
    const endLine = lineIndexAtOffset(lineStarts, end) + 1
    for (const line of [startLine, endLine, endLine + 1]) {
      let set = lineRules.get(line)
      if (set === undefined) {
        set = new Set()
        lineRules.set(line, set)
      }
      for (const r of rules)
        set.add(r)
    }
  }

  for (const re of [LINE_IGNORE_RE, BLOCK_IGNORE_RE]) {
    re.lastIndex = 0
    for (let m = re.exec(code); m !== null; m = re.exec(code))
      record(m[1] === '-file', m.index, m.index + m[0].length, m[2]!)
  }
  return { lineStarts, fileRules, lineRules }
}

export function isIgnoredAt(ignores: IgnoreMap, rule: ComplianceRule, offset: number): boolean {
  if (ignores.fileRules.has(rule))
    return true
  const line = lineIndexAtOffset(ignores.lineStarts, offset) + 1
  return ignores.lineRules.get(line)?.has(rule) === true
}

export function isRuleIgnored(rule: ComplianceRule, compliance?: ComplianceConfig | undefined): boolean {
  if (rule === 'lcen/legal-notice' && compliance?.legalNotice === false)
    return true
  if (rule === 'rgpd/privacy-notice' && compliance?.privacyNotice === false)
    return true
  return compliance?.ignore?.includes(rule) === true
}

/** Whether a compiler warning should be surfaced given `compliance` and `site` config. */
export function shouldEmitWarning(warning: CompilerWarning, compliance?: ComplianceConfig | undefined, site?: string | undefined): boolean {
  if (warning.rule !== undefined && isRuleIgnored(warning.rule, compliance))
    return false
  if (warning.rule === 'rgpd/third-party-url' && warning.urlOrigin !== undefined) {
    const siteOrigin = parseOrigin(site)
    if (siteOrigin !== undefined && warning.urlOrigin === siteOrigin)
      return false
  }
  return true
}

interface AncestorState {
  labelDepth: number
  consentGateDepth: number
  interactiveAncestor: string | undefined
  inLoop: boolean
}

function isInlineMapCall(node: Node): node is Extract<Node, { type: 'CallExpression' }> {
  if (node.type !== 'CallExpression' || node.arguments.length === 0)
    return false
  const callee = unwrapTsExpr(node.callee)
  if (callee.type !== 'MemberExpression' || callee.computed || callee.property.type !== 'Identifier' || !INLINE_MAP_METHODS.has(callee.property.name))
    return false
  const first = node.arguments[0]!
  if (first.type === 'SpreadElement')
    return false
  const cb = unwrapTsExpr(first)
  return cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression'
}

function isFunctionNode(node: Node): boolean {
  return node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression'
}

// Collects `<label for / htmlFor>` targets owned by the current component/function (including inline `.map()` callbacks, excluding nested functions).
function collectDirectLabelTargets(root: Node | null | undefined): Set<string> {
  const targets = new Set<string>()
  const walkScope = (value: unknown, isRoot: boolean): void => {
    if (value === null || typeof value !== 'object')
      return
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++)
        walkScope(value[i], false)
      return
    }
    const node = value as Node
    if (typeof node.type !== 'string')
      return
    if (!isRoot && isFunctionNode(node))
      return
    if (isInlineMapCall(node)) {
      walkScope(node.callee, false)
      const cb = unwrapTsExpr(node.arguments[0]!)
      if (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')
        walkScope(cb.body, false)
      for (let i = 1; i < node.arguments.length; i++)
        walkScope(node.arguments[i], false)
      return
    }
    if (node.type === 'JSXElement' && jsxTagName(node.openingElement.name) === 'label') {
      const attrs = node.openingElement.attributes
      const key = attrTargetKey(findAttr(attrs, 'for') ?? findAttr(attrs, 'htmlFor'))
      if (key !== undefined)
        targets.add(key)
    }
    const keys = visitorKeys[node.type]
    if (keys !== undefined) {
      const rec = node as unknown as Record<string, unknown>
      for (let i = 0; i < keys.length; i++)
        walkScope(rec[keys[i]!], false)
    }
  }
  walkScope(root, true)
  return targets
}

// A gate on the essential category always renders its children, so it holds nothing back until consent.
function opensConsentGate(element: JSXElement, resolvedTag: string | undefined): boolean {
  return resolvedTag === 'ConsentGate' && staticStringValueOf(findAttr(element.openingElement.attributes, 'category')?.value ?? null) !== 'essential'
}

function definitelyExits(stmt: Node): boolean {
  if (stmt.type === 'ReturnStatement' || stmt.type === 'ThrowStatement')
    return true
  if (stmt.type === 'BlockStatement')
    return stmt.body.length > 0 && definitelyExits(stmt.body[stmt.body.length - 1]!)
  if (stmt.type === 'IfStatement')
    return stmt.alternate !== null && definitelyExits(stmt.consequent) && definitelyExits(stmt.alternate)
  return false
}

/** Runs RGAA & RGPD static JSX compliance checks on `program`, appending warnings (never throwing). */
export function checkCompliance(
  program: Program,
  filename: string,
  code: string,
  warnings: CompilerWarning[],
  resolveTag: (tag: string) => string | undefined,
): void {
  const ignores = parsePrunelleIgnores(code)
  const isIgnored = (rule: RgaaJsxRule | EcoJsxRule, elementStart: number, attrStart?: number): boolean =>
    isIgnoredAt(ignores, rule, elementStart) || (attrStart !== undefined && isIgnoredAt(ignores, rule, attrStart))

  const visitChildren = (node: Node, ancestors: AncestorState, scope: RgaaScope, labelTargets: ReadonlySet<string>): void => {
    const keys = visitorKeys[node.type]
    if (keys === undefined)
      return
    const rec = node as unknown as Record<string, unknown>
    for (let i = 0; i < keys.length; i++)
      visit(rec[keys[i]!], ancestors, scope, labelTargets)
  }

  const visit = (value: unknown, ancestors: AncestorState, scope: RgaaScope, labelTargets: ReadonlySet<string>): void => {
    if (value === null || typeof value !== 'object')
      return
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++)
        visit(value[i], ancestors, scope, labelTargets)
      return
    }
    const node = value as Node
    if (typeof node.type !== 'string')
      return

    if (isInlineMapCall(node)) {
      visit(node.callee, ancestors, scope, labelTargets)
      const cb = unwrapTsExpr(node.arguments[0]!)
      if (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression') {
        const loopAncestors: AncestorState = ancestors.inLoop ? ancestors : { ...ancestors, inLoop: true }
        visitChildren(cb, loopAncestors, createRgaaScope(), labelTargets)
      }
      for (let i = 1; i < node.arguments.length; i++)
        visit(node.arguments[i], ancestors, scope, labelTargets)
      return
    }

    if (isFunctionNode(node)) {
      const resetAncestors: AncestorState = {
        labelDepth: 0,
        consentGateDepth: ancestors.consentGateDepth,
        interactiveAncestor: undefined,
        inLoop: false,
      }
      visitChildren(node, resetAncestors, createRgaaScope(), collectDirectLabelTargets(node))
      return
    }

    if (node.type === 'ConditionalExpression') {
      visit(node.test, ancestors, scope, labelTargets)
      const branchA = cloneRgaaScope(scope)
      const branchB = cloneRgaaScope(scope)
      visit(node.consequent, ancestors, branchA, labelTargets)
      visit(node.alternate, ancestors, branchB, labelTargets)
      mergeRgaaScope(scope, branchA)
      mergeRgaaScope(scope, branchB)
      return
    }

    if (node.type === 'IfStatement') {
      visit(node.test, ancestors, scope, labelTargets)
      const branchA = cloneRgaaScope(scope)
      visit(node.consequent, ancestors, branchA, labelTargets)
      const branchB = cloneRgaaScope(scope)
      if (node.alternate !== null)
        visit(node.alternate, ancestors, branchB, labelTargets)
      if (!definitelyExits(node.consequent))
        mergeRgaaScope(scope, branchA)
      if (node.alternate !== null && !definitelyExits(node.alternate))
        mergeRgaaScope(scope, branchB)
      return
    }

    if (node.type === 'JSXElement') {
      const tag = jsxTagName(node.openingElement.name)
      const attrs = node.openingElement.attributes
      if (tag !== '') {
        const ctx = {
          filename,
          inLabel: ancestors.labelDepth > 0,
          inLoop: ancestors.inLoop,
          interactiveAncestor: ancestors.interactiveAncestor,
          labelTargets,
          scope,
          isIgnored,
          warnings,
        }
        const thirdPartyIgnored = (offset: number): boolean => isIgnoredAt(ignores, 'rgpd/third-party-url', offset)
        if (isComponentTag(tag)) {
          checkRgaaComponent(node, tag, ctx)
          if (ancestors.consentGateDepth === 0)
            checkThirdPartyComponent(node, tag, filename, thirdPartyIgnored, warnings)
        }
        else {
          checkRgaaElement(node, tag, ctx)
          checkEcoElement(node, tag, ctx)
          if (ancestors.consentGateDepth === 0)
            checkThirdPartyElement(node, tag, filename, thirdPartyIgnored, warnings)
        }
      }
      visit(attrs, ancestors, scope, labelTargets)
      const opensLabel = tag === 'label' || (isComponentTag(tag) && (LABEL_COMPONENT_RE.test(tag) || hasNonEmptyAttr(attrs, 'label')))
      const opensGate = opensConsentGate(node, resolveTag(tag))
      const nextInteractive = INTERACTIVE_ANCESTORS.has(tag) ? tag : ancestors.interactiveAncestor
      const childAncestors = opensLabel || opensGate || nextInteractive !== ancestors.interactiveAncestor
        ? {
            labelDepth: ancestors.labelDepth + (opensLabel ? 1 : 0),
            consentGateDepth: ancestors.consentGateDepth + (opensGate ? 1 : 0),
            interactiveAncestor: nextInteractive,
            inLoop: ancestors.inLoop,
          }
        : ancestors
      visit(node.children, childAncestors, scope, labelTargets)
      return
    }

    visitChildren(node, ancestors, scope, labelTargets)
  }

  visit(
    program,
    { labelDepth: 0, consentGateDepth: 0, interactiveAncestor: undefined, inLoop: false },
    createRgaaScope(),
    collectDirectLabelTargets(program),
  )
}

/** Scans a CSS file for third-party `@import` or `url(...)` origins (RGPD), respecting `/* prunelle-ignore *\/` and config. */
export function checkCssCompliance(
  relFile: string,
  code: string,
  compliance?: ComplianceConfig | undefined,
  site?: string | undefined,
): string[] {
  if (isRuleIgnored('rgpd/third-party-url', compliance))
    return []
  const ignores = parsePrunelleIgnores(code)
  if (ignores.fileRules.has('rgpd/third-party-url'))
    return []
  const siteOrigin = parseOrigin(site)

  const commentSpans: [number, number][] = []
  CSS_COMMENT_RE.lastIndex = 0
  for (let m = CSS_COMMENT_RE.exec(code); m !== null; m = CSS_COMMENT_RE.exec(code))
    commentSpans.push([m.index, m.index + m[0].length])
  const inComment = (offset: number): boolean => commentSpans.some(([s, e]) => offset >= s && offset < e)

  const seenUrls = new Set<string>()
  const out: string[] = []
  const recordUrl = (offset: number, rawUrl: string): void => {
    if (inComment(offset))
      return
    const key = `${offset}:${rawUrl}`
    if (seenUrls.has(key))
      return
    const origin = thirdPartyOrigin(rawUrl)
    if (origin === undefined || (siteOrigin !== undefined && origin === siteOrigin))
      return
    if (isIgnoredAt(ignores, 'rgpd/third-party-url', offset))
      return
    seenUrls.add(key)
    const loc = formatLoc(relFile, code, offset)
    out.push(formatDiagnostic(loc, `[rgpd/third-party-url] "${rawUrl}" in ${relFile} loads a third-party resource without consent: self-host it (e.g. @prunellejs/seo fonts or public/) or gate it with <ConsentGate category="...">.`, 'warning'))
  }

  for (const re of [CSS_IMPORT_RE, CSS_URL_RE]) {
    re.lastIndex = 0
    for (let m = re.exec(code); m !== null; m = re.exec(code)) {
      const url = m[1] ?? m[2] ?? m[3]
      if (url !== undefined)
        recordUrl(m.index + m[0].indexOf(url), url)
    }
  }
  return out
}

function normalizePath(path: string): string {
  const trimmed = path.trim()
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.length > 1 && withSlash.endsWith('/') ? withSlash.slice(0, -1).toLowerCase() : withSlash.toLowerCase()
}

function stripLocalePrefix(normalizedPath: string): string {
  const m = LOCALE_PREFIX_RE.exec(normalizedPath)
  return m !== null ? m[1]! : normalizedPath
}

function matchesNoticePath(routePath: string, custom: string | false | undefined, defaults: ReadonlySet<string>): boolean {
  const path = normalizePath(routePath)
  const bare = stripLocalePrefix(path)
  if (typeof custom === 'string') {
    const wanted = normalizePath(custom)
    return path === wanted || bare === wanted
  }
  return defaults.has(path) || defaults.has(bare)
}

function isLegalNoticePath(routePath: string, compliance: ComplianceConfig | undefined): boolean {
  return matchesNoticePath(routePath, compliance?.legalNotice, DEFAULT_LEGAL_PATHS)
}

function isStatementPath(routePath: string): boolean {
  return matchesNoticePath(routePath, undefined, ACCESSIBILITY_PATHS)
}

/** Checks project-level LCEN legal notice and RGAA accessibility statement routes. */
export function checkRouteCompliance(pageRoutePaths: readonly string[], compliance?: ComplianceConfig | undefined): string[] {
  if (pageRoutePaths.length === 0)
    return []
  const out: string[] = []

  if (!isRuleIgnored('lcen/legal-notice', compliance)) {
    const custom = typeof compliance?.legalNotice === 'string' ? normalizePath(compliance.legalNotice) : undefined
    const hasLegal = pageRoutePaths.some(p => isLegalNoticePath(p, compliance))
    if (!hasLegal) {
      const expected = custom ?? '/mentions-legales (or /legal)'
      out.push(formatDiagnostic('prunelle.config.ts:1:1', `[lcen/legal-notice] App has no legal notice route: add ${expected}, set compliance.legalNotice, or silence with compliance: { legalNotice: false }.`, 'warning'))
    }
  }

  if (compliance?.publicBody === true && !isRuleIgnored('rgaa/accessibility-statement', compliance)) {
    if (!pageRoutePaths.some(isStatementPath)) {
      out.push(formatDiagnostic('prunelle.config.ts:1:1', '[rgaa/accessibility-statement] Public-body site (compliance.publicBody: true) has no accessibility statement route: add /accessibilite (or /accessibility), or draft one with `prunelle a11y --draft`.', 'warning'))
    }
  }

  return out
}

export interface ProjectComplianceInput {
  root: string
  srcDir: string
  routesDir: string
  publicDir?: string | undefined
  routeFiles: readonly string[]
  analyses: ReadonlyMap<string, ModuleAnalysis>
  compliance?: ComplianceConfig | undefined
  /** `consent.maxAge` from the config, in seconds. */
  consentMaxAge?: number | undefined
  site?: string | undefined
  /** `lang` from the config. */
  lang?: string | undefined
  /** A plugin sets `<html lang>` per request, so a missing `lang` is not a mistake. */
  langFromPlugin?: boolean | undefined
  /** A plugin reports a page with no title itself, so `rgaa/page-title` would say it twice. */
  titleChecked?: boolean | undefined
}

/** True when a plugin sets `<html lang>` from the request's locale (`@prunellejs/i18n`). */
export function pluginSetsLang(plugins: readonly { name: string }[]): boolean {
  return plugins.some(p => p.name === '@prunellejs/i18n')
}

function contrastWarnings(relFile: string, code: string): string[] {
  const ignores = parsePrunelleIgnores(code)
  return contrastFindings(code)
    .filter(finding => !isIgnoredAt(ignores, 'rgaa/contrast', finding.offset))
    .map(finding => formatDiagnostic(formatLoc(relFile, code, finding.offset), finding.message, 'warning'))
}

/** True when a plugin warns about a page with no title (`@prunellejs/seo`). */
export function pluginChecksTitle(plugins: readonly { name: string }[]): boolean {
  return plugins.some(p => p.name === '@prunellejs/seo')
}

/** Collects project-level CSS third-party URL warnings and the LCEN, RGPD and RGAA notice warnings for `prunelle check` and production `prunelle build`. */
export function collectProjectComplianceWarnings(input: ProjectComplianceInput): string[] {
  const { root, srcDir, routesDir, routeFiles, analyses, compliance, consentMaxAge, site, lang, langFromPlugin } = input
  const publicDir = input.publicDir ?? join(root, 'public')
  const warnings: string[] = []
  if (consentMaxAge !== undefined && consentMaxAge > CNIL_CHOICE_MAX_AGE && !isRuleIgnored('rgpd/consent-retention', compliance))
    warnings.push(formatDiagnostic('prunelle.config.ts:1:1', `[rgpd/consent-retention] consent.maxAge keeps the visitor's choice ${Math.round(consentMaxAge / 86_400)} days, past the 6 months the CNIL recommends before asking again: lower it to 15552000 (180 days) or remove it.`, 'warning'))

  const srcFiles = existsSync(srcDir)
    ? walkFiles(srcDir, {
        skipDir: name => name === 'node_modules' || name === 'dist' || name.startsWith('.'),
        keep: entry => entry.name.endsWith('.css') || entry.name.endsWith('.tsx'),
      }).sort()
    : []
  // publicDir is served as is, so its stylesheets load whatever they point at too.
  const publicCss = walkFiles(publicDir, { keep: entry => entry.isFile() && entry.name.endsWith('.css') }).sort()
  for (const cssFile of [...srcFiles.filter(file => file.endsWith('.css')), ...publicCss]) {
    const code = readFileSync(cssFile, 'utf8')
    warnings.push(...checkCssCompliance(relPosix(root, cssFile), code, compliance, site))
    if (!isRuleIgnored('rgaa/contrast', compliance))
      warnings.push(...contrastWarnings(relPosix(root, cssFile), code))
  }

  const pagePaths: string[] = []
  for (const file of routeFiles) {
    if (basename(file).startsWith('_'))
      continue
    const analysis = analyses.get(file)
    if (analysis === undefined || !analysis.exportedNames.includes('default'))
      continue
    const routePath = fileToRoutePath(routesDir, file)
    pagePaths.push(routePath)
    if (isLegalNoticePath(routePath, compliance) && !isRuleIgnored('lcen/legal-notice', compliance))
      warnings.push(...legalNoticeWarnings(relPosix(root, file), readFileSync(file, 'utf8'), analysis))
    if (matchesNoticePath(routePath, compliance?.privacyNotice, DEFAULT_PRIVACY_PATHS) && !isRuleIgnored('rgpd/privacy-notice', compliance))
      warnings.push(...placeholderWarnings(relPosix(root, file), readFileSync(file, 'utf8'), PRIVACY_NOTICE_DETAILS))
    // Any site that publishes a statement, public body or not, publishes what it says.
    if (isStatementPath(routePath) && !isRuleIgnored('rgaa/accessibility-statement', compliance))
      warnings.push(...placeholderWarnings(relPosix(root, file), readFileSync(file, 'utf8'), STATEMENT_DETAILS))
    if (matchesNoticePath(routePath, undefined, ECO_DECLARATION_PATHS) && !isRuleIgnored('rgesn/declaration', compliance))
      warnings.push(...placeholderWarnings(relPosix(root, file), readFileSync(file, 'utf8'), ECO_DECLARATION_DETAILS))
  }
  warnings.push(...checkRouteCompliance(pagePaths, compliance))
  if (pagePaths.length > 0 && lang === undefined && langFromPlugin !== true && !isRuleIgnored('rgaa/document-lang', compliance))
    warnings.push(formatDiagnostic('prunelle.config.ts:1:1', '[rgaa/document-lang] No lang in prunelle.config.ts, so every page says <html lang="en"> and @prunellejs/ui speaks English: set lang: \'fr\' (or the language your pages are written in).', 'warning'))
  for (const finding of rgaaPageFindings({ root, routesDir, routeFiles, analyses, titleChecked: input.titleChecked === true, source: file => readFileSync(file, 'utf8') })) {
    if (!isRuleIgnored(finding.rule, compliance) && !parsePrunelleIgnores(readFileSync(join(root, finding.file), 'utf8')).fileRules.has(finding.rule))
      warnings.push(formatDiagnostic(`${finding.file}:${finding.line}:1`, `[${finding.rule}] ${finding.message}`, 'warning'))
  }
  warnings.push(...largePublicFileWarnings(root, isRuleIgnored('rgesn/large-public-file', compliance), publicDir))
  if (!isRuleIgnored('rgpd/privacy-notice', compliance) && !pagePaths.some(p => matchesNoticePath(p, compliance?.privacyNotice, DEFAULT_PRIVACY_PATHS))) {
    const tsxFiles = [...new Set([...srcFiles.filter(file => file.endsWith('.tsx')), ...routeFiles.filter(file => file.endsWith('.tsx'))])].sort()
    warnings.push(...privacyNoticeWarnings(root, tsxFiles, analyses, compliance?.privacyNotice))
  }
  return warnings
}

export function isPersonalDataInput(el: JSXElement): boolean {
  if (jsxTagName(el.openingElement.name) !== 'input')
    return false
  const attrs = el.openingElement.attributes
  const typeAttr = findAttr(attrs, 'type')
  const typeVal = typeAttr === undefined ? undefined : staticStringValueOf(typeAttr.value)?.toLowerCase()
  if (typeVal !== undefined && PERSONAL_DATA_TYPES.has(typeVal))
    return true
  const nameAttr = findAttr(attrs, 'name')
  const nameVal = nameAttr === undefined ? undefined : staticStringValueOf(nameAttr.value)?.toLowerCase()
  return nameVal !== undefined && PERSONAL_DATA_NAMES.has(nameVal)
}

function findPersonalDataInputOffset(program: Program, ignores: IgnoreMap): number | undefined {
  let found: number | undefined
  walk(program, (node): boolean | undefined => {
    if (found !== undefined)
      return false
    if (node.type === 'JSXElement' && isPersonalDataInput(node) && !isIgnoredAt(ignores, 'rgpd/privacy-notice', node.start)) {
      found = node.start
      return false
    }
    return undefined
  })
  return found
}

// One warning, at the first un-ignored form field collecting an email or a phone number: a single privacy page covers every form.
function privacyNoticeWarnings(root: string, tsxFiles: readonly string[], analyses: ReadonlyMap<string, ModuleAnalysis>, custom: string | false | undefined): string[] {
  for (const file of tsxFiles) {
    const analysis = analyses.get(file)
    if (analysis !== undefined && !analysis.hasJsx)
      continue
    const code = readFileSync(file, 'utf8')
    const ignores = parsePrunelleIgnores(code)
    if (ignores.fileRules.has('rgpd/privacy-notice'))
      continue
    const program = analysis?.program ?? parseSync(file, code, { lang: 'tsx' }).program
    const offset = findPersonalDataInputOffset(program, ignores)
    if (offset === undefined)
      continue
    const relFile = relPosix(root, file)
    const expected = typeof custom === 'string' ? normalizePath(custom) : '/privacy (or /confidentialite)'
    return [formatDiagnostic(formatLoc(relFile, code, offset), `[rgpd/privacy-notice] ${relFile} collects an email or a phone number but the app has no privacy notice route: RGPD art. 13 requires telling people, as their data is collected, who processes it, why, for how long and what their rights are; add ${expected} and link it beside the form, set compliance.privacyNotice, or silence with compliance: { privacyNotice: false }.`, 'warning')]
  }
  return []
}

// A legal notice route that renders no text is a page, not a notice; one with text still has its placeholders checked.
function legalNoticeWarnings(relFile: string, code: string, analysis: ModuleAnalysis): string[] {
  const { rule, page, law } = LEGAL_NOTICE_DETAILS
  if (parsePrunelleIgnores(code).fileRules.has(rule) || !rendersNoText(analysis.program))
    return placeholderWarnings(relFile, code, LEGAL_NOTICE_DETAILS)
  return [formatDiagnostic(`${relFile}:1:1`, `[${rule}] The ${page} page ${relFile} renders no text: ${law}; write it in the page.`, 'warning')]
}

// One warning for the first unfilled detail outside comments and ignores: the publisher fills them all in one pass.
function placeholderWarnings(relFile: string, code: string, notice: NoticeDetails): string[] {
  let ignores: ReturnType<typeof parsePrunelleIgnores> | undefined
  let comments: { start: number, end: number }[] | undefined
  for (const { index: offset, 0: marker } of code.matchAll(notice.marker)) {
    ignores ??= parsePrunelleIgnores(code)
    if (ignores.fileRules.has(notice.rule))
      return []
    comments ??= parseSync(relFile, code, { lang: relFile.endsWith('.tsx') ? 'tsx' : 'ts' }).comments
    if (!comments.some(c => offset >= c.start && offset < c.end) && !isIgnoredAt(ignores, notice.rule, offset))
      return [formatDiagnostic(formatLoc(relFile, code, offset), `[${notice.rule}] The ${notice.page} still holds "${marker} ...]" placeholders: ${notice.law}; replace every placeholder in ${relFile}.`, 'warning')]
  }
  return []
}
