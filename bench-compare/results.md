# Benchmark: prunelle, kay v1, Solid, Svelte, Astro, Next.js and Nuxt

- AMD Ryzen 5 7600 6-Core Processor, 12 threads
- Bun 1.4.5, Chromium 156.0.8078.4 headless
- prunelle 0.8.0, kay 1.112.2, solid-js 1.9.17, svelte 5.57.1, astro 7.3.8, next 16.4.6, nuxt 4.6.2
- run on 2026-12-02, each value the median of 3 runs

Every app renders the same markup from the same data, checked before measuring, table rows included. prunelle is `bench-app`, served by its own server. kay, Solid and Svelte run behind Elysia and Astro and Nuxt through their own request handlers, Next through its Node request handler on a local port, each behind the harness's compression. Bold is the best of a row, the factor how far a value is from it. Reproduce with `bun run bench:compare`.

## Compression

Bytes are counted as they cross the network, from the response each page load received, not recompressed afterwards. prunelle sends build files as brotli 11 and a page rendered per request as zstd 3; the harness gives the other apps the same, so no app is judged on a level only another was tuned for. JS sent is the sum of the script responses of the page, and HTML sent its document, both in the encoding of the row below them.

## Build

A clean production build of each app, run 3 times before anything else is timed, the wall time the median, each tool's caches removed first. kay is built as `kay build` runs it, `kay check` included, and with `--no-check`; `prunelle build` runs no check, `prunelle check` being a command of its own; Next's build type-checks the app as it goes. Output is what the build deploys, server and client, without the dependencies it runs on, source maps and the precompressed copies prunelle and kay write beside their files.

|  | prunelle | kay | kay --no-check | solid | svelte | astro | next | nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| build time | 0.10 s (1.16x) | 0.49 s (5.37x) | 0.44 s (4.89x) | 0.14 s (1.57x) | **0.09 s** | 0.65 s (7.24x) | 2.14 s (23.73x) | 1.96 s (21.64x) |
| output (raw) | 373.0 KB (17.95x) | 201.1 KB (9.68x) | 201.1 KB (9.68x) | **20.8 KB** | 59.4 KB (2.86x) | 479.1 KB (23.06x) | 1044.0 KB (50.25x) | 2295.6 KB (110.49x) |
| output files | 26 | 34 | 34 | 1 | 1 | 19 | 105 | 133 |

What is counted:

- prunelle: `bench-app/dist`, its client bundle and its prerendered pages. Its server is not bundled: Bun runs the app's sources.
- kay: `.kay/client/dist` and `.kay/client/pages`. Solid and Svelte: `dist`, the browser bundle `Bun.build` writes; their server code is compiled in memory as the server starts.
- Astro: `dist`, its server entry and its client assets. Next: `.next` without `cache`, `diagnostics`, `types` and the build traces and file lists; its server needs `next` from `node_modules` to run. Nuxt: `.output`, the Nitro server with the dependencies it traced, and `public`.

## Server rendering

The products page (layout, 500 products, one counter) rendered in-process through the app's request handler, measured by mitata. The request carries no Accept-Encoding and no cache header, so every sample renders the page: no compressed or cached response is reused. Next is left out: it serves only through its own HTTP server, so its renders would carry a socket round trip the others never pay.

|  | prunelle | kay v1 | Solid | Svelte | Astro | Nuxt |
| --- | --- | --- | --- | --- | --- | --- |
| renders/s | **6,586** | 3,773 (1.75x) | 1,697 (3.88x) | 3,827 (1.72x) | 1,896 (3.47x) | 578 (11.40x) |
| mean (ms) | **0.2** | 0.3 (1.75x) | 0.6 (3.88x) | 0.3 (1.72x) | 0.5 (3.47x) | 1.7 (11.40x) |
| p50 (ms) | **0.1** | 0.3 (1.82x) | 0.5 (3.82x) | 0.2 (1.72x) | 0.5 (3.31x) | 1.6 (11.25x) |
| p99 (ms) | **0.4** | 0.4 (1.06x) | 1.6 (3.85x) | 0.8 (1.81x) | 1.2 (2.95x) | 3.9 (9.18x) |

## Products page in Chromium

Medians of fresh loads with an empty cache: Chromium's main-thread time up to network idle, hydration in script and the first render in style and layout. DOMContentLoaded is left out: it swings between about 25 and 70 ms across identical loads of the same app.

