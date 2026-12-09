// The browser-safe side of the runtime images: the URLs `<Picture>` writes and the allow list they are checked against. Nothing here reads a file or the app's context.

import { serviceKey, useService } from 'prunelle'

export const RUNTIME_IMAGE_PATH = '/_img'

export type ImageFormat = 'avif' | 'webp'

export interface RuntimeImageConfig {
  readonly widths: readonly number[]
  readonly formats: readonly ImageFormat[]
  readonly remote: readonly string[]
}

/** Whether `src` lies under one of the allowed prefixes: same scheme, host and port, and a path matching the prefix on a `/` segment boundary, read after `..` is resolved. A query or a fragment is refused: each would be one more image to fetch and cache. */
export function isAllowedRemote(src: string, allow: readonly string[]): boolean {
  const url = URL.parse(src)
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '')
    return false
  return allow.some((prefix) => {
    const allowed = URL.parse(prefix)
    if (allowed === null || allowed.origin !== url.origin)
      return false
    if (allowed.pathname.endsWith('/'))
      return url.pathname.startsWith(allowed.pathname)
    return url.pathname === allowed.pathname || url.pathname.startsWith(`${allowed.pathname}/`)
  })
}

export function runtimeImageUrl(src: string, width: number, format: ImageFormat): string {
  return `${RUNTIME_IMAGE_PATH}?${new URLSearchParams({ src, w: String(width), f: format })}`
}

export function runtimeSrcset(src: string, widths: readonly number[], format: ImageFormat): string {
  return widths.map(width => `${runtimeImageUrl(src, width, format)} ${width}w`).join(', ')
}

/** What `<Picture src>` resizes with, given the URL; throws for a remote URL off the allow list. */
export type RuntimeConfigReader = (src: string) => RuntimeImageConfig

/** Provided by the server side of the plugin; `<Picture>` reads it with `useService` while a page renders on the server. */
export const RUNTIME_IMAGE_CONFIG_SERVICE = serviceKey<RuntimeConfigReader>('prunelle.images.runtimeConfig')

/** What `<Picture src="/url">` resizes with; the server rendering the page has it, a browser has not. */
export function runtimeConfigFor(src: string): RuntimeImageConfig {
  const config = useService(RUNTIME_IMAGE_CONFIG_SERVICE)?.(src)
  if (config !== undefined)
    return config
  throw new Error(typeof document === 'undefined'
    ? `@prunellejs/images: <Picture src="${src}"> resizes an image given by URL through the images() plugin: add images() to the plugins of prunelle.config.ts.`
    : `@prunellejs/images: <Picture src="${src}"> with a URL renders on the server only: give an island an imported image, or render the picture in a server component.`)
}
