// Built-in `prunelle a11y` axe-core + Chromium route auditor, RGAA 4.1 reporting, and accessibility declaration drafter.

import type { RouteManifestEntry } from '../build/manifest'
import type { PrunellePlugin } from '../plugins/types'
import type { BrowserTest, BrowserTestOptions } from '../test/browser'
import type { AccessibilityDeclarationResult, ManualAudit } from './declaration'
import type { RgaaCriterion } from './rgaa-map'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { relPosix } from '../build/files'
import { loadConfig } from '../plugins/load'
import { DEFAULT_DECLARATION_PATH, draftAccessibilityStatement } from './declaration'
import { rgaaCriteriaForAxeRule } from './rgaa-map'

export { DEFAULT_DECLARATION_PATH, draftAccessibilityStatement, inferComplianceStatus } from './declaration'
export type { AccessibilityDeclarationOptions, AccessibilityDeclarationResult, ComplianceStatus, ManualAudit } from './declaration'
export { AXE_TO_RGAA, RGAA_CRITERIA, rgaaCriteriaForAxeRule } from './rgaa-map'
export type { RgaaCriterion } from './rgaa-map'

export type A11yImpact = 'minor' | 'moderate' | 'serious' | 'critical'

export interface A11yViolationNode {
  target: string[]
  html: string
  failureSummary?: string | undefined
}

export interface A11yViolation {
  id: string
  impact: A11yImpact
  description: string
  help: string
  helpUrl: string
  tags: string[]
  rgaa: RgaaCriterion[]
  nodes: A11yViolationNode[]
}

export interface A11yRouteReport {
  route: string
  url: string
  violations: A11yViolation[]
  passes: number
  incomplete: number
  /** What axe could not decide (axe's `incomplete`), to check by hand: same shape as a violation. */
  toCheck: A11yViolation[]
  pageErrors: string[]
}

export interface A11yAuditReport {
  root: string
  auditedAt: string
  axeVersion?: string | undefined
  tags: string[]
  routes: A11yRouteReport[]
  /** Routes of the build the audit did not open (dynamic routes with no prerendered URL, pages left out for want of `--all-static`, non-HTML responses): pass them with `--routes` to cover them. */
  skipped: string[]
  totalViolations: number
  totalNodes: number
  ok: boolean
}

export interface A11yAuditOptions {
  /** Application root directory. */
  root: string
  /** Explicit route paths to audit (overrides manifest discovery). */
  routes?: readonly string[] | undefined
  /** Include static non-dynamic HTML routes even when prerendered routes exist. */
  includeAllStatic?: boolean | undefined
  /** Axe tags to evaluate (default: `['RGAAv4', 'wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']`, axe's RGAA rules plus WCAG 2.1 A and AA). */
  tags?: readonly string[] | undefined
  /** Chrome or Chromium executable path (forwarded to `testBrowser`). */
  browserPath?: string | undefined
  /** Per-page navigation/evaluation timeout in milliseconds (default: 10000). */
  timeout?: number | undefined
  /** Optional custom `routesDir` (forwarded to `testBrowser`). */
  routesDir?: string | undefined
  /** Optional custom `outDir` (forwarded to `testBrowser`). */
  outDir?: string | undefined
  /** Optional plugin override (forwarded to `testBrowser`). */
  plugins?: PrunellePlugin[] | undefined
}

export const DEFAULT_AXE_TAGS: readonly string[] = ['RGAAv4', 'wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']

const AXE_SPECIFIER = 'axe-core'

interface LoadedAxe {
  source: string
  version?: string | undefined
}

interface RawAxeNode {
  target?: unknown[] | undefined
  html?: string | undefined
  failureSummary?: string | undefined
}

interface RawAxeViolation {
  id: string
  impact?: string | null | undefined
  description: string
  help: string
  helpUrl: string
  tags: string[]
  nodes: RawAxeNode[]
}

interface RawAxeRunResult {
  violations: RawAxeViolation[]
  passes: number
  incomplete: RawAxeViolation[]
}

interface TestBrowserModule {
  testBrowser: (options: BrowserTestOptions) => Promise<BrowserTest>
}