|  | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **3.8 KB** | 10.0 KB (2.64x) | 7.4 KB (1.95x) | 20.0 KB (5.30x) | 7.8 KB (2.06x) | 112.5 KB (29.74x) | 68.7 KB (18.16x) |
| JS sent, encoding | br | br | br | br | br | br | br |
| JS decoded | **9.3 KB** | 27.7 KB (2.97x) | 20.8 KB (2.23x) | 59.4 KB (6.36x) | 21.0 KB (2.25x) | 446.7 KB (47.84x) | 197.8 KB (21.19x) |
| JS files | 3 | 2 | 1 | 1 | 3 | 6 | 6 |
| HTML sent | **9.7 KB** | 10.1 KB (1.04x) | 23.2 KB (2.38x) | 18.8 KB (1.93x) | 12.1 KB (1.24x) | 26.0 KB (2.67x) | 24.2 KB (2.49x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | **85.4 KB** | 85.9 KB (1.01x) | 171.8 KB (2.01x) | 138.7 KB (1.62x) | 90.4 KB (1.06x) | 333.0 KB (3.90x) | 143.9 KB (1.69x) |
| script (ms) | 0.9 (1.93x) | **0.5** | 13.4 (28.77x) | 14.6 (31.53x) | 1.5 (3.18x) | 18.9 (40.63x) | 5.4 (11.61x) |
| style (ms) | 6.7 (1.19x) | 6.2 (1.09x) | **5.6** | 5.8 (1.02x) | 5.9 (1.05x) | 6.0 (1.06x) | 6.1 (1.09x) |
| layout (ms) | 25.3 (1.01x) | 25.2 (1.00x) | 25.8 (1.02x) | **25.2** | 25.9 (1.03x) | 26.5 (1.05x) | 25.8 (1.02x) |
| JS heap | **882.5 KB** | 922.7 KB (1.05x) | 3041.6 KB (3.45x) | 3208.1 KB (3.64x) | 1204.4 KB (1.36x) | 4067.0 KB (4.61x) | 3763.6 KB (4.26x) |

## Table page in Chromium

|  | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | 7.7 KB (1.04x) | 12.1 KB (1.64x) | **7.4 KB** | 20.0 KB (2.72x) | 8.7 KB (1.18x) | 113.4 KB (15.39x) | 64.9 KB (8.81x) |
| JS sent, encoding | br | br | br | br | br | br | br |
| JS decoded | **20.2 KB** | 32.8 KB (1.62x) | 20.8 KB (1.03x) | 59.4 KB (2.94x) | 23.1 KB (1.14x) | 449.2 KB (22.23x) | 186.7 KB (9.24x) |
| JS files | 3 | 2 | 1 | 1 | 3 | 6 | 6 |
| HTML sent | 0.7 KB (1.53x) | 1.0 KB (2.21x) | 0.7 KB (1.57x) | **0.5 KB** | 2.8 KB (5.87x) | 2.0 KB (4.36x) | 0.9 KB (1.94x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | 1.4 KB (1.60x) | 2.0 KB (2.25x) | 1.3 KB (1.48x) | **0.9 KB** | 6.4 KB (7.33x) | 6.2 KB (7.06x) | 2.1 KB (2.44x) |
| script (ms) | 2.0 (1.50x) | **1.3** | 2.6 (1.98x) | 4.6 (3.48x) | 2.2 (1.65x) | 10.8 (8.23x) | 4.3 (3.31x) |
| style (ms) | 0.5 (2.18x) | 0.3 (1.41x) | **0.2** | 0.2 (1.00x) | 0.2 (1.00x) | 0.2 (1.05x) | 0.2 (1.04x) |
| layout (ms) | 2.0 (1.26x) | 2.1 (1.29x) | **1.6** | 1.6 (1.02x) | 1.6 (1.02x) | 1.7 (1.07x) | 1.8 (1.09x) |
| JS heap | **1301.6 KB** | 1326.4 KB (1.02x) | 1608.8 KB (1.24x) | 1704.6 KB (1.31x) | 1623.7 KB (1.25x) | 2612.7 KB (2.01x) | 2012.1 KB (1.55x) |

## Table operations

The js-framework-benchmark keyed operations, median ms over fresh pages: from the click until the DOM holds the result and is laid out, paint excluded. The result is checked after every microtask, then every task, so a frame Chromium renders in between is never counted.

| operation | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| create 1,000 rows | 27.1 (1.10x) | 29.3 (1.19x) | **24.6** | 27.0 (1.10x) | 25.5 (1.03x) | 28.3 (1.15x) | 26.3 (1.07x) |
| replace 1,000 rows | **23.9** | 24.5 (1.03x) | **23.9** | 24.7 (1.03x) | 24.9 (1.04x) | 28.6 (1.19x) | 26.1 (1.09x) |
| update every 10th row | 2.8 (1.10x) | 2.8 (1.08x) | 2.7 (1.06x) | **2.5** | 2.6 (1.02x) | 4.0 (1.59x) | 3.3 (1.29x) |
| select row | **0.1** | 0.2 (2.00x) | 0.3 (3.00x) | 0.9 (8.50x) | 0.3 (3.00x) | 1.2 (12.00x) | 0.7 (7.00x) |
| swap rows | 2.1 (1.11x) | 2.3 (1.21x) | 2.0 (1.05x) | 2.1 (1.08x) | **1.9** | 20.0 (10.50x) | 2.3 (1.21x) |
| remove row | 1.9 (1.09x) | 2.1 (1.20x) | 1.9 (1.09x) | 2.2 (1.26x) | **1.8** | 3.3 (1.86x) | 4.4 (2.49x) |
| create 10,000 rows | 232 (1.06x) | 235 (1.07x) | 228 (1.04x) | 233 (1.06x) | **220** | 350 (1.59x) | 246 (1.12x) |
| append 1,000 rows | 24.1 (1.05x) | **23.0** | 23.7 (1.03x) | 23.1 (1.00x) | 23.8 (1.03x) | 25.3 (1.10x) | 24.3 (1.05x) |
| clear 1,000 rows | 2.7 (1.06x) | 2.8 (1.12x) | **2.5** | 3.1 (1.20x) | 2.6 (1.04x) | 4.5 (1.76x) | 4.0 (1.55x) |
