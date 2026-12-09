// The browser-safe side of the runtime images: the URLs `<Picture>` writes and the allow list they are checked against. Nothing here reads a file or the app's context.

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

type RuntimeConfigReader = (src: string) => RuntimeImageConfig | undefined

// On `globalThis` because the page and the plugin can be bundled apart (a built server, a test app), each with its own copy of this module.
const READER_KEY = Symbol.for('prunelle.images.runtimeConfigReader')

/** Set by the server side of the plugin, so the `.` entry reaches the app's context without importing it. */
export function setRuntimeConfigReader(reader: RuntimeConfigReader): void {
  Object.assign(globalThis, { [READER_KEY]: reader })
}

/** What `<Picture src="/url">` resizes with; the server rendering the page has it, a browser has not. */
export function runtimeConfigFor(src: string): RuntimeImageConfig {
  const config = (globalThis as { [READER_KEY]?: RuntimeConfigReader })[READER_KEY]?.(src)
  if (config !== undefined)
    return config
  throw new Error(typeof document === 'undefined'
    ? `@prunellejs/images: <Picture src="${src}"> resizes an image given by URL through the images() plugin: add images() to the plugins of prunelle.config.ts.`
    : `@prunellejs/images: <Picture src="${src}"> with a URL renders on the server only: give an island an imported image, or render the picture in a server component.`)
}
