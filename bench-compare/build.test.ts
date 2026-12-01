import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'bun:test'
import { weighOutput } from './build'

const dir = mkdtempSync(join(tmpdir(), 'bench-build-'))
const body = 'a'.repeat(1000)

afterAll(() => rmSync(dir, { recursive: true, force: true }))

mkdirSync(join(dir, 'out', 'cache'), { recursive: true })
mkdirSync(join(dir, 'other'))
writeFileSync(join(dir, 'out', 'app.js'), body)
writeFileSync(join(dir, 'out', 'app.js.map'), body)
writeFileSync(join(dir, 'out', 'app.js.br'), body)
writeFileSync(join(dir, 'out', 'app.js.gz'), body)
writeFileSync(join(dir, 'out', 'cache', 'big.bin'), body)
writeFileSync(join(dir, 'other', 'page.html'), body)

describe('weighOutput', () => {
  it('counts the deployed files, leaving out maps, precompressed copies and what is ignored', () => {
    expect(weighOutput(dir, ['out', 'other'], /^out\/cache/)).toEqual({ raw: 2000, files: 2 })
  })

  it('counts a folder the build did not write for nothing', () => {
    expect(weighOutput(dir, ['other', 'never-written'])).toEqual({ raw: 1000, files: 1 })
  })

  it('takes an absolute folder as it is', () => {
    expect(weighOutput('/nowhere', [join(dir, 'other')])).toEqual({ raw: 1000, files: 1 })
  })
})
