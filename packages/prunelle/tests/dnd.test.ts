import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createSortable } from '../../ui/src/dnd/sortable'
import { fill } from '../../ui/src/dnd/announce'
import { announce } from '../../ui/src/dnd/announce'
import { bindOnce, on } from '../../ui/src/dnd/pointer'
import { applyMove, boardKeyTarget, edgeScroll, insertionBar, keyTarget, moveItem, nearestBox, offsetOf, readingIndex, targetIndex } from '../../ui/src/dnd/geometry'

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom })

describe('edgeScroll (#477)', () => {
  it('scrolls towards the edge the pointer is within 64px of, faster the nearer it is, and not at all in the middle', () => {
    expect(edgeScroll(500, 0, 1000)).toBe(0)
    expect(edgeScroll(936, 0, 1000)).toBe(0)
    expect(edgeScroll(968, 0, 1000)).toBe(11)
    expect(edgeScroll(1000, 0, 1000)).toBe(22)
    expect(edgeScroll(32, 0, 1000)).toBe(-11)
    expect(edgeScroll(0, 0, 1000)).toBe(-22)
  })

  it('keeps scrolling at full speed with the pointer past the edge', () => {
    expect(edgeScroll(1400, 0, 1000)).toBe(22)
    expect(edgeScroll(-300, 0, 1000)).toBe(-22)
  })
})

describe('sortable order arithmetic (#477)', () => {
  const items = [{ mid: 20 }, { mid: 60 }, { mid: 100 }]

  it('lands on the number of other items whose middle is above the pointer', () => {
    expect(targetIndex(items, 0, 5)).toBe(0)
    expect(targetIndex(items, 0, 65)).toBe(1)
    expect(targetIndex(items, 0, 105)).toBe(2)
    expect(targetIndex(items, 2, 5)).toBe(0)
    expect(targetIndex(items, 2, 61)).toBe(2)
  })

  it('slides the items a drag passes by one shift, and only those', () => {
    expect([0, 1, 2, 3].map(index => offsetOf(index, 0, 2, 40))).toEqual([0, -40, -40, 0])
    expect([0, 1, 2, 3].map(index => offsetOf(index, 3, 1, 40))).toEqual([0, 40, 40, 0])
    expect([0, 1, 2].map(index => offsetOf(index, 1, 1, 40))).toEqual([0, 0, 0])
  })

  it('moves one place per arrow key, holds at either end, and leaves other keys alone', () => {
    expect(keyTarget('ArrowDown', 1, 3)).toBe(2)
    expect(keyTarget('ArrowUp', 1, 3)).toBe(0)
    expect(keyTarget('ArrowUp', 0, 3)).toBe(0)
    expect(keyTarget('ArrowDown', 2, 3)).toBe(2)
    expect(keyTarget('Enter', 1, 3)).toBeNull()
  })

  it('moves an item to a new array and leaves the input and an out of range index alone', () => {
    const list = ['a', 'b', 'c']

    expect(moveItem(list, 0, 2)).toEqual(['b', 'c', 'a'])
    expect(moveItem(list, 2, 0)).toEqual(['c', 'a', 'b'])
    expect(moveItem(list, 5, 0)).toEqual(['a', 'b', 'c'])
    expect(moveItem(list, -1, 0)).toEqual(['a', 'b', 'c'])
    expect(list).toEqual(['a', 'b', 'c'])
  })
})

