import { describe, expect, it, spyOn } from 'bun:test'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { libGzipBytes } from '../src/build/island-validation-weight'
import { useTempFixtures } from './helpers/fixtures'

const { makeApp } = useTempFixtures()

// A stand-in for zod: a top-level call that registers itself, so a bundler keeps it whole like the real library.
const FAKE_ZOD = [
  'const registry = []',
  'const make = (kind) => { registry.push(kind); return { kind, parse: value => value } }',
  ...Array.from({ length: 200 }, (_, i) => `registry.push('schema-${i}-${'x'.repeat(40)}')`),
  'globalThis.__zodLoaded = registry.length',
  'export const z = { object: shape => make(`object-${Object.keys(shape).length}`), string: () => make(\'string\') }',
].join('\n')

const SCHEMAS = [
  'import { z } from \'zod\'',
  'export const STATUS_LABELS = { open: \'Open\', done: \'Done\' }',
  'export const bookSchema = z.object({ title: z.string() })',
].join('\n')

const LABELS_ONLY = 'export const STATUS_LABELS = { open: \'Open\', done: \'Done\' }\n'

const island = (importLine: string, extra = ''): string => [
  'import { signal } from \'prunelle\'',
  extra,
  importLine,
  'export default function BookList() {',
  '  const n = signal(0)',
  '  return <button type="button" onClick={() => n.value++}>{STATUS_LABELS.open}{n.value}</button>',
  '}',
].join('\n')

function fixture(books: string, islandSource: string, compliance = 'legalNotice: false', extraFiles: Record<string, string> = {}): string {
  return makeApp({
    'prunelle.config.ts': `export default { lang: 'en', compliance: { ${compliance} } }\n`,
    'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.0.0', type: 'module', main: 'index.js' }),
    'node_modules/zod/index.js': FAKE_ZOD,
    'src/lib/books.ts': books,
    'src/components/BookList.tsx': islandSource,
    'src/routes/index.tsx': 'import BookList from \'../components/BookList\'\nexport default function Home() { return <main><BookList /></main> }\n',
    ...extraFiles,
  }, { prefix: 'prunelle-531-', linkWorkspace: true })
}

const RULE = '[rgesn/island-schema-weight]'

async function buildWarnings(dir: string): Promise<string[]> {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await build({ root: dir, minify: false })
    return warn.mock.calls.flat().map(String).filter(w => w.includes(RULE))
  }
  finally {
    warn.mockRestore()
  }
}

const checkWarnings = async (dir: string): Promise<string[]> =>
  (await checkProject(dir, { skipTypecheck: true })).warnings.filter(w => w.includes(RULE))

