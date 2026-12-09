// Property tests for @prunellejs/content: each property states an invariant a past fix restored (#460).
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import type { ContentEntry } from '../../plugin-content/src/types'
import { defineCollection } from '../../plugin-content/src/collection'
import { defaultSort } from '../../plugin-content/src/entry'
import { findFrontmatterFieldLine, parseFrontmatter } from '../../plugin-content/src/frontmatter'
import { parseLiteralValue } from '../../plugin-content/src/literal'
import { renderMarkdown } from '../../plugin-content/src/markdown'
import { renderRss } from '../../plugin-content/src/rss'
import { isInside } from '../src/build/is-inside'
import { sanitizeMarkdownHtml } from '../src/server/sanitize-html'
import { escXml } from '../src/ssr/index'

const identArb = fc.stringMatching(/^[a-z][a-z0-9]{1,8}$/)
const safeTextArb = fc.stringMatching(/^[A-Za-z0-9 _.-]{1,18}$/)

describe('parseFrontmatter strips leading BOM, reads empty blocks, and preserves CRLF/LF parity (67359c2, 8ba214d)', () => {
  test('matches with or without leading UTF-8 BOM, matches CRLF and LF, reads empty blocks, and rejects malformed closing fences', () => {
    // A body line that is itself a `---` fence would really close the block in the unclosed case below.
    const bodyArb = fc.array(safeTextArb.filter(line => line.trimEnd() !== '---'), { minLength: 0, maxLength: 4 }).map(lines => lines.join('\n'))
    const closePad = fc.constantFrom('', ' ', '\t', '  \t')

    fc.assert(fc.property(identArb, safeTextArb, bodyArb, closePad, (key, val, body, pad) => {
      const lf = `---\n${key}: "${val}"\n---${pad}\n${body}`
      const crlf = lf.replaceAll('\n', '\r\n')

      // BOM invariance and CRLF/LF parity.
      const base = parseFrontmatter(lf)
      expect(parseFrontmatter(`\uFEFF${lf}`)).toEqual(base)
      expect(parseFrontmatter(crlf)).toEqual(base)
      expect(parseFrontmatter(`\uFEFF${crlf}`)).toEqual(base)
      expect(base.data[key]).toBe(val)
      expect(base.body).toBe(body)

      // Field line lookup is BOM-invariant and points to line 2 (the first YAML line).
      expect(findFrontmatterFieldLine(lf, key)).toBe(2)
      expect(findFrontmatterFieldLine(`\uFEFF${lf}`, key)).toBe(2)

      // Empty frontmatter block parses as `{}` without leaking `---` into the body.
      const empty = `---\n---${pad}\n${body}`
      expect(parseFrontmatter(empty)).toEqual({ data: {}, body })
      expect(parseFrontmatter(`\uFEFF${empty}`)).toEqual({ data: {}, body })

      // Non-exact closing lines (`---foo`, `  ---`) never close a frontmatter block.
      const unclosed = `---\n${key}: "${val}"\n---extra\n  ---\n${body}`
      expect(parseFrontmatter(unclosed)).toEqual({ data: {}, body: unclosed })
    }), { numRuns: 100 })
  })
})

