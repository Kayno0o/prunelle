// Static & prerendered SEO diagnostics for `@prunellejs/seo`'s `prunelle check` hook.

import type { CheckPluginContext } from 'prunelle/config'
import type { HeadInfo, Oxc, ParsedRoute, TextEntry } from './check-head'
import type { SeoPluginOptions } from './index'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { isInside } from 'prunelle/config'
import { getAppContext } from 'prunelle/server'
import { decodeEntities, parseRoute } from './check-head'

const MAX_TITLE = 60
const MAX_DESC = 160
const SKIP_PRERENDER_DIRS = new Set(['_pru', 'client', 'server', 'public', 'node_modules'])

interface OwnedEntry { value: string | undefined, file: string, code: string, offset: number, fromLayout: boolean }
interface StaticState {
  longTitleUrls: Set<string>
  longDescUrls: Set<string>
  dupTitles: Set<string>
  dupDescs: Set<string>
  warnedLayouts: Set<string>
  seenTitles: Map<string, { relFile: string, routePath: string }>
  seenDescs: Map<string, { relFile: string, routePath: string }>
}

const relPosix = (root: string, file: string): string => relative(root, file).replaceAll('\\', '/')

function normalizePath(p: string): string {
  const s = p.startsWith('/') ? p : `/${p}`
  return s.length > 1 ? s.replace(/\/+$/, '') || '/' : s
}

function isSkippedPath(p: string): boolean {
  const n = normalizePath(p)
  return n === '/api' || n.startsWith('/api/') || n === '/404' || n === '/500' || n === '/__pru_404__'
}

type SeoRule = 'missing-site' | 'long-title' | 'long-description' | 'missing-image-file' | 'missing-title' | 'duplicate-title' | 'missing-description' | 'duplicate-description' | 'noindex-in-sitemap' | 'missing-image' | 'moved-option' | 'removed-manifest'

declare module 'prunelle/config' {
  interface PrunellePluginRules extends Record<`seo/${SeoRule}`, true> {}
}

function formatWarn(relFile: string, code: string | undefined, offset: number, rule: SeoRule, detail: string, fix: string, severity = 'warning'): string {
  let line = 1
  let col = 1
  if (code !== undefined) {
    for (let i = 0, end = Math.min(Math.max(0, offset), code.length); i < end; i++) {
      if (code.charCodeAt(i) === 10) { line++; col = 1 }
      else { col++ }
    }
  }
  return `${relFile}:${line}:${col}: ${severity}: [seo/${rule}] ${detail}: ${fix}.`
}

const SEO_CALL_RE = /\bseo\s*\(/
const CONFIG_KEY_RES = {
  name: /\bname\s*[:,}]/,
  description: /\bdescription\s*[:,}]/,
  image: /\bimage\s*[:,}]/,
  manifest: /\bmanifest\s*[:,}]/,
  redirects: /\bredirects\s*[:,}]/,
  favicon: /\bfavicon\s*[:,}]/,
  fonts: /\bfonts\s*[:,}]/,
}

type ConfigKey = keyof typeof CONFIG_KEY_RES
type ConfigMessage = (key: ConfigKey | undefined, rule: SeoRule, detail: string, fix: string, severity?: string) => string

// The index of the `)` closing the call whose `(` is at `open`, quoted text skipped.
function callEnd(code: string, open: number): number {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    const ch = code[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      for (i++; i < code.length && code[i] !== ch; i++) {
        if (code[i] === '\\') i++
      }
    }
    else if (ch === '(') { depth++ }
    else if (ch === ')' && --depth === 0) { return i }
  }
  return code.length
}

// A config message points at its key in the seo() call of prunelle.config.ts, else at the call, else at 1:1.
function configMessages(root: string): ConfigMessage {
  const file = join(root, 'prunelle.config.ts')
  const code = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const call = code.search(SEO_CALL_RE)
  const args = call < 0 ? '' : code.slice(call, callEnd(code, code.indexOf('(', call)))
  return (key, rule, detail, fix, severity) => {
    const at = key === undefined ? -1 : args.search(CONFIG_KEY_RES[key])
    return formatWarn('prunelle.config.ts', code, Math.max(call, 0) + Math.max(at, 0), rule, detail, fix, severity)
  }
}

function applyTitleTemplate(title: string, options: SeoPluginOptions): string {
  return options.titleTemplate && (!options.name || !title.includes(options.name))
    ? options.titleTemplate.replace('%s', () => title)
    : title
}

