---
title: "@prunellejs/openapi"
description: An OpenAPI 3.1 document of the app's server actions and API routes, built from the schemas they already declare.
section: plugins
order: 15
---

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

Nothing is served until the plugin is installed. `GET /openapi.json` then answers the document, as public as any other route: `prefix` keeps the listing to the URLs under one path, `devOnly: true` serves it under `prunelle dev` only, and a middleware can guard the route.

## What the document holds

- **Actions**: each action a page, island or form references becomes `POST <url>` with its schema as the JSON body, the `{ ok: true, data }` envelope, a `400` with `fieldErrors`, and a `429` when the action sets a `rateLimit`. Actions declare no result type, so `data` is left open.
- **API routes**: a route file with method exports and no page is listed one operation per method, `:id` and `*rest` segments as path parameters. Add `export const schema = ...` (any Standard Schema) and it is the JSON body of `POST`, `PUT`, `PATCH` and `DELETE`, and the query parameters of `GET` and `HEAD`. Without it the route is listed with no input.
- **Schemas** come from the JSON Schema output of Zod 4, Valibot (with its JSON Schema package) or ArkType, the same output form constraints use.

A schema whose library gives no JSON Schema is listed without its input, said so in the operation's description, and the server start warns with the action's name and the fix.
