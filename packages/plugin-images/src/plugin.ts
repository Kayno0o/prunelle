// @prunellejs/images — Build-time AVIF/WebP responsive image optimization with content-hashed disk cache.
// Built strictly on the public PrunellePlugin API (bunPlugins + build(ctx).emitAsset).

import type { BunPlugin } from 'bun'
import type { CheckPluginContext, PrunellePlugin } from 'prunelle/config'
import type { ShareCardDefaults } from './card'
import type { ImageAsset } from './helpers'
import type { CachedImageMeta, VariantPipelineConfig } from './pipeline'
import type { BuildPhase, RuntimeImageStore } from './runtime'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { CONTENT_IMAGE_RESOLVER_SERVICE, definePlugin, isInside } from 'prunelle/config'
import { getAppContext } from 'prunelle/server'
import type { KnownImages } from './cache'
import { knownImages, removeUnusedOgAndMd, runtimeStoreLimits } from './cache'
import { persistedCardResolver, SHARE_CARD_CONFIG_SERVICE } from './card'
import { DEFAULT_RUNTIME_CACHE_BYTES, registerRuntimeImages } from './remote'
import { readImageDimensions } from './dimensions'
import { imageMetadataKinds, stripImageMetadata } from './metadata'
import { canNativeDecodeExt, canNativeEncodeFormat, nativeImagePlaceholder, toArrayBufferView } from './native'
import {
  ALLOWED_IMAGE_EXTS,
  assembleImageAsset,
  computeImageKey,
  encodeVariants,
  identifyImageAsync,


  planVariantJobs,
  readCachedMeta,
  writeFileAtomic,
} from './pipeline'
import {
  activeBuildPhase,
  BUILD_PHASE_SERVICE,
  computeEtag,
  createRuntimeImageStore,
  encodeVariantToBytesAsync,
  flushBuildPhase,
  hasMagick,
  mimeForImageExt,
  registerRuntimeImageMiddleware,
  RUNTIME_IMAGE_STORE_SERVICE,
  startBuildPhase,
} from './runtime'

export { CONTENT_IMAGE_RESOLVER_SERVICE }
export { configureShareCard, shareCard } from './card'
export { createPlaceholder, processImage } from './process'
export type { ProcessImageOptions } from './process'
export type { ShareCardDefaults, ShareCardInput } from './card'

export interface ImagesPluginOptions {
  widths?: number[] | undefined
  formats?: ('avif' | 'webp')[] | undefined
  quality?: number | undefined
  avifQuality?: number | undefined
  cacheDir?: string | undefined
  /** Remove stale cache files unused by the current build (default: true). */
  pruneCache?: boolean | undefined
  /** Optional defaults for build-time `shareCard()` OG image generation. */
  card?: ShareCardDefaults | undefined
  /** Default `sizes` attribute for relative images auto-optimized inside `@prunellejs/content` Markdown. */
  markdownSizes?: string | undefined
  /** URL prefixes `<Picture src="https://...">` may resize from, such as `'https://cms.example.com/uploads/'`; any other remote image is refused. */
  remote?: string[] | undefined
  /** Bytes the variants of uploaded and remote images may take on disk, the least recently served removed past it (default 256 MiB). */
  runtimeCacheBytes?: number | undefined
  /** Set `'blur'` to compute a zero-JS ThumbHash `data:image/png;base64,...` placeholder on every imported image asset for `<Picture placeholder="blur" />`. */
  placeholder?: 'blur' | false | undefined
}

const DEFAULT_WIDTHS = [320, 640, 960, 1280, 1920]
const DEFAULT_FORMATS: ('avif' | 'webp')[] = ['avif', 'webp']
const PUBLIC_IMAGE = /\.(?:png|jpe?g|webp)$/i
const PERSONAL_METADATA = new Set(['exif', 'xmp', 'iptc'])
// Formats shipped as-is rather than rasterized to AVIF/WebP variants (GIFs keep animations intact).
const RAW_ONLY_IMAGE_EXTS = new Set(['.svg', '.ico', '.gif'])
// Non-core Markdown image formats that fall back to the original <img> when their header cannot be parsed.
const FALLBACK_MARKDOWN_EXTS = new Set(['.ico', '.bmp', '.tif', '.tiff'])