describe('defaultSort is a transitive strict weak order with dated entries first (d12b69e)', () => {
  const entryArb: fc.Arbitrary<ContentEntry<{ date?: string | Date }>> = fc.record({
    slug: fc.stringMatching(/^[a-z0-9-]{1,10}$/),
    date: fc.oneof(
      fc.constant(undefined),
      fc.constant('not-a-date'),
      fc.integer({ min: 2015, max: 2030 }).chain(y =>
        fc.integer({ min: 1, max: 12 }).chain(m =>
          fc.integer({ min: 1, max: 28 }).map(d => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`),
        ),
      ),
    ),
  }).map(({ slug, date }) => ({
    slug,
    data: date === undefined ? {} : { date },
    body: '',
    html: '',
    headings: [],
    wordCount: 0,
    readingMinutes: 1,
    file: `${slug}.md`,
    render: () => Promise.resolve({ html: '', headings: [], wordCount: 0, readingMinutes: 1 }),
  }))

  const sgn = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0)
  const isValidDate = (e: ContentEntry<{ date?: string | Date }>): boolean =>
    e.data.date !== undefined && !Number.isNaN(new Date(e.data.date).getTime())

  test('is antisymmetric, transitive, places every valid-dated entry before every undated/invalid entry, and produces permutation-invariant sort order', () => {
    fc.assert(fc.property(entryArb, entryArb, entryArb, (a, b, c) => {
      // Antisymmetry.
      expect(sgn(defaultSort(a, b)) + sgn(defaultSort(b, a))).toBe(0)
      expect(sgn(defaultSort(b, c)) + sgn(defaultSort(c, b))).toBe(0)
      expect(sgn(defaultSort(a, c)) + sgn(defaultSort(c, a))).toBe(0)

      // Transitivity.
      if (defaultSort(a, b) <= 0 && defaultSort(b, c) <= 0)
        expect(defaultSort(a, c)).toBeLessThanOrEqual(0)
      if (defaultSort(a, b) >= 0 && defaultSort(b, c) >= 0)
        expect(defaultSort(a, c)).toBeGreaterThanOrEqual(0)

      // All valid-dated entries strictly precede undated/invalid-date entries.
      if (isValidDate(a) && !isValidDate(b))
        expect(defaultSort(a, b)).toBeLessThan(0)
      if (!isValidDate(a) && isValidDate(b))
        expect(defaultSort(a, b)).toBeGreaterThan(0)
    }), { numRuns: 200 })
  })
})

describe('escXml and renderRss strip XML-forbidden chars and percent-encode path segments (d1f4bf5, d12b69e)', () => {
  const XML_FORBIDDEN = /[\0-\x08\v\f\x0E-\x1F\uFFFE\uFFFF\uD800-\uDFFF]/u

  test('escXml removes every XML-1.0-forbidden char and lone surrogate while escaping XML specials and preserving valid whitespace and emoji', () => {
    const piece = fc.constantFrom(
      'a',
      '&',
      '<',
      '>',
      '"',
      '\'',
      '\t',
      '\n',
      '\r',
      '\0',
      '\x07',
      '\x0B',
      '\x0C',
      '\x1F',
      '\uFFFE',
      '\uFFFF',
      '\uD800',
      '\uDFFF',
      '🚀',
      'é',
    )
    const strArb = fc.array(piece, { maxLength: 24 }).map(a => a.join(''))

    fc.assert(fc.property(strArb, (input) => {
      const out = escXml(input)
      expect(XML_FORBIDDEN.test(out)).toBe(false)
      // No unescaped special characters remain.
      expect(out.replace(/&(?:amp|lt|gt|quot|apos);/g, '')).not.toMatch(/[&<>"']/)
      // Valid whitespace and supplementary-plane characters survive.
      if (input.includes('\t'))
        expect(out).toContain('\t')
      if (input.includes('🚀'))
        expect(out).toContain('🚀')
    }), { numRuns: 150 })
  })

  test('renderRss percent-encodes each path segment of linkPrefix and slug while keeping slash boundaries and stripping forbidden XML chars', () => {
    const segPart = fc.constantFrom('post', 'café', 'a b', 'q?x', 'h#1', '100%')
    const slugArb = fc.array(segPart, { minLength: 1, maxLength: 3 }).map(parts => parts.join('/'))

    fc.assert(fc.property(slugArb, slugArb, (prefixPath, slug) => {
      const fakeCollection = {
        all: (): ContentEntry<{ title: string, description: string }>[] => [{
          slug,
          data: { title: `T\x00\x0B<${slug}>`, description: `D\uFFFF&${slug}` },
          body: '',
          html: '',
          headings: [],
          wordCount: 0,
          readingMinutes: 1,
          file: 'x.md',
          render: () => Promise.resolve({ html: '', headings: [], wordCount: 0, readingMinutes: 1 }),
        }],
        get: () => undefined,
      }
      const xml = renderRss({
        title: 'Feed\x01',
        description: 'Desc\x1F',
        site: 'https://example.test/',
        linkPrefix: `/${prefixPath}/`,
        collection: fakeCollection as never,
      })

      expect(XML_FORBIDDEN.test(xml)).toBe(false)
      const encodedPrefix = prefixPath.split('/').map(encodeURIComponent).join('/')
      const encodedSlug = slug.split('/').map(encodeURIComponent).join('/')
      const expectedUrl = `https://example.test/${encodedPrefix}/${encodedSlug}`
      expect(xml).toContain(`<link>${escXml(expectedUrl)}</link>`)
      expect(xml).toContain(`<guid>${escXml(expectedUrl)}</guid>`)
    }), { numRuns: 100 })
  })
})

describe('parseLiteralValue strips prototype keys and rejects non-literals (354f63e)', () => {
  const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])

  function hasForbiddenOwnKey(value: unknown): boolean {
    if (value === null || typeof value !== 'object')
      return false
    if (Array.isArray(value))
      return value.some(hasForbiddenOwnKey)
    for (const key of Object.keys(value)) {
      if (FORBIDDEN.has(key))
        return true
      if (hasForbiddenOwnKey((value as Record<string, unknown>)[key]))
        return true
    }
    return false
  }

  test('never retains __proto__, constructor, or prototype own keys at any depth, parses comment-wrapped undefined, and rejects identifier suffixes', () => {
    const safeVal = fc.oneof(fc.integer({ min: -50, max: 50 }), fc.boolean(), safeTextArb)
    const keyArb = fc.constantFrom('a', 'b', '__proto__', 'constructor', 'prototype')
    const suffixArb = fc.stringMatching(/^[A-Za-z0-9_$]{1,6}$/)

    fc.assert(fc.property(
      fc.array(fc.tuple(keyArb, safeVal), { minLength: 1, maxLength: 6 }),
      suffixArb,
      (pairs, suffix) => {
        const inner = pairs.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')
        const nested = `{ safe: { ${inner} }, list: [{ ${inner} }], "__proto__": { polluted: true } }`
        const parsed = parseLiteralValue(nested) as Record<string, unknown>

        expect(hasForbiddenOwnKey(parsed)).toBe(false)
        expect(({} as Record<string, unknown>).polluted).toBeUndefined()
        // Comment-wrapped `undefined` parses to `undefined`.
        expect(parseLiteralValue('/* c */ undefined // end')).toBeUndefined()
        // Identifier starting with `undefined` and trailing expressions after `undefined` must throw.
        expect(() => parseLiteralValue(`undefined${suffix}`)).toThrow()
        expect(() => parseLiteralValue('undefined + 1')).toThrow()
      },
    ), { numRuns: 100 })
  })
})

