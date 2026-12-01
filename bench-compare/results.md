# Benchmark: prunelle, kay v1, Solid, Svelte, Astro, Next.js and Nuxt

- AMD Ryzen 5 7600 6-Core Processor, 12 threads
- Bun 1.4.5, Chromium 156.0.8078.4 headless
- prunelle 0.8.0, kay 1.112.2, solid-js 1.9.17, svelte 5.57.1, astro 7.3.8, next 16.4.6, nuxt 4.6.2
- run on 2026-12-01

Every app renders the same markup from the same data, checked before measuring, table rows included. prunelle is `bench-app`, served by its own server. kay, Solid and Svelte run behind Elysia and Astro and Nuxt through their own request handlers, Next through its Node request handler on a local port, each behind the harness's compression. Bold is the best of a row, the factor how far a value is from it. Reproduce with `bun run bench:compare --runs 1`.

## Compression

Bytes are counted as they cross the network, from the response each page load received, not recompressed afterwards. prunelle sends build files as brotli 11 and a page rendered per request as zstd 3; the harness gives the other apps the same, so no app is judged on a level only another was tuned for. JS sent is the sum of the script responses of the page, and HTML sent its document, both in the encoding of the row below them.

## Build

A clean production build of each app, run 1 time before anything else is timed, the wall time the median, each tool's caches removed first. kay is built as `kay build` runs it, `kay check` included, and with `--no-check`; `prunelle build` runs no check, `prunelle check` being a command of its own; Next's build type-checks the app as it goes. Output is what the build deploys, server and client, without the dependencies it runs on, source maps and the precompressed copies prunelle and kay write beside their files.

|  | prunelle | kay | kay --no-check | solid | svelte | astro | next | nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| build time | 0.10 s (1.01x) | 0.54 s (5.41x) | 0.47 s (4.70x) | 0.15 s (1.55x) | **0.10 s** | 0.74 s (7.44x) | 2.69 s (26.95x) | 2.48 s (24.82x) |
| output (raw) | 340.5 KB (16.39x) | 289.0 KB (13.91x) | 289.0 KB (13.91x) | **20.8 KB** | 59.4 KB (2.86x) | 480.0 KB (23.10x) | 1044.3 KB (50.26x) | 2294.5 KB (110.44x) |
| output files | 25 | 36 | 36 | 1 | 1 | 19 | 105 | 133 |

What is counted:

- prunelle: `bench-app/dist`, its client bundle and its prerendered pages. Its server is not bundled: Bun runs the app's sources.
- kay: `.kay/client/dist` and `.kay/client/pages`. Solid and Svelte: `dist`, the browser bundle `Bun.build` writes; their server code is compiled in memory as the server starts.
- Astro: `dist`, its server entry and its client assets. Next: `.next` without `cache`, `diagnostics`, `types` and the build traces and file lists; its server needs `next` from `node_modules` to run. Nuxt: `.output`, the Nitro server with the dependencies it traced, and `public`.

## Server rendering

The products page (layout, 500 products, one counter) rendered in-process through the app's request handler, measured by mitata. The request carries no Accept-Encoding and no cache header, so every sample renders the page: no compressed or cached response is reused. Next is left out: it serves only through its own HTTP server, so its renders would carry a socket round trip the others never pay.

|  | prunelle | kay v1 | Solid | Svelte | Astro | Nuxt |
| --- | --- | --- | --- | --- | --- | --- |
| renders/s | 4,937 (6.10x) | **30,090** | 1,533 (19.63x) | 3,516 (8.56x) | 1,759 (17.11x) | 482 (62.38x) |
| mean (ms) | 0.2 (6.10x) | **0.0** | 0.7 (19.63x) | 0.3 (8.56x) | 0.6 (17.11x) | 2.1 (62.38x) |
| p50 (ms) | 0.2 (5.91x) | **0.0** | 0.6 (20.78x) | 0.2 (9.18x) | 0.5 (18.37x) | 1.7 (61.48x) |
| p99 (ms) | 1.1 (8.19x) | **0.1** | 1.8 (14.00x) | 0.9 (6.69x) | 1.4 (10.54x) | 5.6 (43.58x) |

## Products page in Chromium

Medians of fresh loads with an empty cache: Chromium's main-thread time up to network idle, hydration in script and the first render in style and layout. DOMContentLoaded is left out: it swings between about 25 and 70 ms across identical loads of the same app.

