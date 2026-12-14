// What 0.12 moved: the names `@prunellejs/images` exports from `/plugin`, and the options `seo()` hands to `defineConfig`.

import type { AstNode } from './syntax'
import { parseTsx, SourceEditor, walk } from './syntax'

const IMAGES_SOURCE = '@prunellejs/images'
const SEO_SOURCE = '@prunellejs/seo'
// What `@prunellejs/images` exported from `.` before 0.12, now only from `/plugin`: the entry an island imports holds no server code.
const IMAGES_PLUGIN_NAMES = new Set(['images', 'optimizeImageFile', 'createMarkdownImageResolver', 'shareCard', 'configureShareCard', 'ImagesPluginOptions', 'OptimizeImageFileOptions', 'MarkdownImageResolverOptions', 'ShareCardDefaults', 'ShareCardInput'])
// `seo()` no longer reads these: three live in `defineConfig`, and the manifest is `pwa({ manifest })`'s.
const SEO_MOVED_OPTIONS: Readonly<Record<string, string>> = {
  manifest: 'pwa({ manifest }) of @prunellejs/pwa',
  redirects: 'defineConfig({ redirects })',
  favicon: 'defineConfig({ favicon })',
  fonts: 'defineConfig({ fonts })',
}

type Import = Extract<AstNode, { type: 'ImportDeclaration' }>
type Specifier = Extract<AstNode, { type: 'ImportSpecifier' }>

const nameOf = (node: { type: string, name?: string, value?: unknown }): string => node.type === 'Identifier' ? node.name! : String(node.value)
const lineOf = (code: string, offset: number): number => code.slice(0, offset).split('\n').length

/** Moves the names of `@prunellejs/images` that now live in `@prunellejs/images/plugin` to an import from it, leaving <Picture>, image() and the rest where they are. */
export function moveImagesPluginImports(file: string, code: string): string {
  if (!code.includes(IMAGES_SOURCE))
    return code
  const program = parseTsx(file, code)
  const editor = new SourceEditor(code)
  for (const stmt of program.body) {
    if (stmt.type !== 'ImportDeclaration' || stmt.source.value !== IMAGES_SOURCE)
      continue
    const specs = stmt.specifiers.filter((s): s is Specifier => s.type === 'ImportSpecifier')
    const moved = specs.filter(s => IMAGES_PLUGIN_NAMES.has(nameOf(s.imported)))
    if (moved.length === 0)
      continue
    const entry = `${IMAGES_SOURCE}/plugin`
    if (moved.length === stmt.specifiers.length) {
      editor.replace(stmt.source.start + 1, stmt.source.end - 1, entry)
      continue
    }
    editor.replace(stmt.specifiers[0]!.start, stmt.specifiers.at(-1)!.end, stmt.specifiers.filter(s => !moved.includes(s as Specifier)).map(s => code.slice(s.start, s.end)).join(', '))
    editor.replace(stmt.end, stmt.end, `\nimport ${importKeyword(stmt)}{ ${moved.map(s => code.slice(s.start, s.end)).join(', ')} } from '${entry}'`)
  }
  return editor.toString()
}

const importKeyword = (stmt: Import): string => stmt.importKind === 'type' ? 'type ' : ''

/** Names each `seo({ ... })` option 0.12 moved out of it, with its line: the values may hold imports and expressions, so the app moves them. */
export function checkSeoMovedOptions(file: string, code: string, manual: string[]): void {
  if (!code.includes(SEO_SOURCE))
    return
  const program = parseTsx(file, code)
  const locals = new Set<string>()
  for (const stmt of program.body) {
    if (stmt.type !== 'ImportDeclaration' || stmt.source.value !== SEO_SOURCE)
      continue
    for (const spec of stmt.specifiers) {
      if (spec.type === 'ImportSpecifier' && nameOf(spec.imported) === 'seo')
        locals.add(spec.local.name)
    }
  }
  walk(program.body, (node) => {
    if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || !locals.has(node.callee.name))
      return true
    const options = node.arguments[0]
    for (const prop of options?.type === 'ObjectExpression' ? options.properties : []) {
      const key = prop.type === 'Property' && !prop.computed && (prop.key.type === 'Identifier' || prop.key.type === 'Literal') ? nameOf(prop.key) : undefined
      if (key !== undefined && Object.hasOwn(SEO_MOVED_OPTIONS, key))
        manual.push(`${file}:${lineOf(code, prop.start)}: seo({ ${key} }) is no longer read: move it to ${SEO_MOVED_OPTIONS[key]}.`)
    }
    return true
  })
}
