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
      // Optional access guard (runs on every CMS route)
      guard: ctx => Boolean(ctx.locals.user),
      // Optional custom mount path (default: '/_pru/cms')
      basePath: '/_pru/cms',
    }),
  ],
})
```

### Guard behavior

If `guard` is provided, it runs on every CMS route:

- Returning `true` allows the request.
- Returning `false` responds with `403 Forbidden`.
- Returning a `Response` (for example, `ctx.redirect('/login')`) returns that response directly.

## Dev-only by design

- When `dev` is `false` (production builds and `createServer`), `@prunellejs/cms` mounts **zero routes** (`/_pru/cms` returns `404`).
- `--static` builds emit **zero** CMS assets or pages.
- Public pages never load CMS stylesheets or scripts (**0 B** impact on first-load weight).
- Saving an entry writes clean YAML frontmatter and Markdown directly to your collection's directory in the working tree and invalidates the collection cache so your dev site updates immediately.

## Routes

| Method & Path | Purpose |
| --- | --- |
| `GET /_pru/cms` | List all collections with entry counts and create links |
| `GET /_pru/cms/:collection` | Browse, search (`?q=`), and switch locales (`?locale=`) |
| `GET /_pru/cms/:collection/new` | Render the create form for a new entry |
| `POST /_pru/cms/:collection/new` | Validate and write a new `.md` file |
| `GET /_pru/cms/:collection/*slug` | Render the edit form (supports nested slugs) |
| `POST /_pru/cms/:collection/*slug` | Validate and save updates to the `.md` file |
| `POST /_pru/cms/_preview` | Render sanitized live Markdown preview HTML |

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
| `array` of `string` | Comma-separated tags input |
| nested `object` with `properties` | `<fieldset>` with dotted names (`author.name`) |
| `array` of `object` with `properties` | Repeatable rows (`items[0].title`, ...) with Add / Remove / Move buttons |
| Markdown body | `<textarea name="__body">` with progressive live preview |

Nullable wrappers (`anyOf` / `oneOf` with `{ type: "null" }`, or `type: ["string", "null"]`) are unwrapped automatically.

## Validation & `prunelle check`

- On every save, the coerced frontmatter object is validated against the collection's exact `schema` via `validateSchema()`. Invalid submissions return HTTP `422` with all entered values preserved, an accessible error summary alert at the top, and per-field inline errors (`aria-invalid="true"`, `aria-describedby`).
- During `prunelle check`, `@prunellejs/cms` inspects every file-backed collection with a `schema` and reports an error if the schema does not expose JSON Schema output or if any field uses an unsupported construct (such as a non-nullable union, array of arrays, or untyped property), naming both the collection and the field path.
