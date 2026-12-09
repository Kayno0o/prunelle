/** @jsxImportSource prunelle */
import type { ImageAsset } from './helpers'
import type { RuntimeImageConfig } from './remote'
import { getAppContext } from 'prunelle/internal/server'
import { image, pickFallbackWidth } from './helpers'
import { noteRuntimeSrc } from './runtime'
import { isAllowedRemote, runtimeImageUrl, runtimeSrcset, RUNTIME_IMAGE_CONFIG_SERVICE } from './remote'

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

function runtimeConfig(src: string): RuntimeImageConfig {
  const app = getAppContext()
  const config = app?.inject(RUNTIME_IMAGE_CONFIG_SERVICE)
  if (app !== undefined)
    noteRuntimeSrc(app.outDir, src)
  if (config === undefined)
    throw new Error(`@prunellejs/images: <Picture src="${src}"> resizes an image given by URL through the images() plugin: add images() to the plugins of prunelle.config.ts.`)
  const remote = !src.startsWith('/') || src.startsWith('//')
  if (remote && !isAllowedRemote(src, config.remote))
    throw new Error(`@prunellejs/images: <Picture src="${src}"> is not under an allowed remote: add its prefix, such as "${URL.parse(src)?.origin ?? src}/", to images({ remote }) in prunelle.config.ts.`)
  return config
}

export function Picture({ src, alt, sizes, priority, class: cls, pictureClass, ...rest }: PictureProps) {
  if (typeof src === 'string') {
    const { widths, formats } = runtimeConfig(src)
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