describe('renderMarkdown headings, images, fences, and component scanning invariants (52bbd3b, 354f63e, d12b69e, 6f25cc8, ec2d5eb, 6a9c586, d32714e)', () => {
  test('generates strictly unique Unicode heading IDs and decodes entities in heading text', () => {
    const headingPiece = fc.constantFrom(
      'Café',
      '日本語',
      'Привет',
      'alpha',
      'alpha-1',
      'foo &amp; bar',
      'a &#60; b',
      '!!!',
    )
    fc.assert(fc.property(fc.array(headingPiece, { minLength: 1, maxLength: 10 }), (titles) => {
      const md = titles.map(t => `## ${t}`).join('\n\n')
      const { headings, html } = renderMarkdown(md)
      expect(headings.length).toBe(titles.length)

      // Every heading ID is strictly unique across the document.
      const ids = headings.map(h => h.id)
      expect(new Set(ids).size).toBe(ids.length)
      for (const h of headings) {
        expect(h.id.length).toBeGreaterThan(0)
        expect(html).toContain(`id="${h.id}"`)
      }

      // Non-Latin scripts keep their Unicode letters instead of collapsing to 'section'.
      for (let i = 0; i < titles.length; i++) {
        if (titles[i] === '日本語')
          expect(headings[i]!.id.startsWith('日本語')).toBe(true)
        if (titles[i] === 'Привет')
          expect(headings[i]!.id.startsWith('привет')).toBe(true)
        if (titles[i] === 'foo &amp; bar')
          expect(headings[i]!.text).toBe('foo & bar')
      }
    }), { numRuns: 100 })
  })

  test('loads only the first document-order image eagerly, decodes src for resolveImage, and preserves image title', () => {
    const imgTitle = fc.stringMatching(/^[A-Za-z0-9 ]{1,12}$/)
    fc.assert(fc.property(fc.integer({ min: 1, max: 5 }), imgTitle, (count, title) => {
      const seenSrcs: string[] = []
      const Box = ({ children }: { children?: string | { __html: string } }) =>
        `<section>${typeof children === 'string' ? children : (children?.__html ?? '')}</section>`
      const lines: string[] = []
      for (let i = 0; i < count; i++) {
        const mdImg = `![alt${i}](pic${i}.png?a=1&b=${i} "${title}")`
        lines.push(i === 0 ? `<Box>\n\n${mdImg}\n\n</Box>` : mdImg)
      }

      const { html } = renderMarkdown(lines.join('\n\n'), {
        components: { Box },
        resolveImage: (src) => {
          seenSrcs.push(src)
          return { src: `/out/${src}`, width: 100, height: 80 }
        },
      })

      expect(seenSrcs.length).toBe(count)
      for (let i = 0; i < count; i++)
        expect(seenSrcs[i]).toBe(`pic${i}.png?a=1&b=${i}`)

      const loadings = [...html.matchAll(/loading="(eager|lazy)"/g)].map(m => m[1])
      expect(loadings.length).toBe(count)
      expect(loadings[0]).toBe('eager')
      for (let i = 1; i < count; i++)
        expect(loadings[i]).toBe('lazy')
      expect(html).toContain(`title="${title}"`)
    }), { numRuns: 60 })
  })

  test('code spans stop at blank lines, fences require >= closing length, TS generics stay text, comments in props and inStr memo stay accurate', () => {
    const tickLen = fc.integer({ min: 1, max: 4 })
    const fenceIndent = fc.integer({ min: 0, max: 3 })
    const fenceChar = fc.constantFrom('`', '~')
    const fenceLen = fc.integer({ min: 3, max: 6 })
    const labelArb = fc.stringMatching(/^[a-z0-9]{2,8}$/)

    fc.assert(fc.property(tickLen, fenceIndent, fenceChar, fenceLen, labelArb, (ticks, indent, fChar, fLen, label) => {
      const received: Record<string, unknown>[] = []
      const Badge = (props: Record<string, unknown>) => {
        received.push(props)
        return `<span data-b="${String(props.label ?? '')}">ok</span>`
      }
      const run = '`'.repeat(ticks)
      const pad = ' '.repeat(indent)

      // 1. Unclosed backtick run in para 1 ends at blank line so <Badge /> in para 2 still expands,
      //    even when para 3 has a matching backtick run; comments inside `{...}` prop values don't cut the tag short.
      const paraMd = `stray ${run} in para 1\n\n<Badge label={/* } > */ "${label}"} />\n\nclose ${run} in para 3`
      const paraRes = renderMarkdown(paraMd, { components: { Badge } })
      expect(paraRes.html).toContain(`data-b="${label}"`)

      // 2. Closed inline code span shields <Badge /> and unknown <Nope /> from expansion.
      const inlineMd = `see ${run}<Badge label="no" /> <Nope />${run} here`
      const inlineRes = renderMarkdown(inlineMd, { components: { Badge } })
      expect(inlineRes.html).not.toContain('data-b="no"')

      // 3. Fenced block (0..3 indent) ignores shorter/other-char closing fences and shields <Badge /> (both in components and highlight).
      const longFenceLen = Math.max(4, fLen)
      const openFence = fChar.repeat(longFenceLen)
      const shorterFence = fChar.repeat(longFenceLen - 1)
      const otherFence = (fChar === '`' ? '~' : '`').repeat(longFenceLen)
      const fencedMd = `${pad}${openFence}\n${pad}${shorterFence}\n${pad}${otherFence}\n${pad}<Badge label="fenced" />\n${pad}${openFence}`
      const highlightedCodes: string[] = []
      const fencedRes = renderMarkdown(fencedMd, {
        components: { Badge },
        highlight: (code) => {
          highlightedCodes.push(code)
          return `<pre><code>${code}</code></pre>`
        },
      })
      expect(fencedRes.html).not.toContain('data-b="fenced"')
      expect(highlightedCodes.length).toBe(1)
      expect(highlightedCodes[0]).toContain('<Badge label="fenced" />')

      // 4. TS generic Array<Unknown> is not treated as an unknown component tag.
      expect(() => renderMarkdown('Use Array<Unknown> here', { components: { Badge } })).not.toThrow()

      // 5. Unknown component tag and unclosed registered component throw.
      expect(() => renderMarkdown('<UnknownTag />', { components: { Badge } })).toThrow()
      expect(() => renderMarkdown('<Badge>unclosed', { components: { Badge } })).toThrow()

      // 6. Prototype prop names are silently dropped.
      received.length = 0
      renderMarkdown(`<Badge __proto__="x" constructor="y" prototype="z" label="${label}" />`, { components: { Badge } })
      expect(Object.hasOwn(received[0]!, '__proto__')).toBe(false)
      expect(Object.hasOwn(received[0]!, 'constructor')).toBe(false)
      expect(Object.hasOwn(received[0]!, 'prototype')).toBe(false)
      expect(received[0]!.label).toBe(label)

      // 7. `inStr` bitmask memo: an earlier failed tag crossing an offset inside quotes must not poison a valid tag later.
      const poisonedMd = `<Badge a="unclosed\n<Badge label="${label}" />\n`
      const poisonedRes = renderMarkdown(poisonedMd, { components: { Badge } })
      expect(poisonedRes.html).toContain(`data-b="${label}"`)
    }), { numRuns: 80 })
  })
})

