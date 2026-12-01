import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compare, tagReference } from '../../../scripts/weight-compare'

describe('bench:weight compare (#318)', () => {
  const base = { app: { '/': 1000, '/about': 0, '/old': 500 } }

  it('reports a removed or renamed page as gone, and an app that built nothing as every page gone', () => {
    expect(compare(base, { app: { '/': 1000, '/about': 0, '/renamed': 500 } }).gone).toEqual(['app /old is gone'])
    expect(compare(base, {}).gone).toHaveLength(3)
  })

  it('flags growth past 100 B, and any growth from 0 B', () => {
    expect(compare(base, { app: { '/': 1100, '/about': 0, '/old': 500 } }).grown).toEqual([])
    expect(compare(base, { app: { '/': 1101, '/about': 1, '/old': 500 } }).grown).toHaveLength(2)
  })
})

describe('bench:weight builds every plugin (#318)', () => {
  const root = join(import.meta.dir, '../../..')
  const builders = ['scripts/weight-apps.ts', 'bench-app/prunelle.config.ts', 'docs/prunelle.config.ts', 'examples/noticeboard/prunelle.config.ts', 'examples/noticeboard/src/services.ts', 'examples/showcase/prunelle.config.ts']

  it('has an app or a weight line registering each packages/plugin-*', () => {
    const sources = builders.map(file => readFileSync(join(root, file), 'utf8')).join('\n')
    const plugins = readdirSync(join(root, 'packages')).filter(dir => dir.startsWith('plugin-'))
    expect(plugins.length).toBeGreaterThan(10)
    const missing = plugins.filter(dir => !sources.includes(`packages/${dir}/`) && !sources.includes(`@prunellejs/${dir.slice('plugin-'.length)}`))
    expect(missing).toEqual([])
  })
})

describe('the last tag as a reference (#318)', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const dir of dirs)
      rmSync(dir, { recursive: true, force: true })
  })

  async function repo(): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), 'weight-tag-'))
    dirs.push(dir)
    for (const args of [['init', '-q'], ['config', 'user.email', 'a@b.c'], ['config', 'user.name', 'a'], ['config', 'commit.gpgsign', 'false'], ['config', 'tag.gpgsign', 'false']])
      await Bun.spawn(['git', ...args], { cwd: dir }).exited
    writeFileSync(join(dir, 'w.json'), '{"app":{"/":1000}}')
    for (const args of [['add', '.'], ['commit', '-q', '-m', 'release'], ['tag', 'v1']])
      await Bun.spawn(['git', ...args], { cwd: dir }).exited
    return dir
  }

  it('reads the figures recorded at the tag, even once the file has changed since', async () => {
    const dir = await repo()
    writeFileSync(join(dir, 'w.json'), '{"app":{"/":9999}}')
    await Bun.spawn(['git', 'commit', '-q', '-am', 'raise the baseline'], { cwd: dir }).exited
    const reference = await tagReference(dir, 'w.json')
    expect(reference).toEqual({ tag: 'v1', weights: { app: { '/': 1000 } }, escaped: false })
  })

  it('takes a Weight-change line in a commit since the tag as the explanation', async () => {
    const dir = await repo()
    await Bun.spawn(['git', 'commit', '-q', '--allow-empty', '-m', 'feat: x', '-m', 'Weight-change: the table island ships its sorter'], { cwd: dir }).exited
    expect((await tagReference(dir, 'w.json'))?.escaped).toBe(true)
  })

  it('is undefined with no tag', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weight-notag-'))
    dirs.push(dir)
    await Bun.spawn(['git', 'init', '-q'], { cwd: dir }).exited
    expect(await tagReference(dir, 'w.json')).toBeUndefined()
  })
})