function walkPublicImages(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory())
      walkPublicImages(abs, out)
    else if (entry.isFile() && PUBLIC_IMAGE.test(entry.name))
      out.push(abs)
  }
  return out
}

// Files in publicDir are served as they are, so a photo there hands its GPS position and camera serial to every visitor.
// Waits for the encodes the prerender queued, and names the `<Picture src>` URLs a `--static` export leaves without an image.
async function flushBuildTasks(phase: BuildPhase | undefined, isStatic: boolean): Promise<void> {
  if (phase === undefined)
    return
  await flushBuildPhase(phase)
  const srcs = [...phase.runtimeSrcs]
  if (isStatic && srcs.length > 0)
    console.warn(`@prunellejs/images: ${srcs.map(src => `<Picture src="${src}">`).join(', ')} point${srcs.length === 1 ? 's' : ''} at /_img, which a --static export does not serve and so shows no image: import the image from src/ so the build optimizes it, or deploy the server build.`)
}

function publicImageMetadataWarnings(root: string, publicDir: string): string[] {
  if (!existsSync(publicDir))
    return []
  const warnings: string[] = []
  for (const abs of walkPublicImages(publicDir).sort()) {
    const kinds = imageMetadataKinds(readFileSync(abs)).filter(kind => PERSONAL_METADATA.has(kind))
    if (kinds.length > 0) {
      const rel = relative(root, abs).replace(/\\/g, '/')
      warnings.push(`@prunellejs/images: ${rel} carries ${kinds.map(k => k.toUpperCase()).join(' and ')} metadata (GPS position, camera serial) that every visitor can download: import it from src/ so the build strips it, or strip it yourself (\`magick ${rel} +profile "!icc,*" ${rel}\`, which keeps the ICC colour profile).`)
    }
  }
  return warnings
}

function checkImages(ctx: CheckPluginContext, formats: readonly ('avif' | 'webp')[]): void {
  if (formats.some(f => !canNativeEncodeFormat(f)) && !hasMagick())
    ctx.error(MISSING_MAGICK_MESSAGE)
  for (const warning of publicImageMetadataWarnings(ctx.root, ctx.publicDir ?? join(ctx.root, 'public')))
    ctx.warn(warning)
}

const MISSING_MAGICK_MESSAGE = '@prunellejs/images: ImageMagick ("magick") was not found on PATH; AVIF optimization is disabled (WebP runs natively via Bun.Image). Install ImageMagick for AVIF, or set formats: [\'webp\'] in images() to run without it.'

function recordSourceAssets(
  sourceAssets: Map<string, Set<string>>,
  emittedAssets: Map<string, Uint8Array>,
  srcPath: string,
  nextRels: Set<string>,
): void {
  const prevRels = sourceAssets.get(srcPath)
  sourceAssets.set(srcPath, nextRels)
  if (prevRels === undefined)
    return
  for (const oldRel of prevRels) {
    if (nextRels.has(oldRel))
      continue
    let shared = false
    for (const rels of sourceAssets.values()) {
      if (rels.has(oldRel)) {
        shared = true
        break
      }
    }
    if (!shared)
      emittedAssets.delete(oldRel)
  }
}

function pruneImportedCache(cacheRoot: string, activeCacheFiles: ReadonlySet<string>): void {
  if (activeCacheFiles.size === 0 || !existsSync(cacheRoot))
    return
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!entry.isFile())
      continue
    const { name } = entry
    if (!name.startsWith('og-') && !name.startsWith('ogsrc-') && !name.startsWith('md-') && !activeCacheFiles.has(name))
      rmSync(join(cacheRoot, name), { force: true })
  }
}

interface PersistedImagesConfig extends KnownImages {
  cacheDirRel: string
  widths: number[]
  formats: ('avif' | 'webp')[]
  quality: number
  avifQuality: number
  markdownSizes?: string | undefined
  card?: ShareCardDefaults | undefined
}

