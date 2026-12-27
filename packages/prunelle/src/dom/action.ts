// Tiny client-side action stub (~300 B gzip, 0 B when no island imports an action).

import type { ReadonlySignal, Signal } from '../reactivity/index'
import type { ActionResult, ServerAction } from '../server/action'
import { batch, recordWrites, signal } from '../reactivity/index'

export interface ClientActionOptions {
  signal?: AbortSignal | undefined
  onProgress?: ((fraction: number) => void) | undefined
}

export interface ClientAction<Input, Output> {
  /** A FormData input is sent as multipart, so it can carry files; `onProgress` is called with the fraction uploaded (0 to 1) when it holds a `File`. */
  (input: Input | FormData, options?: ((fraction: number) => void) | ClientActionOptions): Promise<ActionResult<Output>>
  readonly url: string
  toString(): string
}

export interface UseActionOptions<Output, Input = unknown> {
  /** Changes the page as the request leaves, by writing signals or stores: the writes are undone if the action fails. */
  optimistic?: ((input: Input | FormData) => void) | undefined
  /** Reset the submitted `<form>` element after a successful submission (default: false). */
  reset?: boolean | undefined
  /** Called with the typed action `data` when the action succeeds (`res.ok === true`). */
  onSuccess?: ((data: Output, form?: HTMLFormElement) => void | Promise<void>) | undefined
  /** Called when the action fails (`res.ok === false`). */
  onError?: ((result: Extract<ActionResult<Output>, { ok: false }>) => void) | undefined
}

export interface ActionForm<Input, Output> {
  readonly pending: ReadonlySignal<boolean>
  readonly error: ReadonlySignal<string>
  readonly fieldErrors: ReadonlySignal<Record<string, string>>
  readonly data: ReadonlySignal<Output | undefined>
  /** The fraction uploaded (0 to 1) of a submit whose FormData holds a `File`; 0 otherwise, and again when the submit ends. */
  readonly progress: ReadonlySignal<number>
  /** Action URL for progressive `<form action={form.action} method="post">` (or pass the action directly). */
  readonly action: string
  /** Progressive `<form onSubmit={form.onSubmit}>` handler that submits `FormData` via fetch when JS is loaded. */
  readonly onSubmit: (event: SubmitEvent & { currentTarget: HTMLFormElement }) => Promise<ActionResult<Output> | undefined>
  /** Imperatively submit typed input or `FormData` while tracking `pending`, `error`, `fieldErrors`, and `data`. */
  submit(input: Input | FormData, form?: HTMLFormElement): Promise<ActionResult<Output> | undefined>
  /** Clears `error`, `fieldErrors`, and `data`. */
  reset(): void
}

const errMsg = (e: unknown): string => e instanceof Error ? e.message : String(e)
const fail = (status: number, error: string) => ({ ok: false as const, status, error })
const clearPrefetch = (): void => (globalThis as { __pruCP?: () => void }).__pruCP?.()

// An optimistic change: `r` makes it, `u` holds the undos of its last run, `d` is set once its action succeeded. The names are short because they ship to the browser.
interface Change { readonly r: () => void, u: (() => void)[], d?: boolean }

// The optimistic changes of the page still in flight, oldest first. One that fails is undone with every change made after it, which are then made again over what is left, so each keeps only its own effect.
const changes: Change[] = []

function undo(change: Change): void {
  for (const restore of change.u.reverse())
    restore()
}

function apply(change: Change): void {
  let ret: unknown
  try {
    ret = recordWrites(change.r, change.u = [])
  }
  catch (err) {
    undo(change)
    throw err
  }
  // Writes after an await would land outside the recording and never be undone.
  if (ret instanceof Promise) {
    undo(change)
    throw new Error('prunelle: useAction\'s `optimistic` returned a promise: change the page synchronously, and await in `onSuccess`.')
  }
}

