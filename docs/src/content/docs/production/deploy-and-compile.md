---
title: Static & --compile
description: Deploy Prunelle as a Bun server, a CDN-ready static export (--static), or a zero-dependency single executable (--compile) with atomic reloads and health checks.
section: production
order: 1
---

Prunelle supports three first-class deployment modes from the exact same codebase.

## Bun Server (`prunelle build` + `prunelle start`)

```bash
prunelle build
PORT=3000 prunelle start
```

Serves dynamic SSR routes, streaming `<Suspense>`, server actions, API routes, prerendered pages, and immutable `/_pru/*` client assets directly from `Bun.serve()`. Prerendered pages go out with `Cache-Control: no-cache` and an ETag, so a browser or proxy keeps them and gets a `304` while they have not changed.

`prunelle build` precompresses hashed assets, `public/` files, and prerendered pages (`>= 256` bytes) of a format not compressed already: text, SVG, WASM, TTF, OTF and ICO, not WOFF2, images or video, into `.br` (quality 11, content-cached in `.prunelle-cache/` for 7 days so repeat builds only compress changed files) and `.gz` sidecars, keeping each only when smaller. The server streams those sidecars directly and compresses dynamic or streamed `<Suspense>` responses on the fly (zstd or gzip). Pre-existing `.br`/`.gz` files in `public/` are preserved as-is.

## Single standalone executable (`prunelle build --compile`)

Compile your entire server, routes, `prunelle.config.ts` plugins, client bundles, and `public/` assets (`with { type: "file" }`) into **one self-contained native binary** using Bun 1.5's Ahead-of-Time (AOT) compiler and runtime trimmer:

```bash
prunelle build --compile ./server
./server
```

- **Cold boot + first page**: **~6.3 ms** (`6.3 ms` measured on Bun 1.5.0 typed AOT + server feature-shaking + `--trim`, `3.3 MiB` anonymous RSS / `28.9 MiB` total VmRSS, `46.6 MiB` binary; see [Benchmarks](/docs/production/benchmarks))
- **AOT, hardening & trim controls**: `--compile` compiles TypeScript/TSX routes directly to AOT machine code, feature-shakes unused server modules (shared store, actions, consent, CSP reports, HTTP/2, streaming gzip), trims unused Bun/Node.js runtime APIs, strips function source text, and blocks `eval()`/`new Function()`/`node:vm` (`disallowCodeGenerationFromStrings: 'strict'`) by default. Pass `--allow-eval` if a dependency needs runtime code generation, `--no-aot` for a JIT bytecode binary (e.g., if a third-party dependency patches built-in prototypes), `--no-trim` to keep every runtime API, or `--trim-locales en,fr` to keep ICU data only for those locales (note: requesting a removed locale exits the binary, so list every locale your app and host environment use). Run `prunelle check --aot` beforehand or `prunelle build --compile --explain [text|json|trim|guards|allocations|forms|statistics]` to audit AOT slow paths and trimmed APIs on the compiled server graph.
- **Shared runtime (`--shared-runtime`)**: pass `prunelle build --compile --shared-runtime` (programmatically `compile: { runtime: false }`) to omit the embedded Bun runtime and write a small `.aot` program file (~4.9 MiB on `bench-app` instead of ~46 MiB), run with `bun --aot-program-file ./dist/server-bin.aot`. Multiple Prunelle apps on the same server then share one `bun` runtime on disk and in RAM.
- **Profile-guided layout (`--pgo-record` / `--pgo`)**: record startup and hot-route order once with `prunelle build --compile ./server-rec --pgo-record`, run `BUN_AOT_ORDER_OUT=server.order ./server-rec`, then rebuild with `prunelle build --compile ./server --pgo server.order` so Bun places startup code and data together in the binary.
- **HTTP/2 & HTTP/3**: set `http2: true` in `prunelle.config.ts` (or `app.serve(port, host, { http2: true })`) to serve HTTP/2 alongside HTTP/1.1 on the same port (ALPN `h2` with TLS, or `h2c` prior knowledge behind a reverse proxy). Set `tls` together with `http3: true` to serve HTTP/3 (QUIC over UDP alongside HTTPS); `http3: true` without `tls` throws at serve time, and unused `http2`/`http3` branches are feature-shaken out of `--compile` binaries.
- **`NODE_ENV`** defaults to `production` inside compiled binaries
- **Environment**: the binary reads no `.env` and no `bunfig.toml` from the folder it starts in, so a stray file there cannot change its settings or preload code. The host passes the environment: `Environment=`/`EnvironmentFile=` in a systemd unit, `environment:`/`env_file:` in Compose, or `ENV` in a Dockerfile. `PRUNELLE_DEV=1` is refused at start.
- **Workers**: `new Worker(new URL('./x.worker.ts', import.meta.url))` in server code (a literal relative path) needs no setup. `prunelle build` finds it, builds the file beside the server bundle and points the URL at it, and `--compile` embeds it, so the Worker runs the same under `prunelle start` and in the binary. The worker may start workers the same way, and `./x.worker.js` finds `x.worker.ts`. Code the browser runs (islands) starts its own workers and is left alone; a shared module that both server code and an island import is scanned for server workers (guard any browser-only `new Worker()` with `typeof window !== 'undefined'` or `onMount()`). A `new Worker(` whose path is not a literal, or whose file is missing, is not embedded: the build warns `[build/worker-url]` with the file and line.
- **SQLite (`bun:sqlite`)** works out of the box alongside the binary
- **Built-in health check & container `HEALTHCHECK`**: The Bun server and compiled binaries expose `GET /_pru/health` (or `${assetPrefix}/health`), answering `200 { ok: true }` (`Cache-Control: no-store`) or `503 { ok: false, checks }` when an app `healthCheck` or plugin `api.healthCheck(name, fn)` fails. The answer is cached for 5 seconds and a check that takes over 5 seconds fails; the failure shows as `check failed` in the body and the error goes to stderr, so a probe never reads a database message. Compiled binaries accept `--health` so Dockerfiles need no `curl`:

