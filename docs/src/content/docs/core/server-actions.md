---
title: Server Actions
description: Unified Standard-Schema server actions that work as zero-JS progressive HTML forms, useAction() island forms, and typed RPCs with CSRF and bot protection.
section: core
order: 4
---

Define server mutations once with `action(schema, handler, options?)` from `prunelle/server`. It accepts any [Standard Schema](https://standardschema.dev) validator (Zod, Valibot, ArkType, TypeBox, or custom).

## Defining an action

Declare every action as a **top-level named export** so Prunelle can assign it a stable URL and strip its server code from client bundles:

```ts
// src/actions/preferences.ts
import { action } from 'prunelle/server'
import { z } from 'zod'

export const savePreferences = action(
  z.object({
    project: z.string().min(1),
    target: z.enum(['binary', 'static']),
  }),
  async (input, ctx) => {
    if (!ctx.locals.user)
      return ctx.deny(401, 'Sign in required')
    await db.save(ctx.locals.user.id, input)
    return { saved: true, project: input.project }
  },
)
```

Actions taking no input can omit the schema: `export const signOut = action(async ctx => ctx.redirect('/'))`.

`ctx.redirect()` stays on your site: a target on another origin throws, because a `?next=` read from the request would be an open redirect. For an address the app chose itself (a payment page, an identity provider), pass `{ external: true }`: `ctx.redirect(url, 303, { external: true })`. A call from an island follows a cross-site redirect only when it was made that way.

Inside the handler, `ctx` provides `request`, `url`, `params`, `cookies`, `locals`, `ip`, `requestId`, `redirect(location, status?)`, and `deny(status, message, fieldErrors?)`. Returning `ctx.redirect(path)` ends the action on that page, for a form posted without JS and for island code alike.

An action's URL is `fn.url`, a string, for the rare place that needs it as text: `<form action={fn}>` already writes it.

## Zero-JS progressive `<form>`

Pass the action directly to `<form action={savePreferences} method="post">`:

```tsx
import { getActionError } from 'prunelle/server'
import { savePreferences } from '../actions/preferences'

export default function SettingsPage({ locals }: { locals: Record<string, unknown> }) {
  const err = getActionError(locals)
  return (
    <form action={savePreferences} method="post">
      <input name="project" value={err?.values?.project ?? ''} />
      {err?.fieldErrors?.project && <p role="alert">{err.fieldErrors.project}</p>}
      <select name="target">
        <option value="binary">Single binary</option>
        <option value="static">Static HTML</option>
      </select>
      <button type="submit">Save</button>
    </form>
  )
}
```

No client JavaScript is shipped. Form fields are parsed, validated, and executed on the server:

- **Array & nested fields**: Fields declared as arrays in your schema always arrive as arrays — whether named `tags` or `tags[]`, and even when zero or one checkbox is checked or one option is selected. Dotted field names such as `name="address.city"` are parsed into nested objects (`{ address: { city } }`), matching `prunelle check` and SSR HTML5 constraints. A name cannot both hold a value and nest others: a post carrying `address` beside `address.city` answers `400` with the second one in `fieldErrors`, instead of handing the action a body with a field missing.
- **Validation error flash**: Failed HTML form submissions store `fieldErrors` and safe submitted `values` in a short-lived `HttpOnly` cookie and reply with a `303` redirect to the trusted `Referer`. Read and clear it on the next render with `getActionError(locals)`.
- **Errors tied to their fields**: After a failed submit, with or without JS, each `<input>`, `<select>` or `<textarea>` that `fieldErrors` names gets `aria-invalid="true"` and an `aria-describedby` pointing at the element of its form whose whole text is its message (RGAA 11.10 and 11.11). That element is the first one after the field, else the last one before it, so several fields saying "Required" each get their own; it is given an id if it has none. A field whose `aria-invalid` the app or `@prunellejs/ui`'s `Field` set is left alone. The next submit takes the marks away. A page with an island form loads this code only when a submit fails.
- **Which values come back**: only the fields your schema declares are flashed, and never one that reads as a secret (password, token, card, `format: "password"`). A schema with no JSON Schema output declares none: pass `{ flashFields: ['project', 'target'] }` as the third argument to `action()` to name them, which also overrides the filter. The cookie is signed with `PRUNELLE_FORM_SECRET` or `AUTH_SECRET` (random per process when neither is set), so a forged one is ignored.

### Automatic HTML5 constraints & static checks (0 B JS)

When SSR renders `<form action={fn}>` (or an island `<form action={form.action}>` via `useAction(fn)`), Prunelle inspects `fn`'s Standard JSON Schema and automatically adds `required`, `minlength`/`maxlength`, `min`/`max`/`step`, `pattern`, and `type="email"|"url"|"number"` to matching `<input>`, `<select>`, and `<textarea>` controls whenever you did not already set that attribute.

`prunelle check` and `prunelle build` also catch unknown field names (suggesting the closest schema key; a schema that takes extra keys, such as `z.looseObject`, `.catchall()` or `patternProperties`, accepts the names it lets through), missing required schema fields, and `<select>` options outside a schema enum. A control belongs to the form named by its `form="id"` attribute, as in the browser: `<input name="email" form="f1" />` outside `<form id="f1">` counts as a field of that form, and a control inside a form that points at another form's id does not. Schema libraries without JSON Schema output emit one warning naming the library.

### Public form protection (`protect`)

Protect public forms (contact forms, sign-up, comments) without third-party CAPTCHAs by passing `protect` as the third argument to `action()` (or top-level `rateLimit` for rate limiting alone):

```ts
export const sendMessage = action(
  contactSchema,
  async (input) => { /* ... */ },
  {
    protect: {
      rateLimit: { max: 3, windowMs: 60_000 },
      honeypot: true,
      minTime: 1500,
    },
  },
)
```

Prunelle injects the hidden honeypot input and HMAC-signed `_pru_ts` timestamp (bound to the action URL) inside `<form action={fn}>` automatically (**0 B** JS), rejecting rate-limit bursts with `429` + `Retry-After` before body parsing and rejecting bots or instant submits with `400` (or flash + `303` for zero-JS forms) before the handler runs. Set `PRUNELLE_FORM_SECRET` (or `AUTH_SECRET`) in production when using `minTime` so signed timestamps survive restarts and work across instances (Prunelle logs a production warning when each `minTime` action is defined if neither is set; the signing key is derived from that secret with HKDF, so it is never the secret itself). The timestamp is signed on each request, so a page holding a `minTime` form is rendered by the server: `prunelle check` and `prunelle build` refuse one that exports `prerender = true` or `cache` (`action/min-time-frozen`), `prunelle build --static` refuses to export one, and `autoPrerender` skips it. For the same reason, a `minTime` form only an island renders in the browser (after a click, say) carries no timestamp and is refused: render it in the first render and hide it until needed (an island form the server renders keeps its fields through hydration), and `prunelle dev` logs this once per action. `prunelle check` warns on unguarded public form actions without `protect`, and `testApp().submit(action, fields)` fills a clean honeypot and aged timestamp automatically in tests.

### Body size cap (`maxBodySize`)

Every request body is capped by `maxRequestBodySize` (1 MiB by default). An action that takes more, an image upload say, or less, a login, passes its own cap in bytes as `maxBodySize`:

```ts
export const uploadTierImage = action(imageSchema, saveImage, { maxBodySize: 10 * 1024 * 1024 })
```

A body past it is refused with `413` before it is read whole, from `Content-Length` when the client sends one and as soon as the stream passes the cap when it does not. The cap belongs to that action alone: every other route and action keeps `maxRequestBodySize`, even when the server has to accept bigger bodies for this one. A cap that is not a positive whole number throws when the action is declared.

### Declarative cache & UI invalidation (`invalidates`)

Pass `invalidates` in `action()` options to declare which cached routes, prefixes, or tags should be dropped whenever the action succeeds:

```ts
export const publishPost = action(
  postSchema,
  async (input) => {
    await savePost(input)
    return { saved: true }
  },
  { invalidates: ['/posts', '/blog/*', { tag: 'post-lists' }] },
)
```

Targets are validated at action definition time with the same rules as `invalidateCache()`. When the action succeeds (over JSON RPC, a zero-JS HTML form submit, or a programmatic server call), Prunelle drops matching `RouteCache` entries before answering; validation failures, `ctx.deny()`, and thrown errors never trigger invalidation. On JSON success, the server also emits an `x-pru-invalidates` header so the browser dispatches a `pru:invalidate` event and refreshes matching `<Region>`s (by tag name or current path) or `@prunellejs/spa` views automatically.

## Progressive island forms (`useAction`)

For inline pending states, field errors, and instant feedback inside an island — while still working before hydration or without JS — wire `useAction(fn, options?)` from `prunelle`:

```tsx
import { useAction } from 'prunelle'
import { savePreferences } from '../actions/preferences'

export function PreferencesForm() {
  const form = useAction(savePreferences, { reset: true })

  return (
    <form action={form.action} method="post" onSubmit={form.onSubmit}>
      <input name="project" />
      {form.fieldErrors.value.project && <p role="alert">{form.fieldErrors.value.project}</p>}
      <select name="target">
        <option value="binary">Single binary</option>
        <option value="static">Static HTML</option>
      </select>
      <button type="submit" disabled={form.pending.value}>
        {form.pending.value ? 'Saving…' : 'Save'}
      </button>
      {form.data.value && <p>Saved {form.data.value.project}</p>}
    </form>
  )
}
```

`useAction()` returns `{ pending, error, fieldErrors, data, progress, action, onSubmit, submit, reset }`, where `pending`, `error`, `fieldErrors`, `data`, and `progress` are `ReadonlySignal`s. You can also pass `onSuccess` and `onError` callbacks.

`progress` is the fraction uploaded, from 0 to 1, of a submit whose `FormData` holds a `File`, so `<progress value={form.progress.value} />` shows an upload. It is 0 otherwise and again once the submit ends. Such a submit is sent by a small module, because `fetch` reports no upload progress. The browser fetches it at the first submit of a form whose `progress` the page reads, and every other submit still goes through `fetch`: a page that never reads `progress` carries almost none of it.

### Showing the change before the server answers

`optimistic` changes the page as the request leaves. It receives the input (the form's `FormData` when submitted through `onSubmit`) and writes signals or stores as usual:

```tsx
import { signal, useAction } from 'prunelle'
import { addNote } from '../actions/notes'

export function Notes(props: { notes: string[] }) {
  const notes = signal(props.notes)
  const form = useAction(addNote, {
    reset: true,
    optimistic: (input) => {
      const body = input instanceof FormData ? String(input.get('body')) : input.body
      notes.value = [...notes.value, body]
    },
  })
  // ...
}
```

Every signal and store write it makes is recorded. If the action answers `{ ok: false }` or the request fails, those writes are undone before `onError` runs, and `error` and `fieldErrors` say why. A form ignores a second submit while its first is pending, but several forms can each have a change in flight: a failed one is undone alone: the changes made after it are made again over what is left, so a note added later stays. `optimistic` must be synchronous: one returning a promise throws, since writes after its `await` could not be undone.

## Typed RPC from islands

You can also call any exported action directly as an async function from an island. Prunelle strips all server code and ships a tiny RPC stub:

```tsx
import { signal } from 'prunelle'
import { savePreferences } from '../actions/preferences'

export function QuickSave() {
  const status = signal('')
  const onSave = async () => {
    const res = await savePreferences({ project: 'orbit', target: 'binary' })
    status.value = res.ok ? `Saved ${res.data.project}` : res.error
  }
  return <button type="button" onClick={onSave}>{status.value || 'Save'}</button>
}
```

Every call resolves to an `ActionResult`: `{ ok: true, data }` or `{ ok: false, status, error, fieldErrors?, issues? }` (network failures return `status: 0`). Pass a `FormData` object to upload files. If the action returns a redirect, the browser navigates there.

## Calls from server code

A route, `load()`, middleware, or another action can call an action directly inside a request. It validates the input, runs the action's folder `_middleware.ts` chain, and returns the same `ActionResult`:

```ts
// src/routes/api/notes.ts
import type { RequestContext } from 'prunelle/server'
import { addNote } from '../../actions/notes'

export async function POST(ctx: RequestContext) {
  const res = await addNote({ title: 'From the API' })
  return res.ok ? ctx.json(res.data) : ctx.json(res, { status: res.status })
}
```

Calling an action outside an active request (at module top level or from a timer) throws and names the action. In tests, submit it with `app.submit(action, input)`.

## Middleware & CSRF order

Every action `POST` executes in this order:

1. **CSRF check** (`Origin` / `Sec-Fetch-Site`) — cross-site requests fail with `403` before middleware runs or the body is parsed.
2. **Body size limit** (`maxRequestBodySize`, default `1 MiB`) — oversized payloads fail with `413`.
3. **Middleware** — global plugin middleware, then `_middleware.ts` files in the action's directory chain.
4. **Rate limit** (`rateLimit` / `protect.rateLimit`) — enforced before body parsing, honeypot/`minTime` checks, and schema validation so invalid floods cannot bypass throttling.
5. **Body parsing, honeypot/`minTime` checks, schema validation & handler**.

<Callout title="Behind a reverse proxy" tone="info">
Set `trustProxy: true` (or the hop count, such as `2` behind a CDN + nginx) in `prunelle.config.ts` so CSRF origin checks honor `X-Forwarded-Proto` and `X-Forwarded-Host`. See [Configuration & Security](/docs/core/configuration-and-security).
</Callout>