function checkConfigOptions(options: SeoPluginOptions, siteConfigured: boolean, warn: (m: string) => void, at: ConfigMessage): void {
  if (!siteConfigured)
    warn(at(undefined, 'missing-site', 'no `site` is configured, so canonical links, absolute `og:image` URLs, and `sitemap.xml` are disabled', 'set `site` in `prunelle.config.ts` or pass `seo({ site })`'))
  if (options.name !== undefined && options.name.trim().length > MAX_TITLE)
    warn(at('name', 'long-title', `default seo({ name }) is ${options.name.trim().length} characters (recommended max ${MAX_TITLE})`, `shorten \`name\` to ${MAX_TITLE} characters or fewer`))
  if (typeof options.description === 'string') {
    const len = options.description.trim().length
    if (len > MAX_DESC)
      warn(at('description', 'long-description', `default seo({ description }) is ${len} characters (recommended max ${MAX_DESC})`, `shorten \`description\` to ${MAX_DESC} characters or fewer`))
  }
  else if (options.description !== undefined) {
    for (const [locale, text] of Object.entries(options.description).sort(([a], [b]) => a.localeCompare(b))) {
      const len = text.trim().length
      if (len > MAX_DESC)
        warn(at('description', 'long-description', `seo({ description }) for locale "${locale}" is ${len} characters (recommended max ${MAX_DESC})`, `shorten it to ${MAX_DESC} characters or fewer`))
    }
  }
}

const REMOTE_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

