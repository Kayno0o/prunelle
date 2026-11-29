// French web law compliance checks (RGAA, RGPD, LCEN): static TSX/CSS warnings and route-level checks with explicit silencing.

import type { JSXAttribute, JSXElement, Node, Program } from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import type { RgaaJsxRule, RgaaScope } from './compliance-rgaa'
import type { CompilerWarning } from './mistakes'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { visitorKeys } from 'oxc-parser'
import { relPosix, walkFiles } from '../build/files'
import { fileToRoutePath } from '../build/routes'
import {
  attrTargetKey,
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
import { formatDiagnostic, formatLoc, getLineStarts, isComponentTag, jsxTagName, lineIndexAtOffset, unwrapTsExpr } from './shared'

export type ComplianceRule =
  | RgaaJsxRule
  | 'rgpd/third-party-url'
  | 'rgpd/privacy-notice'
  | 'lcen/legal-notice'
  | 'rgaa/accessibility-statement'
  | FormWarningRule

/** The warnings of the form-vs-action check (`cli/check-forms.ts`), silenced like the compliance rules. */
export type FormWarningRule = 'action/unguarded-public-form' | 'form/invalid-option' | 'form/schema-unsupported'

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
  'rgpd/third-party-url',
  'rgpd/privacy-notice',
  'lcen/legal-notice',
  'rgaa/accessibility-statement',
  'action/unguarded-public-form',
  'form/invalid-option',
  'form/schema-unsupported',
])

const THIRD_PARTY_LINK_RELS = new Set(['stylesheet', 'preload', 'preconnect', 'dns-prefetch', 'modulepreload', 'icon'])
const THIRD_PARTY_SRC_TAGS = new Set(['script', 'iframe', 'img', 'video', 'audio', 'source', 'embed'])
const THIRD_PARTY_SRCSET_TAGS = new Set(['img', 'source'])
const INLINE_MAP_METHODS = new Set(['map', 'flatMap'])
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'])
const DEFAULT_LEGAL_PATHS = new Set(['/mentions-legales', '/legal', '/legal-notice', '/imprint', '/impressum', '/cgu', '/cgv'])
const DEFAULT_PRIVACY_PATHS = new Set(['/privacy', '/privacy-policy', '/confidentialite', '/politique-de-confidentialite', '/donnees-personnelles', '/datenschutz'])
// An <input> collecting an email or a phone number, by its type or its name.
const PERSONAL_DATA_INPUT_RE = /<input\b[^>]*?\b(?:type=["'](?:email|tel)["']|name=["'](?:email|phone|tel)["'])/
const ACCESSIBILITY_PATHS = new Set(['/accessibilite', '/accessibility', '/declaration-accessibilite', '/accessibility-statement'])
// The marker the `prunelle new` legal and privacy notices put in front of every detail the publisher must supply.
const TEMPLATE_PLACEHOLDER = '[to fill in'

interface NoticeDetails { rule: ComplianceRule, page: string, law: string }
const LEGAL_NOTICE_DETAILS: NoticeDetails = { rule: 'lcen/legal-notice', page: 'legal notice', law: 'French law (LCEN art. 1-1) requires the publisher\'s identity, address and phone, the publication director and the host\'s name, address and phone' }
const PRIVACY_NOTICE_DETAILS: NoticeDetails = { rule: 'rgpd/privacy-notice', page: 'privacy notice', law: 'the RGPD (art. 13) requires the controller\'s identity and contact, the purposes and legal basis, the retention periods, the recipients and the rights of the people concerned' }
const LOCALE_PREFIX_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?|:[a-z_]\w*(?:=[^/]+)?\??|\[\[?[^\]]+\]\]?)(\/.+)$/i

