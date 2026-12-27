import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import { moveImagesPluginImports } from '../../upgrade/src/moved'
import { movedImportWarning } from '../src/cli/check-imports'

type Surface = Record<string, Record<string, string>>

const surface = await Bun.file(join(import.meta.dir, '../../../scripts/api-surface.json')).json() as Surface
const pluginNames = Object.keys(surface['@prunellejs/images/plugin']!)
const rootNames = Object.keys(surface['@prunellejs/images']!)
// Exports of `/plugin` that never came from `.` before 0.12, so no old import needs moving.
const NEW_IN_PLUGIN = ['CONTENT_IMAGE_RESOLVER_SERVICE', 'processImage', 'ProcessImageOptions', 'createPlaceholder']
const movedNames = pluginNames.filter(name => !NEW_IN_PLUGIN.includes(name))

const warned = (names: readonly string[]): string[] => names.filter(name => movedImportWarning('@prunellejs/images', [{ imported: name }]) !== undefined)
const moved = (names: readonly string[]): string[] => names.filter(name => moveImagesPluginImports('app.ts', `import { ${name} } from '@prunellejs/images'\n`).includes('@prunellejs/images/plugin'))

describe('the @prunellejs/images names that moved to /plugin in 0.12 (#554)', () => {
  it('are the names /plugin exports that . exported before, in prunelle check and in prunelle upgrade alike', () => {
    expect(movedNames.length).toBeGreaterThan(0)
    expect(warned(pluginNames).sort()).toEqual([...movedNames].sort())
    expect(moved(pluginNames).sort()).toEqual([...movedNames].sort())
  })

  it('leave out every name the . entry still exports', () => {
    expect(warned(rootNames)).toEqual([])
    expect(moved(rootNames)).toEqual([])
    expect(rootNames.filter(name => pluginNames.includes(name))).toEqual([])
  })
})
