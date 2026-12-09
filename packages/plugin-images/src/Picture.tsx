/** @jsxImportSource prunelle */
import type { ImageAsset } from './helpers'
import { image, pickFallbackWidth } from './helpers'
import { runtimeConfigFor, runtimeImageUrl, runtimeSrcset } from './url'

// The srcsets are the files this plugin wrote into the app's own build or serves itself, never another site's.
// prunelle-ignore-file rgpd/third-party-url
export interface PictureProps {
  /** An imported image, or the URL of an upload (`files.url(key)`) or of an image on an allowed remote (`images({ remote })`), resized when first asked for. */
  src: ImageAsset | string
  alt: string
  sizes?: string | undefined
  priority?: boolean | undefined
  class?: string | undefined
  pictureClass?: string | undefined
  [attr: string]: unknown
}

export function Picture({ src, alt, sizes, priority, class: cls, pictureClass, ...rest }: PictureProps) {
  if (typeof src === 'string') {
    const { widths, formats } = runtimeConfigFor(src)
    // A browser too old for <source> gets a bounded fallback width (<= 1280px) in the last format, served from this site like the rest.
    const fallbackWidth = pickFallbackWidth(widths) ?? widths[widths.length - 1]!
    const fallback = runtimeImageUrl(src, fallbackWidth, formats[formats.length - 1]!)
    return (
      <picture class={pictureClass}>
        {formats.map(format => <source type={`image/${format}`} srcset={runtimeSrcset(src, widths, format)} sizes={sizes} />)}
        <img {...image(fallback, { priority })} {...rest} class={cls} alt={alt} />
      </picture>
    )
  }
  const { srcset: _srcset, ...imgProps } = image(src, { priority })
  return (
    <picture class={pictureClass}>
      {src.avifSrcset && <source type="image/avif" srcset={src.avifSrcset} sizes={sizes} />}
      {src.webpSrcset && <source type="image/webp" srcset={src.webpSrcset} sizes={sizes} />}
      <img {...imgProps} {...rest} class={cls} alt={alt} />
    </picture>
  )
}
