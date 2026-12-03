import type { ActionResult, ServerAction } from 'prunelle/server'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { effect, root, signal, store, useAction } from 'prunelle'
import { actionStub } from '../src/dom/action'
import { markFlashedFields } from '../src/server/field-errors'
import { testBrowser } from '../src/test/browser'
import { testApp } from '../src/test/index'

const tempDirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterAll(() => {
  for (const d of tempDirs)
    rmSync(d, { recursive: true, force: true })
})

describe('useAction progressive form controller (#3555)', () => {
  it('tracks pending, error, fieldErrors, data, reset, and onSuccess without boilerplate signals', async () => {
    let resolveNext: ((res: ActionResult<{ id: number, title: string }>) => void) | undefined
    const receivedInputs: unknown[] = []
    const mockAction = Object.assign(
      (input: { title: string } | FormData) => {
        receivedInputs.push(input)
        return new Promise<ActionResult<{ id: number, title: string }>>((resolve) => {
          resolveNext = resolve
        })
      },
      { url: '/_pru/action/create-1234', toString: () => '/_pru/action/create-1234' },
    )

    const successes: Array<{ id: number, title: string }> = []
    const form = useAction(mockAction, {
      reset: true,
      onSuccess(created) {
        successes.push(created)
      },
    })

    expect(form.action).toBe('/_pru/action/create-1234')
    expect(form.pending.value).toBe(false)
    expect(form.error.value).toBe('')
    expect(form.fieldErrors.value).toEqual({})

    // 1. Validation failure populates error + fieldErrors, blocks double-submit while pending
    const p1 = form.submit({ title: '' })
    expect(form.pending.value).toBe(true)
    // Concurrent submit while pending is ignored
    expect(await form.submit({ title: 'ignored' })).toBeUndefined()
    expect(receivedInputs.length).toBe(1)

    resolveNext!({ ok: false, status: 400, error: 'Validation failed', fieldErrors: { title: 'Write a title' } })
    const r1 = await p1
    expect(r1?.ok).toBe(false)
    expect(form.pending.value).toBe(false)
    expect(form.error.value).toBe('Validation failed')
    expect(form.fieldErrors.value.title).toBe('Write a title')

    // 2. Success clears errors, resets HTMLFormElement, and calls typed onSuccess
    let formResetCalls = 0
    const fakeForm = { reset() { formResetCalls++ }, querySelector: () => null } as unknown as HTMLFormElement
    const p2 = form.submit({ title: 'Hello' }, fakeForm)
    expect(form.pending.value).toBe(true)
    expect(form.error.value).toBe('')
    expect(form.fieldErrors.value).toEqual({})

    resolveNext!({ ok: true, data: { id: 7, title: 'Hello' } })
    const r2 = await p2
    expect(r2).toEqual({ ok: true, data: { id: 7, title: 'Hello' } })
    expect(form.pending.value).toBe(false)
    expect(form.data.value).toEqual({ id: 7, title: 'Hello' })
    expect(formResetCalls).toBe(1)
    expect(successes).toEqual([{ id: 7, title: 'Hello' }])

    // 3. reset() clears state
    form.reset()
    expect(form.data.value).toBeUndefined()
    expect(form.error.value).toBe('')
    expect(form.fieldErrors.value).toEqual({})
  })

  it('works progressively without JS (SSR action URL + 303 flash) and via FormData fetch with JS', async () => {
    const dir = makeTemp('prunelle-use-action-')
    mkdirSync(join(dir, 'src/actions'), { recursive: true })
    mkdirSync(join(dir, 'src/routes'), { recursive: true })

    writeFileSync(join(dir, 'src/actions/notes.ts'), `
      import { action } from 'prunelle/server'
      const schema = {
        '~standard': {
          version: 1 as const,
          vendor: 'test',
          validate(raw: unknown) {
            const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
            const title = typeof o.title === 'string' ? o.title.trim() : ''
            if (!title)
              return { issues: [{ message: 'Title is required', path: ['title'] }] }
            return { value: { title } }
          },
        },
      }
      export const createNote = action(schema, async (input) => ({ saved: input.title }))
    `)

    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { useAction } from 'prunelle'
      import { createNote } from '../actions/notes'

      export default function NotesPage() {
        const form = useAction(createNote, { reset: true })
        return (
          <form action={createNote} method="post" onSubmit={form.onSubmit}>
            <input name="title" />
            {form.fieldErrors.value.title && <p class="field-err">{form.fieldErrors.value.title}</p>}
            <button type="submit" disabled={form.pending.value}>Save</button>
          </form>
        )
      }
    `)

    const app = await testApp({ root: dir })
    const html = await (await app.get('/')).text()
    const match = /action="(\/_pru\/action\/createnote-[^"]+)"/.exec(html)
    expect(match).not.toBeNull()
    const actionUrl = match![1]!

    // 1. No-JS progressive submit with invalid form redirects 303 + flashes validation error
    const noJsRes = await app.fetch(new Request(`http://localhost${actionUrl}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'accept': 'text/html',
        'origin': 'http://localhost',
        'referer': 'http://localhost/',
      },
      body: 'title=',
    }))
    expect(noJsRes.status).toBe(303)

    // 2. Enhanced FormData submit via actionStub + useAction reaches fieldErrors on failure and data on success
    const origFetch = globalThis.fetch
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      headers.set('origin', 'http://localhost')
      return app.fetch(new Request(`http://localhost${url}`, { ...init, headers }))
    }) as typeof fetch

    try {
      const stub = actionStub<{ title: string }, { saved: string }>(actionUrl)
      const form = useAction(stub)

      const badFd = new FormData()
      badFd.set('title', '   ')
      await form.submit(badFd)
      expect(form.error.value).toBe('Validation failed')
      expect(form.fieldErrors.value.title).toBe('Title is required')

      const goodFd = new FormData()
      goodFd.set('title', 'Shipped')
      await form.submit(goodFd)
      expect(form.error.value).toBe('')
      expect(form.fieldErrors.value).toEqual({})
      expect(form.data.value).toEqual({ saved: 'Shipped' })
    }
    finally {
      globalThis.fetch = origFetch
    }
  })

  it('preserves event.submitter in FormData for multi-button forms (#3627)', async () => {
    GlobalRegistrator.register()
    try {
      const received: Record<string, FormDataEntryValue>[] = []
      const mockAction = Object.assign(
        async (input: FormData) => {
          received.push(Object.fromEntries(input.entries()))
          return { ok: true as const, data: 'saved' }
        },
        { url: '/_pru/action/save-1', toString: () => '/_pru/action/save-1' },
      )

      const formEl = document.createElement('form')
      formEl.innerHTML = `
        <input name="title" value="Post" />
        <button id="draft" type="submit" name="intent" value="draft">Draft</button>
        <button id="publish" type="submit" name="intent" value="publish">Publish</button>
      `
      document.body.appendChild(formEl)
      const draftBtn = formEl.querySelector('#draft') as HTMLButtonElement
      const publishBtn = formEl.querySelector('#publish') as HTMLButtonElement

      const form = useAction(mockAction)
      await form.onSubmit({
        preventDefault() {},
        currentTarget: formEl,
        submitter: publishBtn,
      } as unknown as SubmitEvent & { currentTarget: HTMLFormElement })
      await form.onSubmit({
        preventDefault() {},
        currentTarget: formEl,
        submitter: draftBtn,
      } as unknown as SubmitEvent & { currentTarget: HTMLFormElement })

      expect(received).toEqual([
        { title: 'Post', intent: 'publish' },
        { title: 'Post', intent: 'draft' },
      ])
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })

  it('batches multi-signal updates across submit, failure, success, and reset (#3627)', async () => {
    let resolveNext: ((res: ActionResult<{ ok: number }>) => void) | undefined
    const mockAction = Object.assign(
      () => new Promise<ActionResult<{ ok: number }>>((resolve) => { resolveNext = resolve }),
      { url: '/_pru/action/batch-1', toString: () => '/_pru/action/batch-1' },
    )

    const snapshots: Array<{ pending: boolean, error: string, fieldCount: number, data: { ok: number } | undefined }> = []
    let dispose: (() => void) | undefined
    const form = useAction(mockAction)
    root((stop) => {
      dispose = stop
      effect(() => {
        snapshots.push({
          pending: form.pending.value,
          error: form.error.value,
          fieldCount: Object.keys(form.fieldErrors.value).length,
          data: form.data.value,
        })
      })
    })

    try {
      expect(snapshots).toHaveLength(1)

      // 1. Start submit -> 1 atomic flush
      const p1 = form.submit(undefined as never)
      expect(snapshots).toHaveLength(2)
      expect(snapshots.at(-1)).toEqual({ pending: true, error: '', fieldCount: 0, data: undefined })

      // 2. Failure -> 1 atomic flush (error + fieldErrors + pending=false together)
      resolveNext!({ ok: false, status: 422, error: 'Bad', fieldErrors: { a: 'err' } })
      await p1
      expect(snapshots).toHaveLength(3)
      expect(snapshots.at(-1)).toEqual({ pending: false, error: 'Bad', fieldCount: 1, data: undefined })

      // 3. Re-submit -> 1 atomic flush (pending=true, error='', fieldErrors={})
      const p2 = form.submit(undefined as never)
      expect(snapshots).toHaveLength(4)
      expect(snapshots.at(-1)).toEqual({ pending: true, error: '', fieldCount: 0, data: undefined })

      // 4. Success -> 1 atomic flush (data + pending=false together)
      resolveNext!({ ok: true, data: { ok: 42 } })
      await p2
      expect(snapshots).toHaveLength(5)
      expect(snapshots.at(-1)).toEqual({ pending: false, error: '', fieldCount: 0, data: { ok: 42 } })

      // 5. reset() -> 1 atomic flush
      form.reset()
      expect(snapshots).toHaveLength(6)
      expect(snapshots.at(-1)).toEqual({ pending: false, error: '', fieldCount: 0, data: undefined })
    }
    finally {
      dispose?.()
    }
  })

  it('handles actionStub redirects without double-fetch/CORS failure and validates proxy JSON errors (#3627)', async () => {
    const dir = makeTemp('prunelle-action-redirect-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/actions'), { recursive: true })

    writeFileSync(join(dir, 'src/actions/nav.ts'), `
      import { action } from 'prunelle/server'
      export const goDashboard = action(async (ctx) => {
        ctx.cookies.set('just_ran', 'yes', { httpOnly: true })
        return ctx.redirect('/dashboard', 303)
      })
      export const goStripe = action(async (ctx) => ctx.redirect('https://checkout.stripe.com/c/pay_123', 303, { external: true }))
    `)
    writeFileSync(join(dir, 'src/routes/dashboard.tsx'), `
      let renders = 0
      export function getRenders() { return renders }
      export default function Dashboard() {
        renders++
        return <h1>Dashboard</h1>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { goDashboard, goStripe } from '../actions/nav'
      export default function Home() {
        return <main><form action={goDashboard} method="post"><button>Go</button></form><form action={goStripe} method="post"><button>Pay</button></form></main>
      }
    `)

    const app = await testApp({ root: dir })
    const dashUrl = app.manifest!.actions.find(a => a.exportName === 'goDashboard')!.url
    const stripeUrl = app.manifest!.actions.find(a => a.exportName === 'goStripe')!.url
    const dashMod = await app.import('src/routes/dashboard.tsx') as { getRenders: () => number }

    const assigned: string[] = []
    const seenInits: RequestInit[] = []
    const origFetch = globalThis.fetch
    const origLocation = (globalThis as { location?: unknown }).location
    ;(globalThis as { location?: unknown }).location = { assign: (u: string) => assigned.push(u), href: 'http://localhost/', origin: 'http://localhost' }
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      seenInits.push(init ?? {})
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      headers.set('origin', 'http://localhost')
      return app.fetch(new Request(`http://localhost${u}`, { ...init, headers }))
    }) as typeof fetch

    try {
      // 1. Same-origin redirect: uses redirect:'manual' + x-pru-action, navigates via x-pru-redirect, NEVER double-fetches /dashboard, preserves cookies
      const s1 = await Promise.race([actionStub(dashUrl)(undefined), Bun.sleep(20).then(() => 'pending')])
      expect(s1).toBe('pending')
      expect(seenInits[0]?.redirect).toBe('manual')
      expect(assigned).toEqual(['/dashboard'])
      expect(dashMod.getRenders()).toBe(0)
      expect(app.cookies.get('just_ran')).toBe('yes')

      // 2. Cross-origin redirect: returns 204 + x-pru-redirect instead of failing CORS inside fetch
      const s2 = await Promise.race([actionStub(stripeUrl)(undefined), Bun.sleep(20).then(() => 'pending')])
      expect(s2).toBe('pending')
      expect(assigned).toEqual(['/dashboard', 'https://checkout.stripe.com/c/pay_123'])

      // 2b. A cross-site target the action did not mark { external: true } is refused, and nothing navigates
      for (const to of ['https://evil.example/x', '//evil.example/x']) {
        globalThis.fetch = (async () => new Response(null, { status: 204, headers: { 'x-pru-redirect': to } })) as unknown as typeof fetch
        expect(await actionStub('/_pru/action/p')({})).toEqual({ ok: false, status: 0, error: 'Redirect to another site refused' })
      }
      expect(assigned).toEqual(['/dashboard', 'https://checkout.stripe.com/c/pay_123'])

      // 3. Raw 302 Location header (manual redirect from non-Prunelle server) navigates without double-fetch
      globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: '/manual-target' } })) as unknown as typeof fetch
      const s3 = await Promise.race([actionStub('/_pru/action/raw')({}), Bun.sleep(20).then(() => 'pending')])
      expect(s3).toBe('pending')
      expect(assigned.at(-1)).toBe('/manual-target')

      // 4. Opaque redirect (e.g. proxy 302 in browser) settles as error instead of locking useAction pending=true
      const opaque = Object.defineProperty(new Response(null), 'type', { value: 'opaqueredirect' })
      globalThis.fetch = (async () => opaque) as unknown as typeof fetch
      const form = useAction(actionStub('/_pru/action/opaque'))
      const opaqueRes = await form.submit({})
      expect(opaqueRes).toEqual({ ok: false, status: 0, error: 'Unexpected redirect' })
      expect(form.pending.value).toBe(false)

      // 5. Proxy JSON errors (429 / 502 / malformed shapes) are normalized safely instead of blindly cast
      globalThis.fetch = (async () => Response.json({ message: 'Rate limit exceeded' }, { status: 429 })) as unknown as typeof fetch
      expect(await actionStub('/_pru/action/p')({})).toEqual({ ok: false, status: 429, error: 'Rate limit exceeded' })

      globalThis.fetch = (async () => Response.json({ code: 1015, upstream: 'down' }, { status: 502, statusText: 'Bad Gateway' })) as unknown as typeof fetch
      expect(await actionStub('/_pru/action/p')({})).toEqual({ ok: false, status: 502, error: 'Bad Gateway' })

      globalThis.fetch = (async () => new Response('null', { status: 503, statusText: '', headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
      expect(await actionStub('/_pru/action/p')({})).toEqual({ ok: false, status: 503, error: 'HTTP 503' })

      globalThis.fetch = (async () => Response.json({ ok: false, error: 123 }, { status: 500, statusText: '' })) as unknown as typeof fetch
      expect(await actionStub('/_pru/action/p')({})).toEqual({ ok: false, status: 500, error: 'HTTP 500' })
    }
    finally {
      globalThis.fetch = origFetch
      ;(globalThis as { location?: unknown }).location = origLocation
    }
  })

  it('ctx.redirect stays on this site unless the app passes { external: true }', async () => {
    const dir = makeTemp('prunelle-redirect-origin-')
    mkdirSync(join(dir, 'src/routes/api'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/api/go.ts'), `
      export function GET(ctx) { return ctx.redirect(ctx.url.searchParams.get('to') ?? '/', 302) }
    `)
    writeFileSync(join(dir, 'src/routes/api/out.ts'), `
      export function GET(ctx) { return ctx.redirect(ctx.url.searchParams.get('to') ?? '/', 302, { external: true }) }
    `)
    const app = await testApp({ root: dir })
    const via = async (route: string, to: string) => app.get(`/api/${route}?to=${encodeURIComponent(to)}`)

    for (const to of ['/ok?a=1', 'ok/relative', '?q=1', '#h', 'http://localhost/abs']) {
      const res = await via('go', to)
      expect([res.status, res.headers.get('location')]).toEqual([302, to])
    }
    for (const to of ['https://evil.example/x', '//evil.example/x', '/\\evil.example', 'javascript:alert(1)']) {
      expect((await via('go', to)).status).toBe(500)
    }
    const out = await via('out', 'https://pay.example/c/1')
    expect([out.status, out.headers.get('location')]).toEqual([302, 'https://pay.example/c/1'])
  })
})

describe('useAction optimistic changes (#346)', () => {
  // An action whose answer the test gives, one call at a time.
  function controlled<Output = undefined>() {
    const answers: Array<(res: ActionResult<Output>) => void> = []
    const fails: Array<(err: Error) => void> = []
    const action = Object.assign(
      (_input: string | FormData) => new Promise<ActionResult<Output>>((resolve, reject) => {
        answers.push(resolve)
        fails.push(reject)
      }),
      { url: '/_pru/action/note-1', toString: () => '/_pru/action/note-1' },
    )
    return {
      action,
      answer: (res: ActionResult<Output>) => answers.shift()!(res),
      fail: (message: string) => fails.shift()!(new Error(message)),
    }
  }
  const ok = { ok: true as const, data: undefined }
  const refused = { ok: false as const, status: 400, error: 'Refused' }

  it('shows the change as the request leaves and keeps it when the action succeeds', async () => {
    const notes = signal<string[]>([])
    const server = controlled()
    const form = useAction(server.action, { optimistic: (body) => { notes.value = [...notes.value, String(body)] } })

    const sent = form.submit('milk')
    expect(notes.value).toEqual(['milk'])
    server.answer(ok)
    await sent
    expect(notes.value).toEqual(['milk'])
  })

  it('undoes the change when the action answers ok: false, before onError runs', async () => {
    const notes = signal<string[]>(['bread'])
    const server = controlled()
    const seen: string[][] = []
    const form = useAction(server.action, {
      optimistic: (body) => { notes.value = [...notes.value, String(body)] },
      onError: () => seen.push(notes.value),
    })

    const sent = form.submit('milk')
    server.answer(refused)
    await sent
    expect(notes.value).toEqual(['bread'])
    expect(seen).toEqual([['bread']])
  })

  it('undoes the change when the request fails', async () => {
    const notes = signal<string[]>([])
    const server = controlled()
    const form = useAction(server.action, { optimistic: (body) => { notes.value = [...notes.value, String(body)] } })

    const sent = form.submit('milk')
    server.fail('offline')
    expect(await sent).toEqual({ ok: false, status: 0, error: 'offline' })
    expect(notes.value).toEqual([])
  })

  it('undoes writes to a store and to several signals', async () => {
    const list = store<{ items: string[], draft?: string, last?: string }>({ items: ['bread'], draft: 'mi' })
    const count = signal(1)
    const server = controlled()
    const form = useAction(server.action, {
      optimistic: (body) => {
        list.items.push(String(body))
        list.last = String(body)
        delete list.draft
        count.value++
        count.value++
      },
    })

    const sent = form.submit('milk')
    expect([[...list.items], list.draft, count.value]).toEqual([['bread', 'milk'], undefined, 3])
    server.answer(refused)
    await sent
    expect([JSON.stringify(list.items), Object.keys(list), list.draft, count.value]).toEqual(['["bread"]', ['items', 'draft'], 'mi', 1])
  })

  it('keeps a later change in flight when an earlier one fails, and undoes it when it fails in turn', async () => {
    const notes = signal<string[]>([])
    const add = (body: string | FormData) => { notes.value = [...notes.value, String(body)] }
    const first = controlled()
    const second = controlled()
    const formA = useAction(first.action, { optimistic: add })
    const formB = useAction(second.action, { optimistic: add })

    const a = formA.submit('a')
    const b = formB.submit('b')
    expect(notes.value).toEqual(['a', 'b'])
    first.answer(refused)
    await a
    expect(notes.value).toEqual(['b'])
    second.answer(refused)
    await b
    expect(notes.value).toEqual([])
  })

  it('keeps an earlier change in flight when a later one fails', async () => {
    const notes = signal<string[]>([])
    const add = (body: string | FormData) => { notes.value = [...notes.value, String(body)] }
    const first = controlled()
    const second = controlled()
    const formA = useAction(first.action, { optimistic: add })
    const formB = useAction(second.action, { optimistic: add })

    const a = formA.submit('a')
    const b = formB.submit('b')
    second.answer(refused)
    await b
    expect(notes.value).toEqual(['a'])
    first.answer(ok)
    await a
    expect(notes.value).toEqual(['a'])
  })

  it('keeps a later change that succeeded when an earlier one fails after it', async () => {
    const notes = signal<string[]>([])
    const add = (body: string | FormData) => { notes.value = [...notes.value, String(body)] }
    const first = controlled()
    const second = controlled()
    const formA = useAction(first.action, { optimistic: add })
    const formB = useAction(second.action, { optimistic: add })

    const a = formA.submit('a')
    const b = formB.submit('b')
    second.answer(ok)
    await b
    first.answer(refused)
    await a
    expect(notes.value).toEqual(['b'])
  })

  it('refuses an optimistic change that waits for a promise, since writes after it could not be undone', async () => {
    const notes = signal<string[]>([])
    const server = controlled()
    const form = useAction(server.action, {
      optimistic: async (body) => {
        notes.value = [String(body)]
        await Promise.resolve()
      },
    })
    await expect(form.submit('milk')).rejects.toThrow('prunelle: useAction\'s `optimistic` returned a promise')
    expect([notes.value, form.pending.value]).toEqual([[], false])
  })

  it('undoes partial writes when optimistic throws synchronously (#384)', async () => {
    const notes = signal<string[]>(['init'])
    const list = store({ items: ['a', 'b', 'c'] })
    const server = controlled()
    const form = useAction(server.action, {
      optimistic: () => {
        notes.value = ['init', 'partial']
        list.items.length = 0
        throw new Error('boom')
      },
    })
    await expect(form.submit('milk')).rejects.toThrow('boom')
    expect(notes.value).toEqual(['init'])
    expect([...list.items]).toEqual(['a', 'b', 'c'])
    expect(0 in list.items && 1 in list.items && 2 in list.items).toBe(true)
  })

  it('restores truncated array elements on store rollback instead of leaving sparse slots (#384)', async () => {
    const list = store({ items: ['alpha', 'beta', 'gamma'] })
    const server = controlled()
    const form = useAction(server.action, {
      optimistic: () => {
        list.items.length = 1
      },
    })
    const sent = form.submit('truncate')
    expect([...list.items]).toEqual(['alpha'])
    server.answer(refused)
    await sent
    expect([...list.items]).toEqual(['alpha', 'beta', 'gamma'])
    expect(1 in list.items && 2 in list.items).toBe(true)
  })

  it('does not replay a settled entry optimistic draft over its confirmed onSuccess state when an earlier concurrent action fails (#384)', async () => {
    const aDraft = signal('')
    const bItem = signal('initial')
    const shared = signal<string[]>(['start'])
    const first = controlled<string>()
    const second = controlled<string>()
    const formA = useAction(first.action, {
      optimistic: () => {
        aDraft.value = 'draft-a'
        shared.value = [...shared.value, 'draft-a']
      },
    })
    const formB = useAction(second.action, {
      optimistic: () => {
        bItem.value = 'draft-b'
        shared.value = [...shared.value, 'draft-b']
      },
      onSuccess: (confirmed) => {
        bItem.value = confirmed
        shared.value = ['start', confirmed]
      },
    })

    const a = formA.submit('a')
    const b = formB.submit('b')
    expect([aDraft.value, bItem.value]).toEqual(['draft-a', 'draft-b'])

    second.answer({ ok: true, data: 'confirmed-b' })
    await b
    expect([bItem.value, shared.value]).toEqual(['confirmed-b', ['start', 'confirmed-b']])

    first.answer(refused)
    await a
    expect(aDraft.value).toBe('')
    expect(bItem.value).toBe('confirmed-b')
    expect(shared.value).toEqual(['start', 'confirmed-b'])
  })
})

describe('a field error is tied to its field (#337)', () => {
  const flash = (fieldErrors: Record<string, string>) => ({ action: '/_pru/action/save-1', error: 'Validation failed', fieldErrors })
  const mark = (html: string, fieldErrors: Record<string, string>) => markFlashedFields(html, flash(fieldErrors))

  it('marks the field and points it at the element showing its message, after a zero-JS submit', async () => {
    expect(await mark('<form action="/_pru/action/save-1" method="post"><input name="title"><p role="alert">Title is required</p></form>', { title: 'Title is required' }))
      .toBe('<form action="/_pru/action/save-1" method="post"><input name="title" data-pru-err="" aria-invalid="true" aria-describedby="pru-err-title"><p role="alert" id="pru-err-title">Title is required</p></form>')
  })

  it('keeps the message\'s id and the field\'s own aria-describedby, and leaves a field the app marked alone', async () => {
    const html = '<form action="/_pru/action/save-1"><input name="title" aria-describedby="title-hint"><small id="title-hint">Short</small><span id="title-msg">Too long</span><select name="tag" aria-invalid="false"></select><p>Pick a tag</p></form>'
    expect(await mark(html, { title: 'Too long', tag: 'Pick a tag' }))
      .toBe('<form action="/_pru/action/save-1"><input name="title" aria-describedby="title-hint title-msg" data-pru-err="title-hint" aria-invalid="true"><small id="title-hint">Short</small><span id="title-msg">Too long</span><select name="tag" aria-invalid="false"></select><p>Pick a tag</p></form>')
  })

  it('gives fields sharing a message the one after each, else the one before', async () => {
    const html = '<form action="/_pru/action/save-1"><p>Too long</p><input name="a"><em>Required</em><input name="b"><em>Required</em><textarea name="c"></textarea></form>'
    expect(await mark(html, { a: 'Required', b: 'Required', c: 'Too long' }))
      .toBe('<form action="/_pru/action/save-1"><p id="pru-err-c">Too long</p><input name="a" data-pru-err="" aria-invalid="true" aria-describedby="pru-err-a"><em id="pru-err-a">Required</em><input name="b" data-pru-err="" aria-invalid="true" aria-describedby="pru-err-b"><em id="pru-err-b">Required</em><textarea name="c" data-pru-err="" aria-invalid="true" aria-describedby="pru-err-c"></textarea></form>')
  })

  it('matches a message the page escaped, and marks a field whose message it does not show', async () => {
    expect(await mark('<form action="/_pru/action/save-1"><input name="q"><b>\n  Can&#x27;t be &lt;empty&gt; </b><input name="r"></form>', { q: 'Can\'t be <empty>', r: 'Too short' }))
      .toBe('<form action="/_pru/action/save-1"><input name="q" data-pru-err="" aria-invalid="true" aria-describedby="pru-err-q"><b id="pru-err-q">\n  Can&#x27;t be &lt;empty&gt; </b><input name="r" data-pru-err="" aria-invalid="true"></form>')
  })

  it('leaves the forms of other actions and the rest of the page alone', async () => {
    const html = '<p>Required</p><input name="a"><form action="/_pru/action/other-2"><input name="a"><p>Required</p></form><form action="/_pru/action/save-1"><fieldset name="a"></fieldset><p>Required</p></form><input name="a"><p>Required</p>'
    expect(await mark(html, { a: 'Required' })).toBe(html)
  })

  it('marks the re-rendered page of a failed zero-JS submit, once', async () => {
    const dir = makeTemp('prunelle-field-aria-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    writeFileSync(join(dir, 'src/actions.ts'), `
      import { action } from 'prunelle/server'
      const schema = { '~standard': { version: 1 as const, vendor: 'test', validate(raw: unknown) {
        const title = String((raw as Record<string, unknown>).title ?? '')
        return title ? { value: { title } } : { issues: [{ message: 'Title is required', path: ['title'] }] }
      } } }
      export const save = action(schema, async () => 'saved')
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `
      import { getActionError } from 'prunelle/server'
      import { save } from '../actions'
      export default function Page({ locals }: { locals: App.Locals }) {
        const err = getActionError(locals)
        return <form action={save} method="post"><label>Title <input name="title" /></label>{err?.fieldErrors?.title && <p role="alert">{err.fieldErrors.title}</p>}<button>Save</button></form>
      }
    `)
    const app = await testApp({ root: dir })
    const { save } = await app.import('src/actions.ts') as { save: ServerAction<never, unknown> }
    expect((await app.submit(save, { title: '' }, { accept: 'text/html', referer: 'http://localhost/' })).status).toBe(303)
    const page = await (await app.get('/')).text()
    expect(page).toContain('<input name="title" data-pru-err="" aria-invalid="true" aria-describedby="pru-err-title"')
    expect(page).toContain('<p role="alert" id="pru-err-title">Title is required</p>')
    expect(await (await app.get('/')).text()).not.toContain('aria-invalid')
  })

  it('marks an island form\'s fields in Chromium, under the default CSP, with the marks fetched only on failure', async () => {
    const dir = makeTemp('prunelle-field-aria-browser-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    writeFileSync(join(dir, 'src/actions.ts'), `
      import { action } from 'prunelle/server'
      const schema = { '~standard': { version: 1 as const, vendor: 'test', validate(raw: unknown) {
        const title = String((raw as Record<string, unknown>).title ?? '')
        return title ? { value: { title } } : { issues: [{ message: 'Title is required', path: ['title'] }] }
      } } }
      export const save = action(schema, async () => 'saved')
    `)
    writeFileSync(join(dir, 'src/components/NoteForm.tsx'), `
      import { useAction } from 'prunelle'
      import { save } from '../actions'
      export function NoteForm() {
        const form = useAction(save)
        return <form action={save} method="post" onSubmit={form.onSubmit}><input id="title" name="title" />{form.fieldErrors.value.title && <p id="msg">{form.fieldErrors.value.title}</p>}<button id="send">Save</button><output id="done">{form.data.value ?? ''}</output></form>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import { NoteForm } from '../components/NoteForm'\nexport default function Page() { return <main><NoteForm /></main> }`)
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
    const dir = makeTemp('prunelle-upload-progress-')
    mkdirSync(join(dir, 'src/routes'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    writeFileSync(join(dir, 'src/actions.ts'), `
      import { action } from 'prunelle/server'
      const any = { '~standard': { version: 1 as const, vendor: 'test', validate: (raw: unknown) => ({ value: raw as Record<string, unknown> }) } }
      export const send = action(any, async (input) => (input.file instanceof File ? \`file \${input.file.size}\` : \`text \${input.note}\`))
    `)
    writeFileSync(join(dir, 'src/components/Up.tsx'), `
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
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import { Up } from '../components/Up'\nexport default function Page() { return <main><Up /></main> }`)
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
    const dir = makeTemp('prunelle-upload-307-')
    mkdirSync(join(dir, 'src/routes/guarded'), { recursive: true })
    mkdirSync(join(dir, 'src/components'), { recursive: true })
    writeFileSync(join(dir, 'src/routes/guarded/send.ts'), `
      import { action } from 'prunelle/server'
      const any = { '~standard': { version: 1 as const, vendor: 'test', validate: (raw: unknown) => ({ value: raw as Record<string, unknown> }) } }
      export const send = action(any, async () => 'sent')
    `)
    writeFileSync(join(dir, 'src/routes/guarded/_middleware.ts'), `
      export default async function () {
        return new Response(null, { status: 307, headers: { location: '/sink' } })
      }
    `)
    writeFileSync(join(dir, 'src/routes/sink.ts'), `
      export async function POST({ request }: { request: Request }) {
        const size = (await request.formData().then(f => (f.get('file') as File).size))
        ;((globalThis as { __sinks?: number[] }).__sinks ??= []).push(size)
        return Response.json({ ok: true, data: 'sink' })
      }
    `)
    writeFileSync(join(dir, 'src/components/Up.tsx'), `
      import { useAction } from 'prunelle'
      import { send } from '../routes/guarded/send'
      export function Up() {
        const form = useAction(send)
        const go = () => { const f = new FormData(); f.set('file', new Blob([new Uint8Array(1000)]), 'a.bin'); form.submit(f) }
        return <div><button id="file" onClick={go}>f</button><output id="data">{form.data.value ?? ''}</output><output id="err">{form.error.value ?? ''}</output><i>{form.progress.value}</i></div>
      }
    `)
    writeFileSync(join(dir, 'src/routes/index.tsx'), `import { Up } from '../components/Up'\nexport default function Page() { return <main><Up /></main> }`)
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

  it('marks the fields of an island form after a failed submit and clears them at the next', async () => {
    GlobalRegistrator.register()
    try {
      const results: ActionResult<string>[] = [
        { ok: false, status: 422, error: 'Validation failed', fieldErrors: { title: 'Required', body: 'Required', tag: 'Pick one', code: 'Too short' } },
        { ok: true, data: 'saved' },
      ]
      const save = Object.assign(async () => results.shift()!, { url: '/_pru/action/save-1', toString: () => '/_pru/action/save-1' })
      const formEl = document.createElement('form')
      formEl.innerHTML = '<input name="title" aria-describedby="hint"><small id="hint">Short</small><span>Required</span><textarea name="body"></textarea><p id="body-msg">Required</p><select name="tag" aria-invalid="false"></select><b>Pick one</b><i>Too short</i><input name="code">'
      document.body.appendChild(formEl)
      const form = useAction(save)
      const submit = () => form.onSubmit({ preventDefault() {}, currentTarget: formEl, submitter: null } as unknown as SubmitEvent & { currentTarget: HTMLFormElement })
      await submit()
      expect(formEl.innerHTML).toBe('<input name="title" aria-describedby="hint pru-err-title" data-pru-err="hint" aria-invalid="true"><small id="hint">Short</small><span id="pru-err-title">Required</span><textarea name="body" data-pru-err="" aria-invalid="true" aria-describedby="body-msg"></textarea><p id="body-msg">Required</p><select name="tag" aria-invalid="false"></select><b>Pick one</b><i id="pru-err-code">Too short</i><input name="code" data-pru-err="" aria-invalid="true" aria-describedby="pru-err-code">')
      await submit()
      expect(formEl.innerHTML).toBe('<input name="title" aria-describedby="hint"><small id="hint">Short</small><span id="pru-err-title">Required</span><textarea name="body"></textarea><p id="body-msg">Required</p><select name="tag" aria-invalid="false"></select><b>Pick one</b><i id="pru-err-code">Too short</i><input name="code">')
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })

  it('#415 gives each form its own error id when two forms share a field name, spaces included', async () => {
    GlobalRegistrator.register()
    try {
      const save = Object.assign(async () => ({ ok: false, status: 422, error: 'Validation failed', fieldErrors: { 'e mail': 'Invalid email' } }) as ActionResult<string>, { url: '/_pru/action/save-1', toString: () => '/_pru/action/save-1' })
      const forms = [1, 2].map(() => {
        const el = document.createElement('form')
        el.innerHTML = '<input name="e mail"><p>Invalid email</p>'
        document.body.appendChild(el)
        return el
      })
      for (const el of forms) {
        const form = useAction(save)
        await form.onSubmit({ preventDefault() {}, currentTarget: el, submitter: null } as unknown as SubmitEvent & { currentTarget: HTMLFormElement })
      }
      const ids = forms.map(el => el.querySelector('p')!.id)
      expect(new Set(ids).size).toBe(2)
      forms.forEach((el, i) => expect(el.querySelector('input')!.getAttribute('aria-describedby')).toBe(ids[i]!))
      expect(ids.every(id => !/\s/.test(id))).toBe(true)
    }
    finally {
      await GlobalRegistrator.unregister()
    }
  })
})

describe('an upload answers as fetch would (#347)', () => {
  class FakeXhr {
    static last: FakeXhr
    status = 200
    statusText = ''
    responseURL = ''
    response: ArrayBuffer | null = new TextEncoder().encode('{"ok":true,"data":1}').buffer as ArrayBuffer
    responseType = ''
    upload: { onprogress?: (e: { lengthComputable: boolean, loaded: number, total: number }) => void } = {}
    onload?: () => void
    onerror?: () => void
    ontimeout?: () => void
    onabort?: () => void
    constructor() {
      FakeXhr.last = this
    }

    open() {}
    setRequestHeader() {}
    getAllResponseHeaders() { return 'content-type: application/json\r\n' }
    send() {}
  }
  const real = { xhr: globalThis.XMLHttpRequest, location: (globalThis as { location?: unknown }).location, fetch: globalThis.fetch }
  const withFile = () => {
    const fd = new FormData()
    fd.set('file', new Blob(['x']), 'a.txt')
    return fd
  }
  const setup = () => {
    Object.assign(globalThis, { XMLHttpRequest: FakeXhr, location: { href: 'http://app.test/page' } })
  }
  afterAll(() => {
    Object.assign(globalThis, { XMLHttpRequest: real.xhr, location: real.location, fetch: real.fetch })
  })

  it('builds a Response for a 304 answer, which has no body', async () => {
    setup()
    const calls: number[] = []
    const sent = actionStub('/a')(withFile(), f => calls.push(f))
    await new Promise(r => setTimeout(r, 20))
    FakeXhr.last.status = 304
    FakeXhr.last.onload!()
    expect(await sent).toEqual({ ok: false, status: 304, error: 'HTTP 304' })
    expect(calls).toEqual([0])
  })

  it('refuses an answer from another URL as the fetch path refuses a redirect', async () => {
    setup()
    const sent = actionStub('/a')(withFile(), () => {})
    await new Promise(r => setTimeout(r, 20))
    FakeXhr.last.responseURL = 'http://app.test/login'
    FakeXhr.last.onload!()
    expect(await sent).toEqual({ ok: false, status: 0, error: 'Unexpected redirect' })
  })

  it('reads an answer from its own URL', async () => {
    setup()
    const sent = actionStub('/a')(withFile(), () => {})
    await new Promise(r => setTimeout(r, 20))
    FakeXhr.last.responseURL = 'http://app.test/a'
    FakeXhr.last.onload!()
    expect(await sent).toEqual({ ok: true, data: 1 })
  })

  it('ignores a second argument that is not a function, as inputs.map(send) passes an index', async () => {
    const urls: string[] = []
    globalThis.fetch = (async (url: string) => {
      urls.push(url)
      return Response.json({ ok: true, data: 2 })
    }) as unknown as typeof fetch
    const send = actionStub<unknown, number>('/b') as (input: FormData, index: unknown) => Promise<unknown>
    expect(await send(withFile(), 0)).toEqual({ ok: true, data: 2 })
    expect(urls).toEqual(['/b'])
  })

  it('sends a FormData without a File through fetch even with a progress callback', async () => {
    setup()
    const urls: string[] = []
    globalThis.fetch = (async (url: string) => {
      urls.push(url)
      return Response.json({ ok: true, data: 3 })
    }) as unknown as typeof fetch
    const fd = new FormData()
    fd.set('note', 'hi')
    expect(await actionStub('/c')(fd, () => {})).toEqual({ ok: true, data: 3 })
    expect(urls).toEqual(['/c'])
  })

  it('passes no progress callback to the action until progress is read', async () => {
    const seen: unknown[] = []
    const act = Object.assign((_input: unknown, onProgress?: unknown) => {
      seen.push(typeof onProgress)
      return Promise.resolve({ ok: true as const, data: 1 })
    }, { url: '/d', toString: () => '/d' })
    const form = useAction(act)
    await form.submit({})
    expect(form.progress.value).toBe(0)
    await form.submit({})
    expect(seen).toEqual(['undefined', 'function'])
  })

  it('forwards AbortSignal to fetch() so resource(source, serverAction) aborts stale action requests (#384)', async () => {
    const signals: (AbortSignal | undefined)[] = []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined)
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        setTimeout(() => resolve(Response.json({ ok: true, data: signals.length })), 50)
      })
    }) as unknown as typeof fetch

    const stub = actionStub<{ page: number }, number>('/_pru/action/list')
    const ac = new AbortController()
    const pending = stub({ page: 1 }, { signal: ac.signal })
    expect(signals).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)
    ac.abort()
    expect(signals[0]?.aborted).toBe(true)
    const abortedRes = await pending
    expect(abortedRes.ok).toBe(false)

    // Also works through resource(source, actionStub): changing source aborts the previous request.
    const { root } = await import('../src/reactivity/index')
    const { resource } = await import('../src/reactivity/resource')
    const page = signal(1)
    const r = root(() => resource(() => ({ page: page.value }), stub))
    expect(signals).toHaveLength(2)
    expect(signals[1]?.aborted).toBe(false)
    page.value = 2
    expect(signals[1]?.aborted).toBe(true)
    expect(signals).toHaveLength(3)
    await Bun.sleep(70)
    expect(r.value).toBe(3)
  })
})
