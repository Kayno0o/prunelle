import { describe, expect, it } from 'bun:test'
import { testBrowser } from '../src/test/browser'
import { useTempFixtures } from './helpers/fixtures'

const fixtures = useTempFixtures('prunelle-action-form-browser-')

describe('a field error is tied to its field & upload progress in Chromium (#337, #347, #376)', () => {
  it('marks an island form\'s fields in Chromium, under the default CSP, with the marks fetched only on failure', async () => {
    const dir = fixtures.makeApp({
      'src/actions.ts': `
        import { action } from 'prunelle/server'
        const schema = { '~standard': { version: 1 as const, vendor: 'test', validate(raw: unknown) {
          const title = String((raw as Record<string, unknown>).title ?? '')
          return title ? { value: { title } } : { issues: [{ message: 'Title is required', path: ['title'] }] }
        } } }
        export const save = action(schema, async () => 'saved')
      `,
      'src/components/NoteForm.tsx': `
        import { useAction } from 'prunelle'
        import { save } from '../actions'
        export function NoteForm() {
          const form = useAction(save)
          return <form action={save} method="post" onSubmit={form.onSubmit}><input id="title" name="title" />{form.fieldErrors.value.title && <p id="msg">{form.fieldErrors.value.title}</p>}<button id="send">Save</button><output id="done">{form.data.value ?? ''}</output></form>
        }
      `,
      'src/routes/index.tsx': `import { NoteForm } from '../components/NoteForm'\nexport default function Page() { return <main><NoteForm /></main> }`,
    }, { prefix: 'prunelle-field-aria-browser-' })
    const browser = await testBrowser({ root: dir })
    try {
      const page = await browser.open('/')
      const scripts = () => page.evaluate(() => performance.getEntriesByType('resource').filter(r => r.name.includes('field-marks')).length)
      expect(await scripts()).toBe(0)
      await page.click('#send')
      await page.waitFor('#title[aria-invalid="true"]')
      expect(await page.evaluate(() => document.getElementById('title')!.getAttribute('aria-describedby'))).toBe('msg')
      expect(await scripts()).toBe(1)
      await page.fill('#title', 'Milk')
      await page.click('#send')
      await page.waitFor(() => document.getElementById('done')?.textContent === 'saved')
      expect(await page.evaluate(() => ['aria-invalid', 'aria-describedby', 'data-pru-err'].map(a => document.getElementById('title')!.getAttribute(a)))).toEqual([null, null, null])
      // The failed submit's answer is the only request that failed, and nothing was refused by the CSP.
      expect(page.errors).toEqual([expect.stringMatching(/^400 .*\/_pru\/action\/save-/)])
    }
    finally {
      await browser.close()
    }
  }, 60_000)

  it('reports the upload progress of a submit holding a File, through a module fetched at the first submit of a page that reads it, in Chromium', async () => {
    const dir = fixtures.makeApp({
      'src/actions.ts': `
        import { action } from 'prunelle/server'
        const any = { '~standard': { version: 1 as const, vendor: 'test', validate: (raw: unknown) => ({ value: raw as Record<string, unknown> }) } }
        export const send = action(any, async (input) => (input.file instanceof File ? \`file \${input.file.size}\` : \`text \${input.note}\`))
      `,
      'src/components/Up.tsx': `
        import { effect, signal, useAction } from 'prunelle'
        import { send } from '../actions'
        export function Up() {
          const form = useAction(send)
          const seen = signal('')
          effect(() => { seen.value = \`\${seen.peek()}\${form.progress.value},\` })
          const go = (body: FormData) => form.submit(body)
          return <div>
            <button id="text" onClick={() => { const f = new FormData(); f.set('note', 'hi'); go(f) }}>t</button>
            <button id="file" onClick={() => { const f = new FormData(); f.set('file', new Blob([new Uint8Array(900_000)]), 'a.bin'); go(f) }}>f</button>
            <output id="data">{form.data.value ?? ''}</output><output id="seen">{seen.value}</output>
          </div>
        }
      `,
      'src/routes/index.tsx': `import { Up } from '../components/Up'\nexport default function Page() { return <main><Up /></main> }`,
    }, { prefix: 'prunelle-upload-progress-' })
    const browser = await testBrowser({ root: dir })
    try {
      const page = await browser.open('/')
      const uploads = () => page.evaluate(() => performance.getEntriesByType('resource').filter(r => r.name.includes('upload')).length)
      expect(await uploads()).toBe(0)
      await page.click('#text')
      await page.waitFor(() => document.getElementById('data')?.textContent === 'text hi')
      await page.click('#file')
      await page.waitFor(() => document.getElementById('data')?.textContent === 'file 900000')
      expect(await uploads()).toBe(1)
      const seen = (await page.evaluate(() => document.getElementById('seen')!.textContent!)).split(',').slice(0, -1).map(Number)
      expect(seen.some(p => p > 0 && p <= 1)).toBe(true)
      expect(seen.at(-2)).toBe(1)
      expect(seen.at(-1)).toBe(0)
      expect(seen[0]).toBe(0)
      expect(page.errors).toEqual([])
    }
    finally {
      await browser.close()
    }
  }, 60_000)

  it('#376 sends the file once when a middleware answers an upload with progress 307, because the server turns the redirect into a 204 the island follows, in Chromium', async () => {
    const dir = fixtures.makeApp({
      'src/routes/guarded/send.ts': `
        import { action } from 'prunelle/server'
        const any = { '~standard': { version: 1 as const, vendor: 'test', validate: (raw: unknown) => ({ value: raw as Record<string, unknown> }) } }
        export const send = action(any, async () => 'sent')
      `,
      'src/routes/guarded/_middleware.ts': `
        export default async function () {
          return new Response(null, { status: 307, headers: { location: '/sink' } })
        }
      `,
      'src/routes/sink.ts': `
        export async function POST({ request }: { request: Request }) {
          const size = (await request.formData().then(f => (f.get('file') as File).size))
          ;((globalThis as { __sinks?: number[] }).__sinks ??= []).push(size)
          return Response.json({ ok: true, data: 'sink' })
        }
      `,
      'src/components/Up.tsx': `
        import { useAction } from 'prunelle'
        import { send } from '../routes/guarded/send'
        export function Up() {
          const form = useAction(send)
          const go = () => { const f = new FormData(); f.set('file', new Blob([new Uint8Array(1000)]), 'a.bin'); form.submit(f) }
          return <div><button id="file" onClick={go}>f</button><output id="data">{form.data.value ?? ''}</output><output id="err">{form.error.value ?? ''}</output><i>{form.progress.value}</i></div>
        }
      `,
      'src/routes/index.tsx': `import { Up } from '../components/Up'\nexport default function Page() { return <main><Up /></main> }`,
    }, { prefix: 'prunelle-upload-307-' })
    const browser = await testBrowser({ root: dir })
    try {
      const page = await browser.open('/')
      await page.click('#file')
      // The island follows the redirect itself, as a navigation.
      await page.waitFor(() => location.pathname === '/sink')
      expect((globalThis as { __sinks?: number[] }).__sinks).toBeUndefined()
    }
    finally {
      await browser.close()
    }
  }, 60_000)
})
