// The RGAA criteria a page meets through its layouts as much as through itself: a link past the blocks every page repeats (12.7) and a title (8.5).

import type { JSXChild, JSXElement, Program } from 'oxc-parser'
import type { ModuleAnalysis } from './analyze'
import { basename } from 'node:path'
import { relPosix } from '../build/files'
import { resolveImportPath } from '../build/resolve'
import { fileToRoutePath, pageLayoutFiles } from '../build/routes'
import { walk } from './ast'
import { isComponentTag, jsxTagName, staticLiteral, unwrapTsExpr } from './shared'

export type RgaaPageRule = 'rgaa/skip-link' | 'rgaa/page-title'

export interface RgaaPageFinding {
  rule: RgaaPageRule
  /** From the project root. */
  file: string
  line: number
  message: string
}

// Blocks a layout repeats on every page, which a keyboard user tabs through on each one unless a link jumps past them.
const REPEATED_BLOCKS = new Set(['header', 'nav'])

function hrefOf(el: JSXElement): string | undefined {
  for (const attr of el.openingElement.attributes) {
    if (attr.type !== 'JSXAttribute' || attr.name.type !== 'JSXIdentifier' || attr.name.name !== 'href' || attr.value === null)
      continue
    if (attr.value.type === 'Literal')
      return String(attr.value.value)
    if (attr.value.type === 'JSXExpressionContainer' && attr.value.expression.type !== 'JSXEmptyExpression') {
      const literal = staticLiteral(unwrapTsExpr(attr.value.expression))
      return literal.ok && typeof literal.value === 'string' ? literal.value : undefined
    }
  }
  return undefined
}

/** What a layout renders that 12.7 cares about: the offset of its first `<header>` or `<nav>`, and whether it links to an anchor of the page (`<a href="#main">`). */
function layoutBlocks(program: Program): { block: number | undefined, skipLink: boolean } {
  let block: number | undefined
  let skipLink = false
  walk(program, (node) => {
    if (node.type !== 'JSXElement')
      return
    const tag = jsxTagName(node.openingElement.name)
    if (block === undefined && REPEATED_BLOCKS.has(tag))
      block = node.start
    const href = tag === 'a' ? hrefOf(node) : undefined
    if (href !== undefined && href.length > 1 && href.startsWith('#'))
      skipLink = true
  })
  return { block, skipLink }
}

// A <title> with text, or a component or an expression that may render one.
function mayHoldTitle(children: readonly JSXChild[]): boolean {
  for (const child of children) {
    if (child.type === 'JSXExpressionContainer' && child.expression.type !== 'JSXEmptyExpression')
      return true
    if (child.type === 'JSXFragment' && mayHoldTitle(child.children))
      return true
    if (child.type !== 'JSXElement')
      continue
    const tag = jsxTagName(child.openingElement.name)
    if (isComponentTag(tag) && tag !== 'Head')
      return true
    if (tag === 'title' && child.children.some(c => c.type !== 'JSXText' || c.value.trim() !== ''))
      return true
  }
  return false
}

/** Whether a module renders a `<Head>` holding a title, or something that may render one. */
function rendersTitle(program: Program): boolean {
  let found = false
  walk(program, (node) => {
    if (found)
      return false
    if (node.type === 'JSXElement' && jsxTagName(node.openingElement.name) === 'Head' && mayHoldTitle(node.children))
      found = true
    return undefined
  })
  return found
}

/** The analysed files `file` imports a component from and renders it, as `<Card>` or `<ui.Card>`. */
function renderedComponentFiles(file: string, analysis: ModuleAnalysis, analyses: ReadonlyMap<string, ModuleAnalysis>): string[] {
  const files: string[] = []
  for (const { source, specifiers } of analysis.imports) {
    if (!specifiers.some(({ local }) => analysis.jsxTags.has(local) || [...analysis.jsxTags].some(tag => tag.startsWith(`${local}.`))))
      continue
    const target = resolveImportPath(file, source)
    if (target !== undefined && analyses.has(target))
      files.push(target)
  }
  return files
}

function lineAt(code: string, offset: number): number {
  let line = 1
  for (let i = code.indexOf('\n'); i !== -1 && i < offset; i = code.indexOf('\n', i + 1))
    line++
  return line
}

export interface RgaaPageInput {
  root: string
  routesDir: string
  routeFiles: readonly string[]
  analyses: ReadonlyMap<string, ModuleAnalysis>
  /** Whether a plugin (`@prunellejs/seo`) reports a page with no title itself. */
  titleChecked: boolean
  source: (file: string) => string
}

/** A layout that renders a header or a navigation with no skip link in it or above it, and a page that neither it nor its layouts give a title. A file not analysed counts as compliant, as nothing is known of it. */
export function rgaaPageFindings(input: RgaaPageInput): RgaaPageFinding[] {
  const { root, routesDir, routeFiles, analyses, titleChecked, source } = input
  const findings: RgaaPageFinding[] = []
  const blocks = new Map<string, { block: number | undefined, skipLink: boolean }>()
  const blocksOf = (file: string): { block: number | undefined, skipLink: boolean } => {
    let found = blocks.get(file)
    if (found === undefined) {
      const program = analyses.get(file)?.program
      found = program === undefined ? { block: undefined, skipLink: true } : layoutBlocks(program)
      blocks.set(file, found)
    }
    return found
  }
  const ownTitleCache = new Map<string, boolean>()
  const ownTitleOf = (file: string, analysis: ModuleAnalysis): boolean => {
    let found = ownTitleCache.get(file)
    if (found === undefined) {
      found = analysis.hasJsx && analysis.jsxTags.has('Head') && rendersTitle(analysis.program)
      ownTitleCache.set(file, found)
    }
    return found
  }
  // A title the file sets in its <Head>, or one a component it renders sets, through the components that one renders in turn.
  const titledOf = (file: string): boolean => {
    if (!analyses.has(file))
      return true
    const seen = new Set([file])
    const visit = (current: string): boolean => {
      const analysis = analyses.get(current)!
      return ownTitleOf(current, analysis) || renderedComponentFiles(current, analysis, analyses).some(component => !seen.has(component) && seen.add(component) && visit(component))
    }
    return visit(file)
  }
  for (const file of routeFiles) {
    const layouts = pageLayoutFiles(routesDir, file, analyses.get(file))
    if (basename(file) === '_layout.tsx') {
      const { block } = blocksOf(file)
      if (block !== undefined && !layouts.some(layout => blocksOf(layout).skipLink)) {
        const rel = relPosix(root, file)
        findings.push({ rule: 'rgaa/skip-link', file: rel, line: lineAt(source(file), block), message: `${rel} repeats a header or a navigation on every page with no link to jump past it, which a keyboard user tabs through on each page: add <a href="#main" class="skip-link">Aller au contenu</a> as its first element and id="main" on <main>.` })
      }
      continue
    }
    const analysis = analyses.get(file)
    if (titleChecked || basename(file).startsWith('_') || analysis === undefined || !analysis.exportedNames.includes('default'))
      continue
    const titled = layouts.some(titledOf) || titledOf(file)
    if (!titled) {
      const rel = relPosix(root, file)
      findings.push({ rule: 'rgaa/page-title', file: rel, line: 1, message: `Route "${fileToRoutePath(routesDir, file)}" has no <title>, so a tab, a bookmark and a screen reader all name it by its URL: add <Head><title>...</title></Head> to ${rel}, or a default one to its _layout.tsx.` })
    }
  }
  return findings
}
