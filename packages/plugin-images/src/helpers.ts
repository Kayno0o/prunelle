export interface ImageAsset {
  src: string
  width: number
  height: number
  webpSrcset?: string | undefined
  avifSrcset?: string | undefined
  /** Inline ThumbHash blur `data:image/png;base64,...` placeholder generated at build time when `images({ placeholder: 'blur' })` is enabled. */
  placeholder?: string | undefined
}

export interface ImageHelperOptions {
  sizes?: string | undefined
  priority?: boolean | undefined
  /** Inline zero-JS blur placeholder: `'blur'` uses `asset.placeholder`, or pass a `data:image/...` URL directly. */
  placeholder?: 'blur' | 'none' | string | undefined
}

export interface ImgSpreadProps {
  src: string
  srcset?: string | undefined
  sizes?: string | undefined
  width?: number | undefined
  height?: number | undefined
  loading?: 'lazy' | 'eager' | undefined
  decoding?: 'async' | 'sync' | 'auto' | undefined
  fetchpriority?: 'high' | 'low' | 'auto' | undefined
  style?: Record<string, string> | undefined
}

export const MAX_FALLBACK_WIDTH = 1280

// Only accepts base64/safe `data:image/` URLs so a user-supplied string cannot inject CSS declarations.
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|webp|jpeg|avif|gif);base64,[A-Za-z0-9+/=]+$/

export function placeholderStyleFor(asset: ImageAsset | string, placeholder: ImageHelperOptions['placeholder']): Record<string, string> | undefined {
  if (placeholder === undefined || placeholder === 'none')
    return undefined
  const url = placeholder === 'blur'
    ? (typeof asset === 'string' ? undefined : asset.placeholder)
    : placeholder
  if (url === undefined || !SAFE_DATA_IMAGE_RE.test(url))
    return undefined
  return {
    backgroundImage: `url(${url})`,
    backgroundSize: 'cover',
    backgroundPosition: 'center',
  }
}

/** Picks the largest width `<= MAX_FALLBACK_WIDTH`, or the smallest available width when all exceed it. */
export function pickFallbackWidth(widths: readonly number[]): number | undefined {
  let best: number | undefined
  let smallest: number | undefined
  for (const w of widths) {
    if (smallest === undefined || w < smallest)
      smallest = w
    if (w <= MAX_FALLBACK_WIDTH && (best === undefined || w > best))
      best = w
  }
  return best ?? smallest
}

/** Returns responsive <img> props for spreading: `<img {...image(hero, { sizes: '50vw' })} alt="..." />`. */
export function image(asset: ImageAsset | string, options: ImageHelperOptions = {}): ImgSpreadProps {
  const placeholderStyle = placeholderStyleFor(asset, options.placeholder)
  if (typeof asset === 'string') {
    return {
      src: asset,
      loading: options.priority ? 'eager' : 'lazy',
      decoding: options.priority ? 'sync' : 'async',
      ...(options.priority ? { fetchpriority: 'high' } : {}),
      ...(placeholderStyle !== undefined ? { style: placeholderStyle } : {}),
    }
  }

  return {
    src: asset.src,
    ...(asset.webpSrcset ? { srcset: asset.webpSrcset } : {}),
    ...(options.sizes ? { sizes: options.sizes } : {}),
    ...(asset.width > 0 ? { width: asset.width } : {}),
    ...(asset.height > 0 ? { height: asset.height } : {}),
    loading: options.priority ? 'eager' : 'lazy',
    decoding: options.priority ? 'sync' : 'async',
    ...(options.priority ? { fetchpriority: 'high' } : {}),
    ...(placeholderStyle !== undefined ? { style: placeholderStyle } : {}),
  }
}
