import { describe, expect, it } from 'bun:test'
import { visibleMarkup, visibleRows } from './markup'

describe('visibleMarkup', () => {
  it('shows a prunelle page as a browser does: island wrapper and comment markers gone', () => {
    const html = '<html><head><title>x</title></head><body><main><pru-island c="/_pru/counter.js" p="{&quot;start&quot;:0}"><button class="counter">Clicked <!---->0</button></pru-island></main></body></html>'

    expect(visibleMarkup(html, 'prunelle')).toBe('<main><button class="counter">Clicked 0</button></main>')
  })

  it('strips what Next and Nuxt add around the page, and only for them', () => {
    const next = '<html><body><p>a</p><div hidden=""></div><script>self.__next_f.push([1])</script></body></html>'
    const nuxt = '<html><body><div id="__nuxt"><p>a</p></div><div id="teleports"></div><script>window.__NUXT__={}</script></body></html>'

    expect(visibleMarkup(next, 'next')).toBe('<p>a</p>')
    expect(visibleMarkup(nuxt, 'nuxt')).toBe('<p>a</p>')
    expect(visibleMarkup(next, 'prunelle')).toContain('<script>')
  })
})

describe('visibleMarkup of SolidStart and SvelteKit', () => {
  it('strips the mount point and the scripts each one adds', () => {
    const solidstart = '<html><body><div id="app"><p>a</p></div><script>self.$R=[]</script></body></html>'
    const sveltekit = '<html><body><div style="display: contents"><p>a</p>\n\t\t<script>\n\t\t\t{ __sveltekit_x = {} }\n\t\t</script>\n\t</div></body></html>'

    expect(visibleMarkup(solidstart, 'solidstart')).toBe('<p>a</p>')
    expect(visibleMarkup(sveltekit, 'sveltekit')).toBe('<p>a</p>')
  })
})

describe('visibleRows', () => {
  it('removes comments and hydration keys', () => {
    expect(visibleRows('<tr data-hk="0-1"><td><!--$-->1<!--/--></td></tr>')).toBe('<tr><td>1</td></tr>')
  })
})
