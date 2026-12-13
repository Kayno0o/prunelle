import { describe, expect, it } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkProject } from '../src/cli/check'
import { build } from '../src/build/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-library-compliance-')

const LIB = `/** @jsxImportSource prunelle */
export function Pic(props: { src: string }) { return <img src={props.src} /> }
`
const PAGE = `
import { Pic } from 'fakelib'
export const prerender = true
export default function Home() { return <main><Pic src="/a.png" /></main> }
`
const MANIFEST = '{"name":"fakelib","exports":"./index.tsx"}'

function appWithInstalledLib(): string {
  const root = fixtures.makeApp({ 'src/routes/index.tsx': PAGE })
  mkdirSync(join(root, 'node_modules/fakelib'), { recursive: true })
  writeFileSync(join(root, 'node_modules/fakelib/package.json'), MANIFEST)
  writeFileSync(join(root, 'node_modules/fakelib/index.tsx'), LIB)
  return root
}

// A workspace package is linked into node_modules but lives outside it: its files are the app's own.
function appWithLinkedLib(): string {
  const root = fixtures.makeApp({ 'src/routes/index.tsx': PAGE })
  const lib = fixtures.makeTemp('prunelle-fakelib-')
  writeFileSync(join(lib, 'package.json'), MANIFEST)
  writeFileSync(join(lib, 'index.tsx'), LIB)
  mkdirSync(join(root, 'node_modules'), { recursive: true })
  symlinkSync(lib, join(root, 'node_modules/fakelib'), 'dir')
  return root
}

async function buildWarnings(root: string): Promise<string> {
  const lines: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => { lines.push(args.join(' ')) }
  try {
    await build({ root, minify: false })
  }
  finally {
    console.warn = original
  }
  return lines.join('\n')
}

describe('compliance warnings and library files (#533)', () => {
  it('stays silent on a package installed under node_modules, in build and in check', async () => {
    const root = appWithInstalledLib()
    expect(await buildWarnings(root)).not.toContain('rgesn/img-size')
    const result = await checkProject(root, { skipTypecheck: true })
    expect(result.warnings.join('\n')).not.toContain('rgesn/img-size')
  })

  it('still reports a workspace package linked into node_modules', async () => {
    const root = appWithLinkedLib()
    expect(await buildWarnings(root)).toContain('rgesn/img-size')
    const result = await checkProject(root, { skipTypecheck: true })
    expect(result.warnings.join('\n')).toContain('rgesn/img-size')
  })
})
