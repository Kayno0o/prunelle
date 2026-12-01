import { describe, expect, it } from 'bun:test'
import { replaceBlock } from './publish'

describe('replaceBlock', () => {
  it('replaces what sits between the markers and nothing else', () => {
    const text = 'before\n<!-- a -->\nold\nlines\n<!-- b -->\nafter\n'

    expect(replaceBlock(text, '<!-- a -->', '<!-- b -->', 'new')).toBe('before\n<!-- a -->\nnew\n<!-- b -->\nafter\n')
  })

  it('is stable: replacing with the same content twice changes nothing', () => {
    const once = replaceBlock('x\n// s\n// e\ny', '// s', '// e', 'const A = 1')

    expect(replaceBlock(once, '// s', '// e', 'const A = 1')).toBe(once)
  })

  it('refuses a file whose markers are gone, naming them', () => {
    expect(() => replaceBlock('no markers', '<!-- a -->', '<!-- b -->', 'x')).toThrow('<!-- a -->')
  })
})