function settle(change: Change, ok: boolean, keep?: boolean): void {
  if (!(change.d = ok)) {
    batch(() => {
      const later = changes.splice(changes.indexOf(change)).reverse()
      later.forEach(undo)
      later.pop()
      for (const again of later.reverse()) {
        try {
          apply(again)
          changes.push(again)
        }
        catch (err) {
          console.error('[prunelle] optimistic replay failed:', err)
        }
      }
    })
  }
  else if (!keep) {
    // Once `onSuccess` will reconcile confirmed state, never undo it or replay this stale draft over it if an earlier concurrent action fails.
    const i = changes.indexOf(change)
    if (i >= 0)
      changes.splice(i, 1)
  }
  // A change that succeeded without `onSuccess` is kept for replay until no earlier one can fail.
  while (changes[0]?.d)
    changes.shift()
}

declare const PRUNELLE_FIELD_MARKS: string | undefined
// The XHR sender of an upload is fetched only when the app reads `progress`: the client build names its file through `PRUNELLE_UPLOAD`.
declare const PRUNELLE_UPLOAD: string | undefined

const loadActionAside = (): Promise<typeof import('./field-marks')> =>
  typeof PRUNELLE_FIELD_MARKS === 'undefined' ? import('./field-marks') : import(PRUNELLE_FIELD_MARKS) as Promise<typeof import('./field-marks')>

// The fields of a failed submit tied to their messages, and undone at the next submit, by a module fetched only then: the client build names its file through `PRUNELLE_FIELD_MARKS`.
const markFields = (form: HTMLFormElement, errors?: Record<string, string>): Promise<void> =>
  loadActionAside().then(m => m.markFields(form, errors))

/** Reactive progressive-enhancement form controller for a Prunelle server `action()`. */
export function useAction<Input, Output>(
  action: ClientAction<Input, Output> | ServerAction<Input, Output>,
  options: UseActionOptions<Output, Input> = {},
): ActionForm<Input, Output> {
  const pending = signal(false)
  const error = signal('')
  const fieldErrors = signal<Record<string, string>>({})
  const data = signal<Output | undefined>(undefined)
  // Made at the first read, so a page that never shows the progress carries no signal for it.
  let progress: Signal<number> | undefined

  const set = (p: boolean, e = '', f: Record<string, string> = {}) => batch(() => {
    pending.value = p
    error.value = e
    fieldErrors.value = f
  })

  const submit = async (input: Input | FormData, formEl?: HTMLFormElement): Promise<ActionResult<Output> | undefined> => {
    if (pending.peek())
      return undefined
    const optimistic = options.optimistic
    const change: Change | undefined = optimistic && { r: () => optimistic(input), u: [] }
    if (change) {
      apply(change)
      changes.push(change)
    }
    set(true)
    try {
      if (formEl?.querySelector('[data-pru-err]'))
        await markFields(formEl)
      let res: ActionResult<Output>
      try {
        res = await (action as ClientAction<Input, Output>)(input, progress && (f => progress!.value = f))
      }
      catch (err) {
        res = fail(0, errMsg(err))
      }
      if (change)
        settle(change, res.ok, !options.onSuccess)
      if (!res.ok) {
        set(false, res.error, res.fieldErrors)
        if (formEl && res.fieldErrors)
          await markFields(formEl, res.fieldErrors)
        options.onError?.(res)
        return res
      }
      clearPrefetch()
      if (options.reset && formEl)
        formEl.reset()
      if (options.onSuccess) {
        data.value = res.data
        await options.onSuccess(res.data, formEl)
        pending.value = false
      }
      else {
        batch(() => {
          data.value = res.data
          pending.value = false
        })
      }
      return res
    }
    finally {
      if (pending.peek())
        pending.value = false
    }
  }

  return {
    pending,
    error,
    fieldErrors,
    data,
    get progress() {
      return progress ??= signal(0)
    },
    get action() {
      const u = action.url || String(action)
      if ('__pruAction' in action)
        (globalThis as { __pruAct?: (url: string, act: unknown) => void }).__pruAct?.(u, action)
      return u
    },
    onSubmit(event) {
      event.preventDefault()
      const formEl = event.currentTarget
      return submit(new FormData(formEl, event.submitter), formEl)
    },
    submit,
    reset() {
      batch(() => {
        set(pending.peek())
        data.value = undefined
      })
    },
  }
}

