---
title: Plugin API
description: Extend Prunelle with PrunellePlugin hooks — server routes, middleware, health checks, build hooks, prunelle check rules, HTML transforms, and CLI commands.
section: production
order: 5
---

Every first-party package in Prunelle is built exclusively on the public `PrunellePlugin` interface, with zero special cases in core. To start a package of your own, see [Writing a plugin](/docs/production/writing-a-plugin).

## `PrunellePlugin` contract

```ts
import { definePlugin } from 'prunelle/config'

export function myPlugin() {
  return definePlugin({
    name: 'my-plugin',

    // Register global middleware, custom routes, URL rewrites, or shared server services
    server(api) {
      api.use(async (ctx, next) => {
        ctx.locals.startedAt = performance.now()
        return next()
      })
      api.route('GET', '/health', ctx => ctx.json({ ok: true }))
      api.route('POST', '/webhook', ctx => ctx.json({ received: true }), { csrf: false })
      api.healthCheck('my-plugin', () => true)
    },

    // Observe unhandled errors from routes, actions, or plugins
    onError({ error, request, source, requestId }) {
      console.error(`[${source}] [${requestId ?? '-'}] ${request.url}`, error)
    },

    // Emit hashed client assets, public files, <link> styles, <head> tags, or build data
    build(ctx) {
      // A path that leaves the output folder ("../x") throws, naming the plugin
      ctx.emitPublic('robots.txt', 'User-agent: *\nAllow: /\n')
      ctx.setData({ builtAt: Date.now() })
    },

    // Run after prerendering (route.prerendered, publicFiles & assets are populated)
    afterPrerender(ctx) {
      // Ideal for sitemaps, feeds, service workers (ctx.assets), or inspecting generated static files
    },

    // Expand prerendered URLs (used by @prunellejs/i18n)
    prerenderPaths(paths) {
      return paths
    },

    // Post-process rendered HTML (pages, <Suspense> shells, _error.tsx, _404.tsx)
    transformHtml(html, ctx) {
      return html
    },

    // Inline scripts the plugin writes into pages: every page's CSP allows them by hash
    inlineScripts: [],

    // The cookies the plugin sets, listed by <CookieTable> (no maxAge: a session cookie); a function gets the app's `site`
    cookies: [{ name: 'my_pref', purpose: { en: 'Keeps the chosen layout.', fr: 'Garde la mise en page choisie.' }, category: 'essential', maxAge: 31536000 }],

    // The personal data the plugin processes, in French, written by `prunelle rgpd --draft` into the privacy notice and the record of processing;
    // a field left out becomes [à compléter : ...], and a form posting under a `formActions` path is not listed again as the app's own
    processing: [{ name: 'Lettre d\'information', purpose: 'Envoyer la lettre aux abonnés.', people: 'les abonnés', data: ['adresse e-mail'], legalBasis: 'Consentement (RGPD art. 6.1.a).', retention: 'Jusqu\'au désabonnement.', formActions: ['/newsletter/'] }],

    // Native Bun.build plugins per target ('client' | 'server' | 'compile')
    bunPlugins: ({ root, assetPrefix, minify, target, lang, multiLocale }) => [],

    // Global CSS files or optional client bootstrap script (clientEntry loads on every page)
    css: ['src/plugin.css'],
    clientEntry: undefined,

    // Validate plugin invariants during `prunelle check`
    check(ctx) {
      // ctx.error('missing required file'), or ctx.warn('...') for what may be intended
    },

    // What the plugin cannot run in production without
    requires(ctx) {
      return process.env.MY_PLUGIN_KEY ? [] : ['no `MY_PLUGIN_KEY`, so every call fails: set it in the environment.']
    },

    // Extra paths for `prunelle dev` to watch
    watchPaths: ['src/content'],

    // Custom CLI subcommands (`prunelle my-cmd`); `app.store` is the app's `store`, for a command that opens its database
    commands: {
      'my-cmd': async (args, root, app) => {
        console.log('Running in', root, args, app.store)
      },
    },
  })
}
```

## Lifecycle, state & production checks