// A share image served by the app itself has to be a file of its public folder, or every preview of every page shows a broken image.
function checkImageFile(ctx: CheckPluginContext, image: string | undefined, at: ConfigMessage): void {
  const path = image?.trim().split(/[?#]/)[0]
  if (path === undefined || path === '' || ctx.publicDir === undefined || REMOTE_URL_RE.test(path))
    return
  const raw = path.replace(/^\/+/, '')
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  }
  catch {
    decoded = raw
  }
  const file = join(ctx.publicDir, decoded)
  const pubRel = relative(ctx.root, ctx.publicDir) || '.'
  if (!isInside(ctx.publicDir, file)) {
    ctx.warn(at('image', 'missing-image-file', `seo({ image }) is "${image}", which resolves outside ${pubRel}/, so share previews show no image`, `point \`image\` at a file inside ${pubRel}/ or at an absolute URL`))
    return
  }
  if (!existsSync(file))
    ctx.warn(at('image', 'missing-image-file', `seo({ image }) is "${image}", but ${relative(ctx.root, file)} does not exist, so share previews show no image`, `add the image to ${pubRel}/, or point \`image\` at a file there or at an absolute URL`))
}

function lastOwned(entries: readonly TextEntry[], file: string, code: string, fromLayout: boolean): OwnedEntry | undefined {
  const last = entries[entries.length - 1]
  return last === undefined ? undefined : { value: last.value, file, code, offset: last.offset, fromLayout }
}

interface ParseCache { oxc: Oxc, parsed: Map<string, ParsedRoute | undefined> }

function loadRoute(file: string, cache: ParseCache): ParsedRoute | undefined {
  if (!cache.parsed.has(file))
    cache.parsed.set(file, parseRoute(cache.oxc, file, readFileSync(file, 'utf8')))
  return cache.parsed.get(file)
}

// The components `file` renders, then theirs in turn, in render order and each once.
function renderedFiles(file: string, cache: ParseCache): string[] {
  const seen = new Set<string>([file])
  const order: string[] = []
  const visit = (from: string): void => {
    for (const target of loadRoute(from, cache)?.components ?? []) {
      if (seen.has(target))
        continue
      seen.add(target)
      order.push(target)
      visit(target)
    }
  }
  visit(file)
  return order
}

// A layout's head, then the head of each component it renders, in render order: the last <title> or description wins, as the page's own does over its layouts.
function resolveEffectiveHead(
  file: string,
  page: ParsedRoute,
  layouts: readonly string[],
  cache: ParseCache,
): { title: OwnedEntry | undefined, description: OwnedEntry | undefined, hasOgImage: boolean, noindex: { file: string, offset: number } | undefined } {
  let title: OwnedEntry | undefined
  let description: OwnedEntry | undefined
  let hasOgImage = false
  let noindex: { file: string, offset: number } | undefined
  const apply = (owner: string, code: string, info: HeadInfo, fromLayout: boolean): void => {
    title = lastOwned(info.titles, owner, code, fromLayout) ?? title
    description = lastOwned(info.descriptions, owner, code, fromLayout) ?? description
    if (info.hasOgImage)
      hasOgImage = true
    if (info.noindexOffset !== undefined)
      noindex = { file: owner, offset: info.noindexOffset }
  }
  const applyFile = (owner: string): void => {
    const parsed = loadRoute(owner, cache)
    if (parsed !== undefined)
      apply(owner, parsed.code, parsed.head, true)
  }

  for (const layout of layouts) {
    renderedFiles(layout, cache).forEach(applyFile)
    applyFile(layout)
  }
  renderedFiles(file, cache).forEach(applyFile)
  apply(file, page.code, page.head, false)
  return { title, description, hasOgImage, noindex }
}

function checkRouteTitle(ctx: CheckPluginContext, options: SeoPluginOptions, state: StaticState, relFile: string, routePath: string, page: ParsedRoute, title: OwnedEntry | undefined): void {
  if (title === undefined) {
    ctx.warn(formatWarn(relFile, page.code, page.head.emptyTitleOffset ?? 0, 'missing-title', `route "${routePath}" has no <title> in <Head>`, `add <Head><title>...</title></Head> to ${relFile} or its _layout.tsx`))
    return
  }
  if (title.value === undefined)
    return
  const rendered = applyTitleTemplate(title.value, options)
  if (rendered.length > MAX_TITLE) {
    const ownerRel = relPosix(ctx.root, title.file)
    const key = `title:${ownerRel}:${title.offset}`
    if (!title.fromLayout || !state.warnedLayouts.has(key)) {
      state.warnedLayouts.add(key)
      ctx.warn(formatWarn(ownerRel, title.code, title.offset, 'long-title', `title "${rendered}" is ${rendered.length} characters (recommended max ${MAX_TITLE})`, `shorten the <title>${rendered !== title.value ? ' or titleTemplate' : ''} to ${MAX_TITLE} characters or fewer`))
    }
    state.longTitleUrls.add(routePath)
  }
  const prev = state.seenTitles.get(rendered)
  if (prev !== undefined) {
    ctx.warn(formatWarn(relFile, page.code, title.fromLayout ? 0 : title.offset, 'duplicate-title', `route "${routePath}" has the same <title> ("${rendered}") as "${prev.routePath}" (${prev.relFile})`, 'give each page a unique <title>'))
    state.dupTitles.add(rendered)
  }
  else {
    state.seenTitles.set(rendered, { relFile, routePath })
  }
}

function checkRouteDescription(ctx: CheckPluginContext, state: StaticState, fallbackDesc: boolean, relFile: string, routePath: string, page: ParsedRoute, description: OwnedEntry | undefined): void {
  if (description === undefined) {
    if (!fallbackDesc)
      ctx.warn(formatWarn(relFile, page.code, page.head.emptyDescriptionOffset ?? 0, 'missing-description', `route "${routePath}" has no meta description`, 'add <meta name="description" content="..." /> inside <Head> or set `description` in `seo()`'))
    return
  }
  if (description.value === undefined)
    return
  const desc = description.value
  if (desc.length > MAX_DESC) {
    const ownerRel = relPosix(ctx.root, description.file)
    const key = `desc:${ownerRel}:${description.offset}`
    if (!description.fromLayout || !state.warnedLayouts.has(key)) {
      state.warnedLayouts.add(key)
      ctx.warn(formatWarn(ownerRel, description.code, description.offset, 'long-description', `meta description is ${desc.length} characters (recommended max ${MAX_DESC})`, `shorten the description to ${MAX_DESC} characters or fewer`))
    }
    state.longDescUrls.add(routePath)
  }
  const prev = state.seenDescs.get(desc)
  if (prev !== undefined) {
    ctx.warn(formatWarn(relFile, page.code, description.fromLayout ? 0 : description.offset, 'duplicate-description', `route "${routePath}" has the same meta description as "${prev.routePath}" (${prev.relFile})`, 'give each page a unique meta description'))
    state.dupDescs.add(desc)
  }
  else {
    state.seenDescs.set(desc, { relFile, routePath })
  }
}

async function checkStaticRoutes(ctx: CheckPluginContext, options: SeoPluginOptions, siteConfigured: boolean, excluded: ReadonlySet<string>): Promise<StaticState> {
  const state: StaticState = {
    longTitleUrls: new Set(), longDescUrls: new Set(),
    dupTitles: new Set(), dupDescs: new Set(), warnedLayouts: new Set(),
    seenTitles: new Map(), seenDescs: new Map(),
  }
  const cache: ParseCache = { oxc: await import('oxc-parser'), parsed: new Map() }
  const descOpt = options.description
  const fallbackDesc = typeof descOpt === 'string' ? descOpt.trim().length > 0 : descOpt !== undefined && Object.values(descOpt).some(v => v.trim().length > 0)
  const hasDefaultImage = Boolean(options.image?.trim())

  for (const route of ctx.routes ?? []) {
    const page = loadRoute(route.file, cache)
    if (page === undefined || !page.exports.has('default') || page.exports.has('GET') || isSkippedPath(route.path))
      continue
    const routePath = route.path
    const relFile = relPosix(ctx.root, route.file)
    const effective = resolveEffectiveHead(route.file, page, route.layouts, cache)

    checkRouteTitle(ctx, options, state, relFile, routePath, page, effective.title)
    checkRouteDescription(ctx, state, fallbackDesc, relFile, routePath, page, effective.description)

    const isDynamic = routePath.includes(':') || routePath.includes('*')
    // Prerendered pages are already filtered out of sitemap.xml by `isPrerenderedNoindex`; only non-prerendered SSR routes stay in sitemap.xml unless excluded.
    if (effective.noindex !== undefined && options.sitemap !== false && !isDynamic && !page.prerender && !excluded.has(routePath))
      ctx.warn(formatWarn(relFile, page.code, effective.noindex.file === route.file ? effective.noindex.offset : 0, 'noindex-in-sitemap', `route "${routePath}" sets noindex but is included in sitemap.xml`, `add "${routePath}" to \`seo({ sitemapExclude })\` or remove \`noindex\``))
    if (siteConfigured && !hasDefaultImage && !effective.hasOgImage && effective.noindex === undefined)
      ctx.warn(formatWarn(relFile, page.code, 0, 'missing-image', `route "${routePath}" has no share image while \`site\` is configured`, 'set `seo({ image: \'/og.png\' })` or add <meta property="og:image" content="..." /> in <Head>'))
  }
  return state
}

function collectHtmlFiles(dir: string, skipTopDirs: boolean): string[] {
  const out: string[] = []
  const walkDir = (cur: string, top: boolean): void => {
    for (const e of readdirSync(cur, { withFileTypes: true })) {
      if (e.isDirectory() && !e.name.startsWith('.') && !(top && skipTopDirs && SKIP_PRERENDER_DIRS.has(e.name)))
        walkDir(join(cur, e.name), false)
      else if (e.isFile() && e.name.endsWith('.html'))
        out.push(join(cur, e.name))
    }
  }
  if (existsSync(dir))
    walkDir(dir, true)
  return out.sort()
}

function htmlFileToUrl(htmlRoot: string, file: string): string {
  const rel = relPosix(htmlRoot, file)
  if (rel === 'index.html')
    return '/'
  if (rel.endsWith('/index.html'))
    return `/${rel.slice(0, -11)}`
  return rel === '404.html' || rel === '500.html' ? `/${rel.slice(0, -5)}` : `/${rel}`
}

// The first <title> of the head and the last meta description, read with Bun's HTML rewriter.
async function parsePrerenderedHead(html: string): Promise<{ title: string | undefined, description: string | undefined }> {
  let title: string | undefined
  let titleText = ''
  let titleSeen = false
  let description: string | undefined
  await new HTMLRewriter()
    .on('head title', {
      element() {
        titleText = ''
      },
      text(chunk) {
        titleText += chunk.text
        if (chunk.lastInTextNode && !titleSeen) {
          titleSeen = true
          title = decodeEntities(titleText).replace(/\s+/g, ' ').trim() || undefined
        }
      },
    })
    .on('head meta', {
      element(meta) {
        const content = decodeEntities(meta.getAttribute('content') ?? '').trim()
        if (meta.getAttribute('name')?.trim().toLowerCase() === 'description' && content)
          description = content
      },
    })
    .transform(new Response(html))
    .text()
  return { title, description }
}

async function checkPrerenderedHtml(ctx: CheckPluginContext, state: StaticState): Promise<void> {
  const outDir = getAppContext()?.outDir ?? join(ctx.root, 'dist')
  const prerenderDir = join(outDir, 'prerendered')
  const htmlRoot = existsSync(prerenderDir) ? prerenderDir : (existsSync(join(outDir, '.prunelle-output')) || existsSync(join(outDir, 'index.html'))) ? outDir : undefined
  if (htmlRoot === undefined)
    return

  const seenTitles = new Map<string, string>()
  const seenDescs = new Map<string, string>()
  const publicDir = ctx.publicDir ?? join(ctx.root, 'public')
  for (const file of collectHtmlFiles(htmlRoot, htmlRoot === outDir)) {
    const url = htmlFileToUrl(htmlRoot, file)
    if (isSkippedPath(url))
      continue
    const html = readFileSync(file)
    // A static export copies public/ beside its pages: a file that is still byte for byte the app's own is no page of the app (#72).
    const shipped = join(publicDir, relative(htmlRoot, file))
    if (htmlRoot === outDir && existsSync(shipped) && readFileSync(shipped).equals(html))
      continue
    const relFile = relPosix(ctx.root, file)
    const { title, description } = await parsePrerenderedHead(html.toString('utf8'))

    if (title !== undefined) {
      if (title.length > MAX_TITLE && !state.longTitleUrls.has(url))
        ctx.warn(formatWarn(relFile, undefined, 0, 'long-title', `prerendered page "${url}" has a ${title.length}-character <title> (recommended max ${MAX_TITLE})`, `shorten the title to ${MAX_TITLE} characters or fewer`))
      const prev = seenTitles.get(title)
      if (prev !== undefined && !state.dupTitles.has(title))
        ctx.warn(formatWarn(relFile, undefined, 0, 'duplicate-title', `prerendered page "${url}" has the same <title> ("${title}") as "${prev}"`, 'give each prerendered page a unique <title>'))
      else if (prev === undefined)
        seenTitles.set(title, url)
    }
    if (description !== undefined) {
      if (description.length > MAX_DESC && !state.longDescUrls.has(url))
        ctx.warn(formatWarn(relFile, undefined, 0, 'long-description', `prerendered page "${url}" has a ${description.length}-character meta description (recommended max ${MAX_DESC})`, `shorten the description to ${MAX_DESC} characters or fewer`))
      const prev = seenDescs.get(description)
      if (prev !== undefined && !state.dupDescs.has(description))
        ctx.warn(formatWarn(relFile, undefined, 0, 'duplicate-description', `prerendered page "${url}" has the same meta description as "${prev}"`, 'give each prerendered page a unique meta description'))
      else if (prev === undefined)
        seenDescs.set(description, url)
    }
  }
}

// What `seo()` no longer reads: the manifest is gone (`@prunellejs/pwa` serves it), and three options live in `prunelle.config.ts`.
function checkMovedOptions(ctx: CheckPluginContext, options: SeoPluginOptions, at: ConfigMessage): void {
  const left = options as Record<string, unknown>
  if (left.manifest !== undefined)
    ctx.error(at('manifest', 'removed-manifest', 'seo({ manifest }) was removed, so no Web App Manifest is served', 'move the `manifest` options to `pwa({ manifest })` of `@prunellejs/pwa` and drop them from `seo()`', 'error'))
  for (const key of ['redirects', 'favicon', 'fonts'] as const) {
    if (left[key] !== undefined)
      ctx.warn(at(key, 'moved-option', `seo({ ${key} }) is no longer read`, `move it to \`defineConfig({ ${key} })\` in prunelle.config.ts`))
  }
}

export async function checkSeo(ctx: CheckPluginContext, options: SeoPluginOptions, activeSite: string | undefined): Promise<void> {
  const siteConfigured = Boolean(options.site?.trim() || activeSite?.trim() || ctx.site?.trim())
  const excluded = new Set((options.sitemapExclude ?? []).map(normalizePath))
  const at = configMessages(ctx.root)
  checkConfigOptions(options, siteConfigured, ctx.warn, at)
  checkMovedOptions(ctx, options, at)
  checkImageFile(ctx, options.image, at)
  const state = await checkStaticRoutes(ctx, options, siteConfigured, excluded)
  await checkPrerenderedHtml(ctx, state)
}