function isSameDocHash(to: string): boolean {
  if (to.startsWith('#'))
    return true
  if (!to.includes('#') || typeof location.href !== 'string')
    return false
  try {
    const cur = new URL(location.href)
    const next = new URL(to, cur)
    return next.origin === cur.origin && next.pathname === cur.pathname && next.search === cur.search
  }
  catch {
    return false
  }
}

export function actionStub<Input = unknown, Output = unknown>(url: string): ClientAction<Input, Output> {
  const call = (async (input: Input | FormData, opts?: ((fraction: number) => void) | ClientActionOptions): Promise<ActionResult<Output>> => {
    const isFn = typeof opts == 'function'
    const onProgress = isFn ? opts : opts?.onProgress
    const signal = isFn ? undefined : opts?.signal
    const isForm = typeof FormData !== 'undefined' && input instanceof FormData
    const headers: Record<string, string> = { 'accept': 'application/json', 'x-pru-action': '1' }
    if (!isForm)
      headers['content-type'] = 'application/json'
    let res: Response
    try {
      const init: RequestInit = { method: 'POST', headers, body: isForm ? input : input === undefined ? '{}' : JSON.stringify(input), redirect: 'manual', ...(signal && { signal }) }
      res = await (typeof onProgress == 'function' ? (typeof PRUNELLE_UPLOAD === 'undefined' ? import('./upload') : import(PRUNELLE_UPLOAD) as Promise<typeof import('./upload')>).then(m => m.upload(url, init, onProgress)) : fetch(url, init))
    }
    catch (err) {
      return fail(0, errMsg(err))
    }

    if (res.type === 'opaqueredirect')
      return fail(0, 'Unexpected redirect')

    const h = res.headers
    const to = h.get('x-pru-redirect') || (res.status > 299 && res.status < 400 && h.get('location')) || (res.redirected && res.url)
    if (to) {
      if (typeof location !== 'undefined') {
        try {
          if (typeof location.href === 'string' && h.get('x-pru-redirect-external') !== '1' && new URL(to, location.href).origin !== new URL(location.href).origin)
            throw new Error('Redirect to another site refused')
          location.assign(to)
        }
        catch (err) {
          return fail(0, errMsg(err))
        }
        if (isSameDocHash(to))
          return { ok: true, data: undefined as Output }
        // A navigation unloads the page first; when none happens (a refused prompt, a download) the caller gets an error instead of waiting forever.
        return new Promise<ActionResult<Output>>(resolve => setTimeout(() => resolve(fail(0, 'Navigation did not complete')), 10000))
      }
      return fail(res.status || 302, to)
    }

    try {
      const b = await res.json() as Record<string, unknown> | null
      if (b && typeof b === 'object') {
        if (b.ok === true) {
          clearPrefetch()
          const inv = h.get('x-pru-invalidates')
          if (inv)
            void loadActionAside().then(m => m.inv(inv))
          return b as unknown as ActionResult<Output>
        }
        if (b.ok === false && typeof b.error === 'string')
          return { ...b, status: typeof b.status === 'number' ? b.status : res.status } as ActionResult<Output>
        const m = typeof b.error === 'string' ? b.error : typeof b.message === 'string' ? b.message : ''
        if (m)
          return fail(res.status, m)
      }
    }
    catch {}
    return fail(res.status, res.statusText || `HTTP ${res.status}`)
  }) as unknown as ClientAction<Input, Output>

  Object.defineProperties(call, {
    url: { value: url, enumerable: true },
    toString: { value: () => url, enumerable: false },
  })
  return call
}
