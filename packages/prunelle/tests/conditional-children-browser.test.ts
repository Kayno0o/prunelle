// Browser test for #564: typing into an input a conditional child renders keeps its focus, so every key lands in the same field.

import { describe, expect, it } from 'bun:test'
import { testBrowser } from '../src/test/index'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-564-')

describe('an input in a conditional child keeps the focus while typing (#564 - browser)', () => {
  it('takes every key in the same field, from a helper call and from a component\'s children', async () => {
    const dir = fixtures.makeApp({
      'prunelle.config.ts': 'export default { compliance: { legalNotice: false } }\n',
      'src/components/Editor.tsx': [
        'import { signal } from \'prunelle\'',
        'function Box(props) {',
        '  return <section>{props.children}</section>',
        '}',
        'export default function Editor() {',
        '  const form = signal({ mode: \'site\', name: \'\', title: \'\' })',
        '  const field = (key: \'name\' | \'title\') => <input id={key} aria-label={key} value={form.value[key]} onInput={e => { form.value = { ...form.value, [key]: e.currentTarget.value } }} />',
        '  return (',
        '    <div>',
        '      {form.value.mode === \'site\' && field(\'name\')}',
        '      <Box>{form.value.mode === \'site\' ? field(\'title\') : null}</Box>',
        '    </div>',
        '  )',
        '}',
      ].join('\n'),
      'src/routes/index.tsx': 'import Editor from \'../components/Editor\'\nexport default function Home() { return <main><Editor /></main> }\n',
    }, { linkWorkspace: true })
    const browser = await testBrowser({ root: dir })
    try {
      const page = await browser.open('/')
      for (const id of ['name', 'title']) {
        await page.click(`#${id}`)
        for (const key of ['a', 'b', 'c'])
          await page.press(key)
        expect(await page.evaluate(`[document.activeElement.id, document.getElementById('${id}').value]`)).toEqual([id, 'abc'])
      }
      expect(page.errors).toEqual([])
    }
    finally {
      await browser.close()
    }
  }, 60_000)
})
