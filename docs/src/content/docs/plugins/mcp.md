---
title: "@prunellejs/mcp"
description: Zero-dependency MCP plugin (JSON-only subset of Streamable HTTP, 2025-03-26) exposing typed Prunelle server actions as bearer-authenticated AI agent tools.
section: plugins
order: 6
---

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/mcp` exposes your existing Prunelle server `action()` handlers as **Model Context Protocol (MCP)** tools over the JSON-only subset of Streamable HTTP (`2025-03-26`): every `POST` answers `application/json`, `GET` answers `405`, and there is no SSE stream, so a client that needs server-initiated messages cannot use it. Core stays free of MCP code — `@prunellejs/mcp` mounts strictly as an opt-in `PrunellePlugin` at `/mcp/tools` (configurable).

<Callout title="App MCP vs. dev MCP" tone="info">
`@prunellejs/mcp` exposes your **app's own actions** over HTTP in production. For coding agents developing your app locally (`check`, `inspect`, `render`, `docs`, `dev_errors`), use the built-in [`prunelle mcp`](/docs/production/cli-and-testing#dev-mcp-server-prunelle-mcp) stdio CLI command instead.
</Callout>

## Install and register

```bash
bun add @prunellejs/mcp
```

```ts
// prunelle.config.ts
import { mcp } from '@prunellejs/mcp'
import { defineConfig } from 'prunelle/config'
import { listNotes, writeNote } from './src/actions/notes'

export default defineConfig({
  plugins: [
    mcp({
      name: 'my-app',
      version: '1.0.0',
      // Default endpoint: '/mcp/tools'
      token: { env: 'MCP_TOKEN' }, // or inline string, or { file: '/run/secrets/mcp.key' }
      tools: {
        list: {
          action: listNotes,
          description: 'Lists saved notes.',
        },
        write: {
          action: writeNote,
          description: 'Creates a note with a kebab-case title.',
        },
      },
    }),
  ],
})
```

To give separate clients separate toolsets, mount `mcp()` once per endpoint with its own `path`, `token` or `authenticate`, and `tools`. `prunelle mcp-footprint` then prints a section per endpoint, each named after its path.

## Compact schemas, shared schemas & resources

- **Automatic schema compaction**: Any Standard Schema v1 library implementing Standard JSON Schema v1 (`~standard.jsonSchema.input`, such as Zod 4, Valibot, or ArkType) populates `inputSchema` in `tools/list`. By default `@prunellejs/mcp` strips boilerplate (`$schema`, `$id`, `x-*`, empty `required`, `additionalProperties: true`, unused `$defs`, no-op bounds, form-coercion string branches) while keeping object `properties` intact for strict tool validators. Pass `compactSchemas: false` or a `CompactSchemaOptions` object (for example `{ foldHomogeneousObjects: true }` to fold homogeneous optional objects with ≥ 4 identical keys into `additionalProperties`) to customize.
- **Shared schemas on demand (`schemas` + `schemaRef`)**: When several tools accept the same large config object, register it once under `schemas` and point each tool to `schemaRef`. Server validation enforces the full schema, so the entry must be a Standard Schema: a `schemaRef` naming a missing entry, or a plain JSON Schema on a tool with no `schema` of its own, throws at start with the fix. A plain JSON Schema stays fine for documentation-only entries no tool relies on. Meanwhile `tools/list` sends a compact stub alongside a `describe_schema` tool and `prunelle://schemas/<name>` resource.
- **On-demand `resources`**: Put long docs, enum tables, or style guides in `resources` (served via `resources/list` and `resources/read`) instead of repeating them in tool descriptions.
- **Actionable errors & form redirects**: Schema failures, `ctx.deny(status, message, fieldErrors)` responses, and thrown errors map to MCP tool results with `isError: true`. `3xx` redirects from reused form actions return a compact `ok -> <location>` receipt instead of failing.

```ts
mcp({
  token: { env: 'MCP_TOKEN' },
  schemas: { siteConfig: siteConfigSchema },
  resources: {
    'prunelle://docs/finding-kinds': {
      description: 'All valid finding kinds.',
      read: FINDING_KINDS_TEXT,
    },
  },
  tools: {
    create_site: { action: createSite, description: 'Create a site.', schemaRef: 'siteConfig' },
    edit_site: { action: editSite, description: 'Edit a site.', schemaRef: 'siteConfig' },
  },
})
```

## Token-efficient outputs & footprint budgets

Web actions often return full records, `null` columns, or large lists. `@prunellejs/mcp` includes built-in controls to keep both `tools/list` and tool outputs lean:

