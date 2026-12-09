// #443: extractHtmlDocument reads the page as a browser would where a regex over the markup used to misread it.

import { extractHtmlDocument } from '@prunellejs/search'
import { describe, expect, it } from 'bun:test'

function page(head: string, main: string): string {
  return `<!DOCTYPE html><html lang="en"><head><title>Page</title>${head}</head><body><main>${main}</main></body></html>`
}

describe('search extraction of markup the regexes misread (#443)', () => {
  it('keeps a > inside a quoted attribute out of the text', () => {
    const doc = extractHtmlDocument(page('', '<p>Hello <a title="a > b" href="/x">link</a> world</p><img alt=\'x > y\' src="/i.png"><p>after</p>'), '/p')
    expect(doc?.body).toBe('Hello link world after')
  })

  it('reads a meta description and a robots tag that hold a >', () => {
    expect(extractHtmlDocument(page('<meta name="description" content="Fast > slow">', '<p>x</p>'), '/p')?.description).toBe('Fast > slow')
    expect(extractHtmlDocument(page('<meta content="a > b, noindex" name="robots">', '<p>x</p>'), '/p')).toBeUndefined()
  })

  it('finds the headings and the main region of tags that hold a >', () => {
    const html = '<html lang="en"><head><title>Page</title></head><body><nav>menu</nav><main data-x="a>b"><h2 title="1 > 0">Section</h2><p>text</p></main><p>outside</p></body></html>'
    const doc = extractHtmlDocument(html, '/p')
    expect(doc?.headings).toEqual(['Section'])
    expect(doc?.body).toBe('Section text')
  })

  it('ignores a commented-out title and robots tag, and the title of an inline svg', () => {
    const commented = '<html lang="en"><head><!-- <title>Old</title><meta name="robots" content="noindex"> --><title>Real</title></head><body><main><svg><title>Icon</title></svg><p>x</p></main></body></html>'
    expect(extractHtmlDocument(commented, '/p')?.title).toBe('Real')
    const headless = '<html lang="en"><body><svg><title>Icon</title></svg><main><h1>Real</h1></main></body></html>'
    expect(extractHtmlDocument(headless, '/p')?.title).toBe('Real')
  })

  it('keeps the lang of an html tag with a > in an earlier attribute', () => {
    const html = '<!DOCTYPE html><html data-x="a>b" lang="fr"><head><title>Page</title></head><body><main><p>x</p></main></body></html>'
    expect(extractHtmlDocument(html, '/p', { fallbackLocale: 'de' })?.locale).toBe('fr')
  })
})
