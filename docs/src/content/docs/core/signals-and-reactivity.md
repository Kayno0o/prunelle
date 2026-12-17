---
title: Signals & Reactivity
description: Fine-grained push-pull signals with .value, glitch-free computed values, effects, context, hydration-safe IDs, O(1) selector, deep stores, async data with resource, and JSX rules.
section: core
order: 1
---

Prunelle's reactivity kernel (`prunelle`) uses a push-pull doubly-linked-list dependency graph. With `"sideEffects": false`, unused helpers tree-shake to **0 bytes**.

## Core primitives

```tsx
import { batch, computed, onCleanup, onMount, signal } from 'prunelle'

export function Counter({ step = 1 }: { step?: number }) {
  const count = signal(0)
  const doubled = computed(() => count.value * 2)

  onMount(() => {
    const id = setInterval(() => { count.value += step }, 1000)
    onCleanup(() => clearInterval(id))
  })

  return (
    <div>
      <p>{count.value} × 2 = {doubled.value}</p>
      <button type="button" onClick={() => batch(() => { count.value += step })}>
        +{step}
      </button>
    </div>
  )
}
```

| Primitive | Purpose |
| :--- | :--- |
| `signal(initial, { equals? })` | Reactive cell. Read and write via `.value`; read without subscribing via `.peek()`. Pass `{ equals }` to override `Object.is`. |
| `computed(fn, { equals? })` | Lazy, memoized, glitch-free derived signal. Pass `{ equals }` to override `Object.is`. |
| `effect(fn)` | Runs whenever tracked dependencies change. Return a cleanup function if needed. Skipped during SSR so timers and requests never outlive a response; derive rendered values with `computed`. |
| `batch(fn)` | Coalesces multiple signal writes into a single flush. |
| `untrack(fn)` | Reads signals without subscribing the enclosing computation. |
| `onMount(fn)` | Runs in the browser after the component's elements attach to the document. Return a cleanup function if needed. |
| `onCleanup(fn)` | Runs when the enclosing component or effect is disposed. |
| `root(dispose => ...)` | Creates an isolated disposal scope. |
| `getOwner()` | Returns the current reactive disposal owner (or `undefined`). |
| `runWithOwner(owner, fn)` | Runs `fn` inside a previously captured owner (e.g. after an `await` or timer) so effects and cleanups dispose with it. |

## Island helpers (`linked`, `persisted`, `listen`, `every`)

These four wait for the browser and end with the island, so the server render never touches `window` or storage. An island that does not import them ships none of their bytes.

```tsx
import { every, linked, listen, persisted, signal } from 'prunelle'

export function Editor({ title }: { title: string }) {
  const draft = linked(() => title) // the island may write it; a new `title` prop replaces it
  const theme = persisted.local('theme', 'light') // JSON in localStorage; `.session` for sessionStorage
  const width = signal(0)
  const seconds = signal(0)
  listen(() => window, 'resize', () => { width.value = window.innerWidth })
  every(1000, () => { seconds.value++ })
  return (
    <section data-theme={theme.value}>
      <input value={draft.value} onInput={e => draft.value = e.currentTarget.value} />
      <p>{width.value} px, open for {seconds.value} s</p>
    </section>
  )
}
```

- **`linked(() => source, { equals? })`** returns a signal that starts as `source()`, takes your writes, and takes `source()` again when what it reads changes. Your own write wins until then; a prop that changes to the value it already had changes nothing.
- **`persisted.local(key, initial)`** and **`persisted.session(key, initial)`** return a signal. The server render and the hydration use `initial`, so the markup matches; once the island mounts, the stored value applies. Values are JSON. Text that does not parse, a value of another JSON shape than `initial` (an array for an object, a string for a number), or storage the browser refuses leaves `initial`. Nothing is written until the value first differs from `initial`, and a write the browser refuses is dropped.
- **`persisted.cookie(name, initial, options?)`** returns an SSR-safe cookie-backed signal. During SSR it reads the active request's cookie (isolated per request even when declared at module top level); in the browser it initializes synchronously from `document.cookie` so hydration matches with no flash. String values are stored raw (`theme=dark`, matching `cookies.get('theme')` in `_layout.tsx`); other types use JSON with the same shape check as `persisted.local`. Writes update `document.cookie` (`Path=/; Max-Age=31536000; SameSite=Lax` by default; `Secure` on HTTPS or `sameSite: 'none'`; options accept `maxAge`, `path`, `domain`, `sameSite`, `secure`, `encode`, and `decode`) and notify other islands reading the same cookie name on the page. Writing `undefined` expires the cookie.
- **`listen(target, type, handler, options?)`** adds an event listener when the island mounts and removes it when the island is removed. The target is an `EventTarget` or a function returning one, so `() => window` is not read on the server.
- **`every(ms, fn)`** runs `fn` on an interval from mount until the island is removed.