describe('sanitizeMarkdownHtml closes open allowed tags inner-first and is idempotent (a300686, 6a9c586, 943c7ae)', () => {
  const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'wbr', 'col', 'source'])

  function checkBalanced(html: string): boolean {
    const stack: string[] = []
    for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b[^>]*>/gi)) {
      const closing = m[1] === '/'
      const name = m[2]!.toLowerCase()
      if (VOID_TAGS.has(name))
        continue
      if (!closing) {
        stack.push(name)
      }
      else {
        if (stack.length === 0 || stack[stack.length - 1] !== name)
          return false
        stack.pop()
      }
    }
    return stack.length === 0
  }

  test('always produces balanced LIFO-closed allowed tags, removes script/javascript payloads, and is idempotent', () => {
    const token = fc.constantFrom(
      '<b>',
      '<i>',
      '<em>',
      '<div>',
      '<p>',
      '</b>',
      '</i>',
      '</em>',
      '</div>',
      '</p>',
      'text',
      '<script>alert(1)</script>',
      '<scr<script>ipt>x</script>',
      '<a href="javascript:alert(1)">bad</a>',
      '<a href="https://example.test">ok</a>',
      '</script',
    )
    fc.assert(fc.property(fc.array(token, { minLength: 1, maxLength: 14 }), (tokens) => {
      const input = tokens.join('')
      const out = sanitizeMarkdownHtml(input)
      expect(checkBalanced(out)).toBe(true)
      expect(out.toLowerCase()).not.toContain('<script')
      expect(out.toLowerCase()).not.toContain('javascript:')
      // Idempotence: sanitizing already-sanitized output yields the exact same HTML.
      expect(sanitizeMarkdownHtml(out)).toBe(out)
    }), { numRuns: 150 })
  })
})