```dockerfile
HEALTHCHECK --interval=30s --timeout=3s CMD ["./server", "--health"]
```

A `--static` export served by `prunelle start` has no health route: probe a page such as `/` instead.

Every `prunelle new` template ships a `Dockerfile` doing all of this. It builds the binary on `oven/bun` at the Bun version that scaffolded the app, then copies the binary alone onto `gcr.io/distroless/base-debian12` (about 130 MB with the app template). It runs as uid 1000 with `HOST=0.0.0.0` and `HEALTHCHECK ./server --health`. The `app` template adds a `compose.yaml` that publishes the port on `127.0.0.1` for the proxy in front, keeps the SQLite store in `data-prod/` (a folder uid 1000 can write, created before the first start), and runs the container read-only without capabilities. It reads `AUTH_SECRET`, `MAIL_URL`, `MAIL_FROM` and `SITE` from `.env` and refuses to start without them.

Every response also carries an `x-request-id` header (reusing a safe incoming `x-request-id` only when `trustProxy` is truthy), exposed as `ctx.requestId` and passed to `onError`. Under `prunelle dev`, responses include a `Server-Timing` header breaking down `middleware`, `load`, `render`, and `stream` phases (zero overhead in production).

## Logs

An unhandled error with no `onError` hook to hear it goes to stderr as one line naming its source, method, path and request id, followed by its stack. `log` in `prunelle.config.ts` makes that line JSON for a log collector, and turns on an access log:

```ts
export default defineConfig({
  log: { format: 'json', access: true },
})
```

- `format: 'json'` prints each unhandled error as one JSON object with `time`, `level`, `msg`, `source`, `method`, `path`, `requestId`, `error` and `stack`.
- `access: true` prints one line per request to stdout, files and prerendered pages included: `GET /posts 200 3.4ms [a1b2c3d4-5]`, or a JSON object with `method`, `path`, `status`, `duration` and `requestId` under `format: 'json'`. The query string and the client's address stay out of it, as either can identify a person. The health probe is not logged, and the duration ends when the response is ready to send, before a streamed body.

