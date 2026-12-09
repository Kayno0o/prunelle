// `defineConfig({ favicon, fonts })`: favicons and self-hosted `@font-face` files the build emits.

import type { BuildPluginContext } from './types'
import { existsSync, readFileSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'

export interface FontEntry {
  family: string
  /** Local relative path or package specifier (e.g. '@fontsource/inter/files/inter-latin-400-normal.woff2'). */
  src: string
  weight?: number | string | undefined
  style?: 'normal' | 'italic' | undefined
  display?: 'swap' | 'optional' | 'fallback' | 'block' | undefined
  /** Optional CSS `unicode-range` descriptor (e.g. `'U+0000-00FF, U+0131'`). Entries with a `unicodeRange` do not auto-preload unless `preload: true`. */
  unicodeRange?: string | undefined
  preload?: boolean | undefined
}

function resolveFileOrPkg(root: string, spec: string): string | undefined {
  const local = resolve(root, spec)
  if (existsSync(local))
    return local
  try {
    return Bun.resolveSync(spec, root)
  }
  catch {
    return undefined
  }
}

function readPngSize(bytes: Uint8Array): { width: number, height: number } | undefined {
  if (bytes.byteLength < 24)
    return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0) !== 0x89504E47 || view.getUint32(4) !== 0x0D0A1A0A)
    return undefined
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  return width > 0 && height > 0 ? { width, height } : undefined
}

export function emitFavicons(ctx: BuildPluginContext, favicon: string | string[]): void {
  const favicons = Array.isArray(favicon) ? favicon : [favicon]
  const resolved: Array<{ abs: string, ext: string, bytes: Uint8Array }> = []
  const extCounts = new Map<string, number>()
  for (const fav of favicons) {
    const abs = resolveFileOrPkg(ctx.root, fav)
    if (abs === undefined)
      throw new Error(`prunelle: favicon "${fav}" is neither a file under the app root nor a package file: fix the path given to \`defineConfig({ favicon })\`.`)
    const ext = extname(abs).toLowerCase()
    const key = ext === '.svg' ? '.svg' : ext === '.png' ? '.png' : '.ico'
    extCounts.set(key, (extCounts.get(key) ?? 0) + 1)
    resolved.push({ abs, ext: key, bytes: new Uint8Array(readFileSync(abs)) })
  }

  const usedNames = new Set<string>()
  for (const item of resolved) {
    const size = item.ext === '.png' ? readPngSize(item.bytes) : undefined
    let outName: string
    if ((extCounts.get(item.ext) ?? 0) === 1) {
      outName = `favicon${item.ext}`
    }
    else {
      const stem = basename(item.abs, extname(item.abs)).toLowerCase().replace(/[^a-z0-9-_]/g, '-') || 'favicon'
      const candidate = `${stem}${item.ext}`
      if (!usedNames.has(candidate))
        outName = candidate
      else if (size !== undefined && !usedNames.has(`${stem}-${size.width}x${size.height}${item.ext}`))
        outName = `${stem}-${size.width}x${size.height}${item.ext}`
      else
        outName = `${stem}-${Bun.hash(item.bytes).toString(36).slice(0, 6)}${item.ext}`
    }
    usedNames.add(outName)
    const href = ctx.emitPublic(outName, item.bytes)
    const type = item.ext === '.svg' ? 'image/svg+xml' : item.ext === '.png' ? 'image/png' : 'image/x-icon'
    const sizesAttr = size !== undefined ? ` sizes="${size.width}x${size.height}"` : ''
    ctx.addHead(`<link rel="icon" href="${Bun.escapeHTML(href)}" type="${type}"${sizesAttr}>`)
  }
}

export function shouldPreloadFont(font: FontEntry, ext: string): boolean {
  if (ext !== '.woff2')
    return false
  if (font.preload !== undefined)
    return font.preload
  return font.unicodeRange === undefined || font.unicodeRange.trim() === ''
}

function fontFormatForExt(ext: string): string {
  if (ext === '.woff2')
    return 'woff2'
  if (ext === '.woff')
    return 'woff'
  if (ext === '.otf')
    return 'opentype'
  return 'truetype'
}

export function emitFonts(ctx: BuildPluginContext, fonts: FontEntry[]): void {
  const cssRules: string[] = []
  for (const font of fonts) {
    const abs = resolveFileOrPkg(ctx.root, font.src)
    if (abs === undefined)
      throw new Error(`prunelle: could not resolve font "${font.src}": fix the path or package given to \`defineConfig({ fonts })\`.`)
    const bytes = new Uint8Array(readFileSync(abs))
    const hash = Bun.hash(bytes).toString(36)
    const ext = extname(abs).toLowerCase() || '.woff2'
    const stem = basename(abs, ext).toLowerCase().replace(/[^a-z0-9-_]/g, '-')
    const url = ctx.emitAsset(`fonts/${stem}-${hash}${ext}`, bytes)
    const range = font.unicodeRange?.trim().replace(/;+$/, '')
    const unicodeRange = range !== undefined && range !== '' ? `unicode-range:${range};` : ''
    cssRules.push(`@font-face{font-family:${JSON.stringify(font.family)};font-style:${font.style ?? 'normal'};font-weight:${font.weight ?? 400};font-display:${font.display ?? 'swap'};${unicodeRange}src:url(${JSON.stringify(url)}) format(${JSON.stringify(fontFormatForExt(ext))});}`)
    if (shouldPreloadFont(font, ext))
      ctx.addHead(`<link rel="preload" href="${Bun.escapeHTML(url)}" as="font" type="font/woff2" crossorigin>`)
  }
  if (cssRules.length > 0) {
    const css = cssRules.join('\n')
    ctx.addStyle(ctx.emitAsset(`fonts-${Bun.hash(css).toString(36)}.css`, css))
  }
}