## Compiler-safe prop destructuring

Destructuring props in Prunelle stays reactive. The compiler rewrites reads of destructured props inside client components to live getter reads:

```tsx
export function Badge({ count = 0, label }: { count?: number, label: string }) {
  return <span>{label}: {count}</span>
}
```

A default that is more than a literal or a name (`items = []`, `id = useId()`) runs once per component call, as in plain TypeScript, so `items` stays the same array on every read. If a passed prop later becomes `undefined`, the default is evaluated then, once.

Only the parameter list is rewritten. `const { count } = props` in the body reads the props once, so a later change never reaches the component; `prunelle check` and the build warn about it in a component that runs in the browser, with the parameter form as the fix.

To let a child mutate parent state, pass the signal itself as a prop (`<Modal open={isOpen} />`). No `bind:` syntax is needed.

## Context & hydration-safe IDs (`useId`)

Share values down a component tree with `createContext()`, `<Ctx.Provider value={...}>` (or `provideContext(Ctx, value, fn)`), and `useContext(Ctx)`:

```tsx
import { createContext, useContext, useId } from 'prunelle'

const ThemeCtx = createContext<'light' | 'dark'>('light')

export function FieldHint({ text }: { text: string }) {
  const id = useId('hint') // Deterministic across SSR and island hydration
  const theme = useContext(ThemeCtx)
  return <p id={id} data-theme={theme}>{text}</p>
}
```

`useId(prefix = 'k')` produces matching IDs on the server and during browser hydration, scoped per SSR request and per island. A region answer (a swap, or Load more) adds a prefix of its own, so its ids never repeat one already in the document.

<Callout title="Context & island boundaries" tone="warning">
A context provided on the server does not cross into an island — reading it inside an island throws during SSR. Pass server values into islands as props instead; contexts provided *inside* an island work on both sides.
</Callout>

## Tree-shakable helpers (`selector`, `store`, `searchParam` & `resource`)

- **`selector(() => selectedId.value, fn?)`**: Turns O(N) row-highlight checks in large tables into **O(1)** updates. Only the previously selected and newly selected rows re-run. Pass a custom matcher `fn(key, value)` when matching is broader than `Object.is`.
- **`store(initial)` + `snapshot(s)` + `reconcile(target, next)`**: Deep proxy store for nested objects and arrays. `reconcile(target, next)` structurally diffs a plain payload into a store inside `batch()`, updating only changed keys and leaving unchanged nested signals untouched. Costs 0 bytes if unimported.
- **`searchParam(key, initial, options?)`** and **`patchSearchParams(patch, options?)`**: Reactive URL query parameters, costing 0 bytes if unimported. `searchParam` reads the active request's `ctx.url.searchParams` during SSR (per-request safe at module top level too) and `location.search` in the browser, parses strings, numbers, and booleans (or custom `{ parse, serialize }`), omits values equal to `initial` from the URL, and stays in sync across islands, `patchSearchParams()`, `popstate`, `pru:navigate`, and `pru:region`. Pass `{ mode: 'push' }` to push history entries instead of replacing them. `patchSearchParams(patch, { mode?, defaults? })` updates multiple query keys at once, removing `null`, `undefined`, `''`, and any key matching `defaults`.
- **`resource(source, fetcher, { initial? })`**: Async data in an island. See below.

## Loading data in an island (`resource`)

`resource` runs an async function in the browser and gives its result, its loading state and its error as signals. The source says what to load; each time it changes, the fetcher runs again and the run it replaces is aborted:

