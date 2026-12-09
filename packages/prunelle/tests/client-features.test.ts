import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { useTempFixtures } from './helpers/fixtures'

const { makeApp, makeTemp } = useTempFixtures()

// With the SVG path on, the DOM runtime wraps an SVG template in an `<svg>` to parse it; off, the bundler drops that branch.
const SVG_MARKER = '<svg>${'

const hasSvgPath = (code: string): boolean => code.includes(SVG_MARKER)

const PAGE = 'import Isl from \'../components/Isl\'\nexport default function Home() { return <main><Isl /></main> }\n'
const ICON = 'export function Icon() { return <svg viewBox="0 0 1 1"><path d="M0 0" /></svg> }\n'
const PLAIN = 'export function Plain() { return <span>plain</span> }\n'

function island(imports: string, body = '<Plain />', top = ''): string {
  return [
    'import { signal } from \'prunelle\'',
    imports,
    top,
    'export default function Isl() {',
    '  const n = signal(0)',
    `  return <button type="button" onClick={() => n.value++}>{n.value}${body}</button>`,
    '}',
  ].join('\n')
}

async function clientCode(files: Record<string, string>): Promise<string> {
  const root = makeApp({
    'prunelle.config.ts': 'export default { lang: \'en\', compliance: { legalNotice: false } }\n',
    'src/routes/index.tsx': PAGE,
    ...files,
  }, { prefix: 'prunelle-536-', linkWorkspace: true })
  const outDir = makeTemp('prunelle-536-out-')
  await build({ root, outDir, minify: false, precompress: false })
  const clientDir = join(outDir, 'client')
  return readdirSync(clientDir).filter(f => f.endsWith('.js')).map(f => readFileSync(join(clientDir, f), 'utf8')).join('\n')
}

describe('runtime feature flags follow code an island can run (#536)', () => {
  it('ignores an svg tag in a comment', async () => {
    const code = await clientCode({
      'src/ui/Plain.tsx': PLAIN,
      'src/components/Isl.tsx': island('import { Plain } from \'../ui/Plain\'', '<Plain />', '// An <svg> icon may come later, via createElementNS.\n/* <svg xmlns="http://www.w3.org/2000/svg"> */'),
    })
    expect(hasSvgPath(code)).toBe(false)
  })

  it('ignores an unused component of a barrel the island imports another name from', async () => {
    const code = await clientCode({
      'src/ui/Plain.tsx': PLAIN,
      'src/ui/Icon.tsx': ICON,
      'src/ui/index.ts': 'export { Plain } from \'./Plain\'\nexport { Icon } from \'./Icon\'\n',
      'src/components/Isl.tsx': island('import { Plain } from \'../ui\''),
    })
    expect(hasSvgPath(code)).toBe(false)
  })

  it('keeps the flag on for a used component reached through the same barrel', async () => {
    const code = await clientCode({
      'src/ui/Plain.tsx': PLAIN,
      'src/ui/Icon.tsx': ICON,
      'src/ui/index.ts': 'export { Plain } from \'./Plain\'\nexport { Icon } from \'./Icon\'\n',
      'src/components/Isl.tsx': island('import { Plain, Icon } from \'../ui\'', '<Plain /><Icon />'),
    })
    expect(hasSvgPath(code)).toBe(true)
  })

  it('keeps the flag on for createElementNS in a used module', async () => {
    const code = await clientCode({
      'src/lib/make.ts': 'export const make = () => document.createElementNS(\'http://www.w3.org/2000/svg\', \'svg\')\n',
      'src/ui/Plain.tsx': PLAIN,
      'src/components/Isl.tsx': island('import { Plain } from \'../ui/Plain\'\nimport { make } from \'../lib/make\'', '<Plain />', 'console.log(make)'),
    })
    expect(hasSvgPath(code)).toBe(true)
  })

  it('keeps the flag on for the SVG namespace string in a used module', async () => {
    const code = await clientCode({
      'src/lib/ns.ts': 'export const NS = \'http://www.w3.org/2000/svg\'\n',
      'src/ui/Plain.tsx': PLAIN,
      'src/components/Isl.tsx': island('import { Plain } from \'../ui/Plain\'\nimport { NS } from \'../lib/ns\'', '<Plain />', 'console.log(NS)'),
    })
    expect(hasSvgPath(code)).toBe(true)
  })
})