describe('board geometry (#477)', () => {
  it('picks the container the pointer is in, else the nearest one, and the nearest by center among overlapping ones', () => {
    const columns = [box(0, 0, 100, 400), box(110, 0, 210, 400), box(0, 500, 210, 600)]

    expect(nearestBox({ x: 150, y: 50 }, columns)).toBe(1)
    expect(nearestBox({ x: 20, y: 50 }, columns)).toBe(0)
    expect(nearestBox({ x: 150, y: 520 }, columns)).toBe(2)
    expect(nearestBox({ x: 150, y: 430 }, columns)).toBe(1)
    expect(nearestBox({ x: 50, y: 20 }, [box(0, 0, 200, 100), box(0, 0, 100, 100)])).toBe(1)
    expect(nearestBox({ x: 5, y: 5 }, [])).toBe(-1)
  })

  it('picks a short column the pointer is beside and below rather than a taller neighbour', () => {
    const columns = [box(0, 0, 100, 400), box(110, 0, 210, 40)]

    expect(nearestBox({ x: 160, y: 120 }, columns)).toBe(1)
  })

  it('counts the cards before the pointer in reading order: rows above, then those on its row it has passed', () => {
    const cards = [box(0, 0, 40, 40), box(50, 0, 90, 40), box(0, 50, 40, 90)]

    expect(readingIndex(cards, { x: 10, y: 20 })).toBe(0)
    expect(readingIndex(cards, { x: 45, y: 20 })).toBe(1)
    expect(readingIndex(cards, { x: 95, y: 20 })).toBe(2)
    expect(readingIndex(cards, { x: 10, y: 95 })).toBe(3)
  })

  it('draws the bar before the card taking the slot, after the last card, or in an empty container', () => {
    const container = box(0, 0, 200, 100)
    const cards = [box(10, 10, 50, 50), box(60, 10, 100, 50)]

    expect(insertionBar(container, cards, 1)).toEqual({ left: 57, top: 10, height: 40 })
    expect(insertionBar(container, cards, 2)).toEqual({ left: 103, top: 10, height: 40 })
    expect(insertionBar(container, [], 0)).toEqual({ left: 3, top: 3, height: 94 })
  })

  it('sends Left and Right within the container and Up and Down to the same slot of the next one, after its last card at most', () => {
    const sizes = [2, 3, 0]

    expect(boardKeyTarget('ArrowLeft', 0, 1, sizes)).toEqual({ container: 0, index: 0 })
    expect(boardKeyTarget('ArrowLeft', 0, 0, sizes)).toEqual({ container: 0, index: 0 })
    expect(boardKeyTarget('ArrowRight', 0, 0, sizes)).toEqual({ container: 0, index: 1 })
    expect(boardKeyTarget('ArrowRight', 0, 1, sizes)).toEqual({ container: 0, index: 1 })
    expect(boardKeyTarget('ArrowDown', 0, 1, sizes)).toEqual({ container: 1, index: 1 })
    expect(boardKeyTarget('ArrowDown', 1, 2, sizes)).toEqual({ container: 2, index: 0 })
    expect(boardKeyTarget('ArrowUp', 2, 0, sizes)).toEqual({ container: 1, index: 0 })
    expect(boardKeyTarget('ArrowUp', 0, 1, sizes)).toEqual({ container: 0, index: 1 })
    expect(boardKeyTarget('Tab', 0, 1, sizes)).toBeNull()
  })

  it('applies a move to the two containers it touches, within one container the moved card left out first', () => {
    const columns = { todo: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], done: [{ id: 'd' }] }
    const idOf = (card: { id: string }) => card.id

    expect(applyMove(columns, { item: 'a', from: 'todo', to: 'done', index: 1 }, idOf)).toEqual({ todo: [{ id: 'b' }, { id: 'c' }], done: [{ id: 'd' }, { id: 'a' }] })
    expect(applyMove(columns, { item: 'a', from: 'todo', to: 'todo', index: 2 }, idOf)).toEqual({ todo: [{ id: 'b' }, { id: 'c' }, { id: 'a' }], done: [{ id: 'd' }] })
    expect(columns.todo).toHaveLength(3)
  })
})

describe('bindOnce (#477)', () => {
  it('replaces the listeners of an element registered again instead of stacking a second set', () => {
    const el = new EventTarget() as HTMLElement
    let calls = 0
    const bind = () => [on(el, 'keydown', () => { calls++ })]

    bindOnce(el, bind)
    bindOnce(el, bind)
    el.dispatchEvent(new Event('keydown'))

    expect(calls).toBe(1)
  })
})

