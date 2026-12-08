---
title: "@prunellejs/openapi"
description: An OpenAPI 3.1 document of the app's server actions and API routes, built from the schemas they already declare.
section: plugins
order: 15
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/openapi` describes what an outside client can call: a mobile app, a script, a code generator. It adds no declaration of its own, since it reads the schemas your actions and routes already validate with.

```bash
bun add @prunellejs/openapi
```

```ts
// prunelle.config.ts
import { openapi } from '@prunellejs/openapi'
import { defineConfig } from 'prunelle/config'

export default defineConfig({ plugins: [openapi({ title: 'Shop API', version: '1.0.0', prefix: '/api' })] })
```

Nothing is served until the plugin is installed, and then only under `prunelle dev`, because the document lists every action with its schema, admin ones included. `production: true` serves `GET /openapi.json` in a production start too, as public as any other route: a middleware can guard it. `prefix` keeps the routes to those under one path (actions live under `/_pru/action/`, so it never filters them), and `exclude: ['deleteUser', '/api/internal']` leaves out actions (by export name or URL) and routes. The document is built once per start.

## What the document holds

- **Actions**: each action a page, island or form references becomes `POST <url>` with its schema as the JSON body, the `{ ok: true, data }` envelope, a `400` with `fieldErrors`, a `403` and `413` with the same envelope, a `204` for the redirect convention (the target is in `x-pru-redirect` when the call sends `x-pru-action: 1`), and a `429` when the action sets a `rateLimit`. Its `operationId` is the export's name and a hash of its file, so two files exporting `save` stay apart. Actions declare no result type, so `data` is left open.
- **API routes**: a route file with method exports and no page is listed one operation per method, `:id` and `*rest` segments as path parameters. A `[[lang]]` segment is optional, which OpenAPI cannot say of a path parameter, so the route is listed under two paths, with and without it. Two routes that differ in punctuation alone (`/api/foo-bar` and `/api/foo/bar`) get a hash in their `operationId`. Add `export const schema = ...` (any Standard Schema, which also validates the route's input) and it is the JSON body of `POST`, `PUT`, `PATCH` and `DELETE`, and the query parameters of `GET` and `HEAD`. Without it the route is listed with no input.
- **Schemas** come from the JSON Schema output of Zod 4, Valibot (with its JSON Schema package) or ArkType, the same output form constraints use.

A schema whose library gives no JSON Schema is listed without its input, said so in the operation's description, and the server start warns with the action's name and the fix, or with the error the library threw converting it (Zod 4 on `z.date()`).
