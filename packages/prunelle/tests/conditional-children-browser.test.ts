// Browser test for #564: typing into an input a conditional child renders keeps its focus, so every key lands in the same field.

import { describe, expect, it } from 'bun:test'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-564-')

// Each shape renders the input whose id it names, under a condition reading the signal the input writes.
const SHAPES: Record<string, string> = {
  element: `on() && field('element')`,
  fragment: `on() && pair('fragment')`,
  array: `on() && [<span>Name</span>, field('array')]`,
  ternaryNull: `on() ? field('ternaryNull') : null`,
  ternaryText: `on() ? field('ternaryText') : 'off'`,
  ternaryHelpers: `on() ? field('ternaryHelpers') : other()`,
  component: `on() && Field({ id: 'component', form })`,
  or: `!on() || field('or')`,
  nullish: `form.value.missing ?? field('nullish')`,
  nested: `on() && nested('nested')`,
  children: `<Box>{on() ? field('children') : null}</Box>`,
}

const editor = [
  'import { signal } from \'prunelle\'',
  'function Box(props) {',
  '  return <section>{props.children}</section>',
  '}',
  'function Field(props) {',
  '  return <input id={props.id} aria-label={props.id} value={props.form.value[props.id] ?? \'\'} onInput={e => { props.form.value = { ...props.form.value, [props.id]: e.currentTarget.value } }} />',
  '}',
  'export default function Editor() {',
  '  const form = signal({ mode: \'site\' })',
  '  const on = () => form.value.mode === \'site\'',
  '  const field = (id: string) => <input id={id} aria-label={id} value={form.value[id] ?? \'\'} onInput={e => { form.value = { ...form.value, [id]: e.currentTarget.value } }} />',
  '  const pair = (id: string) => <><label for={id}>Name</label>{field(id)}</>',
  '  const other = () => <p>off</p>',
  '  const nested = (id: string) => <fieldset>{on() && field(id)}</fieldset>',
  '  return (',
  '    <div>',
  ...Object.values(SHAPES).map(shape => `      <div>{${shape}}</div>`),
  '    </div>',
  '  )',
  '}',
].join('\n')

describe('an input in a conditional child keeps the focus while typing (#564 - browser)', () => {
  it('takes every key in the same field, whatever shape the conditional has', async () => {
    const dir = fixtures.makeApp({
      'prunelle.config.ts': 'export default { compliance: { legalNotice: false } }\n',
      'src/components/Editor.tsx': editor,
      'src/routes/index.tsx': 'import Editor from \'../components/Editor\'\nexport default function Home() { return <main><Editor /></main> }\n',
    }, { linkWorkspace: true })
    const browser = await testBrowser({ root: dir })
    try {
      const page = await browser.open('/')
      const typed: Record<string, [string, string]> = {}
      for (const id of Object.keys(SHAPES)) {
        await page.click(`#${id}`)
        for (const key of ['a', 'b', 'c'])
          await page.press(key)
        typed[id] = await page.evaluate(`[document.activeElement.id, document.getElementById('${id}').value]`)
      }
      expect(typed).toEqual(Object.fromEntries(Object.keys(SHAPES).map(id => [id, [id, 'abc']])))
      expect(page.errors).toEqual([])
    }
    finally {
      await browser.close()
    }
  }, 60_000)
})