```tsx
import { resource, signal } from 'prunelle'

export function Posts() {
  const page = signal(1)
  const posts = resource(() => page.value, async (n, { signal }) => {
    const res = await fetch(`/api/posts?page=${n}`, { signal })
    return res.json() as Promise<{ title: string }[]>
  })
  return (
    <section>
      {posts.loading.value && <p>Loading</p>}
      {posts.error.value && <p role="alert">{posts.error.value.message}</p>}
      <ul>{(posts.value ?? []).map(post => <li key={post.title}>{post.title}</li>)}</ul>
      <button type="button" onClick={() => page.value++}>Next page</button>
    </section>
  )
}
```

- `posts.value` keeps the last result while the next run loads or fails, so the list does not flash empty. `posts.refetch()` re-evaluates the source and runs it again; `posts.mutate(next)` writes to `posts.value` directly (and rolls back cleanly when called inside `useAction({ optimistic })`). Stale `posts.error` clears as soon as a new run starts or the source becomes `undefined`.
- A late answer from a replaced run is dropped, even when the fetcher ignores `signal`. A source returning `undefined` waits: the run in progress is aborted and nothing starts.
- An action as the fetcher is called with the source as its input. `value` gets the action's typed `data`, and `error` its failure: `resource(() => ({ page: page.value }), listPosts)`.
- A fetcher given alone, `resource(async ({ signal }) => ...)`, runs once. It tracks nothing it reads, so put what it depends on in a source.
- It never runs on the server. The island renders its loading state, or `initial` when given one, such as data from the page's `load()`. The browser then keeps `initial` until the source changes, instead of fetching it a second time.
- It costs 0 B on pages that do not use it. The island in the example above ships 318 B more gzip than the same fetch written by hand in `onMount`, which has no error state and keeps late answers.

## Animating an element in and out (`animate`)

A conditional or a list row leaves the DOM the moment its signal changes, so nothing could animate it out. `ref={animate()}` on the element that comes and goes holds it until its animation ends:

```tsx
import { animate, signal } from 'prunelle'

export function Todos() {
  const todos = signal(['milk', 'bread'])
  return <ul>{todos.value.map(t => <li key={t} ref={animate('collapse')}>{t}</li>)}</ul>
}
```

