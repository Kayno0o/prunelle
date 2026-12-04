// Web App Manifest installability diagnostics for `@prunellejs/pwa`'s `prunelle check` hook.

import type { CheckPluginContext, WebManifestIcon, WebManifestInfo } from 'prunelle/config'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { WEB_MANIFEST_SERVICE } from 'prunelle/config'

const INSTALLABLE_DISPLAY_MODES = new Set(['standalone', 'fullscreen', 'minimal-ui'])
const PUBLIC_MANIFEST_CANDIDATES = ['public/manifest.webmanifest', 'public/manifest.json'] as const
const SIZE_DIM_RE = /^(\d+)x(\d+)$/i
const SVG_SRC_RE = /\.svg(?:[?#]|$)/i

type PwaRule = 'manifest-missing' | 'manifest-name' | 'manifest-start-url' | 'manifest-display' | 'manifest-icons' | 'private-precache'

declare module 'prunelle/config' {
  interface PrunellePluginRules extends Record<`pwa/${PwaRule}`, true> {}
}

function formatPwaWarn(file: string, rule: PwaRule, detail: string, fix: string): string {
  return `${file}:1:1: warning: [pwa/${rule}] ${detail}: ${fix}.`
}

function readPublicManifest(root: string): { file: string, info?: WebManifestInfo | undefined, parseError?: string | undefined } | undefined {
  for (const rel of PUBLIC_MANIFEST_CANDIDATES) {
    const abs = join(root, rel)
    if (!existsSync(abs))
      continue
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(abs, 'utf8')) as unknown
    }
    catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { file: rel, parseError: msg }
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      return { file: rel, parseError: 'manifest root must be a JSON object' }
    const obj = raw as Record<string, unknown>
    const icons: WebManifestIcon[] = []
    if (Array.isArray(obj.icons)) {
      for (const entry of obj.icons) {
        if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
          const rec = entry as Record<string, unknown>
          if (typeof rec.src === 'string' && rec.src.trim() !== '') {
            icons.push({
              src: rec.src,
              ...(typeof rec.sizes === 'string' ? { sizes: rec.sizes } : {}),
              ...(typeof rec.type === 'string' ? { type: rec.type } : {}),
              ...(typeof rec.purpose === 'string' ? { purpose: rec.purpose } : {}),
            })
          }
        }
      }
    }
    const info: WebManifestInfo = {
      ...(typeof obj.name === 'string' ? { name: obj.name } : {}),
      ...(typeof obj.short_name === 'string' ? { shortName: obj.short_name } : {}),
      ...(typeof obj.start_url === 'string' ? { startUrl: obj.start_url } : {}),
      ...(typeof obj.display === 'string' ? { display: obj.display } : {}),
      ...(icons.length > 0 ? { icons } : {}),
      source: rel,
    }
    return { file: rel, info }
  }
  return undefined
}

// A relative path resolves on the site; an absolute URL (`//host`, `https:`, `javascript:`) may point anywhere, and a path is always right.
function isSameSiteStartUrl(startUrl: string): boolean {
  const base = 'https://site.invalid/'
  try {
    return new URL(startUrl, base).origin === new URL(base).origin
  }
  catch {
    return false
  }
}

export function hasInstallableIcons(icons: readonly WebManifestIcon[] | undefined): boolean {
  if (icons === undefined || icons.length === 0)
    return false

  let hasMedium = false
  let hasLarge = false

  for (const icon of icons) {
    const isSvg = icon.type?.trim().toLowerCase() === 'image/svg+xml' || SVG_SRC_RE.test(icon.src)
    const tokens = (icon.sizes ?? '').trim().split(/\s+/).filter(Boolean)
    for (const token of tokens) {
      if (token.toLowerCase() === 'any') {
        if (isSvg)
          return true
        continue
      }
      const m = SIZE_DIM_RE.exec(token)
      if (m === null)
        continue
      const w = Number(m[1])
      const h = Number(m[2])
      if (w >= 512 && h >= 512)
        hasLarge = true
      else if (w >= 192 && h >= 192)
        hasMedium = true
    }
  }

  return hasMedium && hasLarge
}

