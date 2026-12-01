// Bundles `packages/prunelle/src/ts-plugin/index.ts` into a Node.js-compatible CJS plugin (`packages/prunelle/ts-plugin.cjs`)
// whose `module.exports` is directly the callable `init({ typescript })` factory expected by `tsserver`.
// The bundle is not committed: `bun install` (prepare) and `scripts/publish-packages.sh` build it, so a published one always matches its sources (#312).
//   bun scripts/build-ts-plugin.ts [<out file>]

import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '..')
const ENTRY = join(ROOT, 'packages/prunelle/src/ts-plugin/index.ts')
export const TS_PLUGIN_FILE = join(ROOT, 'packages/prunelle/ts-plugin.cjs')

// `tsserver` requires `typeof require('prunelle/ts-plugin') === 'function'`, while ESM/CJS consumers may also read named exports or `.default`.
const CJS_FACTORY_FOOTER = `
;(function () {
  const exported = module.exports;
  if (exported && typeof exported.default === 'function') {
    const factory = exported.default;
    for (const key of Object.keys(exported)) {
      if (key !== 'default' && !(key in factory))
        factory[key] = exported[key];
    }
    factory.default = factory;
    module.exports = factory;
  }
})();
`

/** Bundles the plugin into `outFile` and returns its size in bytes. */
export async function buildTsPlugin(outFile: string = TS_PLUGIN_FILE): Promise<number> {
  const result = await Bun.build({
    entrypoints: [ENTRY],
    target: 'node',
    format: 'cjs',
    external: ['oxc-parser', 'typescript'],
    minify: false,
  })
  if (!result.success)
    throw new AggregateError(result.logs, 'build-ts-plugin: Bun.build failed')
  const output = result.outputs[0]
  if (output === undefined)
    throw new Error('build-ts-plugin: Bun.build produced no output')
  return Bun.write(outFile, `${await output.text()}\n${CJS_FACTORY_FOOTER}`)
}

if (import.meta.main) {
  const outFile = resolve(Bun.argv[2] ?? TS_PLUGIN_FILE)
  const bytes = await buildTsPlugin(outFile)
  console.log(`built ${relative(ROOT, outFile)} (${Math.round(bytes / 1024)} KB)`)
}
