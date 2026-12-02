---
title: Coming from Next.js
description: What each concept of the Next.js app router becomes in Prunelle, one page with a form moved over, and the Next habits the compiler refuses.
section: getting-started
order: 5
---

The Next.js app router renders on the server by default and marks the components that run in the browser with `'use client'`. Prunelle starts from the same split and drops the markers: a page is server code unless a component in it uses state or a handler, and that component becomes an island on its own. A static page ships 0 KB of JavaScript, where a Next page always ships React.

## Concepts side by side

| Next.js app router | Prunelle |
| --- | --- |
| `app/page.tsx`, `app/blog/[slug]/page.tsx` | `src/routes/index.tsx`, `src/routes/blog/[slug].tsx` |
| `layout.tsx` | `_layout.tsx`, which receives `children` and wraps every page under its folder |
| `(group)` folders, `[...slug]`, `[[...slug]]` | the same folders and brackets |
| Server Components fetching in an `async` component | an `async` default export, or `export async function load(ctx)` read as `data` |
| `'use client'` | delete it: a component using `signal()`, `onMount()` or a handler is an island |
| `useState`, `useMemo`, `useEffect` | `signal()`, `computed()`, `onMount()` or `effect()` (see [Signals & Reactivity](/docs/core/signals-and-reactivity)) |
| `loading.tsx`, `<Suspense>` | `<Suspense fallback={…}>` around one async component, streamed with no JavaScript |
| `error.tsx` | `_error.tsx`, server-only, which receives `{ error }` |
| `not-found.tsx` and `notFound()` | `_404.tsx` and `notFound()` from `prunelle/server`, returned from `load()` |
| Server Actions in a `'use server'` file | `export const save = action(schema, async (input, ctx) => …)` from `prunelle/server` |
| `<form action={save}>` | `<form action={save} method="post">`, which works with JavaScript off |
| `useActionState`, `useFormStatus` | `useAction(save)`: `pending`, `error`, `fieldErrors` and `data` as signals |
| Route handlers, `app/api/feed/route.ts` exporting `GET(request)` | `src/routes/api/feed.ts` exporting `GET(ctx)`, which returns a `Response` |
| `middleware.ts` with a `matcher` | `_middleware.ts` in the folder it guards, run outer to inner |
| `generateStaticParams()` | `export const prerender = true` and `export function paths()` returning the URLs |
| `export const revalidate = 60` | `export const cache = '60s'`: served from memory, rendered again in the background once stale |
| `revalidatePath()`, `revalidateTag()` | `invalidateCache('/blog', { tag: 'posts' })` from `prunelle/server`, with `cache: { maxAge, tags }` on the route |
| `metadata`, `generateMetadata()` | `<Head><title>…</title></Head>` in the page, or `@prunellejs/seo` for the defaults |
| `cookies()`, `headers()` | `ctx.cookies`, `ctx.request.headers` |
| `redirect()` | `return ctx.redirect('/login')` |
| `next/link` | `<a href>`: the browser prefetches same-site links on press through Speculation Rules |
| `next/image` | `<Picture>` from `@prunellejs/images` |
| `next start`, `output: 'standalone'` | `prunelle build`, then `prunelle start`, or one binary with `--compile` |
| `output: 'export'` | `prunelle build --static` |

A Next server action is any exported function of a `'use server'` file. A Prunelle action is a value made by `action()`, exported by name, and its schema validates the form before the handler runs. Zod schemas work unchanged: Prunelle takes any [Standard Schema](https://standardschema.dev) validator.

## One page moved over

A guestbook in Next: a server component lists the entries, a server action adds one, and a client component shows the pending state.

```tsx
// app/guestbook/page.tsx
import { addEntry } from './actions'
import { SubmitButton } from './submit-button'
import { db } from '@/lib/db'

export const revalidate = 60

export default async function Guestbook() {
  const entries = await db.entries.latest()
  return (
    <>
      <ul>{entries.map(e => <li key={e.id}>{e.text}</li>)}</ul>
      <form action={addEntry}>
        <input name="text" required />
        <SubmitButton />
      </form>
    </>
  )
}
```

```ts
// app/guestbook/actions.ts
'use server'
import { revalidatePath } from 'next/cache'
import { db } from '@/lib/db'

export async function addEntry(form: FormData) {
  await db.entries.add(String(form.get('text')))
  revalidatePath('/guestbook')
}
```

```tsx
// app/guestbook/submit-button.tsx
'use client'
import { useFormStatus } from 'react-dom'

export function SubmitButton() {
  const { pending } = useFormStatus()
  return <button disabled={pending}>Sign</button>
}
```

In Prunelle, the action lives in a file of its own and its schema replaces the hand-read `FormData`:

```ts
// src/actions/guestbook.ts
import { action, invalidateCache } from 'prunelle/server'
import { z } from 'zod'
import { db } from '../db'

export const addEntry = action(z.object({ text: z.string().min(1).max(500) }), async ({ text }) => {
  await db.entries.add(text)
  await invalidateCache('/guestbook')
})
```

The page renders on the server, and its `cache` takes the place of `revalidate`:

```tsx
// src/routes/guestbook.tsx
import { addEntry } from '../actions/guestbook'
import { SignForm } from '../components/SignForm'
import { db } from '../db'

export const cache = '60s'

export default async function Guestbook() {
  const entries = await db.entries.latest()
  return (
    <>
      <ul>{entries.map(e => <li key={e.id}>{e.text}</li>)}</ul>
      <SignForm />
    </>
  )
}
```

The form shows its pending state with `useAction`, which makes it an island:

```tsx
// src/components/SignForm.tsx
import { useAction } from 'prunelle'
import { addEntry } from '../actions/guestbook'

export function SignForm() {
  const form = useAction(addEntry, { reset: true })
  return (
    <form action={form.action} method="post" onSubmit={form.onSubmit}>
      <label for="text">Your message</label>
      <input id="text" name="text" />
      <button type="submit" disabled={form.pending.value}>Sign</button>
      {form.fieldErrors.value.text && <p role="alert">{form.fieldErrors.value.text}</p>}
    </form>
  )
}
```

The page renders the input as `<input id="text" name="text" required minlength="1" maxlength="500">`: Prunelle reads the limits from the schema, so the browser checks the field before anything is sent. With JavaScript off, the same form posts to the action and the page comes back with the error under the field.

## What the compiler refuses

These Next habits stop the build with the Prunelle spelling, and each error links back to this page:

- `'use client'` and `'use server'`;
- `getStaticProps`, `getServerSideProps` and `getInitialProps` exported by a route (the error says to export `load()`);
- `generateStaticParams` (the error says to export `paths()`);
- `metadata` and `generateMetadata` (the error says to render `<Head>`);
- `revalidate` (the error says to export `cache`);
- a hook imported from `react`, such as `useState` or `useEffect` (the error names the Prunelle function).

`prunelle check` reports them all at once, with the file and line of each.