|  | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **3.7 KB** | 10.0 KB (2.70x) | 7.4 KB (1.99x) | 20.0 KB (5.41x) | 7.8 KB (2.10x) | 112.5 KB (30.39x) | 68.7 KB (18.55x) |
| JS sent, encoding | br | br | br | br | br | br | br |
| JS decoded | **9.1 KB** | 27.7 KB (3.03x) | 20.8 KB (2.27x) | 59.4 KB (6.50x) | 21.0 KB (2.30x) | 446.7 KB (48.87x) | 197.8 KB (21.64x) |
| JS files | 3 | 2 | 1 | 1 | 3 | 6 | 6 |
| HTML sent | 9.7 KB (1.36x) | **7.2 KB** | 23.2 KB (3.23x) | 18.8 KB (2.62x) | 12.1 KB (1.69x) | 26.0 KB (3.63x) | 24.2 KB (3.38x) |
| HTML sent, encoding | zstd | br | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | **85.4 KB** | 85.9 KB (1.01x) | 171.8 KB (2.01x) | 138.7 KB (1.62x) | 90.4 KB (1.06x) | 333.0 KB (3.90x) | 143.9 KB (1.69x) |
| script (ms) | 1.0 (1.96x) | **0.5** | 14.9 (28.99x) | 14.3 (27.77x) | 1.5 (2.87x) | 18.8 (36.56x) | 5.5 (10.60x) |
| style (ms) | 7.2 (1.29x) | 6.9 (1.23x) | 5.8 (1.04x) | **5.6** | 7.1 (1.26x) | 6.1 (1.08x) | 6.5 (1.16x) |
| layout (ms) | 28.1 (1.12x) | 26.6 (1.06x) | 27.0 (1.08x) | 25.4 (1.01x) | 26.0 (1.04x) | 25.9 (1.03x) | **25.1** |
| JS heap | **882.1 KB** | 922.7 KB (1.05x) | 3023.2 KB (3.43x) | 3203.9 KB (3.63x) | 1204.4 KB (1.37x) | 4065.7 KB (4.61x) | 3753.0 KB (4.25x) |

## Table page in Chromium

|  | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | 7.6 KB (1.03x) | 12.1 KB (1.64x) | **7.4 KB** | 20.0 KB (2.72x) | 8.7 KB (1.18x) | 113.4 KB (15.39x) | 64.9 KB (8.81x) |
| JS sent, encoding | br | br | br | br | br | br | br |
| JS decoded | **20.0 KB** | 32.8 KB (1.64x) | 20.8 KB (1.04x) | 59.4 KB (2.97x) | 23.1 KB (1.15x) | 449.2 KB (22.45x) | 186.7 KB (9.33x) |
| JS files | 3 | 2 | 1 | 1 | 3 | 6 | 6 |
| HTML sent | 0.7 KB (1.53x) | 0.8 KB (1.70x) | 0.7 KB (1.57x) | **0.5 KB** | 2.8 KB (5.87x) | 2.0 KB (4.36x) | 0.9 KB (1.94x) |
| HTML sent, encoding | zstd | br | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | 1.4 KB (1.60x) | 2.0 KB (2.25x) | 1.3 KB (1.48x) | **0.9 KB** | 6.4 KB (7.33x) | 6.2 KB (7.06x) | 2.1 KB (2.44x) |
| script (ms) | 2.1 (1.52x) | **1.4** | 2.7 (1.98x) | 4.5 (3.28x) | 2.2 (1.59x) | 10.7 (7.81x) | 4.6 (3.33x) |
| style (ms) | 0.5 (2.22x) | 0.3 (1.45x) | 0.2 (1.02x) | 0.2 (1.02x) | **0.2** | 0.2 (1.07x) | 0.3 (1.15x) |
| layout (ms) | 2.8 (1.86x) | 2.8 (1.88x) | 1.6 (1.09x) | 1.7 (1.15x) | **1.5** | 1.6 (1.08x) | 2.3 (1.56x) |
| JS heap | **1294.6 KB** | 1323.7 KB (1.02x) | 1613.9 KB (1.25x) | 1700.8 KB (1.31x) | 1624.5 KB (1.25x) | 2624.2 KB (2.03x) | 2023.7 KB (1.56x) |

## Table operations

The js-framework-benchmark keyed operations, median ms over fresh pages: from the click until the DOM holds the result and is laid out, paint excluded. The result is checked after every microtask, then every task, so a frame Chromium renders in between is never counted.

| operation | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| create 1,000 rows | 27.3 (1.13x) | 30.0 (1.24x) | **24.2** | 27.9 (1.15x) | 27.0 (1.12x) | 28.8 (1.19x) | 27.0 (1.12x) |
| replace 1,000 rows | 25.1 (1.03x) | 24.7 (1.02x) | **24.3** | 25.1 (1.03x) | 25.3 (1.04x) | 28.3 (1.17x) | 26.3 (1.08x) |
| update every 10th row | 3.1 (1.24x) | 3.5 (1.42x) | 2.7 (1.08x) | **2.5** | 2.8 (1.12x) | 4.6 (1.82x) | 3.2 (1.28x) |
| select row | **0.1** | 0.3 (2.00x) | 0.3 (2.00x) | 1.0 (6.33x) | 0.4 (2.33x) | 1.2 (8.00x) | 0.7 (4.67x) |
| swap rows | 2.3 (1.25x) | 2.6 (1.44x) | 2.5 (1.36x) | 2.0 (1.11x) | **1.8** | 20.0 (11.11x) | 2.4 (1.33x) |
| remove row | 2.0 (1.08x) | 2.3 (1.24x) | 2.1 (1.11x) | 2.2 (1.22x) | **1.9** | 3.3 (1.78x) | 4.3 (2.32x) |
| create 10,000 rows | 247 (1.12x) | 254 (1.15x) | 238 (1.07x) | 241 (1.09x) | **221** | 348 (1.57x) | 246 (1.11x) |
| append 1,000 rows | 27.9 (1.19x) | 24.6 (1.05x) | **23.5** | 25.4 (1.08x) | 23.9 (1.02x) | 25.6 (1.09x) | 24.4 (1.04x) |
| clear 1,000 rows | 3.0 (1.17x) | 3.1 (1.17x) | **2.6** | 3.1 (1.19x) | 2.7 (1.02x) | 4.5 (1.71x) | 4.5 (1.73x) |