// Keep axe-core and testBrowser dynamically resolved so neither axe-core nor playwright-core enters any client or server bundle.
async function loadAxe(): Promise<LoadedAxe> {
  try {
    const mod = await import(AXE_SPECIFIER) as { source?: unknown, version?: unknown, default?: { source?: unknown, version?: unknown } }
    const source = typeof mod.source === 'string' ? mod.source : mod.default?.source
    const version = typeof mod.version === 'string' ? mod.version : typeof mod.default?.version === 'string' ? mod.default.version : undefined
    if (typeof source !== 'string' || source.length === 0)
      throw new Error('axe-core did not expose a `source` script string')
    return { source, version }
  }
  catch (error) {
    if (error instanceof Error && error.message.startsWith('axe-core did not'))
      throw new Error(`prunelle: ${error.message}.`, { cause: error })
    throw new Error('prunelle: a11y audit needs axe-core, and it is not installed: run `bun add -d axe-core`.', { cause: error })
  }
}

async function loadTestBrowser(): Promise<TestBrowserModule['testBrowser']> {
  const url = new URL('../test/browser.ts', import.meta.url).href
  const mod = await import(url) as TestBrowserModule
  return mod.testBrowser
}

function normalizeRoutePath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '/')
    return '/'
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.length > 1 && withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash
}

function sortRoutes(routes: Iterable<string>): string[] {
  return [...new Set([...routes].map(normalizeRoutePath))].sort((a, b) => {
    if (a === '/')
      return -1
    if (b === '/')
      return 1
    return a.localeCompare(b)
  })
}

function collectPrerenderedHtmlRoutes(routes: readonly RouteManifestEntry[]): string[] {
  const urls: string[] = []
  for (const route of routes) {
    if (route.prerendered === undefined)
      continue
    for (const [url, relFile] of Object.entries(route.prerendered)) {
      if (relFile.endsWith('.html') || relFile.endsWith('.htm'))
        urls.push(url)
    }
  }
  return sortRoutes(urls)
}

async function discoverRoutesToAudit(
  browser: BrowserTest,
  explicitRoutes: readonly string[] | undefined,
  includeAllStatic: boolean,
): Promise<{ routes: string[], skipped: string[] }> {
  if (explicitRoutes !== undefined && explicitRoutes.length > 0)
    return { routes: sortRoutes(explicitRoutes), skipped: [] }

  const manifestRoutes = browser.app.manifest?.routes ?? []
  const prerendered = collectPrerenderedHtmlRoutes(manifestRoutes)
  const covered = new Set(manifestRoutes.filter(r => collectPrerenderedHtmlRoutes([r]).length > 0).map(r => r.path))
  if (prerendered.length > 0 && !includeAllStatic)
    return { routes: prerendered, skipped: sortRoutes(manifestRoutes.map(r => r.path).filter(path => !covered.has(path))) }

  const discovered = new Set<string>(prerendered)
  const skipped: string[] = []
  for (const route of manifestRoutes) {
    if (covered.has(route.path))
      continue
    if (route.path.includes(':') || route.path.includes('*')) {
      skipped.push(route.path)
      continue
    }
    const normalized = normalizeRoutePath(route.path)
    if (discovered.has(normalized))
      continue
    const probe = await browser.app.get(normalized)
    const contentType = (probe.headers.get('content-type') ?? '').toLowerCase()
    if (probe.status < 400 && contentType.includes('text/html'))
      discovered.add(normalized)
    else
      skipped.push(route.path)
  }
  return { routes: sortRoutes(discovered), skipped: sortRoutes(skipped) }
}

function normalizeImpact(raw: string | null | undefined): A11yImpact {
  if (raw === 'minor' || raw === 'moderate' || raw === 'serious' || raw === 'critical')
    return raw
  return 'moderate'
}

function mapAxeViolations(rawViolations: readonly RawAxeViolation[]): A11yViolation[] {
  return rawViolations.map(v => ({
    id: v.id,
    impact: normalizeImpact(v.impact),
    description: v.description,
    help: v.help,
    helpUrl: v.helpUrl,
    tags: Array.isArray(v.tags) ? v.tags.map(String) : [],
    rgaa: rgaaCriteriaForAxeRule(v.id, Array.isArray(v.tags) ? v.tags : []),
    nodes: (Array.isArray(v.nodes) ? v.nodes : []).map(n => ({
      target: Array.isArray(n.target) ? n.target.map(String) : [],
      html: typeof n.html === 'string' ? n.html : '',
      failureSummary: typeof n.failureSummary === 'string' && n.failureSummary.length > 0 ? n.failureSummary : undefined,
    })),
  }))
}