describe('an island that reaches a validation library through an app file (#531)', () => {
  it('warns in build and in check when the island imports a label map from a file with zod schemas', async () => {
    const dir = fixture(SCHEMAS, island('import { STATUS_LABELS } from \'../lib/books\''))
    const [built, checked] = [await buildWarnings(dir), await checkWarnings(dir)]
    expect(built).toHaveLength(1)
    expect(built[0]).toContain('src/components/BookList.tsx:3:')
    expect(built[0]).toMatch(/BookList reaches src\/lib\/books\.ts, which imports zod, so the island ships zod \(\d+(\.\d+)? KB gzip\).*move what BookList needs into a file without schemas/)
    expect(checked).toHaveLength(1)
    expect(checked[0]).toMatch(/BookList reaches src\/lib\/books\.ts, which imports zod, so the island ships zod whole.*move what BookList needs into a file without schemas/)
  })

  it('stays quiet when the file the island imports holds no schema', async () => {
    const dir = fixture(LABELS_ONLY, island('import { STATUS_LABELS } from \'../lib/books\''))
    expect(await buildWarnings(dir)).toEqual([])
    expect(await checkWarnings(dir)).toEqual([])
  })

  it('stays quiet when the island validates with the library itself', async () => {
    const dir = fixture(SCHEMAS, island('import { STATUS_LABELS } from \'../lib/books\'', 'import { z } from \'zod\'\nconst own = z.string()'))
    expect(await buildWarnings(dir)).toEqual([])
    expect(await checkWarnings(dir)).toEqual([])
  })

  it('is silenced by a prunelle-ignore comment on the import', async () => {
    const dir = fixture(SCHEMAS, island('// prunelle-ignore rgesn/island-schema-weight\nimport { STATUS_LABELS } from \'../lib/books\''))
    expect(await buildWarnings(dir)).toEqual([])
    expect(await checkWarnings(dir)).toEqual([])
  })

  it('is silenced by compliance.ignore in build and in check', async () => {
    const dir = fixture(SCHEMAS, island('import { STATUS_LABELS } from \'../lib/books\''), 'legalNotice: false, ignore: [\'rgesn/island-schema-weight\']')
    expect(await buildWarnings(dir)).toEqual([])
    expect(await checkWarnings(dir)).toEqual([])
  })

  it('warns for a file reached through another app file, naming the file with the schemas', async () => {
    const dir = fixture(LABELS_ONLY,island('import { STATUS_LABELS } from \'../lib/a\''), undefined, {
      'src/lib/schemas.ts': SCHEMAS,
      'src/lib/a.ts': 'import { STATUS_LABELS } from \'./schemas\'\nexport { STATUS_LABELS }\n',
    })
    const [built, checked] = [await buildWarnings(dir), await checkWarnings(dir)]
    expect(built).toHaveLength(1)
    expect(built[0]).toContain('which imports zod')
    expect(built[0]).toContain('src/lib/schemas.ts')
    expect(checked).toHaveLength(1)
    expect(checked[0]).toContain('src/lib/schemas.ts')
  })

  it('warns for a label map re-exported from the file with the schemas', async () => {
    const dir = fixture(LABELS_ONLY, island('import { STATUS_LABELS } from \'../lib/a\''), undefined, {
      'src/lib/schemas.ts': SCHEMAS,
      'src/lib/a.ts': 'export { STATUS_LABELS } from \'./schemas\'\n',
    })
    const [built, checked] = [await buildWarnings(dir), await checkWarnings(dir)]
    expect(built).toHaveLength(1)
    expect(built[0]).toContain('src/lib/schemas.ts')
    expect(checked).toHaveLength(1)
  })

  it('warns for a file that re-exports from the library', async () => {
    for (const line of ['export { z } from \'zod\'', 'export * from \'zod\'']) {
      const dir = fixture(`${line}\nexport const STATUS_LABELS = { open: 'Open' }\n`, island('import { STATUS_LABELS } from \'../lib/books\''))
      expect(await checkWarnings(dir)).toHaveLength(1)
    }
  })

  it('stays quiet in build when the bundler leaves the library out, though check cannot tell', async () => {
    const dir = fixture(
      'import { z } from \'zod\'\nexport const STATUS_LABELS = { open: \'Open\' }\nexport const unused = z\n',
      island('import { STATUS_LABELS } from \'../lib/books\''),
      undefined,
      { 'node_modules/zod/package.json': JSON.stringify({ name: 'zod', version: '4.0.0', type: 'module', main: 'index.js', sideEffects: false }), 'node_modules/zod/index.js': 'export const z = { string: () => 1 }\n' },
    )
    expect(await buildWarnings(dir)).toEqual([])
  })

  it('stays quiet in check when a file only imports types from the library', async () => {
    for (const line of ['import type { ZodType } from \'zod\'', 'import { type ZodType } from \'zod\'']) {
      const dir = fixture(`${line}\nexport const STATUS_LABELS = { open: 'Open' }\nexport type Shape = ZodType\n`, island('import { STATUS_LABELS } from \'../lib/books\''))
      expect(await checkWarnings(dir)).toEqual([])
    }
  })
})

describe('libGzipBytes', () => {
  const weights = (outputs: Record<string, unknown>) => ({
    metafile: { inputs: {}, outputs } as never,
    clientDir: '/nonexistent',
    assetPrefix: '/_p',
    islandChunks: new Map<string, string>(),
  })

  it('is undefined when the island chunk is missing from the metafile', () => {
    expect(libGzipBytes(weights({}), '/_p/gone.js', 'zod')).toBeUndefined()
  })

  it('is 0 when the chunk is found and holds none of the library', () => {
    expect(libGzipBytes(weights({ 'a.js': { inputs: { 'src/a.ts': { bytesInOutput: 10 } }, imports: [] } }), '/_p/a.js', 'zod')).toBe(0)
  })
})
