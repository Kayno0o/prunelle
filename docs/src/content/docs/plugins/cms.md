---
title: "@prunellejs/cms"
description: Schema-driven, dev-only CMS for @prunellejs/content Markdown collections with 0 B impact on public pages and full no-JS form support.
section: plugins
order: 10
---

`@prunellejs/cms` turns your existing `@prunellejs/content` collections into a local, schema-driven editor mounted at `/_pru/cms` during `prunelle dev`. You never declare a field twice: forms, coercion, and validation are derived directly from each collection's Standard Schema.

## Setup

Register `cms()` after `content()` in `prunelle.config.ts`:

```ts
// prunelle.config.ts
import { cms } from '@prunellejs/cms'
import { content } from '@prunellejs/content'
import { defineConfig } from 'prunelle/config'

export default defineConfig({
  plugins: [
    content(),
    cms({
      // Optional access guard (runs on every CMS route and gates in-page overlay injection)
      guard: ctx => Boolean(ctx.locals.user),
      // Optional custom mount path (default: '/_pru/cms')
      basePath: '/_pru/cms',
      // Dev-only Shadow DOM in-page editing overlay (default: true)
      inline: true,
    }),
  ],
})
```

### Guard behavior

The guard is optional while `prunelle dev` listens on loopback, its default. With `prunelle dev --host` on an address other machines reach (`0.0.0.0`, a LAN address), the CMS refuses to start without one, since anyone on the network could otherwise read drafts and write content files.

If `guard` is provided, it runs on every CMS route:

- Returning `true` allows the request.
- Returning `false` responds with `403 Forbidden`.
- Returning a `Response` (for example, `ctx.redirect('/login')`) returns that response directly.

## In-page editing (dev-only)

By default (`inline: true`), any dev page that renders a file-backed `@prunellejs/content` collection automatically receives a Shadow DOM editing overlay — **with zero CMS imports or wrapper components in your route files**:

- **Automatic page-to-entry binding**: `@prunellejs/content` tracks entries read via `.get()` and `.all()` during each dev request (ordering the primary `.get()` entry first) and wraps rendered `entry.html` in zero-impact HTML comment anchors (`<!--pru-cms:...-->`) that never affect CSS selectors or layout.
- **Edit on page (`Alt+Shift+E`)**: highlights matched frontmatter string fields (`title`, `summary`, nested `author.name`, etc.) and the rendered Markdown body. Click any text field to edit it directly in place (`Enter` or Save writes to the `.md` file; invalid values show Standard Schema `422` errors right beside the field).
- **Docked slide-over panel**: switch between the full schema-driven **Frontmatter** form (live-updating matched text on the page) and the **Markdown body** editor (live-updating the actual page prose between the comment anchors via `POST /_pru/cms/_preview` as you type). Press `Cmd/Ctrl+S` or **Save changes** to validate and write the `.md` file.
- **Zero leakage**: Shadow DOM + same-origin external assets satisfy Prunelle's strict CSP without `unsafe-inline`. Non-content pages, requests blocked by `guard`, `inline: false`, production servers (`dev: false`), and `--static` exports ship **0 B** of CMS markup, comments, or scripts.

## Dev-only by design

