// Declaration files that give an interface one key per entry, written beside the app's routes folder: the route patterns, a plugin's message keys.
// Kept free of the compiler, so `prunelle/config` can export it to plugins.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface KeyTypes {
  /** The file written beside the routes folder, such as `'prunelle-routes.d.ts'`. */
  file: string
  /** The first line, saying what wrote the file and from what. */
  header: string
  /** The module the interface augments, such as `'prunelle/server'`. */
  module: string
  interface: string
  keys: readonly string[]
}

export function keyTypesSource({ header, module, interface: name, keys }: KeyTypes): string {
  const entries = [...new Set(keys)].sort().map(key => `    ${JSON.stringify(key)}: true`)
  return [`// ${header} Edits are overwritten.`, 'export {}', '', `declare module '${module}' {`, `  interface ${name} {`, ...entries, '  }', '}', ''].join('\n')
}

/** Writes the file beside the routes folder of an app with a tsconfig.json, only when it changed, so a dev rebuild never sets off another. */
export function writeKeyTypes(root: string, routesDir: string, types: KeyTypes): void {
  writeDeclarationFile(root, join(dirname(routesDir), types.file), keyTypesSource(types))
}

export function writeDeclarationFile(root: string, file: string, source: string): void {
  if (!existsSync(join(root, 'tsconfig.json')))
    return
  if (!existsSync(file) || readFileSync(file, 'utf8') !== source) {
    // Renamed into place so parallel builds of the same app never read a half-written declaration.
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, source)
    renameSync(tmp, file)
  }
}