describe('handle names (#477)', () => {
  it('names a bare handle after its item whichever of the two registers first', async () => {
    GlobalRegistrator.register()

    try {
      const sortable = createSortable({ onReorder: () => undefined })

      document.body.innerHTML = '<li id="a"><span id="grip-a" tabindex="0"></span>Milk</li><li id="b"><span id="grip-b" tabindex="0"></span>Bread</li>'

      const at = (id: string) => document.getElementById(id)!

      sortable.item('a')(at('a'))
      sortable.handle('a')(at('grip-a'))
      sortable.handle('b')(at('grip-b'))

      expect(at('grip-b').getAttribute('aria-label')).toBe('Reorder')

      sortable.item('b')(at('b'))

      expect([at('grip-a').getAttribute('aria-label'), at('grip-b').getAttribute('aria-label')]).toEqual(['Reorder Milk', 'Reorder Bread'])
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})

describe('handle names the page wrote (#477)', () => {
  it('leaves a handle with its own text, image or label alone, and follows the item text for one it named', async () => {
    GlobalRegistrator.register()

    try {
      const sortable = createSortable({ onReorder: () => undefined })

      document.body.innerHTML = '<li id="a"><button id="text">Drag</button><span id="label" tabindex="0" aria-label="Grip"></span><span id="image" tabindex="0"><img alt="Cover"></span><span id="bare" tabindex="0"></span><i>Milk</i></li>'

      const at = (id: string) => document.getElementById(id)!

      sortable.item('a')(at('a'))

      for (const id of ['text', 'label', 'image', 'bare'])
        sortable.handle('a')(at(id))

      expect(['text', 'label', 'image', 'bare'].map(id => [at(id).getAttribute('role'), at(id).getAttribute('aria-label')])).toEqual([[null, null], ['button', 'Grip'], ['button', null], ['button', 'Reorder Cover']])

      at('image').remove()
      at('a').querySelector('i')!.textContent = 'Bread'
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(at('bare').getAttribute('aria-label')).toBe('Reorder Bread')
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})

describe('long item names (#477)', () => {
  it('cuts the item text in the handle name at 40 characters', async () => {
    GlobalRegistrator.register()

    try {
      const sortable = createSortable({ onReorder: () => undefined })

      document.body.innerHTML = `<li id="a"><span id="grip" tabindex="0"></span>${'word '.repeat(20)}</li>`
      sortable.item('a')(document.getElementById('a')!)
      sortable.handle('a')(document.getElementById('grip')!)

      expect(document.getElementById('grip')!.getAttribute('aria-label')).toBe(`Reorder ${'word '.repeat(7)}word…`)
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})

describe('announce (#477)', () => {
  async function until(done: () => boolean): Promise<void> {
    for (let tries = 0; tries < 100 && !done(); tries++)
      await new Promise(resolve => setTimeout(resolve, 10))
  }

  it('says words through one polite region that holds them back a moment when new, and says a repeat again', async () => {
    GlobalRegistrator.register()

    try {
      announce('First')

      const region = document.querySelector('[data-pru-announce]')!

      expect(region.getAttribute('aria-live')).toBe('polite')
      expect(region.textContent).toBe('')

      await until(() => region.textContent === 'First')
      announce('First')

      expect(region.textContent).toBe('First ')
      announce('Second')

      expect([region.textContent, document.querySelectorAll('[data-pru-announce]').length]).toEqual(['Second', 1])
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })

  it('says it inside the modal dialog holding the element it is about, where the rest of the page is inert', async () => {
    GlobalRegistrator.register()

    try {
      document.body.innerHTML = '<dialog><button id="inside">Move</button></dialog>'
      announce('Moved', document.getElementById('inside'))

      const region = document.querySelector('dialog > [data-pru-announce]')!

      await until(() => region.textContent === 'Moved')

      expect(region.textContent).toBe('Moved')
      expect(document.querySelectorAll('body > [data-pru-announce]').length).toBe(0)
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})

describe('announcement text (#477)', () => {
  it('fills each named slot and leaves an unknown one as written', () => {
    expect(fill('Moved to {position} of {count}', { position: 2, count: 3 })).toBe('Moved to 2 of 3')
    expect(fill('{who} {what}', { who: 'a' })).toBe('a {what}')
  })
})
