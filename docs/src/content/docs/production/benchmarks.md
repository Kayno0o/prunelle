---
title: Benchmarks
description: Prunelle, six other full frameworks and two bare libraries built and measured by one harness, with method, versions and date, route caching, compiled cold boot, real-app migrations, and EcoIndex figures.
section: production
order: 2
---

The framework comparison below comes from one harness, `bun run bench:compare`, so every cell has a source in this repository. The other tables say where their figures come from and when they were measured.

## Framework comparison

<!-- bench:start -->
Measured on 2026-12-18 (AMD Ryzen 5 7600 6-Core Processor, Bun 1.4.5, headless Chromium 156.0.8078.4, median of 3) by `bun run bench:compare`: every app renders the same markup from the same data, built and measured by one harness on one machine. prunelle 0.13.0, kay 1.112.2, solid-js 1.9.17, @solidjs/start 2.2.5, svelte 5.57.1, @sveltejs/kit 3.5.2, astro 7.3.8, next 16.4.6, nuxt 4.6.2. The harness and every app are public in [`bench-compare/`](https://github.com/Kayno0o/prunelle/tree/main/bench-compare) of https://github.com/Kayno0o/prunelle: if you use one of these frameworks and your app could be written better, send the change.

| Metric | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Kind | full framework | full framework | bare library | full framework | bare library | full framework | full framework | full framework | full framework |
| Clean build | **82.0 ms** | 446 ms (496 ms with `kay check`) | 142 ms | 2,809 ms | 88.2 ms | 815 ms | 690 ms | 2,188 ms | 2,198 ms |
| Build output (raw) | 43.9 KB | 201.1 KB | **20.8 KB** | 514.6 KB | 59.4 KB | 506.5 KB | 479.1 KB | 1044.0 KB | 2295.6 KB |
| Products page JS sent | **3.1 KB** | 10.0 KB | 7.4 KB | 30.6 KB | 20.0 KB | 33.7 KB | 7.8 KB | 112.5 KB | 68.7 KB |
| Table page JS sent | **6.0 KB** | 12.1 KB | 7.4 KB | 15.3 KB | 20.0 KB | 33.9 KB | 8.7 KB | 113.4 KB | 64.9 KB |
| Products page renders/s | **9,273** | 3,575 | 1,722 | 424 | 3,413 | 1,020 | 1,901 | not measured | 570 |
| Table: create 10,000 rows | **217.6 ms** | 237.0 ms | 227.9 ms | 231.7 ms | 233.8 ms | 241.3 ms | 223.7 ms | 348.6 ms | 246.8 ms |
| Table: replace 1,000 rows | **22.1 ms** | 24.0 ms | 24.6 ms | 23.7 ms | 25.4 ms | 25.2 ms | 24.9 ms | 28.8 ms | 26.4 ms |
| Table: select row | **0.20 ms** | 0.30 ms | 0.30 ms | 0.30 ms | 0.80 ms | 0.70 ms | 0.30 ms | 1.3 ms | 0.60 ms |
<!-- bench:end -->

JS sent is the page's script responses as they crossed the network, the encoding the server chose included. The full output of the run, with the Chromium timings of both pages, is `bench-compare/results.md`, and the raw figures `bench-compare/results.json`.

### Method

- **One app, one machine.** Every framework renders the same layout, 500 products and one counter on `/`, and the same keyed table on `/table`, from the seeded data in `bench-compare/shared/data.ts`. prunelle is `bench-app`; the others are `bench-compare/apps/*`, each with its own `package.json` and `bun.lock`, outside the workspaces. Before any figure is taken, the harness checks that every app renders the same markup on the server and the same rows in the browser, and that the counter answers a click.
- **Build.** A clean production build of each app run through its framework's own command, each tool's caches removed first, the wall time the median of the runs. Output is everything the build deploys, server and client, without dependencies, source maps and precompressed copies. `kay build` runs `kay check` and is timed with and without it; `prunelle build` runs no check, `prunelle check` being a command of its own; Next's build type-checks as it goes. prunelle's output includes the `@prunellejs/spa` chunk that `bench-app` loads on a route of its own. Solid and Svelte are bare libraries, plain `Bun.build` setups with no server build: their server compiles the source when it starts, so their build time and output count the client bundle alone. SolidStart and SvelteKit are their full-framework counterparts, built by their own `vite build` with Nitro and the Node adapter.
- **Compression.** Sizes are the bytes of each response as Chromium received them, not a recompression afterwards. prunelle's own server sends build files as brotli 11 and a page rendered per request as zstd 3, and the harness puts the other apps behind the same encodings, so no framework is judged on a level only another was tuned for. A `bench:weight` figure is gzip level 9, a stable budget for CI and not what a browser downloads.
- **Server rendering.** The products page rendered in-process through each app's request handler, measured by mitata. The request has no `Accept-Encoding` and no cache header, so every sample renders the page and no compressed or cached response is reused. Next is left out: it serves only through its own HTTP server, and a socket round trip would count against it alone.
- **Table operations.** The js-framework-benchmark keyed operations on fresh pages, from the click until the DOM holds the result and is laid out, paint excluded, the median of 10 samples after 2 warm-ups. Each table is written the way its framework's js-framework-benchmark entry is.
- **What differs by design.** Solid and Svelte hydrate the whole page, so their HTML carries the page data as JSON. SolidStart, SvelteKit and Nuxt hydrate the whole page too, with the page data in their own payload. Astro hydrates its counter and table as Solid islands. Next renders server components and hydrates its client ones. kay v1 and prunelle hydrate only their islands.


Static pages without interactive components ship **0 B** of JavaScript. Their head still holds one `<script type="speculationrules">` JSON block for link prefetching (`navigation: { prefetch: false }` removes it), and a page that marks a panel with `data-pru-keep-scroll` or that a browser prefetches under `@prunellejs/analytics` carries one small inline script.

## Server throughput & route caching

Since v0.3.0, exporting `export const cache = '1h'` caches 200 HTML responses and their compressed variants in a bounded in-memory LRU store (`500` entries / `32 MiB`) with stale-while-revalidate refresh. The figures are renders per second, calling the app's request handler in-process with `bun run bench:server` (mitata, 500 products). The v0.2.0 and v0.3.0 columns were recorded at those releases; the v0.8.0 column was measured on 2026-12-01 at `eb0b248`, Bun 1.4.5, one run:

| Workload | v0.2.0 uncached | v0.3.0 uncached | v0.3.0 (`cache = '1h'`) | v0.8.0 uncached | v0.8.0 (`cache = '1h'`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Raw HTML | 5,272/s | 5,416/s | **140,120/s** | 5,552/s | 111,015/s |
| Gzip (LRU) | 5,576/s | 5,484/s | **329,749/s** | 4,789/s | 233,899/s |
| Zstd (LRU) | 5,660/s | 5,573/s | **318,676/s** | 4,919/s | 237,342/s |

The v0.8.0 cached figures and its uncached gzip and zstd are lower than the v0.3.0 ones. The Bun version and host load of the earlier runs were not recorded, so this page does not attribute the difference.

### Compiled binary footprint (`--compile`)

| Metric (median of 3) | v0.2.0 | v0.3.0 | v0.8.0 (2026-12-01) |
| :--- | :---: | :---: | :---: |
| Cold boot + first page | 16.3 ms | **15.1 ms** | 14.1 ms |
| Anonymous RSS (`RssAnon`) after 1st page | 9.4 MiB | **9.3 MiB** | 9.7 MiB |
| Total `VmRSS` after 1st page | 49.2 MiB | **49.2 MiB** | 49.6 MiB |

### Static export serving

`createStaticDirServer()` indexes a `--static` export once at startup (`200` pages, median per request; recorded at v0.3.0, not re-measured since):

| Request type | Latency |
| :--- | :---: |
| HTML page (`200 OK`) | **17.1 µs** |
| Conditional hit (`304 Not Modified`) | **2.0 µs** |
| Hashed asset (`200 OK`) | **15.6 µs** |
| Missing path (`404`) | **1.2 µs** |

## Stylesheet consolidation & per-route CSS

In v0.3.0, `@prunellejs/ui` splits each grammar into `base.css` + per-component sheets, and `prunelle build` consolidates local stylesheets into at most one site-wide cached sheet plus one per-route sheet:

| Route | v0.2.0 CSS (raw / gz) | v0.3.0 CSS (raw / gz) | Delta (gz) |
| :--- | :---: | :---: | :---: |
| Docs `/` and `/docs/*` | 51.70 KB / 9.17 KB | **20.17 KB / 5.03 KB** | **−45.1%** |
| Noticeboard `/` | 22.01 KB / 3.83 KB | **10.96 KB / 3.12 KB** | **−18.5%** |
| Noticeboard `/login` | 22.01 KB / 3.83 KB | **9.99 KB / 2.84 KB** | **−25.8%** |
| Noticeboard `/notices/:id` | 22.01 KB / 3.83 KB | **8.28 KB / 2.24 KB** | **−41.5%** |

Recorded at v0.3.0 and not re-measured since. Measured in headless Chromium (median of 5 fresh browser contexts navigating `/` cold then `/docs/plugins/ui` warm):

- Linked stylesheets on `/` and `/docs/*` dropped from **3 → 1** (and **3 → 2** on `/grammars`).
- First-visit CSS transfer on `/` dropped from **8.88 KB → 4.76 KB** (`−46.4%`).
- First-visit CSS render-blocking span dropped from **4.10 ms → 3.10 ms**.
- Second-visit `DOMContentLoaded` on `/docs/plugins/ui` (100% cached CSS): **5.10 ms**.

<Callout title="Zero client JS regressions" tone="tip">
v0.3.0 added **0 bytes** of eager client JS across `bench-app`, `examples/noticeboard`, `examples/showcase`, and this docs site. CI fails any commit that grows a tracked route's eager JS by more than 100 B, against the committed figures and against those recorded at the last release, and a route recorded at 0 B, such as `bench-app`'s `/about`, that ships any JS at all. A removed or renamed route, or a missing app, fails too.
</Callout>

## Real-world apps

Interleaved benchmarks against two applications migrated from kay v1 onto what became Prunelle, run on one host (Linux x64, Bun 1.4.5) against identical databases and content. The full tables, with the host load of each run, are in [`BENCHMARKS.md`](https://git.kaynooo.fr/kaynooo/prunelle/src/branch/main/BENCHMARKS.md). They were measured on 2026-11-24, before kay v2 became Prunelle, so the right-hand figures are Prunelle's under its old names, and they predate every release since.

### Full-stack app (`polaris`: SQLite, `@prunellejs/ui`, `@prunellejs/mcp`, `--compile`)

Base `orbit@ad21c7f` (kay 1.112.2 on Elysia 1.4.31), after `orbit-v2@5b67ddf` on `kayjs@56e0c2c` (`v2.0.0-alpha.7`, native `Bun.serve`). 100 seeded bookmarks across 8 folders in SQLite, compiled as a standalone executable:

| Metric | Before (kay v1) | Prunelle | Delta |
| :--- | :---: | :---: | :---: |
| Cold build wall / CPU | 2,797 ms / 7,047 ms | **168 ms / 362 ms** | **−94.0% / −94.9%** |
| Cold build Peak RSS | 484.8 MiB | **154.9 MiB** | **−68.0%** |
| `build --compile` wall | 2,904 ms | **466 ms** | **−84.0%** |
| Standalone binary size | 125.63 MiB | **104.77 MiB** | **−16.6%** |
| Cold boot to first `200 OK` | 98.9 ms | **72.5 ms** | **−26.7%** |
| Idle `RssAnon` / `PSS` | 39.4 / 93.5 MiB | **25.6 / 64.7 MiB** | **−35.0% / −30.8%** |
| SSR `GET /` (gzip, c=4) | 406.1 req/s | **773.6 req/s** | **+90.5%** |
| Home `/` HTML (raw / gz) | 67.29 KB / 8.33 KB | 80.39 KB / **6.93 KB** | **+19.5% raw** / −16.9% gz |
| Home `/` eager JS (gz) | 90.31 KB (62 files) | **17.92 KB (17 files)** | **−80.2%** |
| Home `/` CSS (gz) | 20.53 KB | **9.29 KB** | **−54.8%** |

### Static content site (`devlog`: Markdown, Shiki, AVIF/WebP images, `--static`)

Base `devlog@bbe5842` (kay 1.104), after `devlog@21b7dc3` (kay `2.0.0-alpha.6`).

| Metric | Before (kay v1) | Prunelle | Delta |
| :--- | :---: | :---: | :---: |
| Cold `--static` build wall / CPU | 2,287 ms / 6,690 ms | **1,665 ms / 2,565 ms** | **−27.2% / −61.7%** |
| Cold build Peak RSS | 824 MiB | **336 MiB** | **−59.2%** |
| `dist/` raw size | 7.29 MiB (166 files) | **1.93 MiB (95 files)** | **−73.5%** |
| Home `/` HTML (br) | 8.62 KB | **2.85 KB** | **−66.9%** |
| Home `/` CSS (br, cached files) | 0 KB (inlined in the HTML) | 7.26 KB (2 files) | split into cacheable files |
| Home `/` JS (br) | 147 B | **0 B** | **−100%** |
| `bun.lock` dependency graph | 407 packages | **101 packages** | **−75.2%** |
| `node_modules` on disk | 324.3 MiB | 355.2 MiB | **+9.5%** (native prebuilts: `oxc-parser`, `sharp`, `lucide`) |

## Reproducing locally

Run the benchmark scripts from the repository root, or inspect any Prunelle app's exact per-route JS, CSS, font, first-load, and EcoIndex weights with `--analyze`:

```bash
bun run bench          # Build, SSR throughput, and Chromium table ops
bun run bench:server   # Compiled binary cold boot, RSS, and cached/uncached SSR
bun run bench:compare  # Builds and measures prunelle, kay v1, Solid, SolidStart, Svelte, SvelteKit, Astro, Next.js and Nuxt, then rewrites the comparison tables (about 30 minutes, 3 runs by default)
bun run bench:weight   # Eager JS budget check across bench-app (alone and with each plugin), examples, and docs
prunelle build --analyze
```

CI gates page weight only. Speed and memory figures are measured by hand with the scripts above, because timings on a shared CI runner vary more than a regression worth catching.
