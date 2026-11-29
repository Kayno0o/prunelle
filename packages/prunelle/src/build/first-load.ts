// What a visit scrolled to the bottom downloads, as served (the EcoIndex measures so): the page, the files it links, and the files those pull in (a script's static imports, a stylesheet's `url()`s), each counted once. The docs footer and `prunelle build --analyze` both measure with this.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, posix } from 'node:path'
import { appBrotliCacheDir, brotliSync } from './precompress'

// A static `import ... from "./x.js"` or `import "./x.js"` of an emitted chunk; `import("./x.js")` stays lazy and is left out.
export const STATIC_CHUNK_IMPORT_RE = /\b(?:import|export)\s*(?:[^"'();]*?\bfrom\s*)?["'](\.\.?\/[^"']+\.js)["']/g

const TAG_RE = /<(\/?)(img|script|link|source|picture|video|audio|iframe)\b[^>]*>/g
const SRC_RE = /\bsrc="([^"]+)"/
const SRCSET_RE = /\bsrcset="([^"]+)"/
const POSTER_RE = /\bposter="([^"]+)"/
const HREF_RE = /\bhref="([^"]+)"/
const REL_RE = /\brel="([^"]+)"/
const TYPE_RE = /\btype="([^"]+)"/
const AUTOPLAY_RE = /\bautoplay\b/
const PRELOAD_AUTO_RE = /\bpreload(?:="auto"|="")?(?=[\s/>])/
const SRCSET_WIDTH_RE = /\s(\d+(?:\.\d+)?)[wx]$/
const THIRD_PARTY_RE = /^(?:https?:)?\/\//i
const FONT_FACE_RE = /@font-face\s*\{[^}]*\}/g
const CSS_URL_RE = /url\(\s*(["']?)([^)"']+)\1\s*\)/g
const CSS_IMPORT_RE = /@import\s+(?:url\(\s*)?["']([^"']+)["']/g
const FETCHED_RELS = new Set(['stylesheet', 'modulepreload', 'preload'])
const COMPRESSED_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.xml', '.json', '.txt', '.webmanifest'])
const FONT_EXTS = new Set(['.woff2', '.woff', '.ttf', '.otf'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico'])
const SKIPPED_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i

export interface FirstLoad {
  /** The page's own HTML, brotli, as given by the caller. */
  html: number
  css: number
  js: number
  fonts: number
  images: number
  other: number
  total: number
  /** The part of `total` a browser keeps in its cache for the next page: the files `cacheable` accepts. */
  cached: number
  /** Files counted besides the page. */
  files: number
  /** Third-party URLs the page fetches: requests whose size the build cannot know. */
  external: number
}

/** Turns a URL the page links into the file that serves it, or `undefined` when no file does. */
export type Locate = (url: string) => string | undefined

/** The widest candidate of a `srcset`: the EcoIndex measures at 1920x1080, where a browser takes the large one. */
function widestCandidate(srcset: string): string | undefined {
  let best: string | undefined
  let bestSize = -1
  for (const candidate of srcset.split(',')) {
    const text = candidate.trim()
    const size = Number(SRCSET_WIDTH_RE.exec(text)?.[1] ?? 1)
    if (text !== '' && size > bestSize) {
      best = text.split(/\s/)[0]
      bestSize = size
    }
  }
  return best
}

const imageUrl = (element: string): string | undefined => {
  const srcset = SRCSET_RE.exec(element)?.[1]
  return (srcset === undefined ? undefined : widestCandidate(srcset)) ?? SRC_RE.exec(element)?.[1]
}

/** The URLs a browser fetches from this markup once scrolled to the bottom, as the EcoIndex measures: stylesheets, preloads, scripts, one icon, every image (a `<picture>`'s first source, a `srcset`'s widest candidate), frames, posters, and the media that autoplays or preloads. */
export function firstLoadUrls(html: string): string[] {
  const urls = new Set<string>()
  const icons: string[] = []
  let svgIcon: string | undefined
  // Inside a <picture>, or a <video>/<audio> that fetches its media: whether the source a browser takes was found.
  let picture: { taken: boolean } | undefined
  let media: { fetches: boolean, taken: boolean } | undefined
  const add = (url: string | undefined): void => {
    if (url !== undefined)
      urls.add(url)
  }
  for (const [element, closing, name] of html.matchAll(TAG_RE)) {
    if (closing === '/') {
      if (name === 'picture')
        picture = undefined
      else if (name === 'video' || name === 'audio')
        media = undefined
      continue
    }
    if (name === 'picture') {
      picture = { taken: false }
      continue
    }
    if (name === 'video' || name === 'audio') {
      const fetches = AUTOPLAY_RE.test(element) || PRELOAD_AUTO_RE.test(element)
      add(POSTER_RE.exec(element)?.[1])
      const src = SRC_RE.exec(element)?.[1]
      media = { fetches, taken: src !== undefined }
      if (fetches)
        add(src)
      continue
    }
    if (name === 'source') {
      const slot = media ?? picture
      if (slot === undefined || slot.taken)
        continue
      slot.taken = true
      if (media === undefined || media.fetches)
        add(media === undefined ? imageUrl(element) : SRC_RE.exec(element)?.[1])
      continue
    }
    if (name === 'img') {
      if (picture?.taken !== true)
        add(imageUrl(element))
      continue
    }
    if (name === 'link') {
      const url = HREF_RE.exec(element)?.[1]
      const relation = REL_RE.exec(element)?.[1] ?? ''
      if (url === undefined)
        continue
      if (relation === 'icon') {
        icons.push(url)
        svgIcon ??= TYPE_RE.exec(element)?.[1] === 'image/svg+xml' ? url : undefined
      }
      else if (FETCHED_RELS.has(relation)) {
        urls.add(url)
      }
      continue
    }
    add(SRC_RE.exec(element)?.[1])
  }
  // A browser that draws SVG icons fetches that one alone; the others are for browsers that do not.
  for (const icon of svgIcon === undefined ? icons : [svgIcon])
    urls.add(icon)
  return [...urls]
}

/** The locator for a build's output: `/_pru/x` is `clientDir/x`, anything else is looked up in each public dir. */
export function distLocator(options: { clientDir: string, assetPrefix: string, publicDirs: readonly string[] }): Locate {
  const prefix = `${options.assetPrefix.replace(/\/$/, '')}/`
  return (url) => {
    const path = url.split(/[?#]/)[0]!
    if (path.startsWith(prefix)) {
      const file = join(options.clientDir, path.slice(prefix.length))
      return existsSync(file) ? file : undefined
    }
    if (!path.startsWith('/'))
      return undefined
    return options.publicDirs.map(dir => join(dir, path.slice(1))).find(file => existsSync(file))
  }
}

const brotliCache = new Map<string, number>()

/** Bytes on the wire: the `.br` sidecar prunelle wrote, else brotli of a compressible file, else the file as it is. */
function servedSize(file: string): number {
  const sidecar = `${file}.br`
  if (existsSync(sidecar))
    return statSync(sidecar).size
  const raw = readFileSync(file)
  if (!COMPRESSED_EXTS.has(extname(file).toLowerCase()))
    return raw.byteLength
  const key = `${file}:${raw.byteLength}`
  let packed = brotliCache.get(key)
  if (packed === undefined) {
    packed = brotliSync(raw, appBrotliCacheDir()).byteLength
    brotliCache.set(key, packed)
  }
  return Math.min(packed, raw.byteLength)
}

// A browser takes the first source of an @font-face it can use, so only that one is fetched; every other url() is.
function cssUrls(css: string): string[] {
  const urls: string[] = []
  const rest = css.replace(FONT_FACE_RE, (face) => {
    const first = new RegExp(CSS_URL_RE.source).exec(face)?.[2]
    if (first !== undefined)
      urls.push(first)
    return ''
  })
  for (const match of rest.matchAll(CSS_URL_RE))
    urls.push(match[2]!)
  for (const match of rest.matchAll(CSS_IMPORT_RE))
    urls.push(match[1]!)
  return urls.filter(url => THIRD_PARTY_RE.test(url) || !SKIPPED_URL_RE.test(url))
}

/** What a file pulls in beside itself: a script's static imports and a stylesheet's `url()`s, as URLs. */
function dependenciesOf(url: string, file: string): string[] {
  const ext = extname(file).toLowerCase()
  if (ext !== '.js' && ext !== '.css')
    return []
  const text = readFileSync(file, 'utf8')
  const base = posix.dirname(url.split(/[?#]/)[0]!)
  const raw = ext === '.js' ? [...text.matchAll(STATIC_CHUNK_IMPORT_RE)].map(m => m[1]!) : cssUrls(text)
  return raw.map(dep => (dep.startsWith('/') || THIRD_PARTY_RE.test(dep) ? dep : posix.join(base, dep)))
}

/** Adds up what a first visit fetches from these root URLs and what they pull in; `htmlBytes` is the page itself, brotli; `cacheable` names the URLs served for long caching (prunelle's hashed assets). */
export function measureFirstLoad(roots: Iterable<string>, locate: Locate, htmlBytes = 0, cacheable: (url: string) => boolean = () => false): FirstLoad {
  const result: FirstLoad = { html: htmlBytes, css: 0, js: 0, fonts: 0, images: 0, other: 0, total: htmlBytes, cached: 0, files: 0, external: 0 }
  const seen = new Set<string>()
  const stack = [...roots]
  while (stack.length > 0) {
    const url = stack.pop()!
    if (THIRD_PARTY_RE.test(url)) {
      if (!seen.has(url))
        result.external++
      seen.add(url)
      continue
    }
    const file = locate(url)
    if (file === undefined || seen.has(file))
      continue
    seen.add(file)
    const ext = extname(file).toLowerCase()
    const size = servedSize(file)
    if (ext === '.css')
      result.css += size
    else if (ext === '.js' || ext === '.mjs')
      result.js += size
    else if (FONT_EXTS.has(ext))
      result.fonts += size
    else if (IMAGE_EXTS.has(ext))
      result.images += size
    else
      result.other += size
    result.total += size
    if (cacheable(url))
      result.cached += size
    result.files++
    stack.push(...dependenciesOf(url, file))
  }
  return result
}
