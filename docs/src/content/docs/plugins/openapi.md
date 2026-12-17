---
title: "@prunellejs/openapi"
description: An OpenAPI 3.1 document of the app's server actions, file API routes, and plugin routes, built from the schemas and route contracts they already declare.
section: plugins
order: 15
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/openapi` describes what an outside client can call: a mobile app, a script, a code generator. It adds no declaration of its own, reading the schemas, response contracts, and security metadata your actions, file API routes, and plugin routes already declare.

```bash
bun add @prunellejs/openapi
```

```ts
// prunelle.config.ts
import { openapi } from '@prunellejs/openapi'
import { defineConfig } from 'prunelle/config'

export default defineConfig({ plugins: [openapi({ title: 'Shop API', version: '1.0.0', prefix: '/api' })] })
```

Nothing is served until the plugin is installed, and then only under `prunelle dev`, because the document lists every action with its schema, admin ones included. `production: true` serves `GET /openapi.json` in a production start too, as public as any other route: a middleware can guard it. `prefix` keeps the routes to those under one path (actions live under `/_pru/action/`, so it never filters them), and `exclude: ['deleteUser', '/api/internal']` leaves out actions (by export name or URL) and routes. The plugin runs with `enforce: 'post'` so `api.surface()` sees plugin routes registered by normal plugins, excludes its own `path`, and builds the document once per start (per request under dev).

## What the document holds

- **Actions**: each action a page, island or form references becomes `POST <url>` with its schema as the request body (`application/json`, `application/x-www-form-urlencoded`, and `multipart/form-data`), the `{ ok: true, data }` envelope (`data` typed when `action(..., { response })` declares a response schema), a `400` with `fieldErrors`, a `403` and `413` with the same envelope, a `204` for the redirect convention (`x-pru-redirect`), a `429` when `rateLimit` is set, and `security` when `action(..., { security })` declares one. Its `operationId` is the export's name and a hash of its file, so two files exporting `save` stay apart.
- **File API routes and plugin routes**: a route file with method exports and no page — or a plugin route registered through `api.route()` — becomes one operation per HTTP method. Path parameters reflect built-in matchers (`[id=integer]` -> `{ type: 'integer' }`, `[uid=uuid]` -> `{ type: 'string', format: 'uuid' }`), and optional `[[lang]]` or `[[page=integer]]` segments emit two paths, with and without the segment. Use `route({ schema, response, security, ... })` in file routes or the matching options on `api.route()` to declare per-method input schemas, per-status response schemas (replacing `default`), and `security` (`'bearer'`, `'cookie'`, `'apiKey'`, `'none'`, or a custom scheme object, emitted into `components.securitySchemes`). Legacy file routes exporting `export const schema = ...` keep working unchanged.
- **Schemas** come from the JSON Schema output of Zod 4, Valibot (with its JSON Schema package) or ArkType, the same output form constraints use. Top-level and nested `$defs` / `definitions` are hoisted into `components.schemas` with rewritten JSON Pointer `$ref`s.

A schema whose library gives no JSON Schema (or throws converting it, such as Zod 4 on `z.date()`) is listed without that schema, noted in the operation's description, warned at server start, and reported as `[openapi/undescribed]` during `prunelle check` (silenceable with `compliance: { ignore: ['openapi/undescribed'] }`).
