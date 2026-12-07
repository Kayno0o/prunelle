// `prunelle build --static`: gathers the prerendered pages, client assets and public files into one folder and swaps it in as the output directory.

import type { PrunellePlugin } from '../plugins/index'
import type { ServerEntry } from '../server/app-entry'
import type { PrunelleApp } from '../server/index'
import type { BuildManifest, StatusPageManifestEntry } from './manifest'
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { resolvePlugins } from '../plugins/index'
import { createDocumentHooks, createHtmlHeaders } from '../server/document'
import { createFallbackPages } from '../server/errors'
import { resolveParamMatchers } from '../server/param-matchers'
import { prerenderOrigin } from '../server/prerendered'
import { inferRoutesServerPrefix } from '../server/routing'
import { injectMetaCsp } from '../server/security'
import { createNavigation } from '../ssr/navigation'
import { carryPreviousAssets } from './carry'
import { walkAllFiles } from './files'
import { swapStage } from './output'
import { precompressFiles } from './precompress'
import { pageFailure } from './prerender'
import { writeStaticHostFiles } from './static-headers'

const LEADING_SLASH_RE = /^\//
const REMOTE_ASSET_PREFIX_RE = /^(?:https?:)?\/\//i

/** Validates `assetPrefix`: must be a root-relative path (`/assets`) or an absolute URL (`https://cdn.example.com/_pru`). */
export function normalizeAssetPrefix(raw: string): string {
  const hint = `prunelle: invalid assetPrefix ${JSON.stringify(raw)}: use a path starting with "/" (e.g. "/_pru") or an absolute URL (e.g. "https://cdn.example.com/_pru").`
  if (raw === '' || /[\s?#]/.test(raw))
    throw new Error(hint)
  if (REMOTE_ASSET_PREFIX_RE.test(raw)) {
    try {
      const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
      if (url.hostname === '' || url.search !== '' || url.hash !== '')
        throw new Error(hint)
    }
    catch {
      throw new Error(hint)
    }
    return raw.replace(/\/+$/, '')
  }
  if (!raw.startsWith('/') || raw.split('/').some(seg => seg === '..' || seg.includes('\\')))
    throw new Error(hint)
  return raw.replace(/\/+$/, '')
}

export interface StaticExportOptions {
  /** The app's folder, whose `.prunelle-cache/` keeps the brotli of what was compressed before. */
  root: string
  /** The folder the site is assembled in; it becomes `finalOutDir`. */
  stageDir: string
  finalOutDir: string
  /** The regular build output the assets and public files are copied from. */
  outDir: string
  clientDir: string
  assetPrefix: string
  site?: string | undefined
  isDev?: boolean | undefined
  manifest: BuildManifest
  entry: ServerEntry | undefined
  pluginOverride?: PrunellePlugin[] | undefined
  assets: string[]
  publicFiles: { files: string[], register: (relPath: string) => string }
  /** The server the pages were prerendered with, holding plugin services, rewrites and middlewares. */
  app: PrunelleApp | undefined
  errorFor?: ((url: string) => unknown) | undefined
  hasNotFoundFile: boolean
  notFoundEmitted?: boolean | undefined
  precompress?: boolean | undefined
  stageSuffix: string
}

function copyInto(dstRoot: string, rel: string, src: string): void {
  const dst = join(dstRoot, rel)
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(src, dst)
}

interface StaticNotFoundTarget {
  outRel: string
  urlPath: string
  routeFile?: string | undefined
}

function staticNotFoundTargets(manifest: BuildManifest, hasNotFoundFile: boolean): StaticNotFoundTarget[] {
  const targets: StaticNotFoundTarget[] = []
  const seen = new Set<string>()
  const statusPages: StatusPageManifestEntry[] = manifest.statusPages ?? []
  for (const entry of statusPages) {
    if (entry.kind !== '404' || entry.inGroup === true)
      continue
    if (entry.dirPattern.includes(':') || entry.dirPattern.includes('*'))
      continue
    const cleanDir = entry.dirPattern === '/' ? '' : entry.dirPattern.replace(LEADING_SLASH_RE, '')
    const outRel = cleanDir === '' ? '404.html' : `${cleanDir}/404.html`
    if (seen.has(outRel))
      continue
    seen.add(outRel)
    targets.push({
      outRel,
      urlPath: cleanDir === '' ? '/404' : `/${cleanDir}/404`,
      routeFile: entry.file,
    })
  }
  if (hasNotFoundFile && !seen.has('404.html'))
    targets.push({ outRel: '404.html', urlPath: '/404' })
  return targets
}

export interface StaticNotFoundOptions {
  stageDir: string
  site?: string | undefined
  isDev?: boolean | undefined
  manifest: BuildManifest
  entry: ServerEntry | undefined
  pluginOverride?: PrunellePlugin[] | undefined
  app: PrunelleApp | undefined
  errorFor?: ((url: string) => unknown) | undefined
  hasNotFoundFile: boolean
}

function hasCatchAllRoute(manifest: BuildManifest): boolean {
  return manifest.routes.some(r => r.path.includes('*'))
}

function writeStaticNotFound(stageDir: string, outRel: string, html: string, csp: string | null): void {
  const outAbs = join(stageDir, outRel)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, injectMetaCsp(html, csp))
}

export async function emitStaticNotFoundPages(options: StaticNotFoundOptions): Promise<void> {
  const targets = staticNotFoundTargets(options.manifest, options.hasNotFoundFile)
  if (targets.length === 0 || (options.entry === undefined && options.app === undefined))
    return
  const origin = prerenderOrigin(options.site)
  const catchAllPresent = hasCatchAllRoute(options.manifest)
  const fallbackTargets: StaticNotFoundTarget[] = []

  if (options.app !== undefined) {
    for (const target of targets) {
      // A root catch-all route returning notFound() would select the root _404 instead of a nested _404.
      if (catchAllPresent && target.outRel !== '404.html') {
        fallbackTargets.push(target)
        continue
      }
      const probePath = target.urlPath.replace(/\/404$/, '/__pru_404__')
      const req = new Request(`${origin}${probePath}`)
      const res = await options.app.handle(req)
      const renderError = options.errorFor?.(req.url)
      if (renderError !== undefined || res.status >= 500)
        throw pageFailure(`prunelle build: the _404 page "${target.outRel}" of the static export answered HTTP ${res.status}`, renderError)
      if (res.status === 404) {
        writeStaticNotFound(options.stageDir, target.outRel, await res.text(), res.headers.get('content-security-policy'))
        continue
      }
      if (options.entry !== undefined)
        fallbackTargets.push(target)
      else
        writeStaticNotFound(options.stageDir, target.outRel, await res.text(), res.headers.get('content-security-policy'))
    }
    if (fallbackTargets.length === 0)
      return
  }
  else {
    fallbackTargets.push(...targets)
  }

  if (options.entry === undefined)
    return

  const plugins = resolvePlugins(options.pluginOverride ?? options.entry.prunelleConfig.plugins)
  const lang = options.entry.prunelleConfig.lang ?? 'en'
  const trustProxy = options.entry.prunelleConfig.trustProxy ?? false
  let renderError: unknown
  const notifyError = (err: unknown): void => {
    renderError ??= err
  }
  const document = createDocumentHooks({ plugins, lang, trustProxy, notifyError })
  const navigation = createNavigation(options.entry.prunelleConfig.navigation, options.entry.prunelleConfig.assetPrefix)
  const htmlHeaders = createHtmlHeaders(options.entry.prunelleConfig.security, {}, navigation, plugins)
  const routesPrefix = inferRoutesServerPrefix(options.manifest)
  const paramMatchers = resolveParamMatchers(options.manifest.paramMatchers, options.entry.modules)
  const { buildNotFoundResponse } = createFallbackPages({
    manifest: options.manifest,
    modules: options.entry.modules,
    routesPrefix,
    paramMatchers,
    lang,
    alwaysLoadRuntime: plugins.some(p => Boolean(p.clientEntry)),
    navigation: navigation.html,
    dev: options.isDev === true,
    document,
    htmlHeaders,
    notifyError,
    finish: res => res,
  })

  for (const target of fallbackTargets) {
    renderError = undefined
    const url = new URL(target.urlPath, origin)
    const res = await buildNotFoundResponse(url, new Request(url), undefined, target.routeFile)
    if (renderError !== undefined || res.status >= 500)
      throw pageFailure(`prunelle build: the _404 page "${target.outRel}" of the static export answered HTTP ${res.status}`, renderError)
    writeStaticNotFound(options.stageDir, target.outRel, await res.text(), res.headers.get('content-security-policy'))
  }
}

export async function exportStatic(options: StaticExportOptions): Promise<void> {
  const { stageDir, finalOutDir, outDir, clientDir, publicFiles } = options
  if (options.notFoundEmitted !== true)
    await emitStaticNotFoundPages(options)

  // Root-relative prefixes mirror the URL path under <stage>/; absolute CDN prefixes land in <stage>/client/ like the server build.
  const assetDir = join(stageDir, REMOTE_ASSET_PREFIX_RE.test(options.assetPrefix) ? 'client' : options.assetPrefix.replace(LEADING_SLASH_RE, ''))
  for (const rel of options.assets)
    copyInto(assetDir, rel, join(clientDir, rel))
  // Also pick up files written directly into the public folder without registering them.
  const outPublicDir = join(outDir, 'public')
  for (const abs of walkAllFiles(outPublicDir))
    publicFiles.register(relative(outPublicDir, abs))
  for (const rel of publicFiles.files)
    copyInto(stageDir, rel, join(outPublicDir, rel))
  writeStaticHostFiles(stageDir, options.entry?.prunelleConfig.security)
  if (options.precompress !== false)
    await precompressFiles(walkAllFiles(stageDir), 128, options.root)
  if (!options.isDev)
    carryPreviousAssets(finalOutDir, stageDir, relative(stageDir, assetDir), options.assets)

  // Swap the stage in only after every page and asset succeeded.
  swapStage(stageDir, finalOutDir, options.stageSuffix)
}