- **Dev-only routes**: Register them only when `api.dev` is true. `api.devExposed` is true when `prunelle dev --host` binds an address other machines reach (`0.0.0.0`, a LAN address): a route that writes files or shows unpublished data should then throw from `server(api)` unless the app gave it a guard.
- **Runtime state**: Create timers, connections, and caches inside `server(api)` and release them in `api.onShutdown()` — never in the plugin factory. `prunelle dev` may start a new server on the same instance before shutting the previous one down, and `prunelle start` / `--compile` run `onShutdown()` on `SIGTERM`. A throwing `onShutdown`, `onError` or `onRequestEnd` hook is logged with its plugin name while remaining hooks still run.
- **App surface**: `api.surface()` returns the server actions (`name`, `url`, `input`, `rateLimited`) and API routes (`path`, `methods`, `input`) with the JSON Schema of their input, `input` being `{ kind: 'none' }`, `{ kind: 'json', schema }` or `{ kind: 'unsupported', vendor }`. Call it when a request needs it, not at start of a dev server, which reloads its modules.
- **Request records**: `api.onRequestEnd(record => ...)` hears each request once its response is ready: `request`, `requestId`, `status`, `start` (milliseconds since the epoch), `duration`, and `phases`, each a `{ name, start, duration }` for `middleware`, `load`, `render` and `stream` in the order they began (none for a file or a prerendered page; `middleware` is the time spent in middlewares before and after the page), and `route`, the template that answered (`/blog/:slug`, a page's or a plugin route's), absent for a file, a prerendered page or a request no route matched. The hook runs before the response is sent, so it queues its work rather than doing it there.
- **Production requirements (`requires`)**: Return one message per missing production setting (naming it and its fix). Production starts (`NODE_ENV=production`) refuse to boot while any requirement is unmet; `prunelle dev`, tests, and `prunelle check` warn once instead. First-party plugins use this for `@prunellejs/auth` (in-memory store, missing or short secret, or missing `mailer` when `requireEmailVerification` is on), `@prunellejs/jobs` and `@prunellejs/db` (in-memory database), `@prunellejs/files` (`memoryFiles()` or missing signing secret), `@prunellejs/mail` (missing transport or `from`), `@prunellejs/mcp` (missing token), `@prunellejs/seo` / `@prunellejs/content` feeds (missing `site`), and `@prunellejs/analytics` (a consent category `consent.categories` does not declare). The context holds `root`, `site` and `consentCategories`, the categories the app declares.
- **State kept per process (`perProcess`)**: A plugin whose state lives in one process's memory names what goes wrong when several serve the app, as a clause (read once the server started, so it may answer differently under a `store`): `perProcess: 'publish() reaches the streams of its own process only'` (`@prunellejs/live`). `prunelle start --workers` prints it in its warning. An ephemeral secret the processes must agree on comes from `startSecret()` (`prunelle/server`), made once per start and handed to every worker.
- **Build vs. runtime instances**: `build`, `afterPrerender`, `prerenderPaths`, `check`, `commands`, `css`, and `bunPlugins` run on the config `prunelle build` loads. `server`, `head`, and `transformHtml` run on the app's bundled config (the same copy routes import).

## Build handoff, assets & services