function registerImagesServer(
  api: Parameters<NonNullable<PrunellePlugin['server']>>[0],
  cfg: { cacheDirRel: string, widths: number[], formats: ('avif' | 'webp')[], quality: number, avifQuality: number, options: ImagesPluginOptions },
): void {
  const persisted = api.getBuildData<PersistedImagesConfig>()
  const publicDir = join(api.outDir, 'public')
  const cacheDir = resolve(api.root, persisted?.cacheDirRel ?? cfg.cacheDirRel)
  const runtimeStore = createRuntimeImageStore(...runtimeStoreLimits(persisted), persistedCardResolver(cacheDir))
  api.provide(RUNTIME_IMAGE_STORE_SERVICE, runtimeStore)
  registerRuntimeImageMiddleware(api, runtimeStore)
  const variants = { cacheDir, widths: persisted?.widths ?? cfg.widths, formats: persisted?.formats ?? cfg.formats, quality: persisted?.quality ?? cfg.quality, avifQuality: persisted?.avifQuality ?? cfg.avifQuality }
  registerRuntimeImages(api, { ...variants, remote: cfg.options.remote ?? [], maxBytes: cfg.options.runtimeCacheBytes ?? DEFAULT_RUNTIME_CACHE_BYTES })
  api.provide(SHARE_CARD_CONFIG_SERVICE, {
    ...(api.site !== undefined ? { site: api.site } : {}),
    ...(persisted?.card ?? cfg.options.card),
    publicDir,
    cacheDir,
  } satisfies ShareCardDefaults)
  api.provide(CONTENT_IMAGE_RESOLVER_SERVICE, createMarkdownImageResolver({ ...variants, root: resolve(api.root), sizes: persisted?.markdownSizes ?? cfg.options.markdownSizes }))
}