async function auditRoute(browser: BrowserTest, route: string, axeSource: string, tags: readonly string[]): Promise<A11yRouteReport> {
  const page = await browser.open(route)
  try {
    await page.evaluate(`${axeSource};\nvoid 0`)
    const runExpr = `(() => {
      if (!window.axe || typeof window.axe.run !== 'function')
        throw new Error('axe-core failed to initialize in page');
      const toPlain = (v) => ({
        id: v.id,
        impact: v.impact || 'moderate',
        description: v.description,
        help: v.help,
        helpUrl: v.helpUrl,
        tags: v.tags,
        nodes: v.nodes.map((n) => ({
          target: Array.isArray(n.target) ? n.target.map(String) : [],
          html: n.html || '',
          failureSummary: n.failureSummary || undefined,
        })),
      });
      return window.axe.run(document, ${JSON.stringify({ runOnly: { type: 'tag', values: tags } })}).then((res) => ({
        violations: res.violations.map(toPlain),
        passes: res.passes.length,
        incomplete: res.incomplete.map(toPlain),
      }));
    })()`
    const raw = await page.evaluate<RawAxeRunResult>(runExpr)
    return {
      route,
      url: page.url,
      violations: mapAxeViolations(raw.violations),
      passes: raw.passes,
      incomplete: raw.incomplete.length,
      toCheck: mapAxeViolations(raw.incomplete),
      pageErrors: [...page.errors],
    }
  }
  finally {
    await page.close()
  }
}

/** Builds the app, serves it in Chromium via `testBrowser`, and runs `axe-core` on every discovered route. */
export async function auditAccessibility(options: A11yAuditOptions): Promise<A11yAuditReport> {
  const root = resolve(options.root)
  const tags = options.tags !== undefined && options.tags.length > 0 ? [...options.tags] : [...DEFAULT_AXE_TAGS]
  const axe = await loadAxe()
  const runBrowser = await loadTestBrowser()

  const browser = await runBrowser({
    root,
    routesDir: options.routesDir,
    outDir: options.outDir,
    plugins: options.plugins,
    browserPath: options.browserPath,
    timeout: options.timeout,
  })

  try {
    const { routes, skipped } = await discoverRoutesToAudit(browser, options.routes, options.includeAllStatic === true)
    const results: A11yRouteReport[] = Array.from({ length: routes.length })
    let next = 0
    const workers = Math.min(4, routes.length)
    await Promise.all(Array.from({ length: workers }, async () => {
      while (next < routes.length) {
        const index = next++
        results[index] = await auditRoute(browser, routes[index]!, axe.source, tags)
      }
    }))

    let totalViolations = 0
    let totalNodes = 0
    for (const r of results) {
      totalViolations += r.violations.length
      for (const v of r.violations)
        totalNodes += v.nodes.length
    }

    return {
      root,
      auditedAt: new Date().toISOString(),
      axeVersion: axe.version,
      tags,
      routes: results,
      skipped,
      totalViolations,
      totalNodes,
      ok: totalViolations === 0,
    }
  }
  finally {
    await browser.close()
  }
}

