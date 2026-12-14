import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { testApp } from '../src/test/index'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs)
    rmSync(d, { recursive: true, force: true })
})

function write(dir: string, files: Record<string, string>): void {
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), body)
  }
}

// An isolated install: the app links the workspace package, and the package's own dependency lives only under the package's node_modules.
function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prunelle-workspace-deps-'))
  dirs.push(dir)
  write(dir, {
    'packages/core/package.json': '{ "name": "@x/core", "version": "1.0.0", "type": "module", "main": "index.ts" }\n',
    'packages/core/index.ts': 'import { shout } from \'fake-dep\'\nexport function greet(name: string): string { return shout(`hello ${name}`) }\n',
    'packages/core/node_modules/fake-dep/package.json': '{ "name": "fake-dep", "version": "1.0.0", "type": "module", "main": "index.js" }\n',
    'packages/core/node_modules/fake-dep/index.js': 'export function shout(text) { return text.toUpperCase() }\n',
    'app/package.json': '{ "name": "app", "type": "module", "dependencies": { "@x/core": "workspace:*" } }\n',
    'app/src/routes/index.tsx': 'import { greet } from \'@x/core\'\nexport default function Home() { return <main><h1>{greet(\'world\')}</h1></main> }\n',
  })
  mkdirSync(join(dir, 'app/node_modules/@x'), { recursive: true })
  symlinkSync(join(dir, 'packages/core'), join(dir, 'app/node_modules/@x/core'), 'dir')
  return join(dir, 'app')
}

describe('the server build resolves a workspace package\'s own dependency from that package (#567)', () => {
  test('testApp boots and a route using the dependency answers', async () => {
    const root = workspace()
    const app = await testApp({ root })
    expect(await (await app.get('/')).text()).toContain('HELLO WORLD')
  })

  test('the built server stays portable: no absolute path to the dependency', async () => {
    const root = workspace()
    await build({ root, outDir: 'dist' })
    const files = readdirSync(join(root, 'dist/server'), { recursive: true }).map(String).filter(f => f.endsWith('.js'))
    const text = files.map(f => readFileSync(join(root, 'dist/server', f), 'utf8')).join('\n')
    expect(text).not.toContain('from "fake-dep"')
    expect(text).toContain('toUpperCase')
  })
})
