// #500: island inference is never silently wrong. Each shape a component can take either becomes an island, stays static, or fails with the fix: in `prunelle check` and `prunelle build` alike, or at render when only the values can tell.

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from '../src/build/index'
import { checkProject } from '../src/cli/check'
import { useTempFixtures } from './helpers/fixtures'

const { makeApp } = useTempFixtures()

// What the page at `/` became: an island, static HTML, or the error check and build both gave.
async function shapeOf(files: Record<string, string>): Promise<string> {
  const dir = makeApp(files, { prefix: 'prunelle-500-', linkWorkspace: true })
  const [error] = (await checkProject(dir, { skipTypecheck: true })).errors
  try {
    await build({ root: dir, minify: false, static: true })
  }
  catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).split('\n')[0]!
    if (error !== undefined)
      expect(message).toBe(error.replace('prunelle check:', 'prunelle build:'))
    return message
  }
  expect(error).toBeUndefined()
  return readFileSync(join(dir, 'dist/index.html'), 'utf8').includes('<pru-island') ? 'island' : 'static'
}

const page = (imports: string, body: string): string => `${imports}\nexport default function Home() { return <main>${body}</main> }\n`
const LIVE = 'export function Live(props: { onClick?: () => void, label: string }) { return <button type="button" onClick={props.onClick}>{props.label}</button> }\n'
const PLAIN = 'export function Plain(props: Record<string, unknown>) { return <button type="button" {...props}>b</button> }\n'
const MENU = 'export function Menu(props: { items: { label: string, onSelect?: () => void }[] }) { return <ul>{props.items.map(item => <li><button type="button" onClick={item.onSelect}>{item.label}</button></li>)}</ul> }\n'
const CARD = 'export function Card(props: { actions: Record<string, unknown> }) { return <div><button type="button" {...props.actions}>go</button></div> }\n'
const NOT_AN_ISLAND = (attr: string, tag: string): string => `cannot pass event handler "${attr}" to <${tag}>, which is not an island: the server renders it as HTML, so the handler never runs. Write the handler inside <${tag}>, or render <${tag}> from an island.`

