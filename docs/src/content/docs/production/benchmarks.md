---
title: Benchmarks
description: Prunelle's own figures with source, method and date, the other frameworks' figures from the kay v1 harness, route caching, compiled cold boot, real-app migrations, and EcoIndex figures.
section: production
order: 2
---

Each table below says where its figures come from and when they were measured. Two harnesses are involved, and the other frameworks are not run from this repository yet ([#317](https://git.kaynooo.fr/kaynooo/prunelle/issues/317)), so the framework comparison is split in two and is not a single ranking.

## Framework comparison

### Prunelle, measured in this repository

Measured on 2026-12-01 at commit `eb0b248` on Linux x64 (AMD Ryzen 5 7600, **Bun 1.4.5**, headless Chromium), one run of `bun run bench` (the build time is the median of 3) and `bun run bench:weight`. The app is `bench-app`: a 500-product SSR page with an interactive counter island, and a 10,000-row reactive table.

| Metric | Prunelle |
| :--- | :---: |
| Clean build through the `build()` API, no typecheck (`prunelle check` does that) | 24.2 ms |
| Client JS the build writes, 4 routes, 6 files (gzip) | 13.92 KB |
| Products page eager JS (gzip), `bench:weight` | 4.16 KB |
| Table page eager JS (gzip), `bench:weight` | 8.46 KB |
| Products page JS shipped, loaded in Chromium (gzip, 3 files) | 4.21 KB |
| Table page JS shipped, loaded in Chromium (gzip, 3 files) | 8.59 KB |
| Products page renders/s, in-process through the request handler (mitata) | 5,592 |
| Products page: script / style / layout / JS heap | 0.94 ms / 6.43 ms / 26.25 ms / 882.1 KB |
| Table: create 10,000 rows | 234.6 ms |
| Table: replace 1,000 rows | 24.1 ms |
| Table: select row | 0.20 ms |

`bun run bench:weight` reports each route's eager JS as the build emits it, and 0 B for the static page; CI gates those figures. The Chromium rows come from `bun run bench`, which loads each page and counts every JS response.

### The other frameworks, from the kay v1 harness

Source: `bench/results.md` of `kaynooo/kayjs`, run on 2026-10-28 on the same CPU with Bun 1.4.4, kay 1.82.0, solid-js 1.9.17, svelte 5.57.1, astro 7.3.8, next 16.4.3 and nuxt 4.6.2, each value the median of 3. Every app there renders the same markup from the same data, checked before measuring.

| Framework | Products JS (gz) | Table JS (gz) | Renders/s (in-process) | 10k rows | Clean build | Deploy output (gz) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| kay v1 | 9.90 KB | 12.50 KB | 3,983 | 262.0 ms | 460 ms (580 ms with `kay check`) | 65.9 KB |
| SolidStart | 8.20 KB | 8.20 KB | 1,712 | 226.0 ms | 140 ms | 8.2 KB |
| SvelteKit | 22.50 KB | 22.50 KB | 3,861 | 232.0 ms | 90 ms | 22.5 KB |
| Astro | 8.60 KB | 9.60 KB | 1,898 | 234.0 ms | 1,190 ms | 137.8 KB |
| Next.js | 133.4 KB | 134.3 KB | not measured | 360.0 ms | 2,180 ms | 328.6 KB |
| Nuxt | 76.4 KB | 72.3 KB | 583 | 266.0 ms | 2,580 ms | 614.7 KB |

What the two harnesses count differently:

- The build time and the deploy output of the kay v1 harness cover each framework's own build and everything it deploys, server and client. The Prunelle rows count the `build()` call and the client JS only.
- Its renders/s are in-process calls of each app's request handler, as the Prunelle row is, but on its own markup and with a Bun patch version older than the one above. Next is left out because it serves only through its own HTTP server.
- A gap between the two tables is therefore not a measured speed-up. #317 replaces them with one run.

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
bun run bench:weight   # Eager JS budget check across bench-app (alone and with each plugin), examples, and docs
prunelle build --analyze
```

CI gates page weight only. Speed and memory figures are measured by hand with the scripts above, because timings on a shared CI runner vary more than a regression worth catching.
