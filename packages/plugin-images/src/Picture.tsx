/** @jsxImportSource prunelle */
import type { ImageAsset } from './helpers'
import { image, pickFallbackWidth } from './helpers'
import { runtimeConfigFor, runtimeImageUrl, runtimeSrcset } from './url'

// The srcsets are the files this plugin wrote into the app's own build or serves itself, never another site's.
// prunelle-ignore-file rgpd/third-party-url
type PictureStyle = string | Record<string, string | number | undefined>

export interface PictureProps {
  /** An imported image, or the URL of an upload (`files.url(key)`) or of an image on an allowed remote (`images({ remote })`), resized when first asked for. */
  src: ImageAsset | string
  alt: string
  sizes?: string | undefined
  priority?: boolean | undefined
  /** Zero-JS ThumbHash blur placeholder: `'blur'` uses `src.placeholder` (when `images({ placeholder: 'blur' })` is set), or pass a `data:image/...` URL directly. */
  placeholder?: 'blur' | 'none' | string | undefined
  class?: string | undefined
  pictureClass?: string | undefined
  [attr: string]: unknown
}

function mergeStyle(base: Record<string, string> | undefined, user: unknown): PictureStyle | undefined {
  const userStyle = typeof user === 'string' || (typeof user === 'object' && user !== null) ? user as PictureStyle : undefined
  if (base === undefined)
    return userStyle
  if (userStyle === undefined || userStyle === '')
    return base
  if (typeof userStyle === 'string') {
    const css = `background-image:${base.backgroundImage};background-size:cover;background-position:center`
    return `${css};${userStyle}`
  }
  return { ...base, ...userStyle }
}

export function Picture({ src, alt, sizes, priority, class: cls, pictureClass, ...rest }: PictureProps) {
  const { placeholder, style: userStyle, ...imgRest } = rest
  if (typeof src === 'string') {
    const { widths, formats } = runtimeConfigFor(src)
    // A browser too old for <source> gets a bounded fallback width (<= 1280px) in the last format, served from this site like the rest.
    const fallbackWidth = pickFallbackWidth(widths) ?? widths[widths.length - 1]!
    const fallback = runtimeImageUrl(src, fallbackWidth, formats[formats.length - 1]!)
    const { style: phStyle, ...imgProps } = image(fallback, { priority, placeholder })
    const mergedStyle = mergeStyle(phStyle, userStyle)
    return (
      <picture class={pictureClass}>
        {formats.map(format => <source type={`image/${format}`} srcset={runtimeSrcset(src, widths, format)} sizes={sizes} />)}
        <img {...imgProps} {...imgRest} {...(mergedStyle !== undefined ? { style: mergedStyle } : {})} class={cls} alt={alt} />
      </picture>
    )
  }
  const { srcset: _srcset, style: phStyle, ...imgProps } = image(src, { priority, placeholder })
  const mergedStyle = mergeStyle(phStyle, userStyle)
  return (
    <picture class={pictureClass}>
      {src.avifSrcset && <source type="image/avif" srcset={src.avifSrcset} sizes={sizes} />}
      {src.webpSrcset && <source type="image/webp" srcset={src.webpSrcset} sizes={sizes} />}
      <img {...imgProps} {...imgRest} {...(mergedStyle !== undefined ? { style: mergedStyle } : {})} class={cls} alt={alt} />
    </picture>
  )
}
