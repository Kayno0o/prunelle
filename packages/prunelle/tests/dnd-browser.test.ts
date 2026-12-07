import type { BrowserPage, BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testBrowser } from '../src/test/index'
import { linkWorkspacePackages } from './link-workspace'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-dnd-'))
let browser: BrowserTest

const LIST = `
  import { signal } from 'prunelle'
  import { createSortable, moveItem } from '@prunellejs/ui/dnd'
  export function List({ spacer = 0, labels }: { spacer?: number, labels?: { moved: string } }) {
    const items = signal(['Milk', 'Bread', 'Eggs'])
    const log = signal('')
    const sortable = createSortable({
      labels,
      onReorder: ({ id, from, to }) => {
        log.value += id + ':' + from + '>' + to + ';'
        items.value = moveItem(items.value, from, to)
      },
    })
    return (
      <div>
        <ul id="list" style="list-style:none;margin:0;padding:0">
          {items.value.map(name => (
            <li key={name} id={'row-' + name} style="height:40px;display:flex;gap:8px;align-items:center" ref={sortable.item(name)}>
              <span class="grip" id={'grip-' + name} tabindex="0" style="display:inline-block;width:24px;height:24px;background:#888" ref={sortable.handle(name)}></span>
              {name}
            </li>
          ))}
        </ul>
        <output id="order">{items.value.join(',')}</output>
        <output id="log">{log.value}</output>
        <div style={'height:' + spacer + 'px'}></div>
      </div>
    )
  }
`

const BOARD = `
  import { signal } from 'prunelle'
  import { applyMove, createBoard } from '@prunellejs/ui/dnd'
  export function Kanban({ columnHeight = 0, offset = 0 }: { columnHeight?: number, offset?: number }) {
    const cards = signal({ todo: ['a', 'b', 'c'], done: ['d'] } as Record<string, string[]>)
    const log = signal('')
    const board = createBoard({
      onMove: (move) => {
        log.value += move.item + ':' + move.from + '>' + move.to + '@' + move.index + ';'
        cards.value = applyMove(cards.value, move, card => card)
      },
    })
    const columnStyle = 'width:200px;padding:0;margin:0;list-style:none' + (columnHeight ? ';height:' + columnHeight + 'px;overflow:auto' : '')
    return (
      <div>
        <div style={'display:flex;gap:20px;margin-top:' + offset + 'px'}>
          {['todo', 'done'].map(column => (
            <section key={column}>
              <h2 id={'h-' + column}>{column === 'todo' ? 'To do' : 'Done'}</h2>
              <ul id={'col-' + column} aria-labelledby={'h-' + column} style={columnStyle} ref={board.container(column)}>
                {cards.value[column]!.map(card => (
                  <li key={card} id={'card-' + card} tabindex="0" style="height:40px;box-sizing:border-box;border:1px solid #888" ref={board.item(card, column)}>{card}</li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <output id="cols">{cards.value.todo!.join(',') + '|' + cards.value.done!.join(',')}</output>
        <output id="log">{log.value}</output>
        <output id="drop">{board.drop.value ? board.drop.value.container + ':' + board.drop.value.index : ''}</output>
        <output id="dragging">{board.dragging.value ?? ''}</output>
        <div style="height:3000px"></div>
      </div>
    )
  }
`

beforeAll(async () => {
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'src/components'), { recursive: true })
  linkWorkspacePackages(dir)
  writeFileSync(join(dir, 'src/components/List.tsx'), LIST)
  writeFileSync(join(dir, 'src/components/Kanban.tsx'), BOARD)
  const route = (component: string, props: string) => `
    import { ${component} } from '../components/${component}'
    export default function Page() { return <main><${component} ${props} /></main> }
  `
  writeFileSync(join(dir, 'src/routes/list.tsx'), route('List', ''))
  writeFileSync(join(dir, 'src/routes/tall-list.tsx'), route('List', 'spacer={3000}'))
  writeFileSync(join(dir, 'src/routes/french.tsx'), route('List', 'labels={{ moved: "Déplacé en {position} sur {count}" }}'))
  writeFileSync(join(dir, 'src/routes/board.tsx'), route('Kanban', ''))
  writeFileSync(join(dir, 'src/routes/scrolling-board.tsx'), route('Kanban', 'columnHeight={80}'))
  writeFileSync(join(dir, 'src/routes/low-scrolling-board.tsx'), route('Kanban', 'columnHeight={80} offset={560}'))
  browser = await testBrowser({ root: dir })
}, 120_000)

