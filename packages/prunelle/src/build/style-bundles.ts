// Consolidates per-route stylesheets into at most one site-wide sheet (cached across pages) plus one per-route sheet,
// both content-hashed and immutable, preserving cascade order (layers, @import/@charset, plugin CSS before app CSS).

import type { RouteManifestEntry, StatusPageManifestEntry } from './manifest'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, posix } from 'node:path'

const CSS_URL_RE = /url\(\s*(["']?)([^)"']+)\1\s*\)/g
const IMPORT_STR_RE = /^(@import\s+)(["'])([^"']+)\2/i
const ABS_OR_DATA_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i
const BUN_CSS_HASH_RE = /-[a-z0-9]{8}\.css$/i

function isTokenChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || ch === '_' || ch === '-' || ch === '%' || ch === '#' || code >= 128
}

function needsCommentSpace(prev: string, nextChar: string): boolean {
  const p = prev[prev.length - 1]!
  if (isTokenChar(p) && isTokenChar(nextChar))
    return true
  if ((p === '+' || nextChar === '+') && !'{};:,('.includes(p) && !'{};:,)'.includes(nextChar))
    return true
  if (isTokenChar(p) && nextChar === '(')
    return true
  if (p === ')' && isTokenChar(nextChar))
    return true
  return false
}

/** True when `out[endIdx]` is the `:` of a CSS custom property declaration (`--foo:`). */
function isCustomPropColon(out: readonly string[], endIdx: number): boolean {
  if (endIdx < 2 || out[endIdx] !== ':')
    return false
  let j = endIdx - 1
  while (j >= 0) {
    const t = out[j]!
    if (t === '{' || t === ';' || t === '}' || t === ' ')
      break
    j--
  }
  return out[j + 1] === '-' && out[j + 2] === '-'
}

function readQuotedString(css: string, start: number): number {
  const quote = css[start]!
  const n = css.length
  let i = start + 1
  while (i < n) {
    if (css[i] === '\\') {
      i += 2
      continue
    }
    if (css[i] === quote)
      return i + 1
    i++
  }
  return i
}

function readUnquotedUrl(css: string, start: number): { token: string, next: number } {
  const n = css.length
  let i = start + 4
  while (i < n && /\s/.test(css[i]!))
    i++
  if (css[i] === '"' || css[i] === '\'')
    return { token: 'url(', next: i }
  while (i < n && css[i] !== ')')
    i++
  if (i < n)
    i++
  return { token: css.slice(start, i), next: i }
}

function maybePushSeparator(out: string[], ch: string, pendingSpace: boolean, pendingComment: boolean, forUrl = false): void {
  if (out.length === 0)
    return
  const prev = out[out.length - 1]!
  if (pendingSpace) {
    if (!forUrl && (ch === ';' || ch === '}') && isCustomPropColon(out, out.length - 1))
      out.push(' ')
    else if (forUrl ? needsSpaceBefore(prev, ch) : needsSpaceBetween(prev, ch))
      out.push(' ')
    return
  }
  if (pendingComment && needsCommentSpace(prev, ch))
    out.push(' ')
}

/** Safe lossless CSS minifier: strips comments and redundant whitespace while preserving strings, calc() operators, custom property space toggles, and data URIs. */
export function minifyCss(css: string): string {
  const out: string[] = []
  let i = 0
  const n = css.length
  let pendingSpace = false
  let pendingComment = false

  while (i < n) {
    const ch = css[i]!
    if (ch === '"' || ch === '\'') {
      maybePushSeparator(out, ch, pendingSpace, pendingComment)
      pendingSpace = false
      pendingComment = false
      const next = readQuotedString(css, i)
      out.push(css.slice(i, next))
      i = next
      continue
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      pendingComment = true
      continue
    }
    if ((ch === 'u' || ch === 'U') && css.slice(i, i + 4).toLowerCase() === 'url(') {
      maybePushSeparator(out, 'u', pendingSpace, pendingComment, true)
      pendingSpace = false
      pendingComment = false
      const parsed = readUnquotedUrl(css, i)
      out.push(parsed.token)
      i = parsed.next
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      pendingSpace = true
      i++
      continue
    }
    maybePushSeparator(out, ch, pendingSpace, pendingComment)
    pendingSpace = false
    pendingComment = false
    // Drop trailing semicolon right before `}`, except for custom property space toggles (`--x: ;}`).
    if (ch === '}' && out.length > 0 && out[out.length - 1] === ';') {
      const isSpaceToggle = out.length >= 4 && out[out.length - 2] === ' ' && isCustomPropColon(out, out.length - 3)
      if (!isSpaceToggle)
        out.pop()
    }
    out.push(ch)
    i++
  }
  return out.join('').trim()
}

function needsSpaceBefore(prev: string, nextChar: string): boolean {
  const p = prev[prev.length - 1]!
  return !'{};:,>~+('.includes(p) && !'{}'.includes(nextChar)
}

function needsSpaceBetween(prev: string, nextChar: string): boolean {
  const p = prev[prev.length - 1]!
  // Preserve spaces around `+` and `-` (required inside CSS calc()/min()/max()/clamp()).
  if (p === '+' || nextChar === '+' || p === '-' || nextChar === '-') {
    if (p === ';' || p === '{' || p === '}' || p === ':' || p === ',' || p === '(')
      return false
    return true
  }
  if ('{};,>~'.includes(p) || '{};,>~)'.includes(nextChar))
    return false
  if (p === ':' && nextChar !== ':')
    return false
  if (p === '(')
    return false
  return true
}

function rebaseRelativeUrls(css: string, relFile: string): string {
  const dir = posix.dirname(relFile)
  if (dir === '.' || dir === '')
    return css
  return css.replace(CSS_URL_RE, (full, quote: string, target: string) => {
    const trimmed = target.trim()
    if (trimmed === '' || ABS_OR_DATA_URL_RE.test(trimmed))
      return full
    const rebased = posix.normalize(posix.join(dir, trimmed))
    return `url(${quote}${rebased}${quote})`
  })
}

function rebaseImportStatement(stmt: string, relFile: string): string {
  const rebasedUrls = rebaseRelativeUrls(stmt, relFile)
  const dir = posix.dirname(relFile)
  if (dir === '.' || dir === '')
    return rebasedUrls
  return rebasedUrls.replace(IMPORT_STR_RE, (full, head: string, quote: string, target: string) => {
    const trimmed = target.trim()
    if (trimmed === '' || ABS_OR_DATA_URL_RE.test(trimmed))
      return full
    return `${head}${quote}${posix.normalize(posix.join(dir, trimmed))}${quote}`
  })
}

function skipWsAndComments(css: string, start: number): number {
  let i = start
  const n = css.length
  while (i < n) {
    const ch = css[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i++
      continue
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    break
  }
  return i
}

/** Finds the `;` terminating a prologue at-rule (`@charset`, `@import`, `@layer` statement), or -1 if `{` appears first or unclosed. */
function findStatementEnd(css: string, start: number): number {
  let i = start
  const n = css.length
  let depth = 0
  while (i < n) {
    const ch = css[i]!
    if (ch === '"' || ch === '\'') {
      const quote = ch
      i++
      while (i < n) {
        if (css[i] === '\\') {
          i += 2
          continue
        }
        if (css[i] === quote) {
          i++
          break
        }
        i++
      }
      continue
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    if (ch === '(')
      depth++
    else if (ch === ')' && depth > 0)
      depth--
    else if (depth === 0 && ch === '{')
      return -1
    else if (depth === 0 && ch === ';')
      return i
    i++
  }
  return -1
}

function splitCssPrologue(css: string): { hasCharset: boolean, prologue: string[], body: string } {
  let hasCharset = false
  const prologue: string[] = []
  let i = 0
  const n = css.length

  while (i < n) {
    const at = skipWsAndComments(css, i)
    if (at >= n || css[at] !== '@')
      return { hasCharset, prologue, body: css.slice(at) }
    const head = css.slice(at, at + 10).toLowerCase()
    const isCharset = head.startsWith('@charset') && /[\s"']/.test(css[at + 8] ?? '')
    const isImport = head.startsWith('@import') && /[\s"'u]/i.test(css[at + 7] ?? '')
    const isLayer = head.startsWith('@layer') && /[\s/;]/.test(css[at + 6] ?? '')
    if (!isCharset && !isImport && !isLayer)
      return { hasCharset, prologue, body: css.slice(at) }
    const end = findStatementEnd(css, at)
    if (end === -1)
      return { hasCharset, prologue, body: css.slice(at) }
    const stmt = css.slice(at, end + 1).trim()
    if (isCharset)
      hasCharset = true
    else
      prologue.push(stmt)
    i = end + 1
  }
  return { hasCharset, prologue, body: '' }
}

function combineCssFiles(clientDir: string, relFiles: readonly string[], minify: boolean): string {
  let hasCharset = false
  const prologue: string[] = []
  const bodies: string[] = []

  for (const rel of relFiles) {
    const raw = readFileSync(join(clientDir, rel), 'utf8')
    const split = splitCssPrologue(raw)
    if (split.hasCharset)
      hasCharset = true
    for (const stmt of split.prologue)
      prologue.push(stmt.slice(0, 7).toLowerCase() === '@import' ? rebaseImportStatement(stmt, rel) : stmt)
    const body = rebaseRelativeUrls(split.body.trim(), rel)
    if (body !== '')
      bodies.push(body)
  }

  const parts: string[] = []
  if (hasCharset)
    parts.push('@charset "UTF-8";')
  if (prologue.length > 0)
    parts.push(prologue.join('\n'))
  if (bodies.length > 0)
    parts.push(bodies.join('\n'))
  const joined = parts.join('\n')
  return minify ? minifyCss(joined) : joined
}

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8)
}

export interface ConsolidateStylesheetsOptions {
  clientDir: string
  assetPrefix: string
  minify: boolean
  isDev?: boolean | undefined
  srcCssToUrl?: ReadonlyMap<string, string> | undefined
  capturePruned?: boolean | undefined
  routes: RouteManifestEntry[]
  statusPages: StatusPageManifestEntry[]
  globalStyles: string[]
  assets: string[]
  styleUrls: string[]
}

export interface ConsolidateStylesheetsResult {
  /** Consolidated bundle filenames (`site-*.css`, `route-*.css`) emitted by this pass. */
  emitted: Set<string>
  /** Raw bytes of pruned intermediate CSS files (populated when `capturePruned` is true). */
  pruned: Map<string, Uint8Array>
}

interface SiteStyleRun {
  urls: string[]
  bundleUrl: string
}

function collectOriginalLocalCss(
  globalStyles: readonly string[],
  styleUrls: readonly string[],
  routes: readonly RouteManifestEntry[],
  statusPages: readonly StatusPageManifestEntry[],
  toLocalRel: (url: string) => string | undefined,
): Set<string> {
  const out = new Set<string>()
  const addAll = (urls: readonly string[] | undefined): void => {
    for (const url of urls ?? []) {
      const rel = toLocalRel(url)
      if (rel !== undefined)
        out.add(rel)
    }
  }
  addAll(globalStyles)
  addAll(styleUrls)
  for (const r of routes)
    addAll(r.styles)
  for (const sp of statusPages)
    addAll(sp.styles)
  return out
}

function pruneSupersededCss(
  originalLocalCss: ReadonlySet<string>,
  globalStyles: readonly string[],
  routes: readonly RouteManifestEntry[],
  statusPages: readonly StatusPageManifestEntry[],
  prefix: string,
  clientDir: string,
  assets: string[],
  styleUrls: string[],
  capturePruned: boolean,
): Map<string, Uint8Array> {
  const referencedUrls = new Set<string>(globalStyles)
  for (const route of routes) {
    for (const u of route.styles ?? [])
      referencedUrls.add(u)
  }
  for (const sp of statusPages) {
    for (const u of sp.styles)
      referencedUrls.add(u)
  }
  const referencedRels = new Set<string>()
  for (const u of referencedUrls) {
    if (u.startsWith(prefix))
      referencedRels.add(u.slice(prefix.length))
  }
  const pruned = new Map<string, Uint8Array>()
  for (const rel of originalLocalCss) {
    if (referencedRels.has(rel))
      continue
    const abs = join(clientDir, rel)
    if (capturePruned && existsSync(abs))
      pruned.set(rel, readFileSync(abs))
    rmSync(abs, { force: true })
    const idx = assets.indexOf(rel)
    if (idx !== -1)
      assets.splice(idx, 1)
  }
  styleUrls.splice(0, styleUrls.length, ...referencedUrls)
  return pruned
}

/**
 * Merges contiguous runs of local stylesheets so each page links at most one site-wide sheet
 * (cached across navigations) plus per-route sheets without reordering across external stylesheets.
 */
export function consolidateStylesheets(options: ConsolidateStylesheetsOptions): ConsolidateStylesheetsResult {
  const { clientDir, assetPrefix, minify, isDev = false, srcCssToUrl, capturePruned = false, routes, statusPages, globalStyles, assets, styleUrls } = options
  const prefix = `${assetPrefix.replace(/\/$/, '')}/`
  const urlToSrcCss = new Map<string, string>()
  for (const [src, url] of srcCssToUrl ?? [])
    urlToSrcCss.set(url, src)

  const toLocalRel = (url: string): string | undefined => {
    if (!url.startsWith(prefix) || !url.endsWith('.css'))
      return undefined
    const rel = url.slice(prefix.length)
    return existsSync(join(clientDir, rel)) ? rel : undefined
  }

  const emitted = new Set<string>()
  const emittedBundles = new Map<string, string>()
  const emitBundle = (kind: 'site' | 'route', relFiles: readonly string[], sourceUrls: readonly string[]): string => {
    const key = `${kind}:${relFiles.join('\0')}`
    const existing = emittedBundles.get(key)
    if (existing !== undefined)
      return existing
    const css = combineCssFiles(clientDir, relFiles, minify)
    const relOut = kind === 'route' && isDev
      ? `route-${shortHash(sourceUrls.map(u => urlToSrcCss.get(u) ?? u.replace(BUN_CSS_HASH_RE, '')).join('\0')).slice(0, 6)}-${shortHash(css)}.css`
      : `${kind}-${shortHash(css)}.css`
    writeFileSync(join(clientDir, relOut), css)
    emitted.add(relOut)
    if (!assets.includes(relOut))
      assets.push(relOut)
    const url = `${prefix}${relOut}`
    emittedBundles.set(key, url)
    return url
  }

  const originalLocalCss = collectOriginalLocalCss(globalStyles, styleUrls, routes, statusPages, toLocalRel)

  // 1. Consolidate contiguous local runs in globalStyles without reordering across external stylesheets.
  const siteRuns: SiteStyleRun[] = []
  const nextGlobal: string[] = []
  let gUrls: string[] = []
  let gRels: string[] = []
  const flushGlobalRun = (): void => {
    if (gUrls.length === 0)
      return
    const bundleUrl = gRels.length >= 2 ? emitBundle('site', gRels, gUrls) : gUrls[0]!
    siteRuns.push({ urls: gUrls, bundleUrl })
    nextGlobal.push(bundleUrl)
    gUrls = []
    gRels = []
  }
  for (const url of globalStyles) {
    const rel = toLocalRel(url)
    if (rel !== undefined) {
      gUrls.push(url)
      gRels.push(rel)
    }
    else {
      flushGlobalRun()
      nextGlobal.push(url)
    }
  }
  flushGlobalRun()
  globalStyles.splice(0, globalStyles.length, ...nextGlobal)

  const matchSiteRunAt = (list: readonly string[], idx: number): SiteStyleRun | undefined =>
    siteRuns.find(run => idx + run.urls.length <= list.length && run.urls.every((u, k) => list[idx + k] === u))

  // 2. Rewrite each route & status page, consolidating only contiguous local runs to preserve cascade order.
  const rewriteList = (list: string[]): string[] => {
    if (list.length === 0)
      return list
    const out: string[] = []
    let rUrls: string[] = []
    let rRels: string[] = []
    const flushRouteRun = (): void => {
      if (rUrls.length === 0)
        return
      out.push(rRels.length >= 2 ? emitBundle('route', rRels, rUrls) : rUrls[0]!)
      rUrls = []
      rRels = []
    }

    for (let i = 0; i < list.length;) {
      const siteRun = matchSiteRunAt(list, i)
      if (siteRun !== undefined) {
        flushRouteRun()
        out.push(siteRun.bundleUrl)
        i += siteRun.urls.length
        continue
      }
      const url = list[i++]!
      const rel = toLocalRel(url)
      if (rel !== undefined) {
        rUrls.push(url)
        rRels.push(rel)
      }
      else {
        flushRouteRun()
        out.push(url)
      }
    }
    flushRouteRun()
    return out
  }

  for (const route of routes) {
    if (route.styles !== undefined)
      route.styles = rewriteList(route.styles)
  }
  for (const sp of statusPages)
    sp.styles = rewriteList(sp.styles)

  const pruned = pruneSupersededCss(originalLocalCss, globalStyles, routes, statusPages, prefix, clientDir, assets, styleUrls, capturePruned)
  return { emitted, pruned }
}
