# Benchmark: prunelle, kay v1, Solid, Svelte, Astro, Next.js and Nuxt

- AMD Ryzen 5 7600 6-Core Processor, 12 threads
- Bun 1.4.5, Chromium 156.0.8078.4 headless
- prunelle 0.8.0, kay 1.112.2, solid-js 1.9.17, svelte 5.57.1, astro 7.3.8, next 16.4.6, nuxt 4.6.2
- run on 2026-12-01, each value the median of 3 runs

Every app renders the same markup from the same data, checked before measuring, table rows included. prunelle is `bench-app`, served by its own server. kay, Solid and Svelte run behind Elysia and Astro and Nuxt through their own request handlers, Next through its Node request handler on a local port, each behind the harness's compression. Bold is the best of a row, the factor how far a value is from it. Reproduce with `bun run bench:compare`.

## Compression

Bytes are counted as they cross the network, from the response each page load received, not recompressed afterwards. prunelle sends build files as brotli 11 and a page rendered per request as zstd 3; the harness gives the other apps the same, so no app is judged on a level only another was tuned for. JS sent is the sum of the script responses of the page, and HTML sent its document, both in the encoding of the row below them.

## Build

A clean production build of each app, run 3 times before anything else is timed, the wall time the median, each tool's caches removed first. kay is built as `kay build` runs it, `kay check` included, and with `--no-check`; `prunelle build` runs no check, `prunelle check` being a command of its own; Next's build type-checks the app as it goes. Output is what the build deploys, server and client, without the dependencies it runs on, source maps and the precompressed copies prunelle and kay write beside their files.

|  | prunelle | kay | kay --no-check | solid | svelte | astro | next | nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| build time | 0.13 s (1.14x) | 0.59 s (5.07x) | 0.52 s (4.47x) | 0.19 s (1.67x) | **0.12 s** | 0.74 s (6.37x) | 2.66 s (22.74x) | 1.95 s (16.70x) |
| output (raw) | 342.3 KB (16.48x) | 201.1 KB (9.68x) | 201.1 KB (9.68x) | **20.8 KB** | 59.4 KB (2.86x) | 480.0 KB (23.11x) | 1044.3 KB (50.26x) | 2295.6 KB (110.49x) |
| output files | 25 | 34 | 34 | 1 | 1 | 19 | 105 | 133 |

What is counted:

- prunelle: `bench-app/dist`, its client bundle and its prerendered pages. Its server is not bundled: Bun runs the app's sources.
- kay: `.kay/client/dist` and `.kay/client/pages`. Solid and Svelte: `dist`, the browser bundle `Bun.build` writes; their server code is compiled in memory as the server starts.
- Astro: `dist`, its server entry and its client assets. Next: `.next` without `cache`, `diagnostics`, `types` and the build traces and file lists; its server needs `next` from `node_modules` to run. Nuxt: `.output`, the Nitro server with the dependencies it traced, and `public`.

## Server rendering

The products page (layout, 500 products, one counter) rendered in-process through the app's request handler, measured by mitata. The request carries no Accept-Encoding and no cache header, so every sample renders the page: no compressed or cached response is reused. Next is left out: it serves only through its own HTTP server, so its renders would carry a socket round trip the others never pay.

|  | prunelle | kay v1 | Solid | Svelte | Astro | Nuxt |
| --- | --- | --- | --- | --- | --- | --- |
| renders/s | **5,615** | 3,696 (1.52x) | 1,695 (3.31x) | 3,830 (1.47x) | 1,799 (3.12x) | 543 (10.34x) |
| mean (ms) | **0.2** | 0.3 (1.52x) | 0.6 (3.31x) | 0.3 (1.47x) | 0.6 (3.12x) | 1.8 (10.34x) |
| p50 (ms) | **0.1** | 0.3 (1.83x) | 0.5 (3.72x) | 0.2 (1.67x) | 0.5 (3.33x) | 1.6 (11.39x) |
| p99 (ms) | 1.0 (2.12x) | **0.5** | 1.6 (3.53x) | 0.8 (1.71x) | 1.4 (2.96x) | 4.1 (8.96x) |

## Products page in Chromium

Medians of fresh loads with an empty cache: Chromium's main-thread time up to network idle, hydration in script and the first render in style and layout. DOMContentLoaded is left out: it swings between about 25 and 70 ms across identical loads of the same app.