export function images(options: ImagesPluginOptions = {}): PrunellePlugin {
  const widths = (options.widths ?? DEFAULT_WIDTHS).slice().sort((a, b) => a - b)
  const formats = options.formats ?? DEFAULT_FORMATS
  const quality = options.quality ?? 80
  const avifQuality = options.avifQuality ?? 55
  const cacheDirRel = options.cacheDir ?? '.prunelle-cache/images'
  const pruneCache = options.pruneCache ?? true

  const emittedAssets = new Map<string, Uint8Array>()
  const sourceAssets = new Map<string, Set<string>>()
  const activeCacheFiles = new Set<string>()
  let lastCacheRoot: string | undefined
  let warnedMissingMagick = false

  function warnMissingMagickOnce(): void {
    if (!warnedMissingMagick) {
      warnedMissingMagick = true
      console.warn(MISSING_MAGICK_MESSAGE)
    }
  }

  return definePlugin({
    name: '@prunellejs/images',
    check: ctx => checkImages(ctx, formats),
    bunPlugins: ({ root, assetPrefix }): BunPlugin[] => {
      const cacheRoot = resolve(root, cacheDirRel)
      lastCacheRoot = cacheRoot
      const prefix = assetPrefix.replace(/\/$/, '')
      const withPlaceholder = options.placeholder === 'blur'
      const pipelineCfg: VariantPipelineConfig = { widths, formats, quality, avifQuality, cachePrefix: '', placeholder: withPlaceholder }
      const magickAvailable = hasMagick()
      const needsMagick = formats.some(f => !canNativeEncodeFormat(f))
      if (needsMagick && !magickAvailable)
        warnMissingMagickOnce()
      const canEncodeAny = magickAvailable || formats.some(canNativeEncodeFormat)

      return [{
        name: 'prunelle-images',
        setup(b) {
          b.onLoad({ filter: /\.(?:png|jpe?g|webp|avif|gif)$/i }, async (args) => {
            if (args.path.includes('/node_modules/'))
              return undefined

            const ext = extname(args.path).toLowerCase()
            const rawBytes = stripImageMetadata(new Uint8Array(readFileSync(args.path))).bytes
            const { hash, stem, rawFileName } = computeImageKey(args.path, rawBytes, pipelineCfg)
            const emitRaw = (width: number, height: number, placeholder?: string) => {
              const rel = `img/${rawFileName}`
              emittedAssets.set(rel, rawBytes)
              recordSourceAssets(sourceAssets, emittedAssets, args.path, new Set([rel]))
              const asset: ImageAsset = { src: `${prefix}/${rel}`, width, height, ...(placeholder !== undefined ? { placeholder } : {}) }
              return { contents: `export default ${JSON.stringify(asset)};\n`, loader: 'js' as const }
            }

            if (ext === '.gif' || !canEncodeAny || (!magickAvailable && !canNativeDecodeExt(ext))) {
              const dims = readImageDimensions(rawBytes) ?? await identifyImageAsync(args.path)
              if (dims === undefined)
                throw new Error(`@prunellejs/images: could not determine dimensions for "${args.path}"${magickAvailable ? '' : ' (ImageMagick is unavailable and binary header could not be parsed)'}`)
              const ph = withPlaceholder && ext !== '.gif' ? await nativeImagePlaceholder(toArrayBufferView(rawBytes)) : undefined
              return emitRaw(dims.width, dims.height, ph)
            }

            mkdirSync(cacheRoot, { recursive: true })
            const metaName = `${stem}-${hash}.json`
            const metaPath = join(cacheRoot, metaName)
            activeCacheFiles.add(metaName)
            let meta = readCachedMeta(metaPath, cacheRoot, '')

            if (meta === undefined) {
              const dims = readImageDimensions(rawBytes) ?? await identifyImageAsync(args.path)
              if (dims === undefined)
                throw new Error(`@prunellejs/images: could not determine dimensions for "${args.path}"`)

              const jobs = planVariantJobs(dims, stem, hash, cacheRoot, pipelineCfg)
              const [encoded, placeholder] = await Promise.all([
                encodeVariants(args.path, jobs),
                withPlaceholder ? nativeImagePlaceholder(toArrayBufferView(rawBytes)) : Promise.resolve(undefined),
              ])
              const files: CachedImageMeta['files'] = encoded.map(job => ({ rel: `img/${job.fileName}`, width: job.width, format: job.format }))
              if (files.length === 0)
                return emitRaw(dims.width, dims.height, placeholder)

              meta = { width: dims.width, height: dims.height, files, ...(placeholder !== undefined ? { placeholder } : {}) }
              // Kept only once every variant is in: a variant left out by a failed run is tried again by the next build.
              if (files.length === jobs.length)
                writeFileAtomic(metaPath, JSON.stringify(meta))
            }

            const nextRels = new Set<string>()
            const asset = assembleImageAsset(meta, cacheRoot, '', prefix, (rel, fileName, cachedFile) => {
              activeCacheFiles.add(fileName)
              nextRels.add(rel)
              if (!emittedAssets.has(rel))
                emittedAssets.set(rel, new Uint8Array(readFileSync(cachedFile)))
            })
            recordSourceAssets(sourceAssets, emittedAssets, args.path, nextRels)
            return { contents: `export default ${JSON.stringify(asset)};\n`, loader: 'js' }
          })
        },
      }]
    },
    build(ctx) {
      ctx.provide(BUILD_PHASE_SERVICE, startBuildPhase())
      const publicDir = join(ctx.outDir, 'public')
      const cacheDir = resolve(ctx.root, cacheDirRel)
      const cardWithSite: ShareCardDefaults | undefined = options.card !== undefined || ctx.site !== undefined
        ? { ...(ctx.site !== undefined ? { site: ctx.site } : {}), ...options.card }
        : undefined
      const persisted: PersistedImagesConfig = {
        cacheDirRel,
        widths,
        formats,
        quality,
        avifQuality,
        markdownSizes: options.markdownSizes,
        card: cardWithSite,
      }
      ctx.setData(persisted as unknown as Record<string, unknown>)
      ctx.provide(SHARE_CARD_CONFIG_SERVICE, { ...cardWithSite, publicDir, cacheDir } satisfies ShareCardDefaults)
      ctx.provide(CONTENT_IMAGE_RESOLVER_SERVICE, createMarkdownImageResolver({
        root: resolve(ctx.root),
        outPublicDir: publicDir,
        cacheDir,
        widths,
        formats,
        quality,
        avifQuality,
        sizes: options.markdownSizes,
      }))
      for (const [rel, bytes] of emittedAssets)
        ctx.emitAsset(rel, bytes)
      if (pruneCache && !ctx.dev && lastCacheRoot !== undefined)
        pruneImportedCache(lastCacheRoot, activeCacheFiles)
      if (!ctx.dev) {
        emittedAssets.clear()
        sourceAssets.clear()
      }
      activeCacheFiles.clear()
    },
    async afterPrerender(ctx) {
      await flushBuildTasks(ctx.inject(BUILD_PHASE_SERVICE), ctx.isStatic)
      ctx.setData(knownImages(ctx.publicFiles))
      // Only a build that rendered pages registered the cards and variants it uses: without one the runtime still reads those cache files.
      if (pruneCache && lastCacheRoot !== undefined && ctx.routes.some(route => Object.keys(route.prerendered ?? {}).length > 0))
        removeUnusedOgAndMd(lastCacheRoot, ctx.publicFiles)
    },
    server(api) {
      registerImagesServer(api, { cacheDirRel, widths, formats, quality, avifQuality, options })
    },
  })
}