- **`ctx.setData(data)` / `api.getBuildData()`**: Persists JSON-serializable build data into `manifest.pluginData[plugin.name]`, surviving cold starts and `--compile`.
- **`FinalizeBuildContext.assets`**: In `afterPrerender(ctx)`, `ctx.assets` lists the relative paths of every emitted client build asset under `dist/client/` (served at `${assetPrefix}/<rel>`), used by `@prunellejs/pwa` to precache hashed bundles.
- **`provide(key, value)` / `inject(key)`**: Available on `BuildPluginContext`, `FinalizeBuildContext`, `ServerPluginAPI`, and `PrunelleApp.inject(key)` (typed with `serviceKey<T>(name)` from `prunelle/config`) to share services between plugins and test hosts without module singletons. Core exports built-in cross-plugin keys (`I18N_CONFIG_SERVICE`, `CONTENT_IMAGE_RESOLVER_SERVICE`, `CONTENT_COLLECTIONS_SERVICE`, `JOBS_SERVICE`, `USER_DATA_SERVICE`, `WEB_MANIFEST_SERVICE`, `PUBLIC_FILES_SERVICE`) so plugins interoperate without depending on each other. A plugin keeping rows about users provides `USER_DATA_SERVICE` (`{ exportUser(userId), deleteUser(userId) }`, as `@prunellejs/db` does): `@prunellejs/auth` adds what it exports to an account's export under `data`, and calls its deletion before deleting the account. `JOBS_SERVICE.schedule?(name, cron, handler)` lets a plugin run a task on the app's jobs schedule, in one process per tick. `scheduleDaily(api, name, cron, chore, failure)` does it for a daily chore such as a retention purge, and runs it in each process when the app has no jobs: a minute after start, so `prunelle check` and `prunelle inspect`, which start each plugin's server to list its routes, never run it, then every 24 hours, logging `failure` when it throws.
- **Build-scoped services**: A service `build(ctx)` provides lives for that build only. The pages the prerender renders run in a bundle with its own app context and its own copy of the plugin, so they read it with `getAppContext()?.injectBuild(key)` (`getAppContext` from `prunelle/server`), which gives `undefined` outside a build, such as in a server started after it. `@prunellejs/images` queues its encodes this way.
- **A service read from a component**: A component an island imports cannot import `prunelle/server`, which is server-only. It reads a service with `useService(key)` and `serviceKey` from `prunelle`: the service of the app rendering the page on the server, `undefined` in the browser and wherever no app context exists. `@prunellejs/images` hands `<Picture>` its widths and allowed remotes this way. No plugin needs `prunelle/internal/*`, which `just check` refuses in a first-party plugin: `getAppContext`, `AppRuntimeContext`, `rateLimitKey`, `devFromEnv`, `isLoopbackHost`, `currentRequest` and `sanitizeMarkdownHtml` are on `prunelle/server`, and the browser primitives of a navigation plugin (prefetching a page, swapping its document in, keeping scroll) are on `prunelle/swap`.
- **What a hook knows about a page**: `head(head, ctx)` gets `head.status`, the document's HTTP status (200 for a page, 404 or 500 for a status page), and the routes in `build(ctx)` and `afterPrerender(ctx)` carry `lang` when the page exports `export const lang = 'fr'`. `@prunellejs/seo` uses both: no canonical link on an error page, and one `sitemap.xml` entry without `hreflang` alternates for a page written in one language.
- **Generated types**: `writeKeyTypes(root, routesDir, { file, header, module, interface, keys })` from `prunelle/config` writes a declaration file giving an interface one key per entry, beside the routes folder of an app with a `tsconfig.json`, and only when it changed. prunelle writes `prunelle-routes.d.ts` the same way, and `@prunellejs/i18n` writes `prunelle-i18n.d.ts` from `ctx.routesDir` in `build()` and `check()`.
- **Per-route assets & page weight**: Use `ctx.addRouteStyle(routePath, href)` and `ctx.addRouteHead(routePath, html)` when an asset belongs on specific routes rather than every page. Local stylesheets emitted via `addStyle` / `addRouteStyle` are automatically consolidated into site-wide and per-route bundles at build time. `prunelle/config` also exports `firstLoadUrls`, `distLocator`, `measureFirstLoad`, `brotliSize`, and `minifyCss` for plugins that inspect or emit optimized assets.

## Routes, middleware scope & rate limiting