/** Validates Web App Manifest installability requirements during `prunelle check`. */
export function checkPwaManifest(ctx: CheckPluginContext, fallbackInfo?: WebManifestInfo): void {
  const injected = ctx.inject?.(WEB_MANIFEST_SERVICE) ?? fallbackInfo
  let file = 'prunelle.config.ts'
  let info: WebManifestInfo | undefined

  if (injected !== undefined) {
    info = injected
  }
  else {
    const fromPublic = readPublicManifest(ctx.root)
    if (fromPublic === undefined) {
      ctx.warn(
        formatPwaWarn(
          'prunelle.config.ts',
          'manifest-missing',
          'no Web App Manifest found for PWA installability',
          'configure `pwa({ manifest: { name, icons } })`, `seo({ manifest: { name, icons } })`, or add public/manifest.webmanifest',
        ),
      )
      return
    }
    file = fromPublic.file
    if (fromPublic.parseError !== undefined) {
      ctx.warn(
        formatPwaWarn(
          file,
          'manifest-missing',
          `could not parse Web App Manifest (${fromPublic.parseError})`,
          `fix the JSON syntax in ${file}`,
        ),
      )
      return
    }
    info = fromPublic.info
  }

  if (info === undefined)
    return

  const hasName = Boolean(info.name?.trim()) || Boolean(info.shortName?.trim())
  if (!hasName) {
    ctx.warn(
      formatPwaWarn(
        file,
        'manifest-name',
        'Web App Manifest is missing both `name` and `short_name`',
        `set \`name\` (or \`short_name\`) in ${file}`,
      ),
    )
  }

  const startUrl = info.startUrl?.trim()
  if (!startUrl) {
    ctx.warn(
      formatPwaWarn(
        file,
        'manifest-start-url',
        'Web App Manifest is missing `start_url`',
        `set \`start_url: "/"\` in ${file}`,
      ),
    )
  }
  else if (!isSameSiteStartUrl(startUrl)) {
    ctx.warn(
      formatPwaWarn(
        file,
        'manifest-start-url',
        `Web App Manifest \`start_url\` "${startUrl}" is not a path of the site`,
        `set \`start_url\` to a path of the site such as "/" in ${file}`,
      ),
    )
  }

  const display = info.display?.trim().toLowerCase()
  if (display === undefined || !INSTALLABLE_DISPLAY_MODES.has(display)) {
    ctx.warn(
      formatPwaWarn(
        file,
        'manifest-display',
        `Web App Manifest \`display\` is ${display ? `"${display}"` : 'missing'} (installable PWAs require "standalone", "fullscreen", or "minimal-ui")`,
        `set \`display: "standalone"\` in ${file}`,
      ),
    )
  }

  if (!hasInstallableIcons(info.icons)) {
    ctx.warn(
      formatPwaWarn(
        file,
        'manifest-icons',
        'Web App Manifest is missing installable icons (needs an `any` SVG icon or both >=192x192 and >=512x512 icons)',
        `add a scalable SVG icon or 192x192 and 512x512 PNG icons in ${file}`,
      ),
    )
  }
}

const tsxScanner = new Bun.Transpiler({ loader: 'tsx' })

function isExistingFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  }
  catch {
    return false
  }
}

function matchesPublicFile(publicDir: string, urlPath: string): boolean {
  const rel = urlPath.replace(/^\/+/, '')
  if (rel === '')
    return isExistingFile(join(publicDir, 'index.html'))
  return isExistingFile(join(publicDir, rel)) || isExistingFile(join(publicDir, rel, 'index.html'))
}

function findStaticRouteFile(routesDir: string, urlPath: string): string | undefined {
  if (!existsSync(routesDir))
    return undefined
  const targetSegs = urlPath.split('/').filter(Boolean)
  const visit = (dir: string, urlSegs: string[]): string | undefined => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('_'))
        continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        const isGroup = entry.name.startsWith('(') && entry.name.endsWith(')')
        if (isGroup) {
          const found = visit(full, urlSegs)
          if (found !== undefined)
            return found
          continue
        }
        if (entry.name.includes('['))
          continue
        if (targetSegs[urlSegs.length] === entry.name) {
          const found = visit(full, [...urlSegs, entry.name])
          if (found !== undefined)
            return found
        }
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.tsx'))
        continue
      const stem = entry.name.slice(0, -4)
      if (stem.includes('['))
        continue
      const routeSegs = stem === 'index' ? urlSegs : [...urlSegs, stem]
      if (routeSegs.length === targetSegs.length && routeSegs.every((s, i) => s === targetSegs[i]))
        return full
    }
    return undefined
  }
  return visit(routesDir, [])
}

function routeHasPublicCacheExport(file: string): boolean {
  try {
    const exports = tsxScanner.scan(readFileSync(file, 'utf8')).exports
    return exports.includes('prerender') || exports.includes('cache')
  }
  catch {
    return true
  }
}

/** Warns when `pages` or `offlinePage` targets a dynamic route that answers `Cache-Control: private` (so the SW never stores it). */
export function checkPwaPrecacheRoutes(
  ctx: CheckPluginContext,
  pages: readonly string[],
  offlinePage: string | false | undefined,
): void {
  const pubDir = ctx.publicDir ?? join(ctx.root, 'public')
  const targets: Array<{ kind: string, url: string }> = pages.map(url => ({ kind: 'pages entry', url }))
  if (typeof offlinePage === 'string')
    targets.push({ kind: 'offlinePage', url: offlinePage })
  for (const { kind, url } of targets) {
    if (matchesPublicFile(pubDir, url))
      continue
    const routeFile = findStaticRouteFile(ctx.routesDir, url)
    if (routeFile === undefined || routeHasPublicCacheExport(routeFile))
      continue
    const rel = relative(ctx.root, routeFile).replaceAll('\\', '/')
    ctx.warn(
      formatPwaWarn(
        'prunelle.config.ts',
        'private-precache',
        `${kind} "${url}" is a dynamic route that answers Cache-Control: private, so the service worker will not cache it`,
        `export \`prerender = true\` or \`cache = '...'\` in ${rel}, or remove "${url}"`,
      ),
    )
  }
}
