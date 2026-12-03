import { describe, expect, it } from 'bun:test'
import { renderMarkdown } from '../../plugin-content/src/index'
import { sanitizeMarkdownHtml } from '../src/server/sanitize-html'

describe('#59: @prunellejs/content Markdown XSS & component prop fixes', () => {
  it('blocks XSS via backtick fence with backtick in info string when components are configured', () => {
    const payload = [
      '```foo`bar',
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(2)>',
      '```',
    ].join('\n')

    const rendered = renderMarkdown(payload, {
      components: {
        Badge: ({ label }: { label: string }) => `<span>${label}</span>`,
      },
    })

    expect(rendered.html).not.toContain('<script')
    expect(rendered.html).not.toContain('alert(1)')
    expect(rendered.html).not.toContain('onerror')
  })

  it('blocks XSS via mixed backtick/tilde fence delimiters and preserves valid fences after invalid ones', () => {
    const payload = [
      '`~`js',
      '<script>alert(1)</script>',
      '`~`',
      '',
      '```invalid`info',
      '<svg onload=alert(2)>',
      '',
      '```ts',
      'const el = "<Badge label=\\"inside\\" />"',
      '```',
      '',
      '~~~bash',
      'echo "<Badge label=\\"tilde\\" />"',
      '~~~',
    ].join('\n')

    let badgeCalls = 0
    const rendered = renderMarkdown(payload, {
      components: {
        Badge: ({ label }: { label: string }) => {
          badgeCalls++
          return `<span data-badge="${label}">${label}</span>`
        },
      },
    })

    expect(badgeCalls).toBe(0)
    expect(rendered.html).not.toContain('<script')
    expect(rendered.html).not.toContain('onload')
    expect(rendered.html).toContain('<pre><code class="language-ts">')
    expect(rendered.html).toContain('<pre><code class="language-bash">')
  })

  it('unescapes escaped quotes and backslashes in component string props and ignores inherited component keys', () => {
    const seen: Array<Record<string, unknown>> = []
    const proto = {
      InheritedTag: () => '<div data-inherited="boom"></div>',
    }
    const components = Object.assign(Object.create(proto) as Record<string, (p: Record<string, unknown>) => string>, {
      Note: (props: Record<string, unknown>) => {
        seen.push(props)
        return `<aside data-ok="1">${String(props.title ?? '')}</aside>`
      },
    })

    renderMarkdown('<Note title="Say \\"hello\\"" single=\'It\\\'s \\\\ok\' regex="\\d+" />', { components })

    expect(seen).toHaveLength(1)
    expect(seen[0]?.title).toBe('Say "hello"')
    expect(seen[0]?.single).toBe('It\'s \\ok')
    expect(seen[0]?.regex).toBe('\\d+')
    // An inherited key is no component: the tag is refused as unknown, never rendered (#223).
    expect(() => renderMarkdown('<InheritedTag />', { components })).toThrow('@prunellejs/content: unknown component <InheritedTag> in "the markdown source": registered components are Note;')
  })
})

describe('#59: Markdown HTML sanitizer XSS & numeric entity RangeError fixes', () => {
  it.each([
    ['<img/src="x"/onerror="alert(1)">', '<img src="x">'],
    // A browser reads an unquoted value up to the next space or `>`, so the handler stays inside src.
    ['<img/src=x/onerror=alert(1)>', '<img src="x/onerror=alert(1)">'],
    ['<!-- comment --!><img/src=x/onerror=alert(1)>', '<img src="x/onerror=alert(1)">'],
    ['<details/open/ontoggle=alert(1)>hi</details>', '<details open>hi</details>'],
    ['<a/href=javascript:alert(1)>click</a>', '<a>click</a>'],
    ['<a/href="javascript&colon;alert(1)">click</a>', '<a>click</a>'],
    ['<script/src=x>alert(1)</script/foo>', ''],
    ['<svg/onload=alert(1)>', ''],
    ['<scr<foo>ipt>alert(1)</scr<foo>ipt>', 'ipt>alert(1)ipt>'],
    ['<scr<foo>ipt>alert(1)</script>', 'ipt>alert(1)'],
    ['<div><im<fo<fo<foo>o>o>g src=x onerror=alert(1)></div>', '<div>o>o>g src=x onerror=alert(1)></div>'],
    ['<br/>', '<br />'],
    ['<a href="https://example.com/?a=1&amp;b=2">link</a>', '<a href="https://example.com/?a=1&amp;b=2">link</a>'],
    ['<details/open>summary</details>', '<details open>summary</details>'],
  ])('the sanitizer turns %p into %p', (input, expected) => {
    expect(sanitizeMarkdownHtml(input)).toBe(expected)
  })

  it('guards String.fromCodePoint against out-of-range numeric entities without throwing', () => {
    const nastyHtml = [
      '<a href="&#99999999;javascript:alert(1)">dec</a>',
      '<a href="&#x110000;javascript:alert(2)">hex</a>',
      '<a href="&#999999999999999999999999;">huge</a>',
      '<div><img/src="x"/onerror="alert(3)"></div>',
    ].join('\n\n')

    expect(() => sanitizeMarkdownHtml(nastyHtml)).not.toThrow()
    const direct = sanitizeMarkdownHtml(nastyHtml)
    expect(direct).not.toContain('javascript:')
    expect(direct).not.toContain('onerror')
    expect(direct).toContain('<div><img src="x"></div>')
  })
})