- **Security headers & CSRF**: `api.route()` responses inherit the app's security headers (and CSP with inline `<style>` hashes for HTML) and enforce `Origin` / `Sec-Fetch-Site` on unsafe methods by default. Pass `{ csrf: false }` for webhooks or bearer-token endpoints.
- **WebSockets (`api.ws`)**: `api.ws(path, upgradeHandler, { csrf?, trustedOrigins?, trustProxy?, rateLimit?, maxPayloadLength?, idleTimeout? })` mounts a WebSocket upgrade endpoint behind origin checks (`Origin` / `Sec-Fetch-Site` / `Referer` with cookies), URL rewrites, rate limits, and path-matched plugin middlewares (sessions included). Return a `Response` to refuse the upgrade or `{ open?, message?, close?, drain? }` to accept it; open sockets close on `SIGTERM` / `app.closeStreams()` and work in `prunelle dev`, `prunelle start`, `--compile`, and `testApp().ws()`.
- **Page paths**: Plugin routes are matched before the app's pages, so a `GET` route at the path of a page would answer in its place. The server refuses to start, and `prunelle check` reports an error, naming the plugin and the page.
- **Encoded slashes**: Routes reject path segments containing `%2F`, `%5C`, or `%00` by default. Catch-all routes that intentionally accept text like URLs (`/qr/*text`) can opt in with `{ encodedSlashes: true }`; the segment arrives still encoded in `ctx.params`.
- **Route & custom rate limits**: Pass `{ rateLimit: { max: 20, windowMs: 60_000, key? } }` to `api.route()` to reply `429` with `Retry-After` before the handler runs (keyed by `ctx.ip` by default). For non-route keys (such as per email), call `api.rateLimiter({ max, windowMs }, name?)` and `await limiter.hit(key)`, or `await limiter.peek(key)` to check without counting. `limiter.hit(key, cost)` counts a batch of `cost` calls together or none of them, and `rateLimitKey(limit, ctx)` (from `prunelle/server`) gives the key a `rateLimit` option counts a request under. All limiters share one bounded LRU store (`10,000` keys / `1,000,000` hits), swept every minute and cleared on restart. When the app sets [`store`](/docs/production/deploy-and-compile#several-processes-one-store), they count there instead, across processes: a limiter counts under the plugin's name and `name`, or its order among the plugin's limiters, so a plugin creating limiters while it serves requests names each one. `api.inject(SHARED_STORE)` (from `prunelle/server`) gives a plugin the store itself: `publish(channel, payload)` reaches the `subscribe(channel, fn)` of every other process.
- **Middleware scope**: `api.use(mw, { scope })` accepts `'all'` (default, including prerendered pages), `'rendered'` (skips prerendered pages — ideal for session loaders like `@prunellejs/auth`), `'dynamic'` (also skips pages without `load`), or a path prefix. Prerendered pages with no matching middleware are served straight from Bun's route table.
- **Rewrites**: `api.rewrite()` runs once per prerendered page at startup on an anonymous `GET` — keep rewrites side-effect free.

## Helpers for plugin code

First-party plugins use these shared helpers from `prunelle/config` and `prunelle/server`:

- **`isInside(dir, target, { orSame })`** (`prunelle/config`): Checks whether `target` lies inside `dir` (call `realpathSync` first when guarding against symlinks).
- **`readStringFields(request)`** (`prunelle/server`): Reads string fields from JSON, urlencoded, or multipart bodies onto a null-prototype object (throws on malformed bodies).
- **`wantsJson(request)`** (`prunelle/server`): Detects JSON clients so handlers can reply with JSON instead of HTML or redirects.
- **`safeRedirect(target, fallback)`** (`prunelle/server`): Returns `target` only if it is a safe same-site path; otherwise returns `fallback`.
- **`escJson(json)`** (`prunelle/server`): Escapes `<` and Unicode line separators so JSON is safe inside `<script>` tags (JSON-LD or hydration payloads).
- **`escXml(text)`** (`prunelle/server`): Escapes text for an XML file (a feed, a sitemap) and drops the characters XML 1.0 forbids, such as C0 controls and lone surrogates, so one bad title cannot invalidate the whole file.
- **`safeEqual(a, b)`** (`prunelle/server`): Constant-time secret comparison (hashed first so length is not leaked).
- **`deriveKey(purpose, secret?)`** (`prunelle/server`): A 32-byte HKDF-SHA256 key for one purpose, from the app secret or from a `secret` of your own. Sign with it rather than with the raw secret, so a token made for one use never verifies for another.
- **`signPayload(purpose, payload, secret?)`** and **`verifyPayload(purpose, signed, secret?)`** (`prunelle/server`): `<signature>.<payload>`, the HMAC-SHA256 of a string under the `deriveKey` key for `purpose`; `verifyPayload` returns the payload, or `undefined` when the signature does not match. Action flashes and `@prunellejs/auth` cookies use them. The payload is not encrypted: encode it (base64url JSON) and keep secrets out of it.