export interface OptimizeImageFileOptions {
  outPublicDir?: string | undefined
  cacheDir?: string | undefined
  widths?: number[] | undefined
  formats?: ('avif' | 'webp')[] | undefined
  quality?: number | undefined
  avifQuality?: number | undefined
}

function effectiveFormatsFor(ext: string, formats: readonly ('avif' | 'webp')[]): ('avif' | 'webp')[] {
  if (hasMagick())
    return [...formats]
  return canNativeDecodeExt(ext) ? formats.filter(canNativeEncodeFormat) : []
}

function optimizeForRuntime(
  absPath: string,
  ext: string,
  rawBytes: Uint8Array<ArrayBuffer>,
  dims: { width: number, height: number },
  stem: string,
  hash: string,
  rawFileName: string,
  cacheRoot: string,
  pipelineCfg: VariantPipelineConfig,
  runtimeStore: RuntimeImageStore,
): ImageAsset {
  const rawMime = mimeForImageExt(ext)
  const activeFormats = effectiveFormatsFor(ext, pipelineCfg.formats)
  if (activeFormats.length === 0) {
    runtimeStore.setStatic(`/img/${rawFileName}`, rawBytes, rawMime)
    return { src: `/img/${rawFileName}`, width: dims.width, height: dims.height }
  }
  const activeCfg = activeFormats.length === pipelineCfg.formats.length ? pipelineCfg : { ...pipelineCfg, formats: activeFormats }
  const metaPath = join(cacheRoot, `md-${stem}-${hash}.json`)
  const cachedMeta = readCachedMeta(metaPath, cacheRoot, 'md-')
  if (cachedMeta !== undefined) {
    return assembleImageAsset(cachedMeta, cacheRoot, 'md-', '', (_rel, fileName, cachedFile) => {
      const mime = mimeForImageExt(extname(fileName))
      runtimeStore.setLazy(`/img/${fileName}`, async () => {
        try {
          const bytes = await Bun.file(cachedFile).bytes()
          return { body: bytes, contentType: mime, etag: computeEtag(bytes) }
        }
        catch {
          return { body: rawBytes, contentType: rawMime, etag: computeEtag(rawBytes), fallback: true }
        }
      })
    })
  }
  const jobs = planVariantJobs(dims, stem, hash, cacheRoot, activeCfg)
  const plannedMeta: CachedImageMeta = {
    width: dims.width,
    height: dims.height,
    files: jobs.map(j => ({ rel: `img/${j.fileName}`, width: j.width, format: j.format })),
  }
  const jobByFile = new Map(jobs.map(j => [j.fileName, j]))
  return assembleImageAsset(plannedMeta, cacheRoot, 'md-', '', (_rel, fileName) => {
    const job = jobByFile.get(fileName)!
    const targetMime = mimeForImageExt(`.${job.format}`)
    runtimeStore.setLazy(`/img/${fileName}`, async () => {
      const encoded = await encodeVariantToBytesAsync(absPath, job.width, job.format, job.quality)
      if (encoded !== undefined)
        return { body: encoded, contentType: targetMime, etag: computeEtag(encoded) }
      return { body: rawBytes, contentType: rawMime, etag: computeEtag(rawBytes), fallback: true }
    })
  })
}

