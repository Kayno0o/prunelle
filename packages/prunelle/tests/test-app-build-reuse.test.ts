// testApp() reuses the build of this process while the app, its options and the environment are unchanged (#360).

import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { testApp, type TestAppOptions } from '../src/test/index'
import { linkWorkspacePackages } from './helpers/fixtures'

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

  test('alternating between two option sets on the same root reuses both builds', async () => {
    writeHome('multi-slot')
    const base = await open()
    const alt = await open({ site: 'https://a.example' })
    expect(alt.manifest).not.toBe(base.manifest!)
    expect((await open()).manifest).toBe(base.manifest!)
    expect((await open({ site: 'https://a.example' })).manifest).toBe(alt.manifest!)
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

  test('a call with plugins that run at build time builds on its own, and prebuilt serves the build reused after it', async () => {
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

  test('runtime-only plugins reuse the build on the same root while mounting each call\'s own server routes and head', async () => {
    writeHome('runtime-plugin')
    const makePlugin = (tag: string) => ({
      name: `rt-${tag}`,
      server(api: { route(method: string, path: string, handler: () => Response): void }) {
        api.route('GET', '/api/tag', () => new Response(tag))
      },
      head(head: { add(html: string): void }) {
        head.add(`<meta name="rt-tag" content="${tag}">`)
      },
    })

    const first = await testApp({ root: appDir, plugins: [makePlugin('alpha')] })
    const firstTag = await (await first.get('/api/tag')).text()
    const firstHtml = await (await first.get('/')).text()
    await first.dispose()

    const second = await testApp({ root: appDir, plugins: [makePlugin('beta')] })
    const secondTag = await (await second.get('/api/tag')).text()
    const secondHtml = await (await second.get('/')).text()
    await second.dispose()

    expect(second.manifest).toBe(first.manifest!)
    expect(firstTag).toBe('alpha')
    expect(secondTag).toBe('beta')
    expect(firstHtml).toContain('content="alpha"')
    expect(secondHtml).toContain('content="beta"')
  })

  test('runtime-only plugins do not reuse a build when a route is prerendered, or when prunelle.config.ts has build plugins', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'prunelle-build-reuse-rt-'))
    try {
      mkdirSync(join(dir, 'src/routes'), { recursive: true })
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>hi</p> }\n')
      writeFileSync(join(dir, 'prunelle.config.ts'), `export default { plugins: [{ name: 'cfg-head', build(ctx: { addHead(h: string): void }) { ctx.addHead('<meta name="from-config">') } }] }\n`)

      const fromConfig = await testApp({ root: dir })
      const configHtml = await (await fromConfig.get('/')).text()
      await fromConfig.dispose()
      expect(configHtml).toContain('from-config')

      const override = await testApp({ root: dir, plugins: [{ name: 'rt-only', server() {} }] })
      const overrideHtml = await (await override.get('/')).text()
      await override.dispose()
      expect(override.manifest).not.toBe(fromConfig.manifest!)
      expect(overrideHtml).not.toContain('from-config')

      // Adding a prerendered route prevents caching across runtime-only plugin overrides because `head` runs during prerender.
      writeFileSync(join(dir, 'prunelle.config.ts'), 'export default {}\n')
      writeFileSync(join(dir, 'src/routes/static.tsx'), 'export const prerender = true\nexport default function Static() { return <p>static</p> }\n')

      const preA = await testApp({ root: dir, plugins: [{ name: 'p-a', head(h) { h.add('<meta name="pre" content="a">') } }] })
      const preAHtml = await (await preA.get('/static')).text()
      await preA.dispose()

      const preB = await testApp({ root: dir, plugins: [{ name: 'p-b', head(h) { h.add('<meta name="pre" content="b">') } }] })
      const preBHtml = await (await preB.get('/static')).text()
      await preB.dispose()

      expect(preB.manifest).not.toBe(preA.manifest!)
      expect(preAHtml).toContain('content="a"')
      expect(preBHtml).toContain('content="b"')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('testApp reads only the files of the app: what git ignores and what this user cannot read stay out (#489)', () => {
  const makeApp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/index.tsx'), 'export default function Home() { return <p>home</p> }\n')
    return dir
  }
  const open = async (root: string) => {
    const app = await testApp({ root })
    const text = await (await app.get('/')).text()
    await app.dispose()
    return { manifest: app.manifest, text }
  }

  test('skips a folder and a file it cannot read, at the root and nested, outside a git repository', async () => {
    const dir = makeApp('prunelle-reuse-locked-')
    const locked = [join(dir, 'pgdata'), join(dir, 'data-dev/postgres/18/docker')]
    try {
      for (const folder of locked) {
        mkdirSync(folder, { recursive: true })
        writeFileSync(join(folder, 'PG_VERSION'), '18\n')
        chmodSync(folder, 0o000)
      }
      writeFileSync(join(dir, 'secret.key'), 'k')
      chmodSync(join(dir, 'secret.key'), 0o000)
      const first = await open(dir)
      expect(first.text).toContain('<p>home</p>')
      expect((await open(dir)).manifest).toBe(first.manifest!)
    }
    finally {
      for (const folder of locked)
        chmodSync(folder, 0o755)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('in a git repository, leaves out what .gitignore ignores, yet builds again when an ignored file the build read changes', async () => {
    const dir = makeApp('prunelle-reuse-git-')
    const locked = join(dir, 'data-dev/postgres')
    try {
      Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
      writeFileSync(join(dir, '.gitignore'), 'data-dev/\nsrc/generated.ts\n')
      mkdirSync(locked, { recursive: true })
      writeFileSync(join(dir, 'data-dev/notes.txt'), 'one')
      chmodSync(locked, 0o000)
      writeFileSync(join(dir, 'src/generated.ts'), 'export const label = \'one\'\n')
      writeFileSync(join(dir, 'src/routes/index.tsx'), 'import { label } from \'../generated\'\nexport default function Home() { return <p>{label}</p> }\n')

      const first = await open(dir)
      expect(first.text).toContain('<p>one</p>')
      writeFileSync(join(dir, 'data-dev/notes.txt'), 'two, longer')
      expect((await open(dir)).manifest).toBe(first.manifest!)

      writeFileSync(join(dir, 'src/generated.ts'), 'export const label = \'two, longer\'\n')
      const second = await open(dir)
      expect(second.manifest).not.toBe(first.manifest!)
      expect(second.text).toContain('<p>two, longer</p>')

      // An untracked file git does not ignore counts, and so does a tracked one deleted since.
      writeFileSync(join(dir, 'notes.md'), 'draft')
      const third = await open(dir)
      expect(third.manifest).not.toBe(second.manifest!)
      Bun.spawnSync(['git', 'add', 'notes.md'], { cwd: dir })
      rmSync(join(dir, 'notes.md'))
      expect((await open(dir)).manifest).not.toBe(third.manifest!)
    }
    finally {
      chmodSync(locked, 0o755)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('walks an app whose enclosing repository ignores it, where git lists nothing', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'prunelle-reuse-ignored-'))
    try {
      Bun.spawnSync(['git', 'init', '-q'], { cwd: workspace })
      writeFileSync(join(workspace, '.gitignore'), 'app/\n')
      const root = join(workspace, 'app')
      mkdirSync(join(root, 'src/routes'), { recursive: true })
      writeFileSync(join(root, 'src/routes/index.tsx'), 'export default function Home() { return <p>home</p> }\n')
      const first = await open(root)
      // A new route is a file the first build never read, so only the fingerprint sees it.
      writeFileSync(join(root, 'src/routes/about.tsx'), 'export default function About() { return <p>about</p> }\n')
      const app = await testApp({ root })
      const about = await app.get('/about')
      await app.dispose()
      expect(app.manifest).not.toBe(first.manifest!)
      expect(await about.text()).toContain('<p>about</p>')
    }
    finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

describe('testApp leaves the warnings prunelle check reports to it (#542)', () => {
  const appDir = mkdtempSync(join(tmpdir(), 'prunelle-test-warnings-'))
  afterAll(() => rmSync(appDir, { recursive: true, force: true }))

  test('a test build prints none of the warnings the same app prints at build', async () => {
    mkdirSync(join(appDir, 'src/routes'), { recursive: true })
    mkdirSync(join(appDir, 'src/actions'), { recursive: true })
    mkdirSync(join(appDir, 'src/components'), { recursive: true })
    linkWorkspacePackages(appDir)
    writeFileSync(join(appDir, 'src/components/Counter.tsx'), 'import { signal } from \'prunelle\'\nexport default function Counter() { const n = signal(0); return <button type="button" onClick={() => n.value++}>{n.value}</button> }\n')
    writeFileSync(join(appDir, 'src/actions/note.ts'), [
      'import { action } from \'prunelle/server\'',
      'const loose = { \'~standard\': { version: 1 as const, vendor: \'loose\', validate: (v: unknown) => ({ value: v }) } }',
      'export const note = action(loose, async v => v, { protect: { honeypot: true } })',
    ].join('\n'))
    writeFileSync(join(appDir, 'src/routes/index.tsx'), [
      'import { note } from \'../actions/note\'',
      'import Counter from \'../components/Counter\'',
      'const mode = process.env.NODE_ENV',
      'const Box = Counter',
      'export default function Home() { return <form action={note} method="post"><img src="/a.png" /><input name="text" />{mode}<Box /></form> }',
    ].join('\n'))
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const app = await testApp({ root: appDir })
      await app.dispose()
      expect(warn.mock.calls).toEqual([])
      await build({ root: appDir, outDir: join(appDir, 'out') })
      const printed = warn.mock.calls.flat().map(String)
      for (const warning of ['[rgaa/img-alt]', '[lcen/legal-notice]', '[form/schema-unsupported]', 'process.env.NODE_ENV read', '[rgesn/island-by-value]'])
        expect(printed.filter(line => line.includes(warning))).toHaveLength(1)
    }
    finally {
      warn.mockRestore()
    }
  })
})
