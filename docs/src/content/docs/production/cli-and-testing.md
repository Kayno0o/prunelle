---
title: CLI & Testing
description: Prunelle CLI commands, dev MCP server, in-process render, llms.txt docs search, editor source jump, RGAA audits, and prunelle/test.
section: production
order: 3
---

## CLI commands

| Command | Purpose |
| :--- | :--- |
| `prunelle new <dir> [--template minimal\|fullstack\|blog\|app] [--force]` | Scaffold a new project with `AGENTS.md`, `.mcp.json`, `prunelle/ts-plugin`, `.gitignore`, and a `Dockerfile` (plus `compose.yaml` in the `app` template). A folder holding only `.git` counts as empty; `--force` lists each file it overwrites. |
| `prunelle check [dir] [--no-typecheck] [--json] [--strict]` | Validate compiler rules, routes, links, forms vs. schemas, RGAA/RGPD/LCEN compliance, plugin checks, and TypeScript (`bun check` / `tsgo` / `tsc`). |
| `prunelle inspect [dir] [--json]` | Statically list routes (groups, matchers, `cache`, accurate `autoPrerender`/`cacheable`), `statusPages`, `paramMatchers`, islands (trigger reason & `$hydrate`), actions, and plugin order without bundling. |
| `prunelle docs <words...> [--json] [--limit <n>]` | Search `llms.txt` across `prunelle`, every installed `@prunellejs/*` package, and every dependency in the app's `package.json` that ships one, at their installed versions. |
| `prunelle render <url> [-X method] [-d body] [-H header] [-b cookie] [-i] [--fresh]` | Render a route or API endpoint in-process via `testApp()` without binding a port or touching `dist/`. |
| `prunelle mcp [dir] [--allow-write]` | Run the built-in stdio MCP server for coding agents (`check`, `inspect`, `build_analyze`, `build`, `render`, `docs`, `dev_errors`, and `prunelle://llms/*`). |
| `prunelle dev [dir] [--port 3000] [--host [addr]]` | Fast incremental dev server with live reload and Alt-click jump-to-source (`127.0.0.1` default; pass `--host` for `0.0.0.0`). |
| `prunelle build [dir] [--static] [--compile [out]] [--no-aot] [--no-trim] [--trim-locales <list>] [--allow-eval] [--shared-runtime] [--pgo-record] [--pgo <file>] [--explain [mode]] [--auto-prerender] [--analyze] [--json] [--max-js <size>]` | Single-pass production build, static export, or Bun 1.5 AOT binary / shared-runtime `.aot` program with optional PGO layout, AOT explain diagnostics, bundle/EcoIndex report, and eager JS budget check. |
| `prunelle a11y [--routes /a,/b] [--all-static] [--json] [--draft [dest]] [--force] [--audit-date YYYY-MM-DD --rate <percent>] [--no-fail]` | Run `axe-core` in Chromium mapped to RGAA 4.1 and draft `src/routes/accessibilite.tsx`, in French with `export const lang = 'fr'` whatever the app's `lang` (`--draft` refuses to overwrite an existing file unless `--force` is given). |
| `prunelle eco [dir] [--declaration [path]] [--force] [--service <name>] [--org <name>] [--contact <email>]` | Builds the app and reports what it saw of the RGESN 2024 criteria it can read, with no verdict; `--declaration` drafts the French eco-design declaration page, each verdict left for you to write. See [Eco-design & RGESN](/docs/production/eco-design). |
| `prunelle rgpd [dir] [--draft [path]] [--force] [--org <name>] [--contact <email>]` | Lists the personal data the plugins declare and the app's forms collect; `--draft` writes the French privacy notice (`src/routes/confidentialite.tsx`) and the record of processing (`registre-des-traitements.md`), refusing to overwrite either without `--force`. See [Compliance & Consent](/docs/core/compliance-and-consent#drafting-the-privacy-notice). |
| `prunelle start [dir] [--port 3000] [--host [addr]] [--workers n]` | Serve a built `dist/` server or `--static` export on `Bun.serve()`, reloading new builds without restart; `--workers` runs n processes, or one per core with `auto`, on one port (Linux). |
| `prunelle upgrade` | Moved to `bunx @prunellejs/upgrade [dir] [--no-install]`, which migrates a kay v2 app (or workspace) onto Prunelle, or moves an app on an older prunelle to its release: its `prunelle` and `@prunellejs/*` versions, renamed names, the `regions()` plugin of `@prunellejs/spa` (part of prunelle since 0.10), and the generated `src/prunelle-*.d.ts` in `.gitignore`. `prunelle upgrade` prints that command and exits `1`. See [Upgrading from kay](/docs/production/upgrading-from-kay). |
| `prunelle ui-eject <grammar> [dest]` | Eject a `@prunellejs/ui` CSS Grammar into one standalone stylesheet. |
| `prunelle mcp-footprint` | Inspect `@prunellejs/mcp` tool sizes in bytes and estimated tokens. |
| `prunelle i18n-check` | List missing translation keys across `@prunellejs/i18n` locales. |
| `prunelle icons-find <words> [--set <prefix>] [--limit <n>]` | Search installed `@iconify-json/*` packs and local `.svg` folders by word or typo. |
| `prunelle pwa-vapid [--json] [--subject mailto:...]` | Generate an RFC 8292 ES256 VAPID key pair for `@prunellejs/pwa` Web Push notifications. |

