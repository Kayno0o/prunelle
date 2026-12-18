# Benchmark: prunelle, kay v1, Solid, SolidStart, Svelte, SvelteKit, Astro, Next.js and Nuxt

- AMD Ryzen 5 7600 6-Core Processor, 12 threads
- Bun 1.4.5, Chromium 156.0.8078.4 headless
- prunelle 0.13.0, kay 1.112.2, solid-js 1.9.17, @solidjs/start 2.2.5, svelte 5.57.1, @sveltejs/kit 3.5.2, astro 7.3.8, next 16.4.6, nuxt 4.6.2
- run on 2026-12-18, each value the median of 3 runs

Every app renders the same markup from the same data, checked before measuring, table rows included. prunelle is `bench-app`, served by its own server. kay, Solid and Svelte run behind Elysia, and Astro, Nuxt, SolidStart and SvelteKit through their own request handlers, Next through its Node request handler on a local port, each behind the harness's compression. Bold is the best of a row, the factor how far a value is from it. Reproduce with `bun run bench:compare`.

Full frameworks: prunelle, kay v1, SolidStart, SvelteKit, Astro, Next.js, Nuxt. Bare libraries: Solid, Svelte, a compiler and a runtime with no router, no server and no build of their own, so the harness adds the page shell and the server. Read a library's figures against a framework's with that in mind, and SolidStart and SvelteKit are the framework counterparts of Solid and Svelte.