- The effects are `'fade'` (the default), `'slide'`, `'scale'` and `'collapse'` (the row's height closes), keyframes, or a function of the element returning keyframes. They describe the enter; the leave plays them backwards. `animate('slide', { duration: 300, easing: 'ease-out' })` sets the duration (200 ms by default) and the timing.
- Elements already on the page when the island hydrates, or that a client-only island renders first, do not animate in. A leaving element is `inert`, so a click or a tab stop cannot reach it, and it stays in the DOM until the animation ends (at most the duration plus 100 ms; at once in a hidden tab, or when the same element comes back).
- With `prefers-reduced-motion: reduce` the element appears and goes at once.
- It costs 0 B on pages that do not use it: the code lives in `animate` and is bundled only where imported. On a page with a keyed list, the `ref` adds about 1.03 KB gzip (`bun run bench:weight`, bench-probes `/animate`: 8552 B against 7497 B for `/list`, the same list without it).

## JSX rules

Prunelle's compiler and runtime reject common React, Solid, and Astro habits that would otherwise fail silently:

- **Raw HTML**: Use `innerHTML={html}` with a string (or `raw(html)` from `prunelle/server`). Never pass `{ __html }`, never use `dangerouslySetInnerHTML`, never combine `innerHTML` with children, and never put it on a void element.
- **Events**: Use camelCase DOM names (`onClick`, `onDblClick`, `onKeyDown`). Lowercase (`onclick`), namespaced (`on:click`), `onDoubleClick`, `*Capture`, string handlers, and render-time assignments (`onClick={count.value++}`) fail compilation. On text `<input>` and `<textarea>`, `onChange` fires on blur like the DOM — the compiler warns to use `onInput` for every keystroke. `onFocus` and `onBlur` do not bubble; use `onFocusIn` and `onFocusOut` when delegating. For capture listeners or custom events, call `addEventListener` inside a `ref`.
- **Refs**: Always pass a callback: `ref={el => ...}`. Ref objects (`{ current }`) are refused.
- **Attributes & SVG**: Use `class` or `className` (never both; `class={true}` renders no class, on the server as in the browser), standard `value`/`checked` (never `defaultValue`/`defaultChecked`), kebab-case SVG attributes (`stroke-width`, `fill-opacity`), and boolean `{false}` (never `"false"`). `style` accepts either a CSS string or an object (`style={{ color: 'red' }}`); an object drops a declaration a browser would not read as one, so visitor data in a value cannot add others: a `;` or brace outside quotes and parentheses, a comment, a newline, an unclosed quote or parenthesis, `NaN` or `Infinity`, a key that is not a property name. HTML entities in string attributes decode like text (`title="Tom &amp; Jerry"` reads `Tom & Jerry`); only `innerHTML` strings stay as written.
- **Renderable values**: Promises, functions, raw signal objects, and plain objects throw in JSX text and attributes. Read `count.value` instead of passing `count`.
- **Signal reads in code**: Testing a local signal, `computed`, `resource`, or signal-valued hook field (`posts.loading`, `form.pending`, `live.status`) without `.value` (`if (count)`, `count ? a : b`, `!count`) fails compilation because a signal object is always truthy. So does `const { value } = count`, which reads once and stops tracking. Destructuring a `store()`, snapshotting `const x = count.value`, or a value derived from it such as `count.value * 2`, at a component's top level and rendering `{x}`, or mutating a destructured prop warns in browser-reachable components. A list `key` reading a row binding whose default is computed (`rows.map(({ tag = pick() }) => <li key={tag}>)`) warns too: the key evaluates that default apart from the row on every update, so key on a field of the item itself.
- **Conditional children**: `{cond && ...}`, `{a || ...}`, `{a ?? ...}` and `{cond ? a : b}` render a branch again when the condition turns truthy or falsy, not each time what it reads changes, and the condition, or the left side of `||` and `??`, runs once per change of what it reads. So an `<input>` in a branch keeps its DOM and its focus while the user types into the signal the condition reads, whether the branch is JSX, a helper call (`cond && field(form)`) returning an element, a fragment or an array, a component called as a function, or the children of a component. A branch still runs again when a signal it reads itself changes, as any child does: `{cond && count.value}` updates its text, and a helper reading `form.value` before the JSX it returns, or given `form.value.name` as an argument, rebuilds its input on each keystroke. Keep those reads inside the returned JSX (`value={form.value.name}`), or write a component as `<Field value={form.value.name} />`; the compiler warns on such a call when the signal is one the component declares.
- **Effects**: `effect(async () => ...)` fails compilation. An effect tracks only reads before the first `await` and expects a cleanup function, not a Promise. Start async work inside a plain effect.
- **Other frameworks' primitives**: `import { useState } from 'react'`, `createSignal` from `solid-js`, `ref` from `vue`, `onDestroy` from `svelte` and the like fail compilation with the prunelle name to write (`signal()`, `computed()`, `effect()`, `onMount()`, `store()`). `prunelle check` also names an import that resolves to no file or package, with its file and line, where `prunelle build` would only say to run `bun install`.
- **Astro, Vue and Svelte markup**: `<slot />` fails compilation and points at `children` (or a named prop for a named slot), and a `---` frontmatter block at the top of a file fails with a message naming it. A file that skipped the compiler throws `prunelle: <div> reached the JSX runtime` where it used to render nothing.
- **Directives**: `'use client'` and `'use server'` fail compilation. Interactive components become islands automatically, and server mutations use `action()`.
- **URL & spread safety**: Literal `javascript:`, `vbscript:`, and non-image `data:` URLs trigger a compiler warning and are stripped. `{...spread}` also drops `on*` handlers, `innerHTML`, `srcdoc`, and `javascript:`/`vbscript:` URLs during SSR.
- **Spread children**: An element with a spread and no JSX children of its own renders the spread's `children`, on the server and in an island, so a wrapper written `<button type="button" {...props} />` shows what its caller nests in `<Button>Save</Button>`. JSX children or `innerHTML` on the element win over the spread's, and `<textarea>`, `<select>`, `<script>` and `<style>` never take them.