describe('file-collection confines get() and all() strictly inside the collection directory (e9e3f7a, 354f63e)', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'pru-content-prop-'))
  const colDir = join(rootDir, 'posts')
  mkdirSync(colDir, { recursive: true })
  writeFileSync(join(rootDir, 'secret.md'), '---\ntitle: Secret\n---\nhidden')
  writeFileSync(join(colDir, 'hello.md'), '---\ntitle: Hello\n---\nbody')
  writeFileSync(join(colDir, '..dotted.md'), '---\ntitle: Dotted\n---\nbody')
  mkdirSync(join(colDir, 'guide'), { recursive: true })
  writeFileSync(join(colDir, 'guide', 'index.md'), '---\ntitle: Guide\n---\nbody')

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  test('rejects escaping slugs, escaping locales, empty/slash-only slugs, and non-canonical index slugs while allowing ..foo inside dir', () => {
    const col = defineCollection({ dir: colDir })
    const badSlug = fc.constantFrom(
      '',
      '/',
      '///',
      '.',
      '..',
      '../secret',
      'a/../../secret',
      '/etc/passwd',
      'guide/index',
    )

    fc.assert(fc.property(badSlug, (slug) => {
      expect(col.get(slug)).toBeUndefined()
    }), { numRuns: 30 })

    const localizedCol = defineCollection({ dir: colDir, localized: true })
    const badLocale = fc.constantFrom('..', '../secret', '/etc', 'a/../..')
    fc.assert(fc.property(badLocale, (locale) => {
      expect(localizedCol.get('hello', locale)).toBeUndefined()
      expect(localizedCol.all(locale)).toEqual([])
    }), { numRuns: 20 })

    // Legitimate slugs (including `..dotted` whose basename starts with `..`) remain inside colDir.
    expect(isInside(colDir, join(colDir, '..dotted.md'))).toBe(true)
    expect(isInside(colDir, join(rootDir, 'secret.md'))).toBe(false)
    expect(col.get('hello')?.data.title).toBe('Hello')
    expect(col.get('..dotted')?.data.title).toBe('Dotted')
    expect(col.get('guide')?.data.title).toBe('Guide')
  })
})
