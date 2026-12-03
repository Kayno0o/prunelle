// testApp() reuses the build of this process while the app, its options and the environment are unchanged (#360).

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testApp, type TestAppOptions } from '../src/test/index'

describe('testApp reuses the build of this process while the app, its options and the environment are unchanged (#360)', () => {
  const appDir = mkdtempSync(join(tmpdir(), 'prunelle-build-reuse-'))
  const writeHome = (text: string): void => {
    mkdirSync(join(appDir, 'src/routes'), { recursive: true })
    writeFileSync(join(appDir, 'src/routes/index.tsx'), `export default function Home() { return <p>${text}</p> }\n`)
  }
  afterAll(() => rmSync(appDir, { recursive: true, force: true }))

  const open = async (options: Partial<TestAppOptions> = {}) => {
    const app = await testApp({ root: appDir, ...options })
    const text = await (await app.get('/')).text()
    await app.dispose()
    return { manifest: app.manifest, text }
  }

  test('a second call on the unchanged app reuses the build, and an edited file builds again', async () => {
    writeHome('first')
    const first = await open()
    const second = await open()
    expect(second.manifest).toBe(first.manifest!)
    expect(second.text).toContain('<p>first</p>')
    // A fixture written again with the same text is unchanged.
    writeHome('first')
    expect((await open()).manifest).toBe(first.manifest!)
    writeHome('edited')
    const third = await open()
    expect(third.manifest).not.toBe(first.manifest!)
    expect(third.text).toContain('<p>edited</p>')
  })

  test('another environment, other build options or a deleted build folder build again', async () => {
    writeHome('second')
    const base = await open()
    expect((await open()).manifest).toBe(base.manifest!)
    const site = await open({ site: 'https://reuse.example' })
    expect(site.manifest).not.toBe(base.manifest!)
    expect((await open({ site: 'https://reuse.example' })).manifest).toBe(site.manifest!)
    process.env.PRUNELLE_REUSE_TEST = 'on'
    let changed
    try {
      changed = await open({ site: 'https://reuse.example' })
    }
    finally {
      delete process.env.PRUNELLE_REUSE_TEST
    }
    expect(changed.manifest).not.toBe(site.manifest!)
    const restored = await open({ site: 'https://reuse.example' })
    rmSync(join(appDir, '.prunelle-cache'), { recursive: true, force: true })
    const rebuilt = await open({ site: 'https://reuse.example' })
    expect(rebuilt.manifest).not.toBe(restored.manifest!)
    expect(rebuilt.text).toContain('<p>second</p>')
  })

  test('a file outside the app root that the build read builds again once it changes (#371)', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'prunelle-build-reuse-ws-'))
    try {
      const root = join(workspace, 'app')
      mkdirSync(join(root, 'src/routes'), { recursive: true })
      mkdirSync(join(workspace, 'shared'))
      const writeShared = (text: string): void => writeFileSync(join(workspace, 'shared/label.ts'), `export const label = '${text}'\n`)
      writeFileSync(join(root, 'src/routes/index.tsx'), `import { label } from '../../../shared/label'\nexport default function Home() { return <p>{label}</p> }\n`)
      const read = async () => {
        const app = await testApp({ root })
        const text = await (await app.get('/')).text()
        await app.dispose()
        return { manifest: app.manifest, text }
      }
      writeShared('one')
      const first = await read()
      expect((await read()).manifest).toBe(first.manifest!)
      // A different size, so the change shows whatever the file system's time resolution.
      writeShared('two-longer')
      const second = await read()
      expect(second.manifest).not.toBe(first.manifest!)
      expect(second.text).toContain('<p>two-longer</p>')
    }
    finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  test('a call with plugins builds on its own, and prebuilt serves the build reused after it', async () => {
    writeHome('third')
    const marker = { name: 'marker', build: (ctx: { addHead(html: string): void }) => ctx.addHead('<meta name="reuse-marker">') }
    const base = await open()
    const plugged = await open({ plugins: [marker] })
    expect(plugged.manifest).not.toBe(base.manifest!)
    expect(plugged.text).toContain('reuse-marker')
    expect((await open()).manifest).toBe(base.manifest!)
    const prebuilt = await open({ prebuilt: true })
    expect(prebuilt.text).toContain('<p>third</p>')
    expect(prebuilt.text).not.toContain('reuse-marker')
  })
})