/** Optimize a local image file (e.g. from Markdown) with non-blocking encoding and runtime in-memory serving for --compile. */
export function optimizeImageFile(absPath: string, options: OptimizeImageFileOptions = {}): ImageAsset {
  const ext = extname(absPath).toLowerCase()
  if (!ALLOWED_IMAGE_EXTS.has(ext))
    throw new Error(`@prunellejs/images: unsupported image extension "${ext || '(none)'}" for "${absPath}"`)

  const pipelineCfg: VariantPipelineConfig = {
    widths: (options.widths ?? [640, 1280]).slice().sort((a, b) => a - b),
    formats: options.formats ?? ['webp'],
    quality: options.quality ?? 80,
    avifQuality: options.avifQuality ?? 55,
    cachePrefix: 'md-',
  }
  const appCtx = getAppContext()
  const rawBytes = stripImageMetadata(new Uint8Array(readFileSync(absPath))).bytes
  const isRawOnly = RAW_ONLY_IMAGE_EXTS.has(ext)
  const dims = readImageDimensions(rawBytes) ?? (ext === '.svg' ? { width: 0, height: 0 } : undefined)
  if (dims === undefined)
    throw new Error(`@prunellejs/images: could not determine dimensions for "${absPath}"`)

  const { hash, stem, rawFileName } = computeImageKey(absPath, rawBytes, pipelineCfg)
  const cacheRoot = resolve(options.cacheDir ?? '.prunelle-cache/images')
  const buildPhase = activeBuildPhase()

  // Runtime server mode (including --compile): never write to dist/public or block on Bun.spawnSync.
  const runtimeStore = options.outPublicDir === undefined ? appCtx?.inject(RUNTIME_IMAGE_STORE_SERVICE) : undefined
  if (runtimeStore !== undefined && buildPhase === undefined) {
    if (isRawOnly) {
      runtimeStore.setStatic(`/img/${rawFileName}`, rawBytes, mimeForImageExt(ext))
      return { src: `/img/${rawFileName}`, width: dims.width, height: dims.height }
    }
    return optimizeForRuntime(absPath, ext, rawBytes, dims, stem, hash, rawFileName, cacheRoot, pipelineCfg, runtimeStore)
  }

  const outPublicDir = resolve(options.outPublicDir ?? appCtx?.publicDir ?? 'dist/public')
  const imgOutDir = join(outPublicDir, 'img')
  mkdirSync(imgOutDir, { recursive: true })
  const emitRaw = (): ImageAsset => {
    writeFileSync(join(imgOutDir, rawFileName), rawBytes)
    appCtx?.registerPublicFile(`img/${rawFileName}`)
    return { src: `/img/${rawFileName}`, width: dims.width, height: dims.height }
  }

  const activeFormats = effectiveFormatsFor(ext, pipelineCfg.formats)
  if (isRawOnly || activeFormats.length === 0)
    return emitRaw()

  const activeCfg = activeFormats.length === pipelineCfg.formats.length ? pipelineCfg : { ...pipelineCfg, formats: activeFormats }
  const metaPath = join(cacheRoot, `md-${stem}-${hash}.json`)
  const cachedMeta = readCachedMeta(metaPath, cacheRoot, 'md-')
  if (cachedMeta !== undefined) {
    return assembleImageAsset(cachedMeta, cacheRoot, 'md-', '', (_rel, fileName, cachedFile) => {
      writeFileSync(join(imgOutDir, fileName), readFileSync(cachedFile))
      appCtx?.registerPublicFile(`img/${fileName}`)
    })
  }

  if (buildPhase === undefined)
    return emitRaw()

  // Build / prerender mode: queue non-blocking async encoding and flush in afterPrerender().
  const jobs = planVariantJobs(dims, stem, hash, cacheRoot, activeCfg)
  const plannedMeta: CachedImageMeta = {
    width: dims.width,
    height: dims.height,
    files: jobs.map(j => ({ rel: `img/${j.fileName}`, width: j.width, format: j.format })),
  }
  buildPhase.tasks.push((async () => {
    mkdirSync(cacheRoot, { recursive: true })
    mkdirSync(imgOutDir, { recursive: true })
    const encoded = await encodeVariants(absPath, jobs)
    for (const job of encoded)
      writeFileSync(join(imgOutDir, job.fileName), readFileSync(job.cachedFile))
    if (encoded.length < jobs.length) {
      const encodedFiles = new Set(encoded.map(job => job.fileName))
      const missing = jobs.filter(job => !encodedFiles.has(job.fileName)).map(job => `${job.width}w.${job.format}`)
      throw new Error(`@prunellejs/images: failed to encode ${missing.join(', ')} for "${absPath}"; refusing to leave broken 404 URLs in the build.`)
    }
    const files = encoded.map(job => ({ rel: `img/${job.fileName}`, width: job.width, format: job.format }))
    writeFileAtomic(metaPath, JSON.stringify({ width: dims.width, height: dims.height, files }))
  })())
  return assembleImageAsset(plannedMeta, cacheRoot, 'md-', '', (_rel, fileName) => {
    appCtx?.registerPublicFile(`img/${fileName}`)
  })
}