- When `dev` is `false` (production builds and `createServer`), `@prunellejs/cms` mounts **zero routes** (`/_pru/cms` returns `404`) and injects nothing into rendered pages.
- `--static` builds emit **zero** CMS assets, anchors, or pages.
- Production pages never load CMS stylesheets or scripts (**0 B** impact on first-load weight).
- Saving an entry (from `/_pru/cms` or in-page) writes YAML frontmatter and Markdown directly to your collection's directory in the working tree and invalidates the collection cache so your dev site updates immediately.
- Saves edit the frontmatter in place: comments, key order and keys the form has no field for stay as they were, and only the keys you changed are rewritten (a `# note` after a plain one-line value survives a change to that value). New keys go at the end. Comments inside a changed nested value or list are not kept.
- A new entry is created exclusively, so two creates of one slug cannot both succeed (the second gets "An entry with this slug already exists."), and an update is written to a temporary file next to the entry and renamed over it, so a crash never leaves a half-written entry.
- A slug is accepted when `@prunellejs/content` would serve it: `_index`, `café` and `my post` all work, nested as `a/b c`. Empty, `.` and `..` segments, `__proto__`, backslashes and control characters are refused, and a segment over 252 bytes (or a path over 4000 bytes) is a field error on the slug saying it is too long.
- A lone UTF-16 surrogate in a value or key sent to `PATCH /_pru/cms/_inline` is refused with a `422` naming the field, since it would write a file that no longer parses.

## Routes

| Method & Path | Purpose |
| --- | --- |
| `GET /_pru/cms` | List all collections with entry counts and create links |
| `GET /_pru/cms/:collection` | Browse, search (`?q=`), and switch locales (`?locale=`) |
| `GET /_pru/cms/:collection/new` | Render the create form for a new entry |
| `POST /_pru/cms/:collection/new` | Validate and write a new `.md` file |
| `GET /_pru/cms/:collection/*slug` | Render the edit form (supports nested slugs) |
| `POST /_pru/cms/:collection/*slug` | Validate and save updates to the `.md` file |
| `GET /_pru/cms/_entry` | JSON entry data + JSON Schema fields for the in-page overlay |
| `PATCH /_pru/cms/_inline` | CSRF-protected, schema-validated JSON save endpoint for in-page edits |
| `POST /_pru/cms/_preview` | Render live Markdown preview HTML, sanitized like the published page |

All `POST` routes enforce CSRF protection (`{ csrf: true }`) and every form action — creating, editing, adding, removing, and reordering repeatable rows — works **without JavaScript**. When JS is available on CMS pages, the Markdown body gains a live preview pane and repeatable rows reorder in place.

## Supported JSON Schema field types

`@prunellejs/cms` reads JSON Schema from your collection's Standard Schema (`~standard.jsonSchema.input`, `toJSONSchema()`, or `.jsonSchema`) and maps each property automatically:

| JSON Schema type | Rendered control |
| --- | --- |
| `string` | `<input type="text">` |
| `string` (`format: "date"`) | `<input type="date">` |
| `string` (`format: "date-time"`) | `<input type="datetime-local">` |
| `string` (`format: "email"`) | `<input type="email">` |
| `string` (`format: "uri"` / `"url"`) | `<input type="url">` |
| `string` (`contentMediaType: "text/markdown"`) | `<textarea>` |
| `enum` (`string` or `number`) | `<select>` |
| `boolean` | Accessible switch (`<input type="checkbox" role="switch">`) |
| `number` / `integer` | `<input type="number">` with `min`, `max`, `step` |
| `array` of `string` | Comma-separated tags input (tags with commas or quotes are double-quoted) |
| nested `object` with `properties` | `<fieldset>` with dotted names (`author.name`) |
| `array` of `object` with `properties` | Repeatable rows (`items[0].title`, ...) with Add / Remove / Move buttons |
| Markdown body | `<textarea name="__body">` with progressive live preview |

Nullable wrappers (`anyOf` / `oneOf` with `{ type: "null" }`, or `type: ["string", "null"]`) are unwrapped automatically.

## Validation & `prunelle check`

- On every save, the coerced frontmatter object is validated against the collection's exact `schema` via `validateSchema()`. Invalid submissions return HTTP `422` with all entered values preserved, an accessible error summary alert at the top, and per-field inline errors (`aria-invalid="true"`, `aria-describedby`).
- During `prunelle check`, `@prunellejs/cms` inspects every file-backed collection with a `schema` and reports an error if the schema does not expose JSON Schema output or if any field uses an unsupported construct (such as a non-nullable union, array of arrays, or untyped property), naming both the collection and the field path.