The harness and every app are public in [`bench-compare/`](https://github.com/Kayno0o/prunelle/tree/main/bench-compare) of https://github.com/Kayno0o/prunelle: if you use one of these frameworks and your app could be written better, send the change.

## Compression

Bytes are counted as they cross the network, from the response each page load received, not recompressed afterwards. prunelle sends build files as brotli 11 and a page rendered per request as zstd 3; the harness gives the other apps the same, so no app is judged on a level only another was tuned for. JS sent is the sum of the script responses of the page, and HTML sent its document, both in the encoding of the row below them.

## Build

A clean production build of each app, run 3 times before anything else is timed, the wall time the median, each tool's caches removed first. kay is built as `kay build` runs it, `kay check` included, and with `--no-check`; `prunelle build` runs no check, `prunelle check` being a command of its own; Next's build type-checks the app as it goes. Output is what the build deploys, server and client, without the dependencies it runs on, source maps and the precompressed copies prunelle and kay write beside their files.

|  | prunelle | kay | kay --no-check | solid | solidstart | svelte | sveltekit | astro | next | nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| build time | **0.08 s** | 0.50 s (6.05x) | 0.45 s (5.44x) | 0.14 s (1.73x) | 2.81 s (34.26x) | 0.09 s (1.08x) | 0.81 s (9.93x) | 0.69 s (8.41x) | 2.19 s (26.69x) | 2.20 s (26.80x) |
| output (raw) | 43.9 KB (2.11x) | 201.1 KB (9.68x) | 201.1 KB (9.68x) | **20.8 KB** | 514.6 KB (24.77x) | 59.4 KB (2.86x) | 506.5 KB (24.38x) | 479.1 KB (23.06x) | 1044.0 KB (50.25x) | 2295.6 KB (110.49x) |
| output files | 9 | 34 | 34 | 1 | 18 | 1 | 47 | 19 | 105 | 133 |

What is counted:

- prunelle: `bench-app/dist`, its client bundle and its prerendered pages. Its server is not bundled: Bun runs the app's sources.
- kay: `.kay/client/dist` and `.kay/client/pages`. Solid and Svelte: `dist`, the browser bundle `Bun.build` writes; their server code is compiled in memory as the server starts.
- SolidStart: `.output`, the Nitro server and its public assets. SvelteKit: `dist`, what its Node adapter writes, client and server.
- Astro: `dist`, its server entry and its client assets. Next: `.next` without `cache`, `diagnostics`, `types` and the build traces and file lists; its server needs `next` from `node_modules` to run. Nuxt: `.output`, the Nitro server with the dependencies it traced, and `public`.

## Server rendering

The products page (layout, 500 products, one counter) rendered in-process through the app's request handler, measured by mitata. The request carries no Accept-Encoding and no cache header, so every sample renders the page: no compressed or cached response is reused. Next is left out: it serves only through its own HTTP server, so its renders would carry a socket round trip the others never pay.

|  | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| renders/s | **9,273** | 3,575 (2.59x) | 1,722 (5.39x) | 424 (21.87x) | 3,413 (2.72x) | 1,020 (9.09x) | 1,901 (4.88x) | 570 (16.26x) |
| mean (ms) | **0.1** | 0.3 (2.59x) | 0.6 (5.39x) | 2.4 (21.87x) | 0.3 (2.72x) | 1.0 (9.09x) | 0.5 (4.88x) | 1.8 (16.26x) |
| p50 (ms) | **0.1** | 0.3 (2.81x) | 0.5 (5.53x) | 2.1 (22.87x) | 0.3 (2.74x) | 0.9 (9.17x) | 0.5 (4.96x) | 1.5 (16.65x) |
| p99 (ms) | **0.4** | 0.5 (1.19x) | 1.6 (4.04x) | 4.0 (9.84x) | 0.9 (2.25x) | 2.1 (5.15x) | 1.3 (3.12x) | 4.0 (10.05x) |

## Products page in Chromium

Medians of fresh loads with an empty cache: Chromium's main-thread time up to network idle, hydration in script and the first render in style and layout. DOMContentLoaded is left out: it swings between about 25 and 70 ms across identical loads of the same app.

|  | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **3.1 KB** | 10.0 KB (3.17x) | 7.4 KB (2.34x) | 30.6 KB (9.71x) | 20.0 KB (6.37x) | 33.7 KB (10.71x) | 7.8 KB (2.47x) | 112.5 KB (35.73x) | 68.7 KB (21.81x) |
| JS sent, encoding | br | br | br | br | br | br+identity | br | br | br |
| JS decoded | **7.5 KB** | 27.7 KB (3.70x) | 20.8 KB (2.77x) | 96.9 KB (12.92x) | 59.4 KB (7.92x) | 94.3 KB (12.58x) | 21.0 KB (2.80x) | 446.7 KB (59.58x) | 197.8 KB (26.39x) |
| JS files | 2 | 2 | 1 | 5 | 1 | 12 | 3 | 6 | 6 |
| HTML sent | **9.7 KB** | 10.1 KB (1.04x) | 23.2 KB (2.39x) | 25.9 KB (2.67x) | 18.8 KB (1.94x) | 19.2 KB (1.98x) | 12.1 KB (1.25x) | 26.0 KB (2.68x) | 24.2 KB (2.50x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | **85.3 KB** | 85.9 KB (1.01x) | 171.8 KB (2.02x) | 200.6 KB (2.35x) | 138.7 KB (1.63x) | 135.2 KB (1.59x) | 90.4 KB (1.06x) | 333.0 KB (3.91x) | 143.9 KB (1.69x) |
| script (ms) | 1.0 (2.08x) | **0.5** | 13.5 (29.01x) | 6.0 (12.88x) | 15.3 (32.87x) | 5.5 (11.75x) | 1.5 (3.15x) | 19.3 (41.39x) | 5.4 (11.53x) |
| style (ms) | 6.6 (1.17x) | 6.5 (1.15x) | 5.7 (1.02x) | 5.7 (1.02x) | 6.0 (1.07x) | **5.6** | 6.0 (1.07x) | 6.0 (1.07x) | 6.5 (1.15x) |
| layout (ms) | 25.8 (1.01x) | 25.8 (1.01x) | 26.0 (1.01x) | 26.0 (1.01x) | 26.1 (1.02x) | 26.1 (1.02x) | **25.6** | 27.0 (1.05x) | 25.6 (1.00x) |
| JS heap | **859.5 KB** | 922.7 KB (1.07x) | 3034.9 KB (3.53x) | 3843.0 KB (4.47x) | 3210.6 KB (3.74x) | 3411.0 KB (3.97x) | 1204.4 KB (1.40x) | 4068.5 KB (4.73x) | 3757.6 KB (4.37x) |

## Table page in Chromium

|  | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **6.0 KB** | 12.1 KB (2.00x) | 7.4 KB (1.22x) | 15.3 KB (2.54x) | 20.0 KB (3.32x) | 33.9 KB (5.62x) | 8.7 KB (1.44x) | 113.4 KB (18.79x) | 64.9 KB (10.75x) |
| JS sent, encoding | br | br | br | br | br | br+identity | br | br | br |
| JS decoded | **14.4 KB** | 32.8 KB (2.28x) | 20.8 KB (1.45x) | 40.3 KB (2.81x) | 59.4 KB (4.14x) | 94.8 KB (6.61x) | 23.1 KB (1.61x) | 449.2 KB (31.29x) | 186.7 KB (13.00x) |
| JS files | 2 | 2 | 1 | 5 | 1 | 12 | 3 | 6 | 6 |
| HTML sent | 0.7 KB (1.45x) | 1.0 KB (2.21x) | 0.7 KB (1.57x) | 0.9 KB (1.83x) | **0.5 KB** | 0.9 KB (1.92x) | 2.8 KB (5.87x) | 2.0 KB (4.36x) | 0.9 KB (1.95x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | 1.3 KB (1.48x) | 2.0 KB (2.25x) | 1.3 KB (1.48x) | 1.7 KB (1.98x) | **0.9 KB** | 2.3 KB (2.57x) | 6.4 KB (7.33x) | 6.2 KB (7.06x) | 2.1 KB (2.44x) |
| script (ms) | 1.4 (1.05x) | **1.4** | 2.6 (1.92x) | 4.2 (3.07x) | 4.7 (3.41x) | 5.0 (3.64x) | 2.2 (1.57x) | 10.3 (7.50x) | 4.4 (3.23x) |
| style (ms) | 0.5 (2.30x) | 0.3 (1.63x) | **0.2** | 0.2 (1.01x) | 0.2 (1.06x) | 0.2 (1.16x) | 0.2 (1.13x) | 0.2 (1.11x) | 0.2 (1.09x) |
| layout (ms) | 1.9 (1.23x) | 2.1 (1.34x) | **1.6** | 2.0 (1.29x) | 1.8 (1.13x) | 1.8 (1.18x) | 1.7 (1.07x) | 1.7 (1.10x) | 1.8 (1.16x) |
| JS heap | **883.2 KB** | 1322.9 KB (1.50x) | 1603.4 KB (1.82x) | 1787.1 KB (2.02x) | 1695.2 KB (1.92x) | 2148.4 KB (2.43x) | 1619.1 KB (1.83x) | 2618.5 KB (2.96x) | 2011.7 KB (2.28x) |

## Table operations

The js-framework-benchmark keyed operations, median ms over fresh pages: from the click until the DOM holds the result and is laid out, paint excluded. The result is checked after every microtask, then every task, so a frame Chromium renders in between is never counted.

| operation | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| create 1,000 rows | 26.1 (1.07x) | 29.8 (1.23x) | 25.4 (1.04x) | **24.4** | 26.3 (1.08x) | 29.3 (1.20x) | 26.7 (1.10x) | 28.8 (1.18x) | 25.2 (1.03x) |
| replace 1,000 rows | **22.1** | 24.0 (1.09x) | 24.6 (1.11x) | 23.7 (1.07x) | 25.4 (1.15x) | 25.2 (1.14x) | 24.9 (1.13x) | 28.8 (1.30x) | 26.4 (1.19x) |
| update every 10th row | **2.6** | 2.8 (1.06x) | 2.8 (1.08x) | 2.9 (1.13x) | 2.8 (1.06x) | 2.6 (1.00x) | 2.6 (1.00x) | 3.9 (1.48x) | 3.3 (1.25x) |
| select row | **0.2** | 0.3 (1.50x) | 0.3 (1.50x) | 0.3 (1.50x) | 0.8 (4.00x) | 0.7 (3.50x) | 0.3 (1.50x) | 1.3 (6.25x) | 0.6 (3.00x) |
| swap rows | **1.8** | 2.4 (1.30x) | 2.0 (1.08x) | 1.9 (1.03x) | 2.1 (1.14x) | 2.2 (1.16x) | 1.9 (1.03x) | 19.8 (10.73x) | 2.3 (1.24x) |
| remove row | 1.9 (1.06x) | 2.1 (1.19x) | 2.1 (1.14x) | 2.0 (1.14x) | 2.2 (1.25x) | 2.2 (1.22x) | **1.8** | 3.2 (1.78x) | 4.5 (2.47x) |
| create 10,000 rows | **218** | 237 (1.09x) | 228 (1.05x) | 232 (1.07x) | 234 (1.07x) | 241 (1.11x) | 224 (1.03x) | 349 (1.60x) | 247 (1.13x) |
| append 1,000 rows | **21.6** | 23.5 (1.09x) | 23.8 (1.10x) | 22.6 (1.05x) | 23.1 (1.07x) | 23.4 (1.08x) | 24.1 (1.12x) | 25.7 (1.19x) | 24.4 (1.13x) |
| clear 1,000 rows | **2.5** | 2.8 (1.12x) | 2.7 (1.08x) | 2.8 (1.10x) | 3.0 (1.20x) | 3.4 (1.34x) | 2.7 (1.08x) | 4.5 (1.78x) | 4.0 (1.62x) |
