import type { BrowserTest } from '../src/test/index'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testBrowser } from '../src/test/index'

const dir = mkdtempSync(join(tmpdir(), 'prunelle-animate-'))
let browser: BrowserTest

beforeAll(async () => {
  mkdirSync(join(dir, 'src/routes'), { recursive: true })
  mkdirSync(join(dir, 'src/components'), { recursive: true })
  writeFileSync(join(dir, 'src/components/Animated.tsx'), `
    import { animate, signal } from 'prunelle'
    export function Animated() {
      const items = signal(['a', 'b'])
      const open = signal(true)
      let next = 0
      return (
        <div>
          <button id="add" type="button" onClick={() => { items.value = [...items.value, 'n' + next++] }}>add</button>
          <button id="drop" type="button" onClick={() => { items.value = items.value.slice(1) }}>drop</button>
          <button id="clear" type="button" onClick={() => { items.value = [] }}>clear</button>
          <button id="toggle" type="button" onClick={() => { open.value = !open.value }}>toggle</button>
          <ul id="list">{items.value.map(i => <li key={i} ref={animate('slide', { duration: 120 })}>{i}</li>)}</ul>
          {open.value && <p id="panel" ref={animate('fade', { duration: 120 })}>panel</p>}
        </div>
      )
    }
  `)
  writeFileSync(join(dir, 'src/components/Fresh.tsx'), `
    import { animate } from 'prunelle'
    export function Fresh() {
      return <p id="fresh" ref={animate('fade', { duration: 120 })}>fresh</p>
    }
  `)
  writeFileSync(join(dir, 'src/routes/index.tsx'), `
    import { Animated } from '../components/Animated'
    import { Fresh } from '../components/Fresh'
    export default function Home() { return <main><Animated /><Fresh $hydrate="client" /></main> }
  `)
  browser = await testBrowser({ root: dir })
}, 60_000)

afterAll(async () => {
  await browser?.close()
  rmSync(dir, { recursive: true, force: true })
})

const count = (sel: string) => `document.querySelectorAll(${JSON.stringify(sel)}).length`

describe('animate() lets an element animate in and out (#351)', () => {
  it('holds a removed list row and a hidden conditional until their animation ends, and animates new rows in only after hydration', async () => {
    const page = await browser.open('/')
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
    await page.click('#add')
    expect(await page.evaluate(() => document.querySelector('#list li:last-child')!.getAnimations().length)).toBe(1)
    await page.click('#drop')
    expect(await page.evaluate(`${count('#list li')}`)).toBe(3)
    expect(await page.evaluate(() => document.querySelector('#list li')!.hasAttribute('inert'))).toBe(true)
    await page.click('#toggle')
    expect(await page.evaluate(`${count('#panel')}`)).toBe(1)
    await page.waitFor(() => document.querySelectorAll('#list li').length === 2 && document.querySelectorAll('#panel').length === 0)
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
    expect(page.errors).toEqual([])
  })

  it('animates every row out when the list empties', async () => {
    const page = await browser.open('/')
    await page.click('#clear')
    expect(await page.evaluate(`${count('#list li')}`)).toBe(2)
    await page.waitFor(() => document.querySelectorAll('#list li').length === 0)
  })

  it('changes at once with prefers-reduced-motion: reduce', async () => {
    const page = await browser.open('/', { reducedMotion: true })
    await page.click('#add')
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
    await page.click('#drop')
    expect(await page.evaluate(`${count('#list li')}`)).toBe(2)
    await page.click('#clear')
    expect(await page.evaluate(`${count('#list li')}`)).toBe(0)
    await page.click('#toggle')
    expect(await page.evaluate(`${count('#panel')}`)).toBe(0)
  })
})

describe('animate() never holds an element for good (#351)', () => {
  it('lets a row go when its animation never ends', async () => {
    const page = await browser.open('/')
    await page.click('#drop')
    await page.evaluate(() => { for (const a of document.querySelector('#list li')!.getAnimations()) a.pause() })
    await page.waitFor(() => document.querySelectorAll('#list li').length === 1)
  })

  it('frees a leaving row that something else moved away', async () => {
    const page = await browser.open('/')
    await page.click('#drop')
    const state = await page.evaluate(async () => {
      const li = document.querySelector('#list li')!
      const lane = document.body.appendChild(document.createElement('div'))
      lane.appendChild(li)
      const deadline = Date.now() + 2000
      while ((li.hasAttribute('inert') || li.getAnimations().length > 0) && Date.now() < deadline)
        await new Promise(r => setTimeout(r, 15))
      return { inert: li.hasAttribute('inert'), animations: li.getAnimations().length }
    })
    expect(state).toEqual({ inert: false, animations: 0 })
  })

  it('removes at once in a hidden tab', async () => {
    const page = await browser.open('/')
    await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }) })
    await page.click('#drop')
    expect(await page.evaluate(`${count('#list li')}`)).toBe(1)
  })

  it('still throws NotFoundError for a child of another parent', async () => {
    const page = await browser.open('/')
    expect(await page.evaluate(() => {
      try { document.body.removeChild(document.querySelector('#list li')!) } catch (e) { return (e as Error).name }
      return 'no throw'
    })).toBe('NotFoundError')
  })

  it('ends the previous panel at once when it comes back while it leaves', async () => {
    const page = await browser.open('/')
    await page.click('#toggle')
    await page.click('#toggle')
    await page.evaluate(() => new Promise(r => queueMicrotask(() => r(0))))
    expect(await page.evaluate(`${count('#panel')}`)).toBe(1)
  })

  it('does not animate the first render of a client-only island, only later ones', async () => {
    const page = await browser.open('/')
    expect(await page.evaluate(() => document.getElementById('fresh')!.getAnimations().length)).toBe(0)
  })
})