afterAll(async () => {
  await browser?.close()
  rmSync(dir, { recursive: true, force: true })
})

// Fires a pointer event at an element (or the document) the way the browser would, at viewport coordinates.
async function fire(page: BrowserPage, target: string, type: string, x: number, y: number, pointerType = 'mouse'): Promise<void> {
  const node = target === 'document' ? 'document' : `document.querySelector(${JSON.stringify(target)})`

  await page.evaluate(`${node}.dispatchEvent(new PointerEvent(${JSON.stringify(type)}, { clientX: ${x}, clientY: ${y}, button: 0, pointerType: ${JSON.stringify(pointerType)}, bubbles: true, cancelable: true })), 0`)
}

async function centerOf(page: BrowserPage, selector: string): Promise<{ x: number, y: number }> {
  return await page.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
}

async function domOrder(page: BrowserPage, selector: string): Promise<string> {
  return await page.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(el => el.textContent.trim()).join(',')`)
}

describe('Sortable, by pointer (#477)', () => {
  it('slides items aside during a mouse drag without touching the DOM order, and reports the new order on release', async () => {
    const page = await browser.open('/list')
    const grip = await centerOf(page, '#grip-Milk')
    const eggs = await centerOf(page, '#row-Eggs')

    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y)
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 5)
    expect(await page.evaluate(`document.querySelector('#row-Milk').style.position`)).toBe('')
    await fire(page, 'document', 'pointermove', grip.x, eggs.y + 5)
    expect(await page.evaluate(`document.querySelector('#row-Bread').style.transform`)).toBe('translateY(-40px)')
    expect(await page.evaluate(`document.querySelector('#row-Eggs').style.transform`)).toBe('translateY(-40px)')
    expect(await domOrder(page, '#list li')).toBe('Milk,Bread,Eggs')
    expect(await page.text('#log')).toBe('')

    await fire(page, 'document', 'pointerup', grip.x, eggs.y + 5)
    await page.waitFor(() => document.querySelector('#order')!.textContent === 'Bread,Eggs,Milk')

    expect(await page.text('#log')).toBe('Milk:0>2;')
    expect(await domOrder(page, '#list li')).toBe('Bread,Eggs,Milk')
    expect(await page.evaluate(`document.querySelector('#row-Bread').style.transform`)).toBe('')
    expect(page.errors).toEqual([])
  })

  it('swallows the click a drag\'s release sends, and the next one reaches the handle again', async () => {
    const page = await browser.open('/list')
    const grip = await centerOf(page, '#grip-Milk')

    await page.evaluate(`(() => { window.clicks = 0; document.querySelector('#grip-Milk').addEventListener('click', () => { window.clicks++ }) })()`)
    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y)
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 30)
    // Released and clicked in one task, as the browser does, before the swallowing listener has been taken off.
    await page.evaluate(`(() => { document.dispatchEvent(new PointerEvent('pointerup', { clientX: ${grip.x}, clientY: ${grip.y + 30}, button: 0, bubbles: true })); document.querySelector('#grip-Milk').click() })()`)

    expect(await page.evaluate(`window.clicks`)).toBe(0)

    await page.evaluate(`new Promise(resolve => setTimeout(resolve, 0))`)
    await page.evaluate(`document.querySelector('#grip-Milk').click(), 0`)

    expect(await page.evaluate(`window.clicks`)).toBe(1)
  })

  it('keeps a touch drag from panning the page, and a touch with no drag under way free to', async () => {
    const page = await browser.open('/list')
    const grip = await centerOf(page, '#grip-Milk')
    const touchmove = `(() => { const e = new Event('touchmove', { bubbles: true, cancelable: true }); document.dispatchEvent(e); return e.defaultPrevented })()`

    expect(await page.evaluate(touchmove)).toBe(false)

    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y)
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 30)

    expect(await page.evaluate(touchmove)).toBe(true)
    await fire(page, 'document', 'pointerup', grip.x, grip.y + 30)
  })

  it('animates the items sliding aside, and moves them at once for a visitor asking for less motion', async () => {
    const slide = async (reducedMotion: boolean) => {
      const page = await browser.open('/list', { reducedMotion })
      const grip = await centerOf(page, '#grip-Milk')

      await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y)
      await fire(page, 'document', 'pointermove', grip.x, grip.y + 60)

      const transition = await page.evaluate(`document.querySelector('#row-Bread').style.transition`) as string

      await fire(page, 'document', 'pointerup', grip.x, grip.y + 60)

      return transition
    }

    expect(await slide(false)).toContain('transform')
    expect(await slide(true)).toBe('')
  })

  it('drops nothing on Escape or a cancelled pointer', async () => {
    const page = await browser.open('/list')
    const grip = await centerOf(page, '#grip-Milk')

    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y)
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 90)
    await page.press('Escape')
    await fire(page, 'document', 'pointerup', grip.x, grip.y + 90)
    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y)
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 90)
    await fire(page, 'document', 'pointercancel', grip.x, grip.y + 90)

    expect(await page.text('#log')).toBe('')
    expect(await page.evaluate(`document.querySelector('#row-Milk').style.position`)).toBe('')
  })

  it('starts a touch drag after a hold, and leaves a touch that moves first to scroll', async () => {
    const page = await browser.open('/list')
    const grip = await centerOf(page, '#grip-Milk')

    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y, 'touch')
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 60, 'touch')
    await fire(page, 'document', 'pointerup', grip.x, grip.y + 60, 'touch')
    expect(await page.text('#log')).toBe('')

    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y, 'touch')
    await page.waitFor(() => document.querySelector<HTMLElement>('#row-Milk')!.style.position === 'relative')
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 45, 'touch')
    await fire(page, 'document', 'pointerup', grip.x, grip.y + 45, 'touch')
    await page.waitFor(() => document.querySelector('#order')!.textContent === 'Bread,Milk,Eggs')

    expect(await page.text('#log')).toBe('Milk:0>1;')
  })

  it('ends the drag when the dragged item leaves the page, dropping nothing', async () => {
    const page = await browser.open('/list')
    const grip = await centerOf(page, '#grip-Milk')

    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y)
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 60)
    await page.evaluate(`document.querySelector('#row-Milk').remove(), 0`)
    await page.waitFor(() => document.querySelector<HTMLElement>('#row-Bread')!.style.transform === '')
    await fire(page, 'document', 'pointerup', grip.x, grip.y + 60)

    expect(await page.text('#log')).toBe('')
    expect(page.errors).toEqual([])
  })
})

describe('Sortable, by keyboard (#477)', () => {
  it('moves the focused handle\'s item one place per arrow key, names the handle, and keeps focus on it', async () => {
    const page = await browser.open('/list')

    expect(await page.evaluate(`(() => { const g = document.querySelector('#grip-Bread'); return [g.getAttribute('aria-label'), g.getAttribute('role'), g.getAttribute('aria-keyshortcuts'), getComputedStyle(g).touchAction].join('|') })()`)).toBe('Reorder Bread|button|ArrowUp ArrowDown|none')

    await page.evaluate(`document.querySelector('#grip-Bread').focus(), 0`)
    await page.press('ArrowDown')
    await page.waitFor(() => document.querySelector('#order')!.textContent === 'Milk,Eggs,Bread')

    expect(await page.evaluate(`document.activeElement.id`)).toBe('grip-Bread')

    await page.press('ArrowUp')
    await page.waitFor(() => document.querySelector('#order')!.textContent === 'Milk,Bread,Eggs')

    expect(await page.text('#log')).toBe('Bread:1>2;Bread:2>1;')
  })

  it('says where the item landed through a polite live region, in the labels the app gave', async () => {
    const page = await browser.open('/list')

    await page.evaluate(`document.querySelector('#grip-Milk').focus(), 0`)
    await page.press('ArrowDown')
    await page.waitFor(() => document.querySelector('[data-pru-announce]')?.textContent === 'Moved to 2 of 3')

    expect(await page.evaluate(`document.querySelector('[data-pru-announce]').getAttribute('aria-live')`)).toBe('polite')

    const french = await browser.open('/french')

    await french.evaluate(`document.querySelector('#grip-Milk').focus(), 0`)
    await french.press('ArrowDown')
    await french.waitFor(() => document.querySelector('[data-pru-announce]')?.textContent === 'Déplacé en 2 sur 3')
  })

  it('gives the focus back to the handle when the list dropped it while moving the item', async () => {
    const page = await browser.open('/list')

    await page.evaluate(`(() => { new MutationObserver(() => document.activeElement.blur()).observe(document.querySelector('#order'), { childList: true, characterData: true, subtree: true }); document.querySelector('#grip-Milk').focus() })()`)
    await page.press('ArrowDown')
    await page.waitFor(() => document.querySelector('#order')!.textContent === 'Bread,Milk,Eggs')
    await page.waitFor(() => document.activeElement?.id === 'grip-Milk')
  })

  it('keeps the arrow keys from scrolling the page at the ends of the list, and leaves a chord to the browser', async () => {
    const page = await browser.open('/list')
    const press = (id: string, key: string, init = '') => page.evaluate(`(() => { const e = new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true${init} }); document.querySelector('#grip-${id}').dispatchEvent(e); return e.defaultPrevented })()`)

    expect(await press('Milk', 'ArrowUp')).toBe(true)
    expect(await press('Eggs', 'ArrowDown')).toBe(true)
    expect(await press('Bread', 'ArrowDown', ', shiftKey: true')).toBe(false)
    expect(await press('Bread', 'ArrowDown', ', ctrlKey: true')).toBe(false)
    expect(await press('Bread', 'Enter')).toBe(false)
    expect(await page.text('#log')).toBe('')
  })

  it('takes no drag from a secondary button', async () => {
    const page = await browser.open('/list')
    const grip = await centerOf(page, '#grip-Milk')

    await page.evaluate(`document.querySelector('#grip-Milk').dispatchEvent(new PointerEvent('pointerdown', { clientX: ${grip.x}, clientY: ${grip.y}, button: 2, pointerType: 'mouse', bubbles: true }))`)
    await fire(page, 'document', 'pointermove', grip.x, grip.y + 60)

    expect(await page.evaluate(`document.querySelector('#row-Milk').style.position`)).toBe('')
  })

  it('holds at the ends of the list and says nothing', async () => {
    const page = await browser.open('/list')

    await page.evaluate(`document.querySelector('#grip-Milk').focus(), 0`)
    await page.press('ArrowUp')

    expect(await page.text('#log')).toBe('')
    expect(await page.evaluate(`document.querySelector('[data-pru-announce]') === null`)).toBe(true)
  })
})

describe('Board (#477)', () => {
  it('shows the slot under a dragged card, moves it there on release and reports the move', async () => {
    const page = await browser.open('/board')
    const a = await centerOf(page, '#card-a')
    const done = await centerOf(page, '#card-d')

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', done.x, done.y + 30)

    expect(await page.text('#dragging')).toBe('a')
    expect(await page.text('#drop')).toBe('done:1')
    expect(await page.evaluate(`document.querySelectorAll('body > [aria-hidden="true"]').length`)).toBe(1)
    expect(await page.text('#cols')).toBe('a,b,c|d')

    await fire(page, 'document', 'pointerup', done.x, done.y + 30)
    await page.waitFor(() => document.querySelector('#cols')!.textContent === 'b,c|d,a')

    expect(await page.text('#log')).toBe('a:todo>done@1;')
    expect(await page.text('#drop')).toBe('')
    expect(await page.evaluate(`document.querySelectorAll('body > [aria-hidden="true"]').length`)).toBe(0)
  })

  it('keeps the arrow keys from scrolling the page even where the card cannot move, and leaves a chord to the browser', async () => {
    const page = await browser.open('/board')
    const press = (id: string, key: string, init = '') => page.evaluate(`(() => { const e = new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true${init} }); document.querySelector('#card-${id}').dispatchEvent(e); return e.defaultPrevented })()`)

    expect(await press('c', 'ArrowRight')).toBe(true)
    expect(await press('a', 'ArrowRight', ', shiftKey: true')).toBe(false)
    expect(await press('a', 'ArrowRight', ', metaKey: true')).toBe(false)
    expect(await press('a', 'Enter')).toBe(false)
    expect(await page.text('#log')).toBe('')
  })

  it('moves nothing when a card is dropped where it was', async () => {
    const page = await browser.open('/board')
    const a = await centerOf(page, '#card-a')

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', a.x, a.y + 12)

    expect(await page.text('#drop')).toBe('todo:0')

    await fire(page, 'document', 'pointerup', a.x, a.y + 12)

    expect(await page.text('#log')).toBe('')
  })

  it('dims the dragged card while it is dragged', async () => {
    const page = await browser.open('/board')
    const a = await centerOf(page, '#card-a')

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', a.x, a.y + 12)

    expect(await page.evaluate(`document.querySelector('#card-a').style.opacity`)).toBe('0.3')

    await fire(page, 'document', 'pointerup', a.x, a.y + 12)

    expect(await page.evaluate(`document.querySelector('#card-a').style.opacity`)).toBe('')
  })

  it('ends the drag when the dragged card leaves the page, dropping nothing', async () => {
    const page = await browser.open('/board')
    const a = await centerOf(page, '#card-a')

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', a.x, a.y + 30)
    await page.evaluate(`document.querySelector('#card-a').remove(), 0`)
    await page.waitFor(() => document.querySelector('#dragging')!.textContent === '' && document.querySelectorAll('body > [aria-hidden="true"]').length === 0)
    await fire(page, 'document', 'pointerup', a.x, a.y + 30)

    expect(await page.text('#log')).toBe('')
  })

  it('measures again after the page scrolled', async () => {
    const page = await browser.open('/board')
    const a = await centerOf(page, '#card-a')
    const d = await page.evaluate(`(() => { const r = document.querySelector('#card-d').getBoundingClientRect(); return { x: r.left + 5, y: r.top + 20 } })()`) as { x: number, y: number }

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', d.x, d.y)

    expect(await page.text('#drop')).toBe('done:0')

    await page.evaluate(`window.scrollBy(0, 100), 0`)
    // The scroll event goes out with the next frame.
    await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
    await fire(page, 'document', 'pointermove', d.x, d.y + 1)

    expect(await page.text('#drop')).toBe('done:1')
  })

  it('moves nothing on Escape', async () => {
    const page = await browser.open('/board')
    const a = await centerOf(page, '#card-a')
    const done = await centerOf(page, '#card-d')

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', done.x, done.y)
    await page.press('Escape')

    expect(await page.text('#log')).toBe('')
    expect(await page.text('#dragging')).toBe('')
  })

  it('measures again when the page changes the layout mid-drag', async () => {
    const page = await browser.open('/board')
    const a = await centerOf(page, '#card-a')
    const done = await centerOf(page, '#card-d')

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', done.x, done.y + 10)

    expect(await page.text('#drop')).toBe('done:1')

    await page.evaluate(`(() => { const spacer = document.createElement('li'); spacer.style.height = '100px'; document.querySelector('#col-done').prepend(spacer) })()`)
    await page.waitFor(() => document.querySelector('#card-d')!.getBoundingClientRect().top > 100)
    await fire(page, 'document', 'pointermove', done.x, done.y + 11)

    expect(await page.text('#drop')).toBe('done:0')
  })

  it('moves a focused card by arrow keys, naming the column it lands in', async () => {
    const page = await browser.open('/board')

    expect(await page.evaluate(`document.querySelector('#card-a').getAttribute('aria-keyshortcuts')`)).toBe('ArrowLeft ArrowRight ArrowUp ArrowDown')

    await page.evaluate(`document.querySelector('#card-a').focus(), 0`)
    await page.press('ArrowRight')
    await page.waitFor(() => document.querySelector('#cols')!.textContent === 'b,a,c|d')
    await page.waitFor(() => document.querySelector('[data-pru-announce]')?.textContent === 'Moved to 2 of 3')
    await page.press('ArrowDown')
    await page.waitFor(() => document.querySelector('#cols')!.textContent === 'b,c|d,a')

    expect(await page.evaluate(`document.activeElement.id`)).toBe('card-a')
    await page.waitFor(() => document.querySelector('[data-pru-announce]')?.textContent === 'Moved to Done, 2 of 2')
    expect(await page.text('#log')).toBe('a:todo>todo@1;a:todo>done@1;')
  })
})

describe('Dragging scrolls near the edges (#477)', () => {
  it('scrolls the page while a list item is held near the bottom of the viewport', async () => {
    const page = await browser.open('/tall-list')
    const grip = await centerOf(page, '#grip-Milk')

    await fire(page, '#grip-Milk', 'pointerdown', grip.x, grip.y)
    await fire(page, 'document', 'pointermove', grip.x, 715)
    await page.waitFor(() => window.scrollY > 100)
    await fire(page, 'document', 'pointerup', grip.x, 715)

    expect(await page.text('#log')).toBe('Milk:0>2;')
  })

  it('lays the list out again when the page scrolls under a still pointer', async () => {
    const page = await browser.open('/tall-list')
    const grip = await centerOf(page, '#grip-Eggs')

    await fire(page, '#grip-Eggs', 'pointerdown', grip.x, grip.y)
    await fire(page, 'document', 'pointermove', grip.x, 60)

    expect(await page.evaluate(`document.querySelector('#row-Bread').style.transform`)).toBe('translateY(40px)')

    await page.evaluate(`window.scrollBy(0, 60), 0`)
    await page.waitFor(() => document.querySelector<HTMLElement>('#row-Bread')!.style.transform === '')
    await fire(page, 'document', 'pointerup', grip.x, 60)

    expect(await page.text('#log')).toBe('')
  })

  it('scrolls the page while a card is held near the bottom of the viewport', async () => {
    const page = await browser.open('/board')
    const a = await centerOf(page, '#card-a')

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', a.x, 715)
    await page.waitFor(() => window.scrollY > 100)
    await fire(page, 'document', 'pointerup', a.x, 715)
  })

  it('scrolls the column under a held card, and not the page behind it', async () => {
    const page = await browser.open('/scrolling-board')
    const a = await centerOf(page, '#card-a')
    const bottom = await page.evaluate(`document.querySelector('#col-todo').getBoundingClientRect().bottom`) as number

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', a.x, bottom - 4)
    await page.waitFor(() => document.querySelector('#col-todo')!.scrollTop > 0)
    expect(await page.evaluate(`window.scrollY`)).toBe(0)
    await fire(page, 'document', 'pointerup', a.x, bottom - 4)
  })

  it('scrolls the column the pointer is over, not the one the card came from', async () => {
    const page = await browser.open('/scrolling-board')
    const a = await centerOf(page, '#card-a')
    const done = await centerOf(page, '#card-d')
    const bottom = await page.evaluate(`document.querySelector('#col-done').getBoundingClientRect().bottom`) as number

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', done.x, bottom - 4)
    await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))))`)

    expect(await page.evaluate(`document.querySelector('#col-todo').scrollTop`)).toBe(0)
    await fire(page, 'document', 'pointerup', done.x, bottom - 4)
  })

  it('hands the scroll to the page once the column under the card has reached its end', async () => {
    const page = await browser.open('/low-scrolling-board')
    const a = await centerOf(page, '#card-a')
    const bottom = await page.evaluate(`document.querySelector('#col-todo').getBoundingClientRect().bottom`) as number

    await fire(page, '#card-a', 'pointerdown', a.x, a.y)
    await fire(page, 'document', 'pointermove', a.x, bottom - 4)
    await page.waitFor(() => window.scrollY > 0)

    expect(await page.evaluate(`(() => { const c = document.querySelector('#col-todo'); return c.scrollTop === c.scrollHeight - c.clientHeight })()`)).toBe(true)
    await fire(page, 'document', 'pointerup', a.x, bottom - 4)
  })
})