/** Formats an `A11yAuditReport` into a human-readable CLI report grouped by route with RGAA 4.1 criteria. */
export function formatA11yReport(report: A11yAuditReport): string {
  const lines: string[] = []
  const routeWord = report.routes.length === 1 ? 'route' : 'routes'
  lines.push(`prunelle a11y: audited ${report.routes.length} ${routeWord} (${report.tags.join(', ')})`)

  const skippedLine = (): string => `  not audited: ${report.skipped.join(', ')} (pass them with --routes to audit them)`
  if (report.routes.length === 0) {
    lines.push('  No prerendered or static HTML routes were found to audit. Pass --routes /path to target specific routes.')
    if (report.skipped.length > 0)
      lines.push(skippedLine())
    return lines.join('\n')
  }

  const rgaaOf = (v: A11yViolation): string => v.rgaa.length > 0 ? ` (RGAA ${v.rgaa.map(c => c.id).join(', ')})` : ''
  const elements = (count: number): string => `${count} ${count === 1 ? 'element' : 'elements'}`
  const details = (v: A11yViolation): void => {
    lines.push(`      ${v.help}`)
    const firstSelector = v.nodes[0]?.target.join(' > ')
    if (firstSelector)
      lines.push(`      Selector: ${firstSelector}`)
    lines.push(`      Help: ${v.helpUrl}`)
  }
  for (const r of report.routes) {
    if (r.violations.length === 0) {
      lines.push(`  ✓ ${r.route} (0 violations, ${r.passes} passes)`)
    }
    else {
      const routeNodes = r.violations.reduce((sum, v) => sum + v.nodes.length, 0)
      lines.push(`  ✗ ${r.route} (${r.violations.length} ${r.violations.length === 1 ? 'violation' : 'violations'}, ${elements(routeNodes)})`)
    }
    for (const v of r.violations) {
      lines.push(`    [${v.impact}] ${v.id}${rgaaOf(v)} — ${elements(v.nodes.length)}`)
      details(v)
    }
    // axe's `incomplete`: it found the elements but cannot tell whether they pass.
    for (const v of r.toCheck) {
      lines.push(`    to check by hand: ${v.id}${rgaaOf(v)}, ${elements(v.nodes.length)}`)
      details(v)
    }
    for (const error of r.pageErrors)
      lines.push(`    page error: ${error}`)
  }

  const toCheck = report.routes.reduce((sum, r) => sum + r.incomplete, 0)
  if (toCheck > 0)
    lines.push(`  ${toCheck} ${toCheck === 1 ? 'check' : 'checks'} axe could not decide: to check by hand.`)
  const pageErrors = report.routes.reduce((sum, r) => sum + r.pageErrors.length, 0)
  if (pageErrors > 0)
    lines.push(`  ${pageErrors} JavaScript ${pageErrors === 1 ? 'error' : 'errors'} on the audited pages: a broken page may hide what axe would flag.`)
  if (report.skipped.length > 0)
    lines.push(skippedLine())

  if (report.ok) {
    lines.push(`✓ 0 accessibility violations across ${report.routes.length} ${routeWord}.`)
  }
  else {
    const failedRoutes = report.routes.filter(r => r.violations.length > 0).length
    lines.push(`✗ ${report.totalViolations} violation${report.totalViolations === 1 ? '' : 's'} across ${report.totalNodes} element${report.totalNodes === 1 ? '' : 's'} on ${failedRoutes} ${failedRoutes === 1 ? 'route' : 'routes'}.`)
  }
  return lines.join('\n')
}

export interface RunA11yOptions {
  root: string
  routes?: readonly string[] | undefined
  includeAllStatic?: boolean | undefined
  draft?: string | undefined
  force?: boolean | undefined
  audit?: ManualAudit | undefined
  organization?: string | undefined
  contactEmail?: string | undefined
}

export interface RunA11yResult {
  report: A11yAuditReport
  drafted?: AccessibilityDeclarationResult | undefined
}

/** Runs `prunelle a11y`: audits rendered routes with axe-core + RGAA 4.1 and optionally drafts the accessibility declaration. */
export async function runA11y(options: RunA11yOptions): Promise<RunA11yResult> {
  const root = resolve(options.root)
  const wantDraft = options.draft !== undefined
  const draftDest = options.draft !== undefined && options.draft !== '' ? options.draft : DEFAULT_DECLARATION_PATH
  if (wantDraft && options.force !== true) {
    const dest = resolve(root, draftDest)
    if (existsSync(dest))
      throw new Error(`prunelle a11y: ${relPosix(root, dest)} already exists: pass --force to overwrite it`)
  }
  const report = await auditAccessibility({
    root,
    routes: options.routes,
    includeAllStatic: options.includeAllStatic === true,
  })
  const drafted = wantDraft
    ? draftAccessibilityStatement({
        root,
        outPath: draftDest,
        report,
        organization: options.organization,
        contactEmail: options.contactEmail,
        siteUrl: (await loadConfig(root)).site,
        audit: options.audit,
        force: options.force === true,
      })
    : undefined
  return { report, drafted }
}