With neither the access log nor a plugin listening through `api.onRequestEnd()`, the server measures nothing per request.

### Traces

**Tier: experimental.** It may break in any minor release until it has been hardened, and `prunelle check` says so in each app using it ([tiers](/docs/plugins/ecosystem#tiers)).

`@prunellejs/otel` sends each request to an OpenTelemetry collector as a trace: a server span with its method, route template (`/reset/:token`, never the raw path, which can hold a token), status and request id, and one child span per phase (`middleware`, `load`, `render`, `stream`). It has no dependency and speaks OTLP/HTTP JSON, gzipped and retried on a 429, a 5xx or a network failure, which Jaeger, Tempo, Honeycomb and the OpenTelemetry Collector accept:

```ts
import { otel } from '@prunellejs/otel'

export default defineConfig({
  plugins: [otel()],
})
```

It reads the standard variables: `OTEL_EXPORTER_OTLP_ENDPOINT` (such as `http://localhost:4318`), `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_SERVICE_NAME`, or `endpoint`, `headers` and `serviceName` passed to `otel()`. `rawPath: true` also exports the request path as `url.path`; the query is never exported. Without a collector, `prunelle check` and a production start say so. A request carrying a W3C `traceparent` continues that trace, so a span from the proxy or the caller links to it. Spans go out every 5 s or 512 at a time, at most 8192 wait for a collector that does not answer, and shutdown sends what is left.

## Behind a proxy, in a container

Two defaults assume the app is reached directly, and both fail quietly once a TLS proxy or a container sits in front.

**The bind address.** `prunelle start` listens on `127.0.0.1` unless `--host` or the `HOST` environment variable says otherwise, and a container's published port cannot reach a loopback address. Set `HOST=0.0.0.0` (or pass `--host`) in the image. A production start on a loopback address prints `prunelle: the server listens on 127.0.0.1 ...` as a reminder. A compiled binary binds every interface unless `HOST` or `--host` is set, takes `--port` and `--host` as `prunelle start` does, refuses an invalid port with the same message and prints the same loopback reminder.

```dockerfile
ENV HOST=0.0.0.0 PORT=3000
CMD ["prunelle", "start"]
```

**The origin.** The CSRF check compares the `Origin` header of each POST with the origin the server computes. Behind a proxy that ends TLS the server sees `http://`, the browser sends `https://`, and every POST answers `403` with `Cross-site request blocked: untrusted origin`. Two keys in `prunelle.config.ts` settle it:

```ts
export default defineConfig({
  site: 'https://example.com',
  trustProxy: true,
  trustedOrigins: ['https://admin.example.com'],
})
```

- `trustProxy`: `true` for one proxy in front, or the number of proxies. The server then reads `x-forwarded-proto` and `x-forwarded-host`, so the proxy has to send them. `ctx.ip`, rate limits and secure cookies read the same hops.
- `trustedOrigins`: other origins allowed to POST, for a site served from a second domain.

The first refused POST is logged once with both origins and these key names, so the log says which one to set.

## Several processes on one machine

One Bun process serves requests on one core. `--workers` starts several on the same port, and the kernel spreads connections across them:

```sh
prunelle start --workers 4      # or --workers auto, one per core
```

- It runs on Linux, where `SO_REUSEPORT` balances connections, and needs a fixed port.
- The first process serves nothing and loads neither the config nor the app. It starts one worker, the others once that one listens, starts again one that dies after it listened, and passes `SIGTERM`, `SIGINT` and `SIGHUP` on to them. A worker that exits before it listens stops them all, however long it took, since its error would only repeat, so a broken config or an unreachable database is reported once. A worker stops by itself when the first process dies, even killed with `SIGKILL`, so a restarted one never shares the port with the old workers. A second `prunelle start` on a port another process holds fails and names the port, since the workers share it only with each other. Bun's own flags, such as `--smol` or `--preload`, reach every worker.
- Each worker loads a new build when it lands, as a single process does.
- With neither `PRUNELLE_FORM_SECRET` nor `AUTH_SECRET` set, the workers share one random secret made at start, so a form one rendered is accepted by the others. `@prunellejs/analytics` salts visitors with it too.
- Without `store`, the first worker warns what each process still keeps alone, from the list below.

## Several processes, one store

Each process keeps its rate limits, its cached pages and its `@prunellejs/live` rooms in its own memory. With two processes behind a load balancer, a client gets twice its limit, a page dropped from the cache on one process stays cached on the other, and a message published on one process never reaches the streams of the other. `store` in `prunelle.config.ts` names a database every process opens:

```ts
export default defineConfig({
  store: 'data/app.db',
})
```

- A SQLite file serves several processes on one machine. Its path is relative to the app root, and its folder must exist.
- A `postgres://` URL serves several machines: `store: process.env.DATABASE_URL`, read when the server starts, so the password stays out of the build.

prunelle creates its two tables, `prunelle_rate_hits` and `prunelle_messages`, on first use, and deletes expired rows every minute.

- **Rate limits** count in the store, so the limit holds across every process. An action, a plugin route and each `api.rateLimiter()` count under one name every process gives it.
- **[`invalidateCache()`](/docs/core/routing-and-layouts#dropping-cached-pages)** drops the page in every process, not only the one that ran the action.
- **`@prunellejs/auth` and `@prunellejs/jobs`** keep their accounts and queues in the app's `store`, SQLite or Postgres, when given no store of their own. On Postgres every machine shares one queue: a job runs on one of them (`for update skip locked`) and a cron tick is claimed by one.
- **`@prunellejs/live`**: `rooms.publish()` reaches the streams of every process. On Postgres a message arrives at once, through `LISTEN`/`NOTIFY`; on SQLite each process checks for new messages every 200 ms while it has a stream open. `members()`, `size()` and coalesced presence still count the streams of their own process.

Without `store`, nothing changes: each process keeps its own counts and rooms, and opens no database.

Give each app its own database or SQLite file. The channels, the `prunelle_messages` table and the rate-limit scopes carry no app name, so a staging and a production app pointed at one Postgres database would see each other's live messages, cache invalidations and rate-limit rows.

`--workers` still warns when a `store` is set about what stays per process: rate limits that count in memory (limiters made with `createRateLimitStore()` and the ones a plugin leaves unnamed, `store` or not) and what a plugin names, such as the `members()`, `size()` and `coalesce()` of `@prunellejs/live`.

### Personal data in the store

`prunelle_rate_hits` keeps, for each rate-limited request, the client key it counts by: by default the client's IP address (an IPv6 address as its /64 network) with the limiter's name and a timestamp. A row is kept for the length of its limiter's window and deleted by the next sweep, within a minute of expiring. An IP address is personal data under the RGPD. The basis is the publisher's legitimate interest in protecting the service against abuse (art. 6.1.f), and the data is used for nothing else. List it in your processing register with that purpose and the window as its retention, and mention it in your privacy notice. A `rateLimit.key` of your own, such as an account id, is kept the same way.

### What each process keeps

`store` covers the kernel's share. The rest of an app's state is shared by a secret in the environment, a plugin's own store, or not at all. This is what two instances do to each piece when nothing is set:

| State | Two instances, nothing set | Shared by |
| :--- | :--- | :--- |
| Rate limits, auth lockouts included | Each counts alone: a client gets twice its limit. | `store` |
| Cached pages (`export const cache`) | Each keeps its own copy, within its own `routeCache` caps, and `invalidateCache()` drops only the copy of the instance that ran it. | `store` carries the drop to every instance; the copies stay per process. |
| `@prunellejs/live` rooms | `publish()` reaches the streams of its own instance only. | `store`. `members()`, `size()` and coalesced presence stay per process. With `replay` every instance stays subscribed, so each keeps the buffer and a reconnecting client gets what it missed from whichever one it reaches. |
| The app's signing secret: a form's `protect` timestamp, and the errors a failed zero-JS form carries to the page that shows them | Each makes a random one at start: a form rendered by one instance is refused by the other, and the field errors are lost. The workers of one `--workers` start share theirs. | `PRUNELLE_FORM_SECRET`, else `AUTH_SECRET`. A production start warns while neither is set and a form uses `protect.minTime`. |
| `@prunellejs/auth` accounts and sessions | In memory, refused at a production start. | A SQLite `store`, or `createAuth({ store: sqliteAuthStore('data/auth.db') })`: one machine. Across machines, an `AuthStore` of your own. |
| `@prunellejs/auth` secret (two-factor seeds, passkey and OAuth cookies) | Refused at a production start. | `AUTH_SECRET`, the same on every instance. |
| `@prunellejs/jobs` queue and schedules | In memory, refused at a production start unless `allowMemoryInProd`, where each instance runs every schedule. | A SQLite `store`, or `createJobs({ db: 'data/jobs.db' })`: leases run each job once. |
| `@prunellejs/db` tables | In memory, refused at a production start. | A SQLite `store` or `createDb({ url })` file for one machine, a `postgres://` URL for several. |
| `@prunellejs/files` uploads | `memoryFiles()`, refused at a production start. | `diskFiles(dir)` on a volume every instance mounts, `s3Files()` across machines. |
| Signed file URLs | Refused at a production start. | `FILES_SECRET`, else `AUTH_SECRET`. |
| `@prunellejs/analytics` visitors | Each salts the visitor hash its own way, so a visitor counts once per instance. The workers of one `--workers` start share their salt. | `ANALYTICS_SECRET` |

Per process by design: the `/_pru/health` answer (cached 5 seconds), the request id prefix, and the memos of compiled templates and keys. Every instance runs the same build: routes, actions and prerendered pages come from its `dist/`.

## Graceful shutdown

`prunelle start` and compiled binaries shut down gracefully on `SIGTERM`, `SIGINT`, or `SIGHUP`, so rolling deploys drop no requests. The server stops accepting new connections, `@prunellejs/live` closes open streams, a page still streaming `<Suspense>` boundaries ends with its document tail (its unresolved fallbacks stay), and each plugin's `api.onShutdown()` hook runs. The process exits `0` once in-flight requests finish, or cuts stragglers and exits `1` after 10 seconds. Under `--workers`, each worker does this and the first process exits with the highest code among them.

## Atomic `dist/` replacement & zero-downtime reload

`prunelle build` stages output beside `dist/` and swaps it into place only once every step (bundling, plugin hooks, prerendering, and `--compile`) succeeds. A failed build leaves the previous `dist/` byte-for-byte intact.

On Linux, `prunelle start` is a small primary process that serves nothing and a worker that does. When a new build lands, the primary starts a new worker on it beside the old one, sharing the port. From the first file swapped until the new worker listens, the old one holds the requests that reach it, as its files are going. Once the new worker listens, the old one stops listening and lets the requests it took finish, sends each request it holds to the new worker over loopback on the same port (method, path, headers and streamed body as they came) and returns the new worker's answer unchanged, then runs its `api.onShutdown()` hooks and exits, so a deploy needs no restart and no client gets a redirect or an empty answer, a webhook that follows no redirect included. The client's address travels with the forwarded request, in a header the new worker believes only from loopback and only with a token the workers of that `prunelle start` share, so `ctx.ip`, rate limits and analytics see the real client and an outside request cannot set it. A connection the kernel had just queued on the old socket as it closes is reset; set `net.ipv4.tcp_migrate_req=1` (Linux 5.14 and later) to have the kernel hand it to the new worker instead. A process never loads a second build, because Bun never unloads a module: memory stays flat over any number of deploys. If the new build fails to load, its error is logged and the previous worker keeps serving. Changing port, host, or `maxRequestBodySize` still requires a restart. With `--port 0`, or off Linux, one process serves and a new build needs a restart.

To keep deferred island chunks working for pages loaded right before a deploy, each build carries forward dropped hashed client files from the previous build (via hard links, or copies if unsupported) for one deploy cycle before removing them.

Prunelle marks its build directory with `.prunelle-output` and refuses to overwrite an `outDir` containing unrecognized files, preventing a mistyped `outDir` from wiping unrelated data. An existing folder without the marker is replaced only when it is empty or looks like an older prunelle build (a `manifest.json` beside a `server/` folder, or a `_pru/` or `_kay/` folder). A folder that merely holds a subfolder named like a custom `assetPrefix` (`docs/assets/` with `assetPrefix: '/assets'`) is refused, so delete it or pick another `outDir`. An `outDir` inside `publicDir` is refused at build as well, because the server bundle would be served as public files: set it outside `public/`, for example `dist`.

## Static HTML export (`prunelle build --static`)

```bash
prunelle build --static
```

Outputs a ready-to-host directory in `dist/` containing:

- Every route and `paths()` page (expanded across locales if `@prunellejs/i18n` is enabled). Dynamic pages without `paths()` fail the build because a static host cannot render them; dynamic API routes are skipped. A static `GET` API route is written with the extension of its content type (`/api/ping` answering JSON becomes `api/ping.json`, and `prunelle start` serves it at `/api/ping` too), and one whose `GET` answers 204, 405 or another non-200 below 500 is skipped with a warning naming it, while a page answering non-200 fails the build.
- `404.html` (from `src/routes/_404.tsx`), plus `<folder>/404.html` for each static non-group subfolder `_404.tsx`.
- Consolidated, content-hashed CSS/JS/font assets under `dist/_pru/` with `.br` and `.gz` sidecars.
- All `public/` files, RSS feeds, `sitemap.xml`, and generated OG `shareCard()` PNGs.

### Static export CSP & host headers

Unless `security: false` or `security: { csp: false }` is set, every exported HTML page (including `404.html`) embeds a `<meta http-equiv="Content-Security-Policy">` tag with exact SHA-256 hashes for that page's inline styles and scripts and no `'unsafe-inline'`.

Browsers ignore `frame-ancestors`, `report-uri`, `report-to`, and `sandbox` inside `<meta>` tags, so Prunelle strips them from the meta policy. The export writes the response headers that cannot live in HTML, from the app's `security` options (`security: false` writes none), in three files at the root of `dist/`:

- `_headers`: read by Netlify and Cloudflare Pages as it is.
- `prunelle.caddy`: directives for a Caddy site block, `import /path/to/dist/prunelle.caddy`.
- `prunelle.nginx.conf`: `add_header` lines for an nginx `server` block, `include /path/to/dist/prunelle.nginx.conf;`.

They carry `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `Strict-Transport-Security` (on HTTPS) and a `Content-Security-Policy` of the directives a page's own policy does not set (`frame-ancestors`, `base-uri`, `form-action`, `object-src`, `report-uri`, `sandbox`). A `_headers` file in `public/` is kept as it is.

The 3xx redirect rules of `dist/_redirects` (`from to [status]`, one per line; the `redirects` of `prunelle.config.ts` are written there, followed by the rules of your own `public/_redirects`) become `redir` lines in the Caddy snippet and `location = ... { return ...; }` blocks in the nginx one. Non-3xx rewrites/status codes and sources with `*` or `:` are left to `_redirects`, which Netlify and Cloudflare Pages read themselves. The snippets are served like any file of `dist/`.

`prunelle start` also serves a `--static` export directly from an in-memory file index (`17.1 µs` per `200`, `2.0 µs` per `304`), with `ETag`, `304`, `HEAD`, and automatic pickup of new static builds without restart.

## Programmatic server & build APIs

To embed a built Prunelle app inside a custom Bun program or run builds from scripts:

- **`createServer({ root, outDir?, ... })`** from `prunelle/server`: loads a built app and returns `{ handle(request), serve(port, hostname), reloadInto(server), closeStreams(), dispose() }`.
- **`build(options)`**, **`createBuildCache()`**, **`analyzeBundleWeights()`**, and **`computeEcoIndex()`** from `prunelle/build`: run programmatic production, static, or incremental builds and inspect bundle or EcoIndex reports in code.