describe('#500 every component shape becomes an island, stays static, or fails with the fix', () => {
  it('a component writing a handler on its own element is an island', async () => {
    expect(await shapeOf({ 'src/ui/Live.tsx': LIVE, 'src/routes/index.tsx': page('import { Live } from \'../ui/Live\'', '<Live label="x" />') })).toBe('island')
  })

  it('a component reading a signal is an island', async () => {
    expect(await shapeOf({
      'src/ui/Count.tsx': 'import { signal } from \'prunelle\'\nexport function Count() { const n = signal(1); return <output>{n.value}</output> }\n',
      'src/routes/index.tsx': page('import { Count } from \'../ui/Count\'', '<Count />'),
    })).toBe('island')
  })

  it('a component given data, a formatter, or a list of plain objects stays static', async () => {
    expect(await shapeOf({
      'src/ui/List.tsx': 'export function List(props: { rows: { name: string }[], format: (s: string) => string }) { return <ul>{props.rows.map(r => <li>{props.format(r.name)}</li>)}</ul> }\n',
      'src/routes/index.tsx': page('import { List } from \'../ui/List\'', '<List rows={[{ name: \'a\' }]} format={s => s.toUpperCase()} />'),
    })).toBe('static')
  })

  it('an island given a list of plain objects stays an island', async () => {
    expect(await shapeOf({ 'src/ui/Menu.tsx': MENU, 'src/routes/index.tsx': page('import { Menu } from \'../ui/Menu\'', '<Menu items={[{ label: \'a\' }]} />') })).toBe('island')
  })

  it('a handler passed to a component that only forwards it to another fails on the outer one', async () => {
    expect(await shapeOf({
      'src/ui/Live.tsx': LIVE,
      'src/ui/Outer.tsx': 'import { Live } from \'./Live\'\nexport function Outer(props: { onClick: () => void }) { return <div><Live label="x" onClick={props.onClick} /></div> }\n',
      'src/routes/index.tsx': page('import { Outer } from \'../ui/Outer\'', '<Outer onClick={() => 1} />'),
    })).toBe(`src/routes/index.tsx:2:54: error: prunelle build: ${NOT_AN_ISLAND('onClick', 'Outer')}`)
  })

  it('a handler passed to a static component re-exported by an index file fails, named or through export *', async () => {
    for (const index of ['export { Plain } from \'./Plain\'\n', 'export * from \'./Plain\'\n']) {
      expect(await shapeOf({ 'src/ui/Plain.tsx': PLAIN, 'src/ui/index.ts': index, 'src/routes/index.tsx': page('import { Plain } from \'../ui\'', '<Plain onClick={() => 1} />') }))
        .toBe(`src/routes/index.tsx:2:54: error: prunelle build: ${NOT_AN_ISLAND('onClick', 'Plain')}`)
    }
  })

  it('a handler spread into a static component fails', async () => {
    expect(await shapeOf({ 'src/ui/Plain.tsx': PLAIN, 'src/routes/index.tsx': page('import { Plain } from \'../ui/Plain\'', '<Plain {...{ onClick: () => 1 }} />') }))
      .toBe('src/routes/index.tsx:2:54: error: prunelle build: cannot spread event handler "onClick" into <Plain>, which is not an island: the server renders it as HTML, so the handler never runs. Write the handler inside <Plain>, or render <Plain> from an island.')
  })

  it('a handler inside an object or array prop fails, for an island and for a static component', async () => {
    expect(await shapeOf({ 'src/ui/Menu.tsx': MENU, 'src/routes/index.tsx': page('import { Menu } from \'../ui/Menu\'', '<Menu items={[{ label: \'a\' }, { label: \'b\', onSelect() { return 1 } }]} />') }))
      .toBe('src/routes/index.tsx:2:53: error: prunelle build: cannot pass the function at "items[1].onSelect" from a server component into island <Menu>: a function cannot reach the browser. Define it inside the island, or pass data the island turns into one.')
    expect(await shapeOf({ 'src/ui/Card.tsx': CARD, 'src/routes/index.tsx': page('import { Card } from \'../ui/Card\'', '<Card actions={{ label: \'go\', nested: { onClick: () => 1 } }} />') }))
      .toBe(`src/routes/index.tsx:2:53: error: prunelle build: ${NOT_AN_ISLAND('actions.nested.onClick', 'Card')}`)
  })

  it('a static component given an object holding a function not named like a handler stays static', async () => {
    expect(await shapeOf({
      'src/ui/Table.tsx': 'export function Table(props: { columns: { title: string, render: (n: number) => string }[] }) { return <table><tbody><tr>{props.columns.map(c => <td>{c.render(1)}</td>)}</tr></tbody></table> }\n',
      'src/routes/index.tsx': page('import { Table } from \'../ui/Table\'', '<Table columns={[{ title: \'n\', render: n => String(n) }]} />'),
    })).toBe('static')
  })

  it('a handler only the values can show, spread onto an element outside any island, fails the render with the fix', async () => {
    expect(await shapeOf({
      'src/ui/Card.tsx': CARD,
      'src/ui/actions.ts': 'export function makeActions(): Record<string, unknown> { return { onClick: () => 1 } }\n',
      'src/routes/index.tsx': page('import { Card } from \'../ui/Card\'\nimport { makeActions } from \'../ui/actions\'', '<Card actions={makeActions()} />'),
    })).toBe('prunelle build: prerender route "/" answered HTTP 500: prunelle: <button> received event handler "onClick" through a spread outside any island, so the server renders it as HTML and the handler never runs. Write it on <button> by name in the component\'s JSX, which makes the component an island, or render the component from an island.')
    expect(await shapeOf({
      'src/ui/Card.tsx': CARD,
      'src/ui/actions.ts': 'export function makeActions(): Record<string, unknown> { return { title: \'t\', ref: (el: Element) => el.remove() } }\n',
      'src/routes/index.tsx': page('import { Card } from \'../ui/Card\'\nimport { makeActions } from \'../ui/actions\'', '<Card actions={makeActions()} />'),
    })).toBe('prunelle build: prerender route "/" answered HTTP 500: prunelle: <button> received a ref through a spread outside any island, so the server renders it as HTML and the ref never runs. Write it on <button> by name in the component\'s JSX, which makes the component an island, or render the component from an island.')
  })

  it('the same spread inside an island renders and hydrates', async () => {
    expect(await shapeOf({
      'src/ui/Card.tsx': CARD,
      'src/ui/Panel.tsx': 'import { signal } from \'prunelle\'\nimport { Card } from \'./Card\'\nexport function Panel() { const n = signal(0); return <div><output>{n.value}</output><Card actions={{ onClick: () => n.value++ }} /></div> }\n',
      'src/routes/index.tsx': page('import { Panel } from \'../ui/Panel\'', '<Panel />'),
    })).toBe('island')
  })
})