export interface MarkdownImageResolverOptions extends OptimizeImageFileOptions {
  sizes?: string | undefined
  /** Project root boundary confining resolved relative Markdown image paths. */
  root?: string | undefined
}

function percentDecoded(src: string): string {
  try {
    return decodeURIComponent(src)
  }
  catch {
    return src
  }
}

/** Creates a `@prunellejs/content` `resolveImage` function backed by `optimizeImageFile()`. Automatically wired by `images()`. */
export function createMarkdownImageResolver(options: MarkdownImageResolverOptions = {}) {
  const sizes = options.sizes ?? '(min-width: 48rem) 42rem, 100vw'
  return (src: string, file: string | undefined) => {
    if (!file || !src.startsWith('.'))
      return undefined
    const absFile = resolve(file)
    let boundary: string
    if (options.root !== undefined) {
      boundary = resolve(options.root)
    }
    else {
      const prunelleRoot = getAppContext()?.root
      boundary = (typeof prunelleRoot === 'string' && prunelleRoot !== '' && isInside(resolve(prunelleRoot), absFile))
        ? resolve(prunelleRoot)
        : dirname(absFile)
    }

    // The renderer percent-encodes a src (`my%20image.png`), so the decoded name is tried first and the literal one next, for a file really named with a `%`.
    const abs = [percentDecoded(src), src]
      .map(candidate => resolve(dirname(absFile), candidate))
      .find(candidate => isInside(boundary, candidate) && ALLOWED_IMAGE_EXTS.has(extname(candidate).toLowerCase()) && existsSync(candidate))
    if (abs === undefined)
      return undefined

    let realBoundary: string
    let realTarget: string
    try {
      realBoundary = realpathSync(boundary)
      realTarget = realpathSync(abs)
    }
    catch {
      return undefined
    }
    if (!isInside(realBoundary, realTarget))
      return undefined
    const targetExt = extname(realTarget).toLowerCase()
    if (!ALLOWED_IMAGE_EXTS.has(targetExt))
      return undefined
    if (FALLBACK_MARKDOWN_EXTS.has(targetExt) && readImageDimensions(new Uint8Array(readFileSync(realTarget))) === undefined)
      return undefined

    const asset = optimizeImageFile(realTarget, options)
    const srcset = asset.webpSrcset ?? asset.avifSrcset
    return {
      src: asset.src,
      ...(srcset !== undefined ? { srcset } : {}),
      ...(asset.avifSrcset !== undefined && asset.webpSrcset !== undefined ? { avifSrcset: asset.avifSrcset } : {}),
      ...(srcset !== undefined ? { sizes } : {}),
      ...(asset.width > 0 ? { width: asset.width } : {}),
      ...(asset.height > 0 ? { height: asset.height } : {}),
    }
  }
}