const LINE_IGNORE_RE = /(?:^|[\s{;(,])\/\/\s*prunelle-ignore(-file)?[ \t]+([^\r\n]+)/g
const BLOCK_IGNORE_RE = /\/\*\s*prunelle-ignore(-file)?\s+([\s\S]*?)\*\//g
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g
const CSS_IMPORT_RE = /@import\s+(?:url\(\s*)?(?:'([^']+)'|"([^"]+)"|([^'"\s);]+))/gi
const CSS_URL_RE = /url\(\s*(?:'([^']+)'|"([^"]+)"|([^'"\s)]+))\s*\)/gi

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

export function parseOrigin(url: string | undefined): string | undefined {
  if (url === undefined || url.trim() === '')
    return undefined
  try {
    return new URL(url.trim()).origin
  }
  catch {
    return undefined
  }
}

/** Returns the external origin when `rawUrl` points to a non-localhost third-party URL, or `undefined` otherwise. */
export function thirdPartyOrigin(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim()
  if (!/^(?:https?:)?\/\//i.test(trimmed))
    return undefined
  try {
    const parsed = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return undefined
    const host = parsed.hostname.toLowerCase()
    if (LOCAL_HOSTS.has(host) || host.endsWith('.localhost'))
      return undefined
    return parsed.origin
  }
  catch {
    return undefined
  }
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

function reportThirdPartyAttr(
  tag: string,
  attrName: string,
  attr: JSXAttribute | undefined,
  filename: string,
  ignores: IgnoreMap,
  warnings: CompilerWarning[],
  isSrcset = false,
): void {
  if (attr === undefined)
    return
  const raw = staticStringValueOf(attr.value)
  if (raw === undefined)
    return
  const urls = isSrcset
    ? raw.split(',').map(part => part.trim().split(/\s+/, 1)[0] ?? '').filter(Boolean)
    : [raw]
  for (const url of urls) {
    const origin = thirdPartyOrigin(url)
    if (origin === undefined)
      continue
    if (!isIgnoredAt(ignores, 'rgpd/third-party-url', attr.start)) {
      warnings.push({
        rule: 'rgpd/third-party-url',
        urlOrigin: origin,
        start: attr.start,
        message: `[rgpd/third-party-url] <${tag} ${attrName}="${url}"> in ${filename} loads a third-party resource without consent: self-host it (e.g. @prunellejs/seo fonts or public/) or wrap it in <ConsentGate category="...">.`,
      })
    }
    return
  }
}

function checkThirdPartyElement(
  element: JSXElement,
  tag: string,
  filename: string,
  ignores: IgnoreMap,
  warnings: CompilerWarning[],
): void {
  const attrs = element.openingElement.attributes
  if (THIRD_PARTY_SRC_TAGS.has(tag))
    reportThirdPartyAttr(tag, 'src', findAttr(attrs, 'src'), filename, ignores, warnings)
  if (THIRD_PARTY_SRCSET_TAGS.has(tag))
    reportThirdPartyAttr(tag, 'srcset', findAttr(attrs, 'srcset'), filename, ignores, warnings, true)
  if (tag === 'object')
    reportThirdPartyAttr(tag, 'data', findAttr(attrs, 'data'), filename, ignores, warnings)
  if (tag === 'link') {
    const relVal = staticStringValueOf(findAttr(attrs, 'rel')?.value ?? null)
    if (relVal === undefined)
      return
    const rels = relVal.toLowerCase().split(/\s+/)
    if (rels.some(r => THIRD_PARTY_LINK_RELS.has(r)))
      reportThirdPartyAttr(tag, 'href', findAttr(attrs, 'href'), filename, ignores, warnings)
  }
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
  const isIgnored = (rule: RgaaJsxRule, elementStart: number, attrStart?: number): boolean =>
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
      if (tag !== '' && !isComponentTag(tag)) {
        checkRgaaElement(node, tag, {
          filename,
          inLabel: ancestors.labelDepth > 0,
          inLoop: ancestors.inLoop,
          interactiveAncestor: ancestors.interactiveAncestor,
          labelTargets,
          scope,
          isIgnored,
          warnings,
        })
        if (ancestors.consentGateDepth === 0)
          checkThirdPartyElement(node, tag, filename, ignores, warnings)
      }
      visit(attrs, ancestors, scope, labelTargets)
      const opensLabel = tag === 'label' || (isComponentTag(tag) && hasNonEmptyAttr(attrs, 'label'))
      const opensConsentGate = resolveTag(tag) === 'ConsentGate'
      const nextInteractive = INTERACTIVE_ANCESTORS.has(tag) ? tag : ancestors.interactiveAncestor
      const childAncestors = opensLabel || opensConsentGate || nextInteractive !== ancestors.interactiveAncestor
        ? {
            labelDepth: ancestors.labelDepth + (opensLabel ? 1 : 0),
            consentGateDepth: ancestors.consentGateDepth + (opensConsentGate ? 1 : 0),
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

/** Checks project-level LCEN legal notice and RGAA accessibility statement routes. */
export function checkRouteCompliance(pageRoutePaths: readonly string[], compliance?: ComplianceConfig | undefined): string[] {
  if (pageRoutePaths.length === 0)
    return []
  const normalized = new Set(pageRoutePaths.map(normalizePath))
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
    const hasA11y = [...normalized].some(p => ACCESSIBILITY_PATHS.has(p) || ACCESSIBILITY_PATHS.has(stripLocalePrefix(p)))
    if (!hasA11y) {
      out.push(formatDiagnostic('prunelle.config.ts:1:1', '[rgaa/accessibility-statement] Public-body site (compliance.publicBody: true) has no accessibility statement route: add /accessibilite (or /accessibility), or draft one with `prunelle a11y --draft`.', 'warning'))
    }
  }

  return out
}

export interface ProjectComplianceInput {
  root: string
  srcDir: string
  routesDir: string
  routeFiles: readonly string[]
  analyses: ReadonlyMap<string, ModuleAnalysis>
  compliance?: ComplianceConfig | undefined
  site?: string | undefined
}

/** Collects project-level CSS third-party URL warnings and the LCEN, RGPD and RGAA notice warnings for `prunelle check` and production `prunelle build`. */
export function collectProjectComplianceWarnings(input: ProjectComplianceInput): string[] {
  const { root, srcDir, routesDir, routeFiles, analyses, compliance, site } = input
  const warnings: string[] = []

  const srcFiles = existsSync(srcDir)
    ? walkFiles(srcDir, {
        skipDir: name => name === 'node_modules' || name === 'dist' || name.startsWith('.'),
        keep: entry => entry.name.endsWith('.css') || entry.name.endsWith('.tsx'),
      }).sort()
    : []
  for (const cssFile of srcFiles.filter(file => file.endsWith('.css'))) {
    const code = readFileSync(cssFile, 'utf8')
    warnings.push(...checkCssCompliance(relPosix(root, cssFile), code, compliance, site))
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
      warnings.push(...placeholderWarnings(relPosix(root, file), readFileSync(file, 'utf8'), LEGAL_NOTICE_DETAILS))
    if (matchesNoticePath(routePath, compliance?.privacyNotice, DEFAULT_PRIVACY_PATHS) && !isRuleIgnored('rgpd/privacy-notice', compliance))
      warnings.push(...placeholderWarnings(relPosix(root, file), readFileSync(file, 'utf8'), PRIVACY_NOTICE_DETAILS))
  }
  warnings.push(...checkRouteCompliance(pagePaths, compliance))
  if (!isRuleIgnored('rgpd/privacy-notice', compliance) && !pagePaths.some(p => matchesNoticePath(p, compliance?.privacyNotice, DEFAULT_PRIVACY_PATHS)))
    warnings.push(...privacyNoticeWarnings(root, srcFiles.filter(file => file.endsWith('.tsx')), compliance?.privacyNotice))
  return warnings
}

// One warning, at the first form field collecting an email or a phone number: a single privacy page covers every form.
function privacyNoticeWarnings(root: string, tsxFiles: readonly string[], custom: string | false | undefined): string[] {
  for (const file of tsxFiles) {
    const code = readFileSync(file, 'utf8')
    const match = PERSONAL_DATA_INPUT_RE.exec(code)
    if (match === null)
      continue
    const relFile = relPosix(root, file)
    const expected = typeof custom === 'string' ? normalizePath(custom) : '/privacy (or /confidentialite)'
    return [formatDiagnostic(formatLoc(relFile, code, match.index), `[rgpd/privacy-notice] ${relFile} collects an email or a phone number but the app has no privacy notice route: RGPD art. 13 requires telling people, as their data is collected, who processes it, why, for how long and what their rights are; add ${expected} and link it beside the form, set compliance.privacyNotice, or silence with compliance: { privacyNotice: false }.`, 'warning')]
  }
  return []
}

// One warning for the first unfilled detail: the publisher fills them all in one pass.
function placeholderWarnings(relFile: string, code: string, notice: NoticeDetails): string[] {
  const offset = code.indexOf(TEMPLATE_PLACEHOLDER)
  if (offset === -1)
    return []
  return [formatDiagnostic(formatLoc(relFile, code, offset), `[${notice.rule}] The ${notice.page} still holds "${TEMPLATE_PLACEHOLDER} ...]" placeholders: ${notice.law}; replace every placeholder in ${relFile}.`, 'warning')]
}