```ts
import { formatLines, mcp, mcpTool } from '@prunellejs/mcp'

mcp({
  token: { env: 'MCP_TOKEN' },
  pruneEmpty: true,       // drop null, undefined, [], {} from JSON outputs (or 'nullish')
  maxOutputChars: 12_000, // cap oversized results with a truncation hint
  budget: { maxToolBytes: 2048 }, // warn in dev & `prunelle check` (set `strict: true` to fail check)
  tools: {
    list: mcpTool({
      action: listNotes,
      description: 'List saved notes.',
      annotations: { readOnlyHint: true },
      format: out => formatLines(out.notes, n => `#${n.id} ${n.title}`),
    }),
    write: mcpTool({
      action: writeNote,
      description: 'Create a note with a kebab-case title.',
      format: created => `created #${created.id} (${created.title})`,
    }),
  },
})
```

- **`format` / `formatResult`**: Transform an `action()` return value into a short receipt, compact lines (`formatLines`), or TSV (`formatTable`) without changing the web action.
- **`pruneEmpty`**: Set `'nullish'` to strip `null`/`undefined`, or `true` to also drop empty arrays and objects from JSON responses.
- **`maxOutputChars`**: Global or per-tool character cap with a clean truncation hint.
- **`prunelle mcp-footprint` & `inspectMcpFootprint()`**: Print or assert each tool's bytes, `description` vs `schema` split, and estimated tokens. In dev and `prunelle check`, tools over `budget.maxToolBytes` (default `2048` B) trigger a warning.

### Keeping `tools/list` small

Clients that load every MCP tool up front pay your whole `tools/list` on every turn:

- Keep descriptions to one short sentence; put long enum lists or domain help in `resources` or return valid values in error messages.
- Prefer one tool with an enum `op` / `kind` parameter over several near-identical tools.
- Use `schemas` + `schemaRef` whenever two or more tools share a large nested object.

## Bearer token, origin & rate-limit security

| State | HTTP response |
| :--- | :--- |
| Neither `token` nor `authenticate` configured, missing env var/file, or static `token` under 32 bytes | `404 Not Found` (endpoint hidden) |
| More than 10 failed bearer attempts a minute from one client | `429 Too Many Requests` (`Retry-After`), even with a valid token |
| Untrusted browser `Origin` header | `403 Forbidden` |
| Missing or invalid `Authorization: Bearer <token>` (or `authenticate` returns falsy / throws) | `401 Unauthorized` (`WWW-Authenticate: Bearer`) |
| Valid token (constant-time SHA-256 comparison and/or truthy `authenticate`) | `200 OK` JSON-RPC 2.0 (`202 Accepted` on notifications) |

- **Token strength & file paths**: A static `token` must be 32 bytes or more, such as the output of `openssl rand -hex 32`; a shorter one leaves the endpoint answering `404` and `prunelle check` says so. Relative `token: { file }` paths resolve against your app root (absolute paths are used as-is).
- **Per-user authentication (`authenticate`)**: Pass `authenticate: async (token, ctx) => ...` to validate dynamic bearer tokens (such as API keys or JWTs) and populate `ctx.locals` (for example `ctx.locals.user`) before tools, folder middleware guards, and resources run. Return a truthy value to allow the request, or `false` / `null` / `undefined` to reject with `401`. `authenticate` satisfies the production auth check on its own; when set alongside `token`, both must pass.
- **Per-key tool & argument authorization (`canListTool`, `authorizeTool`)**: Use `canListTool: (toolName, ctx) => ...` to filter `tools/list` per caller after `authenticate` (for example hiding write tools from a read-only API key; unknown-tool errors also omit the available-tool hint when `canListTool` is set). Use `authorizeTool: (toolName, input, ctx) => ...` to enforce tool-level or argument-level rules on every `tools/call` (both single and batched JSON-RPC requests) before validation or handler execution: return `true` to allow, or `false` / a denial message string to reject with an `isError: true` result without running the handler.
- **Action guards**: A tool backed by an `action()` counts each call against that action's own `rateLimit` (or `protect.rateLimit`), in a counter apart from the one the web form uses, and answers an error result once it is spent. `protect.honeypot` and `protect.minTime` are not applied: they guard a form a browser rendered, which a client holding the bearer token never has.
- **Origin validation**: Requests carrying a browser `Origin` header are checked against the server's same origin (or `trustedOrigins` in `prunelle.config.ts`). Non-browser clients omitting `Origin` pass through to bearer-token verification.
- **Batch-aware rate limiting**: The endpoint ships with a default `120/min` per-IP rate limit (`rateLimit: { max, windowMs, key? } | false`), and JSON-RPC batches consume **1 rate-limit token per call** so batching cannot bypass throttling. A batch holds at most 50 calls, and none starts once the batch has run 30 s: each skipped request gets a `-32000` error asking the client to send it again.

<Callout title="Works cleanly in --compile binaries" tone="info">
Because `@prunellejs/mcp` reads `token: { env: '...' }` or `token: { file: '...' }` at request time, secrets are never baked into your standalone binary and can be rotated on disk without rebuilding.
</Callout>
