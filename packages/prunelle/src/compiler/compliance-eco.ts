// Static RGESN (eco-design) checks: media that plays on its own, images the browser cannot size, and heavy files in public/.

import type { JSXAttribute, JSXElement } from 'oxc-parser'
import type { CompilerWarning } from './mistakes'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { relPosix, walkFiles } from '../build/files'
import { findAttr, hasSpread, staticStringValueOf } from './compliance-rgaa'
import { formatDiagnostic, unwrapTsExpr } from './shared'

export const ECO_JSX_RULES = ['rgesn/autoplay', 'rgesn/img-size', 'rgesn/img-sizes'] as const

export type EcoJsxRule = (typeof ECO_JSX_RULES)[number]

export interface EcoElementContext {
  filename: string
  isIgnored: (rule: EcoJsxRule, elementStart: number, attrStart?: number) => boolean
  warnings: CompilerWarning[]
}

// Past this size a file in public/ is worth a second look: a photo straight from a camera, a video, an uncompressed export.
export const LARGE_PUBLIC_FILE_BYTES = 1_000_000
const WIDTH_DESCRIPTOR_RE = /\s\d+w\s*(?:,|$)/

// `autoplay`, `autoplay={true}` and `autoplay="..."` turn it on; `autoplay={false}` and a dynamic value are left to the app.
function isOn(attr: JSXAttribute): boolean {
  if (attr.value === null || attr.value.type === 'Literal')
    return true
  if (attr.value.type !== 'JSXExpressionContainer' || attr.value.expression.type === 'JSXEmptyExpression')
    return false
  const expr = unwrapTsExpr(attr.value.expression)
  return expr.type === 'Literal' && expr.value === true
}

function emit(ctx: EcoElementContext, rule: EcoJsxRule, start: number, message: string, attrStart?: number): void {
  if (!ctx.isIgnored(rule, start, attrStart))
    ctx.warnings.push({ rule, start: attrStart ?? start, message })
}

export function checkEcoElement(element: JSXElement, tag: string, ctx: EcoElementContext): void {
  const attrs = element.openingElement.attributes
  if (tag === 'video' || tag === 'audio') {
    const autoplay = findAttr(attrs, 'autoplay') ?? findAttr(attrs, 'autoPlay')
    if (autoplay !== undefined && isOn(autoplay))
      emit(ctx, 'rgesn/autoplay', element.start, `[rgesn/autoplay] <${tag} autoplay> in ${ctx.filename} downloads and plays its media before anyone asks for it: drop autoplay, let the visitor press play, and set preload="none" (or "metadata").`, autoplay.start)
    return
  }
  if (tag !== 'img' && tag !== 'source')
    return
  const srcset = findAttr(attrs, 'srcset') ?? findAttr(attrs, 'srcSet')
  const candidates = srcset === undefined ? undefined : staticStringValueOf(srcset.value)
  if (srcset !== undefined && candidates !== undefined && WIDTH_DESCRIPTOR_RE.test(candidates) && !hasSpread(attrs) && findAttr(attrs, 'sizes') === undefined)
    emit(ctx, 'rgesn/img-sizes', element.start, `[rgesn/img-sizes] <${tag} srcset> in ${ctx.filename} lists widths but no sizes, so the browser assumes the image fills the viewport and fetches the widest file: add sizes="..." with the width it is shown at (e.g. sizes="(min-width: 60rem) 40rem, 100vw").`, srcset.start)
  if (tag === 'img' && !hasSpread(attrs) && (findAttr(attrs, 'width') === undefined || findAttr(attrs, 'height') === undefined))
    emit(ctx, 'rgesn/img-size', element.start, `[rgesn/img-size] <img> in ${ctx.filename} has no width and height, so the browser cannot reserve its box and the page shifts as it loads: give its intrinsic width and height, or use <Img> from @prunellejs/images, which sets them.`)
}

/** Warns on each file in `publicDir` past 1 MB, which every visitor showing it downloads as is. */
export function largePublicFileWarnings(root: string, isIgnored: boolean, publicDir = join(root, 'public')): string[] {
  if (isIgnored)
    return []
  const warnings: string[] = []
  for (const file of walkFiles(publicDir, { keep: entry => entry.isFile() }).sort()) {
    const size = statSync(file).size
    if (size > LARGE_PUBLIC_FILE_BYTES) {
      const rel = relPosix(root, file)
      warnings.push(formatDiagnostic(`${rel}:1:1`, `[rgesn/large-public-file] ${rel} weighs ${(size / 1_000_000).toFixed(1)} MB and is served as is: compress it, resize an image with @prunellejs/images, or host a video on a streaming service behind <ConsentGate>.`, 'warning'))
    }
  }
  return warnings
}