|  | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **3.7 KB** | 10.0 KB (2.70x) | 7.4 KB (1.99x) | 20.0 KB (5.41x) | 7.8 KB (2.10x) | 112.5 KB (30.39x) | 68.7 KB (18.55x) |
| JS sent, encoding | br | br | br | br | br | br | br |
| JS decoded | **9.1 KB** | 27.7 KB (3.03x) | 20.8 KB (2.27x) | 59.4 KB (6.50x) | 21.0 KB (2.30x) | 446.7 KB (48.87x) | 197.8 KB (21.64x) |
| JS files | 3 | 2 | 1 | 1 | 3 | 6 | 6 |
| HTML sent | **9.7 KB** | 10.1 KB (1.04x) | 23.2 KB (2.38x) | 18.8 KB (1.93x) | 12.1 KB (1.24x) | 26.0 KB (2.67x) | 24.2 KB (2.49x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | **85.4 KB** | 85.9 KB (1.01x) | 171.8 KB (2.01x) | 138.7 KB (1.62x) | 90.4 KB (1.06x) | 333.0 KB (3.90x) | 143.9 KB (1.69x) |
| script (ms) | 0.9 (2.05x) | **0.4** | 13.9 (31.48x) | 14.5 (32.91x) | 1.4 (3.27x) | 18.6 (42.31x) | 5.4 (12.15x) |
| style (ms) | 7.0 (1.22x) | 6.1 (1.08x) | 5.8 (1.02x) | **5.7** | 5.8 (1.03x) | 6.1 (1.06x) | 6.2 (1.10x) |
| layout (ms) | 25.5 (1.02x) | 25.4 (1.02x) | 26.1 (1.04x) | 25.2 (1.01x) | **25.0** | 26.1 (1.04x) | 25.3 (1.01x) |
| JS heap | **882.1 KB** | 922.7 KB (1.05x) | 3043.7 KB (3.45x) | 3207.5 KB (3.64x) | 1204.4 KB (1.37x) | 4065.4 KB (4.61x) | 3761.7 KB (4.26x) |

## Table page in Chromium

|  | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | 7.6 KB (1.03x) | 12.1 KB (1.64x) | **7.4 KB** | 20.0 KB (2.72x) | 8.7 KB (1.18x) | 113.4 KB (15.39x) | 64.9 KB (8.81x) |
| JS sent, encoding | br | br | br | br | br | br | br |
| JS decoded | **20.0 KB** | 32.8 KB (1.64x) | 20.8 KB (1.04x) | 59.4 KB (2.97x) | 23.1 KB (1.15x) | 449.2 KB (22.45x) | 186.7 KB (9.33x) |
| JS files | 3 | 2 | 1 | 1 | 3 | 6 | 6 |
| HTML sent | 0.7 KB (1.53x) | 1.0 KB (2.21x) | 0.7 KB (1.57x) | **0.5 KB** | 2.8 KB (5.87x) | 2.0 KB (4.36x) | 0.9 KB (1.94x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | 1.4 KB (1.60x) | 2.0 KB (2.25x) | 1.3 KB (1.48x) | **0.9 KB** | 6.4 KB (7.33x) | 6.2 KB (7.06x) | 2.1 KB (2.44x) |
| script (ms) | 1.9 (1.35x) | **1.4** | 2.6 (1.86x) | 4.5 (3.17x) | 2.1 (1.50x) | 10.5 (7.34x) | 4.3 (2.99x) |
| style (ms) | 0.5 (2.57x) | 0.3 (1.54x) | **0.2** | 0.2 (1.05x) | 0.2 (1.07x) | 0.2 (1.22x) | 0.2 (1.13x) |
| layout (ms) | 2.4 (1.58x) | 1.9 (1.23x) | **1.5** | 1.7 (1.12x) | 1.7 (1.08x) | 1.7 (1.08x) | 1.8 (1.14x) |
| JS heap | **1286.2 KB** | 1323.9 KB (1.03x) | 1607.4 KB (1.25x) | 1698.8 KB (1.32x) | 1614.0 KB (1.25x) | 2612.3 KB (2.03x) | 2010.6 KB (1.56x) |

## Table operations

The js-framework-benchmark keyed operations, median ms over fresh pages: from the click until the DOM holds the result and is laid out, paint excluded. The result is checked after every microtask, then every task, so a frame Chromium renders in between is never counted.

| operation | prunelle | kay v1 | Solid | Svelte | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- |
| create 1,000 rows | 27.0 (1.08x) | 29.7 (1.19x) | 26.3 (1.05x) | 27.7 (1.11x) | 25.5 (1.02x) | 27.9 (1.12x) | **25.0** |
| replace 1,000 rows | **23.7** | 24.2 (1.02x) | 23.9 (1.01x) | 24.6 (1.04x) | 24.6 (1.04x) | 28.2 (1.19x) | 25.7 (1.08x) |
| update every 10th row | 2.8 (1.12x) | 2.8 (1.14x) | 2.5 (1.02x) | 2.5 (1.02x) | **2.4** | 3.8 (1.55x) | 3.1 (1.27x) |
| select row | **0.1** | 0.3 (3.00x) | 0.3 (3.00x) | 1.0 (10.50x) | 0.3 (3.00x) | 1.2 (12.00x) | 0.7 (7.00x) |
| swap rows | 2.1 (1.11x) | 2.3 (1.18x) | 2.0 (1.05x) | 2.1 (1.11x) | **1.9** | 19.5 (10.26x) | 2.3 (1.21x) |
| remove row | 1.9 (1.06x) | 2.0 (1.11x) | 2.0 (1.08x) | 2.1 (1.17x) | **1.8** | 3.1 (1.72x) | 4.3 (2.39x) |
| create 10,000 rows | 230 (1.06x) | 232 (1.07x) | 226 (1.04x) | 232 (1.07x) | **217** | 347 (1.60x) | 244 (1.12x) |
| append 1,000 rows | 23.9 (1.07x) | **22.5** | 23.1 (1.03x) | 22.8 (1.01x) | 23.5 (1.05x) | 25.3 (1.12x) | 24.0 (1.07x) |
| clear 1,000 rows | 2.7 (1.06x) | 2.8 (1.12x) | **2.5** | 3.0 (1.20x) | **2.5** | 4.2 (1.68x) | 3.9 (1.56x) |
