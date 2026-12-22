import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkProject } from '../src/cli/check'

const REPO_NODE_MODULES = resolve(import.meta.dir, '../../../node_modules')
const temps: string[] = []

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0)
    rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('prunelle check --aot', () => {
  it('reports Bun 1.5 AOT slow-path warnings and passes clean typed routes', async () => {
    const dir = makeTemp('prunelle-check-aot-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, jsx: 'preserve', noEmit: true } }))
    writeFileSync(join(dir, 'src/routes/slow.ts'), [
      'interface Item { price: number }',
      'export function GET() {',
      '  const items: Item[] = [{ price: 2 }]',
      '  const parsed: Item = JSON.parse(\'{"price":3}\')',
      '  items.push(parsed)',
      '  let total = 0',
      '  for (const item of items) total += item.price',
      '  return new Response(String(total))',
      '}',
      '',
    ].join('\n'))

    const slowRes = await checkProject(dir, { aot: true })
    expect(slowRes.ok).toBe(true)
    expect(slowRes.typecheck).toEqual({ ran: true, tool: 'bun check --aot' })
    expect(slowRes.warnings.some(w => w.includes('src/routes/slow.ts') && w.includes('[aot/'))).toBe(true)

    writeFileSync(join(dir, 'src/routes/slow.ts'), [
      'export function GET() {',
      '  const items: { price: number }[] = [{ price: 2 }, { price: 3 }]',
      '  let total = 0',
      '  for (const item of items) total += item.price',
      '  return new Response(String(total))',
      '}',
      '',
    ].join('\n'))

    const cleanRes = await checkProject(dir, { aot: true })
    expect(cleanRes.ok).toBe(true)
    expect(cleanRes.warnings.filter(w => w.includes('[aot/'))).toEqual([])
  }, 30_000)

  it('reports AOT-only TS100098 unembedded-file warnings and TS100031 int32 errors while regular check passes', async () => {
    const dir = makeTemp('prunelle-check-aot-err-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    symlinkSync(REPO_NODE_MODULES, join(dir, 'node_modules'))
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, jsx: 'preserve', noEmit: true, types: ['bun'] } }))
    writeFileSync(join(dir, 'src/routes/data.txt'), 'secret')
    writeFileSync(join(dir, 'src/routes/bad.ts'), [
      'import type { int32 } from "bun"',
      'import { readFileSync } from "node:fs"',
      'import { join } from "node:path"',
      'export function GET() {',
      '  const a: int32 = Date.now() | 0',
      '  const b: int32 = a + 1',
      '  return new Response(readFileSync(join(import.meta.dir, "data.txt"), "utf8") + b)',
      '}',
      '',
    ].join('\n'))

    const regular = await checkProject(dir)
    expect(regular.ok).toBe(true)

    const aot = await checkProject(dir, { aot: true })
    expect(aot.ok).toBe(false)
    expect(aot.warnings.some(w => w.includes('src/routes/bad.ts') && w.includes('TS100098'))).toBe(true)
    expect(aot.errors.some(e => e.includes('src/routes/bad.ts') && e.includes('TS100031'))).toBe(true)
  }, 30_000)

  it('resolves ~icons/* virtual imports during check --aot and reports real warnings alongside them', async () => {
    const dir = makeTemp('prunelle-check-aot-icons-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    symlinkSync(REPO_NODE_MODULES, join(dir, 'node_modules'))
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, jsx: 'react-jsx', jsxImportSource: 'prunelle', noEmit: true, types: ['bun'] } }))
    writeFileSync(join(dir, 'src/prunelle-icons.d.ts'), 'declare module \'~icons/*\' { const icon: { viewBox: string, width: string, height: string, body: string }; export default icon }\n')
    writeFileSync(join(dir, 'src/routes/index.tsx'), [
      'import HomeIcon from \'~icons/tabler/home\'',
      'function renderIcon(icon: { viewBox: string, width: string, height: string, body: string }) { return icon.viewBox }',
      'export default function Home() {',
      '  return <main data-icon={renderIcon(HomeIcon)}>Hi</main>',
      '}',
      '',
    ].join('\n'))

    const aot = await checkProject(dir, { aot: true })
    expect(aot.errors).toEqual([])
    expect(aot.ok).toBe(true)
  }, 30_000)

  it('reports AOT errors from sibling workspace packages instead of dropping ../ paths', async () => {
    const ws = makeTemp('prunelle-check-aot-ws-')
    const appDir = join(ws, 'apps/web')
    const pkgDir = join(ws, 'packages/shared')
    mkdirSync(join(appDir, 'src/routes'), { recursive: true })
    mkdirSync(pkgDir, { recursive: true })
    symlinkSync(REPO_NODE_MODULES, join(ws, 'node_modules'))
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'ws', private: true, workspaces: ['apps/*', 'packages/*'] }))
    writeFileSync(join(appDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, jsx: 'preserve', noEmit: true, types: ['bun'] } }))
    writeFileSync(join(pkgDir, 'bad.ts'), [
      'import type { int32 } from "bun"',
      'export function compute() {',
      '  const a: int32 = Date.now() | 0',
      '  const b: int32 = a + 1',
      '  return b',
      '}',
      '',
    ].join('\n'))
    writeFileSync(join(appDir, 'src/routes/api.ts'), [
      'import { compute } from "../../../../packages/shared/bad"',
      'export function GET() { return new Response(String(compute())) }',
      '',
    ].join('\n'))

    const aot = await checkProject(appDir, { aot: true })
    expect(aot.ok).toBe(false)
    expect(aot.errors.some(e => e.includes('packages/shared/bad.ts') && e.includes('TS100031'))).toBe(true)
  }, 30_000)
})
