/// <reference path="./ambient.d.ts" />
// The browser-safe side of @prunellejs/images: <Picture>, image() and the image types, so an island can render an optimised image. The plugin and everything that reads files is `@prunellejs/images/plugin`.

export { readImageDimensions } from './dimensions'
export { image } from './helpers'
export type { ImageAsset, ImageHelperOptions, ImgSpreadProps } from './helpers'
export { Picture } from './Picture'
export type { PictureProps } from './Picture'