`prunelle check` reports every finding in one pass at `file:line:col`, type errors included, each with its line and a caret under the column (`--json` outputs structured data; `--strict` exits `1` on warnings; the summary names which typechecker ran or why it was skipped). A passing run also says how many of the 106 RGAA 4.1 criteria its rules partly cover (23), so a clean run is not read as an accessible site: `prunelle a11y` audits the rendered pages and a manual audit covers the rest. When the config uses an [experimental](/docs/plugins/ecosystem#tiers) plugin, it names it once, as one that may break in any minor release (`experimental` in `--json`). `prunelle build` and `prunelle dev` enforce the same compile and form-schema errors, a component tag or a `prunelle` function the file never imports included. `prunelle dev` also typechecks in the background without holding the page back, and `prunelle build` runs no typechecker: a wrong prop type or action input fails `prunelle check`, shows in `prunelle dev`, and never stops a build.

### How `prunelle dev` reloads & jumps to source

`prunelle dev` keeps the listening port and SSE live-reload stream in the parent process while running builds and your app in a child process. File saves rebuild incrementally inside that child, preserving its build cache and in-memory plugin state (such as dev sessions).

- **Config & memory recycling**: Editing `prunelle.config.ts` (or a local file it imports) — or exceeding 2 GB of child memory after a rebuild — cleanly recycles the child process while in-flight requests wait and open tabs reload once ready. Editing a file in `public/` reloads with no rebuild.
- **Type errors while you work**: After each rebuild the dev server typechecks the app in the background, with the tool `prunelle check` uses, while the page keeps being served. When the errors change it prints them in the terminal as `file:line:col: error:`, and the open pages show their count and the first one in a badge at the bottom corner, gone once they are fixed.
- **Island hot swap**: Saving a file that holds an island (and nothing else the page shows) renders that island again from the new code in the open page, with no reload, and each signal it made while it first rendered keeps its value as long as its declaration (`signal(0)`) reads the same and sits in the same place in the component. A signal made later, from an effect or a handler, starts over. A file that is no island, a page with a `load()`, a changed stylesheet or a new or removed island still reload the page. An island that has not hydrated yet takes the new code when it does. Production builds hold none of this.
- **Alt-click jump to TSX**: In dev only, Prunelle tags rendered elements with `data-pru-src="file:line:col"` (production HTML is byte-identical). Alt-clicking any element in the browser opens that exact file, line, and column in `$PRUNELLE_EDITOR` or `$VISUAL` (supports VS Code, Cursor, Windsurf, Zed, JetBrains IDEs, Sublime, Helix, or custom `{file}:{line}:{col}` command templates). Paths are strictly confined inside the project root. The jump endpoint `/_pru/open-editor` answers `403` to any caller that is not on a loopback address, even under `--host`, so another machine on the network cannot launch your editor. Its origin check accepts the origins in `trustedOrigins` (and the forwarded origin when `trustProxy` resolves one), so Alt-click works through a tunnel listed there.
- **One error page**: In dev, a build error and an error thrown while serving a page get the same page: the message, the code frame of the app's line, an **Open in editor** button that goes through the same endpoint, the app's stack frames, and prunelle's own frames folded under a disclosure. The terminal prints the same text with prunelle's frames counted. A request asking for JSON still gets JSON with the whole stack, and an app `_error.tsx` that renders still answers instead.
- **Host check**: The dev server answers `421 Misdirected Request` to a `Host` other than `localhost`, a `*.localhost` name, an IP address, its `--host` and the hosts of `site` and `trustedOrigins`. A page on another domain that rebinds its DNS to `127.0.0.1` therefore cannot reach dev-only routes. A `Host` carrying userinfo, a path, a query or whitespace is refused the same way. To open the dev server through a tunnel, add the tunnel's origin to `trustedOrigins`.
- **Dev error log**: Active build errors, child crashes, and the last 20 runtime errors are recorded in `.prunelle-dev/last-errors.jsonl` so `prunelle mcp`'s `dev_errors` tool can read live dev failures without scraping terminal scrollback.

Plugins can register custom subcommands via `PrunellePlugin.commands`. They are loaded from `prunelle.config.ts` only when the first argument is not a built-in command, and accept `--root <dir>` and `--help`.

## In-process rendering & docs search (`render` & `docs`)

Inspect any route, API endpoint, or server action directly from the terminal without starting `prunelle dev` or overwriting `dist/`:

```bash
prunelle render /                                         # Print rendered HTML (caches build in .prunelle-cache/render-build)
prunelle render /api/items -X POST -d '{"name":"a"}' -i   # Show HTTP status, headers, and body
prunelle render /dashboard -b "pru_session=..." --fresh   # Pass cookies and force a clean rebuild
```

`prunelle render` prints each error the app threw on stderr, the body staying alone on stdout, and exits `0` for `2xx`/`3xx` responses and `1` for `4xx`/`5xx` or errors, reusing the cached render build whenever sources are unchanged.

Search the exact `llms.txt` documentation of `prunelle`, every installed `@prunellejs/*` package, and every third-party plugin your `package.json` lists that ships one:

```bash
prunelle docs consent gate
prunelle docs auth guard --json --limit 5
```

## Dev MCP server (`prunelle mcp`)

`prunelle new` writes a `.mcp.json` registering `bunx prunelle mcp` so MCP-aware editors and coding agents can inspect and verify your project over stdio (JSON-RPC 2.0, MCP `2025-03-26`) without shelling out blindly:

- **Tools**: `check`, `inspect`, `build_analyze`, `build` (gated behind `--allow-write`), `render`, `docs`, and `dev_errors`.
- **Resources**: `prunelle://llms/prunelle` and `prunelle://llms/@prunellejs/<name>` for every installed first-party package.
- **Read-only by default**: Every path is confined to the project root, and tools that write build output to disk, or `render` with a method other than GET, HEAD or OPTIONS (it runs the real actions), require starting `prunelle mcp --allow-write`.
- **Fresh config on every call**: `prunelle mcp` reloads `prunelle.config.ts` fresh on every tool call so configuration edits take effect immediately without restarting the server.

For exposing your app's own production `action()` handlers over HTTP, see [`@prunellejs/mcp`](/docs/plugins/mcp).

## Help, completions & exit codes

Every command supports `--help` and suggests corrections for mistyped commands or flags (`prunelle chekc` suggests `check`). Generate shell completions with `prunelle --completions fish` (also `bash` and `zsh`):

```bash
prunelle --completions fish > ~/.config/fish/completions/prunelle.fish
```

| Code | Meaning |
| :--- | :--- |
| `0` | Success. |
| `1` | A finding or failure: `prunelle check` found an error (or warning under `--strict`), `prunelle render` returned `4xx`/`5xx`, `prunelle docs` found no match, `prunelle upgrade` left manual steps, a build failed, or a route exceeded `--max-js`. |
| `2` | Usage error: unknown command/flag, invalid `--port` or `--max-js`, or missing argument. |

## In-process testing (`prunelle/test`)

Test routes, middleware, cookies, auth flows, and server actions in-process with `testApp()` — no port binding needed:

```ts
import { describe, expect, it } from 'bun:test'
import { testApp } from 'prunelle/test'

describe('app routes', () => {
  it('renders home and submits a server action', async () => {
    const app = await testApp({ root: process.cwd() })

    const res = await app.get('/')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Latest posts')

    // The app's own bundled copy, matching what routes and prunelle.config.ts use
    const { savePreferences } = await app.import('src/actions/preferences.ts')
    const submitRes = await app.submit(savePreferences, { project: 'orbit', target: 'binary' })
    expect(submitRes.status).toBe(200)
  })
})
```

`TestApp` helpers:

- `app.get(path, headers?)`: Sends a `GET` request with the persistent cookie jar.
- `app.post(path, body?, headers?)`: Sends JSON or `FormData` with `Origin: http://localhost`.
- `app.import(path)`: Imports the app's bundled copy of a route, middleware, action file, or `prunelle.config.ts` so module state and action URLs match the running app. It is typed from the path by the `src/prunelle-routes.d.ts` that `prunelle dev`, `build` and `check` write, so its actions pass to `app.submit()` with no cast; a path the server does not bundle answers `Record<string, unknown>`.
- `app.submit(action, input, headers?)`: Submits `input` to an action from `app.import()` (or a URL): as `FormData` when every value is a string, else as JSON with the headers island code sends, so a schema taking numbers, booleans, arrays or nested objects gets them typed from the action's input. It automatically populating a clean honeypot and aged signed timestamp for `protect`ed actions unless overridden. It answers as island code sees it: JSON, with a `400` and `fieldErrors` when the schema refuses the fields.
- `app.submitForm(action, fields, from = '/')`: Submits as a browser without JS on the page `from`: it follows the action's `303` with the cookies it set and answers the page it lands on, so a test reads the form with its field errors after a refusal, or the page a successful action redirected to.
- `app.fetch(pathOrRequest, init?)`: Low-level request helper with cookie jar persistence.
- `app.cookies` / `app.clearCookies()`: Inspect or reset cookies between test cases.
- `app.errors`: Captures unhandled route, action, and plugin errors (`route GET /boom: message`).
- `app.clock.set(time)` / `app.clock.advance(ms)`: Sets the time `Date.now()` and `new Date()` give the app, its plugins and the test, so a session expiry, a retention purge or a `protect.minTime` form is tested without waiting. A reference to `Date` taken before the first `clock.set` (`const D = Date` at the top of a module) reads the test clock through `D.now()` only: its `new D()` stays on real time. `dispose()` puts the real clock back.
- `app.stub(url, answer)`: Answers the requests the app sends out, by origin and path (any query) or by a `RegExp` on the whole URL, with a `Response` or a function given the `Request`. While a `testApp` lives, a request leaving the machine that no stub answers is refused with its URL, logged in `app.errors`, and makes `dispose()` throw, so a test never reaches Plausible, a mail API or an OAuth provider by mistake. A request to a loopback server the test runs goes through, and a test that replaced `fetch` with its own mock first keeps it answering every request, `app.stub()` then refusing to add a stub.
- `app.dispose()` / `await using app = await testApp(...)`: Runs plugin `onShutdown()` hooks and releases resources cleanly (supports explicit `await app.dispose()` or `Symbol.asyncDispose`).
- **Isolated builds**: `testApp()` builds into `.prunelle-cache/test-*` (removed on exit) with `minify: false` and `precompress: false` so tests never touch `dist/` or spend time on brotli-11 sidecars. Pass `prebuilt: true` to reuse the latest build, `precompress: true` to emit `.br`/`.gz` sidecars, `outDir` to build to a custom folder, or `dev: true` to return full dev error stacks in `500` responses.
- **Test data lives in a store of its own**: when `prunelle.config.ts` names a SQLite `store`, `testApp()` opens a temp file instead, removes it on `dispose()` and runs the migrations on it, so each app starts empty and a test never reads or writes the database `prunelle dev` uses. `testApp({ store: 'data/test.db' })` uses that file, `testApp({ store: ':memory:' })` keeps its data for the life of the app, and a `postgres://` store stays the app's choice.
- **One build per run**: `bun test` runs every test file in one process, and `testApp()` reuses the build of an earlier call on the same root while the app's files, the files outside its root that the build read (a shared workspace package, say), the build options and `process.env` are unchanged. Each call still loads the app afresh, so no state leaks between apps. Runtime-only `plugins` overrides reuse the build too when no route is prerendered, mounting each call's plugin instances fresh on the server. On the templates the first build takes 66 ms (minimal), 72 ms (fullstack), 119 ms (blog) and 275 ms (app), about half the time of each template's test file, and each later call takes 1 to 8 ms. A call with `outDir`, build-time `plugins` or an `analyze` option always builds.
- **Quiet builds**: a test build prints none of the warnings `prunelle check` and `prunelle build` report (accessibility, legal notices, forms, islands), so a test run does not repeat them once per file; its build errors still fail the test. `build({ warnings: false })` does the same in a script of your own.

### Unhandled errors & source maps

Unhandled errors answer with a bare `500 Internal Server Error` in production so visitors never see internal details. When no `onError` hook is configured, Prunelle logs each unhandled route, action, plugin, and streamed `<Suspense>` error (with method, path, request ID, and stack) to stderr in both `prunelle start` and `prunelle dev`. With `dev: true` (or `prunelle dev`), `500` responses return `{ ok: false, status: 500, error, stack }` for JSON clients or plain text otherwise.

Every stack frame maps back to your `src/` file and line via generated server source maps (including `error.stack` passed to `onError` in `prunelle start`).

## Testing islands in a browser (`testBrowser`)

`testBrowser()` builds the app for production, serves it on an ephemeral loopback port, and opens pages in headless Chromium with `load`/`client` islands hydrated (`playwright-core` is an optional dev dependency). Under `NODE_ENV=test`, `testBrowser()` reuses one Chromium process across calls while isolating every `open()` and `mount()` in its own `BrowserContext` (closed by `browser.close()`):

```ts
import { expect, it } from 'bun:test'
import { testBrowser } from 'prunelle/test'

it('counts clicks', async () => {
  const browser = await testBrowser({ root: process.cwd() })
  try {
    const page = await browser.open('/')
    await page.click('#counter')
    await page.waitFor(() => document.getElementById('counter')?.textContent === '1')
    expect(await page.text('#counter')).toBe('1')
    expect(page.errors).toEqual([])
  }
  finally {
    await browser.close()
  }
})
```

- `browser.open(path, { reducedMotion?, viewport? })`: Opens a fresh browser context and resolves once eager `load`/`client` islands hydrate (deferred `visible`, `idle`, `interaction`, and `media(...)` islands are left for the test to trigger). `viewport: { width, height }` sets the window size in CSS pixels, such as `{ width: 360, height: 800 }` to test a phone layout; without it the page opens at 1280 by 720.
- `browser.mount(file, props?, { export?, reducedMotion?, viewport? })`: Puts one component alone on an empty page and opens it, hydrated as in production, so testing an island needs no route of its own. `file` is the component's path from the app's root, `export` names the export to mount (`default` when left out), and `props` travel as JSON. Each component is built once per `testBrowser`, then reused by every later `mount` of it.
- `page.url`: Live getter reflecting the current browser URL across navigations and redirects.
- `page.click(sel)`, `page.hover(sel)`, `page.fill(sel, value)`, `page.press(key)`, `page.text(sel)`, `page.setInputFiles(sel, files)`: Drive and inspect the page (`press('Escape')`, `press('Tab')`, `press('ArrowRight')` exercise the browser's real keyboard pipeline).
- `page.locator(sel)`, `page.getByRole(role, opts?)`, `page.getByLabel(text, opts?)`, `page.getByText(text, opts?)`: Playwright locators for ARIA role, label, text, and CSS queries.
- `page.screenshot({ path?, fullPage? })`: Returns a PNG `Buffer` of the viewport (or the full scrollable page with `fullPage: true`), optionally writing it to `path`.
- `page.route(url, handler)` & `page.waitForResponse(urlOrPredicate, opts?)`: Intercept network requests (`route.fulfill`, `continue`, `abort`, `fallback`) and wait on matching responses.
- `page.goBack(opts?)` & `page.goForward(opts?)`: Navigate browser history and wait for eager islands to hydrate.
- `page.waitFor(sel | fn)` & `page.evaluate(fn)`: Wait on DOM state or evaluate expressions in the page.
- `page.raw`: The underlying Playwright `Page`, structurally typed so apps without `playwright-core` installed still typecheck.
- `waitForIslands(page, { timeout? })`: Exported from `prunelle/test` for custom Playwright tests (accepts a Playwright `Page`, `page.raw`, or `BrowserPage`). Waits until every eager `<pru-island>` carries its public `data-hydrated=""` attribute (removed on disconnect).
- `page.errors`: Collects page errors, `console.error` calls, and 4xx/5xx responses.
- `browser.app` & `browser.origin`: Access the underlying `TestApp` and `http://127.0.0.1:<port>`.

## Accessibility audit & RGAA declaration (`prunelle a11y`)

The built-in `prunelle a11y` command opens your rendered routes in Chromium via `testBrowser()`, runs `axe-core` with its RGAA 4 rules (tag `RGAAv4`) and WCAG 2.0/2.1 A & AA, maps each violation to the RGAA 4.1 criterion axe-core names for it, lists what axe-core could not decide as "to check by hand", and can draft an editable RGAA 4.1.2 accessibility declaration page:

```bash
bun add -d axe-core playwright-core
```

```bash
prunelle a11y                                                  # Audit routes (exits 1 on violations)
prunelle a11y --routes /,/contact --json --no-fail             # Machine-readable JSON report
prunelle a11y --draft --org "Mon organisme" --contact a11y@ex.fr # Draft src/routes/accessibilite.tsx
prunelle a11y --draft --force --audit-date 2026-03-31 --rate 87.5 # Overwrite an existing draft with the manual audit
```

`axe-core` and `playwright-core` remain dev dependencies and never enter client or server bundles. `--draft` refuses to overwrite an existing statement file so hand-written edits are kept; pass `--force` to replace it. Automated `axe-core` checks cover only part of RGAA 4.1.2, so they never set the compliance level. Without a manual audit the draft says "non conforme"; pass the day it ended (`--audit-date`) and the share of criteria it found met (`--rate`) to get "totalement conforme" at 100 %, "partiellement conforme" from 50 %. A rate of 100 is refused when the same run found axe-core violations: fix them, or give the rate the manual audit really found. The report prints the count of checks axe-core could not decide, the JavaScript errors of the audited pages and the routes it did not open (dynamic routes with no prerendered URL, static pages left out without `--all-static`), which `--routes` covers; `skipped` holds them in `--json`. The draft names the axe-core tags that ran, and leaves "Dérogations pour charge disproportionnée" and "Contenus non soumis à l'obligation d'accessibilité" as `[à compléter : ...]`, as `prunelle check` flags them until a person answers, "Aucune" included. The site comes from `site` in `prunelle.config.ts`, and whatever the draft cannot know is written `[à compléter : ...]`: `prunelle check` warns about any left in a published statement, on every site. Before any automated run the draft says so and leaves the audited pages and test environment `[à compléter : ...]`. The draft opens its own `<main>` only when no layout above it renders one. `prunelle new` writes this draft into every template, linked as "Accessibilité : non conforme" from the footer.
