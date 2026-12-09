# Benchmark: prunelle, kay v1, Solid, SolidStart, Svelte, SvelteKit, Astro, Next.js and Nuxt

- AMD Ryzen 5 7600 6-Core Processor, 12 threads
- Bun 1.4.5, Chromium 156.0.8078.4 headless
- prunelle 0.11.5, kay 1.112.2, solid-js 1.9.17, @solidjs/start 2.2.5, svelte 5.57.1, @sveltejs/kit 3.5.2, astro 7.3.8, next 16.4.6, nuxt 4.6.2
- run on 2026-12-09, each value the median of 3 runs

Every app renders the same markup from the same data, checked before measuring, table rows included. prunelle is `bench-app`, served by its own server. kay, Solid and Svelte run behind Elysia, and Astro, Nuxt, SolidStart and SvelteKit through their own request handlers, Next through its Node request handler on a local port, each behind the harness's compression. Bold is the best of a row, the factor how far a value is from it. Reproduce with `bun run bench:compare`.

Full frameworks: prunelle, kay v1, SolidStart, SvelteKit, Astro, Next.js, Nuxt. Bare libraries: Solid, Svelte, a compiler and a runtime with no router, no server and no build of their own, so the harness adds the page shell and the server. Read a library's figures against a framework's with that in mind, and SolidStart and SvelteKit are the framework counterparts of Solid and Svelte.

The harness and every app are public in [`bench-compare/`](https://github.com/Kayno0o/prunelle/tree/main/bench-compare) of https://github.com/Kayno0o/prunelle: if you use one of these frameworks and your app could be written better, send the change.

## Compression

Bytes are counted as they cross the network, from the response each page load received, not recompressed afterwards. prunelle sends build files as brotli 11 and a page rendered per request as zstd 3; the harness gives the other apps the same, so no app is judged on a level only another was tuned for. JS sent is the sum of the script responses of the page, and HTML sent its document, both in the encoding of the row below them.

## Build

A clean production build of each app, run 3 times before anything else is timed, the wall time the median, each tool's caches removed first. kay is built as `kay build` runs it, `kay check` included, and with `--no-check`; `prunelle build` runs no check, `prunelle check` being a command of its own; Next's build type-checks the app as it goes. Output is what the build deploys, server and client, without the dependencies it runs on, source maps and the precompressed copies prunelle and kay write beside their files.

|  | prunelle | kay | kay --no-check | solid | solidstart | svelte | sveltekit | astro | next | nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| build time | **0.07 s** | 0.48 s (6.45x) | 0.43 s (5.80x) | 0.14 s (1.94x) | 2.68 s (35.94x) | 0.10 s (1.31x) | 0.74 s (9.87x) | 0.58 s (7.76x) | 2.12 s (28.42x) | 1.92 s (25.77x) |
| output (raw) | 42.8 KB (2.06x) | 201.1 KB (9.68x) | 201.1 KB (9.68x) | **20.8 KB** | 514.6 KB (24.77x) | 59.4 KB (2.86x) | 506.5 KB (24.38x) | 479.1 KB (23.06x) | 1044.0 KB (50.25x) | 2295.6 KB (110.49x) |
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
| renders/s | **8,752** | 3,556 (2.46x) | 1,574 (5.56x) | 407 (21.51x) | 3,568 (2.45x) | 943 (9.29x) | 1,774 (4.93x) | 533 (16.43x) |
| mean (ms) | **0.1** | 0.3 (2.46x) | 0.6 (5.56x) | 2.5 (21.51x) | 0.3 (2.45x) | 1.1 (9.29x) | 0.6 (4.93x) | 1.9 (16.43x) |
| p50 (ms) | **0.1** | 0.3 (2.78x) | 0.6 (5.92x) | 2.2 (23.35x) | 0.3 (2.63x) | 0.9 (9.67x) | 0.5 (5.26x) | 1.6 (17.02x) |
| p99 (ms) | **0.4** | 0.5 (1.14x) | 1.8 (4.27x) | 4.0 (9.63x) | 0.8 (2.03x) | 2.3 (5.48x) | 1.4 (3.28x) | 4.3 (10.20x) |

## Products page in Chromium

Medians of fresh loads with an empty cache: Chromium's main-thread time up to network idle, hydration in script and the first render in style and layout. DOMContentLoaded is left out: it swings between about 25 and 70 ms across identical loads of the same app.

|  | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **3.4 KB** | 10.0 KB (2.91x) | 7.4 KB (2.15x) | 30.6 KB (8.90x) | 20.0 KB (5.84x) | 33.7 KB (9.83x) | 7.8 KB (2.27x) | 112.5 KB (32.77x) | 68.7 KB (20.01x) |
| JS sent, encoding | br | br | br | br | br | identity+br | br | br | br |
| JS decoded | **8.1 KB** | 27.7 KB (3.41x) | 20.8 KB (2.55x) | 96.9 KB (11.91x) | 59.4 KB (7.30x) | 94.3 KB (11.59x) | 21.0 KB (2.58x) | 446.7 KB (54.89x) | 197.8 KB (24.31x) |
| JS files | 3 | 2 | 1 | 5 | 1 | 12 | 3 | 6 | 6 |
| HTML sent | **9.7 KB** | 10.1 KB (1.04x) | 23.2 KB (2.38x) | 25.9 KB (2.67x) | 18.8 KB (1.93x) | 19.2 KB (1.97x) | 12.1 KB (1.25x) | 26.0 KB (2.67x) | 24.2 KB (2.49x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | **85.3 KB** | 85.9 KB (1.01x) | 171.8 KB (2.01x) | 200.6 KB (2.35x) | 138.7 KB (1.63x) | 135.2 KB (1.58x) | 90.4 KB (1.06x) | 333.0 KB (3.90x) | 143.9 KB (1.69x) |
| script (ms) | 0.7 (1.45x) | **0.5** | 13.0 (25.87x) | 6.7 (13.45x) | 15.4 (30.69x) | 5.8 (11.62x) | 1.6 (3.21x) | 19.2 (38.32x) | 6.2 (12.28x) |
| style (ms) | 7.2 (1.20x) | 7.2 (1.21x) | 6.0 (1.01x) | **6.0** | 6.3 (1.05x) | 6.1 (1.03x) | 6.5 (1.09x) | 6.8 (1.14x) | 7.2 (1.20x) |
| layout (ms) | 26.6 (1.00x) | **26.6** | 27.6 (1.04x) | 27.6 (1.04x) | 26.8 (1.01x) | 27.1 (1.02x) | 26.6 (1.00x) | 28.4 (1.07x) | 27.7 (1.04x) |
| JS heap | **866.2 KB** | 922.7 KB (1.07x) | 3046.4 KB (3.52x) | 3838.7 KB (4.43x) | 3210.8 KB (3.71x) | 3409.1 KB (3.94x) | 1204.4 KB (1.39x) | 4067.1 KB (4.70x) | 3759.8 KB (4.34x) |

## Table page in Chromium

|  | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| JS sent | **6.2 KB** | 12.1 KB (1.95x) | 7.4 KB (1.19x) | 15.3 KB (2.47x) | 20.0 KB (3.24x) | 33.9 KB (5.48x) | 8.7 KB (1.40x) | 113.4 KB (18.31x) | 64.9 KB (10.48x) |
| JS sent, encoding | br | br | br | br | br | br+identity | br | br | br |
| JS decoded | **14.8 KB** | 32.8 KB (2.22x) | 20.8 KB (1.41x) | 40.3 KB (2.73x) | 59.4 KB (4.02x) | 94.8 KB (6.42x) | 23.1 KB (1.56x) | 449.2 KB (30.41x) | 186.7 KB (12.64x) |
| JS files | 3 | 2 | 1 | 5 | 1 | 12 | 3 | 6 | 6 |
| HTML sent | 0.7 KB (1.50x) | 1.0 KB (2.21x) | 0.7 KB (1.57x) | 0.9 KB (1.83x) | **0.5 KB** | 0.9 KB (1.92x) | 2.8 KB (5.87x) | 2.0 KB (4.36x) | 0.9 KB (1.94x) |
| HTML sent, encoding | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd | zstd |
| HTML decoded | 1.4 KB (1.54x) | 2.0 KB (2.25x) | 1.3 KB (1.48x) | 1.7 KB (1.98x) | **0.9 KB** | 2.3 KB (2.57x) | 6.4 KB (7.33x) | 6.2 KB (7.06x) | 2.1 KB (2.44x) |
| script (ms) | **0.8** | 1.5 (1.93x) | 2.9 (3.70x) | 4.5 (5.73x) | 4.9 (6.28x) | 5.4 (6.86x) | 2.5 (3.13x) | 11.5 (14.66x) | 4.9 (6.26x) |
| style (ms) | 0.5 (2.04x) | 0.3 (1.33x) | 0.3 (1.02x) | 0.3 (1.01x) | **0.3** | 0.3 (1.10x) | 0.3 (1.10x) | 0.3 (1.08x) | 0.3 (1.03x) |
| layout (ms) | 2.8 (1.43x) | 3.0 (1.55x) | **2.0** | 2.6 (1.31x) | 2.2 (1.11x) | 2.1 (1.08x) | 2.1 (1.05x) | 2.1 (1.07x) | 2.1 (1.09x) |
| JS heap | **888.3 KB** | 1311.8 KB (1.48x) | 1619.1 KB (1.82x) | 1787.3 KB (2.01x) | 1707.6 KB (1.92x) | 2145.4 KB (2.42x) | 1629.5 KB (1.83x) | 2611.0 KB (2.94x) | 2013.3 KB (2.27x) |

## Table operations

The js-framework-benchmark keyed operations, median ms over fresh pages: from the click until the DOM holds the result and is laid out, paint excluded. The result is checked after every microtask, then every task, so a frame Chromium renders in between is never counted.

| operation | prunelle | kay v1 | Solid | SolidStart | Svelte | SvelteKit | Astro | Next.js | Nuxt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| create 1,000 rows | 26.3 (1.02x) | 30.9 (1.20x) | 27.7 (1.07x) | **25.9** | 29.2 (1.13x) | 29.8 (1.15x) | 26.2 (1.01x) | 30.6 (1.18x) | 27.3 (1.06x) |
| replace 1,000 rows | **23.1** | 26.1 (1.13x) | 25.9 (1.12x) | 24.2 (1.05x) | 26.8 (1.16x) | 26.4 (1.14x) | 26.5 (1.15x) | 30.1 (1.30x) | 27.8 (1.20x) |
| update every 10th row | 2.9 (1.04x) | 3.1 (1.09x) | 3.1 (1.11x) | 3.0 (1.05x) | **2.8** | 2.9 (1.05x) | 2.9 (1.04x) | 4.8 (1.70x) | 3.6 (1.29x) |
| select row | **0.2** | 0.3 (1.25x) | 0.3 (1.50x) | 0.4 (1.75x) | 1.0 (4.75x) | 0.8 (3.75x) | 0.3 (1.50x) | 1.5 (7.25x) | 0.7 (3.50x) |
| swap rows | **2.0** | 2.5 (1.26x) | 2.3 (1.15x) | 2.1 (1.10x) | 2.4 (1.23x) | 2.4 (1.23x) | 2.1 (1.10x) | 22.0 (11.28x) | 2.7 (1.38x) |
| remove row | **2.0** | 2.3 (1.17x) | 2.2 (1.10x) | 2.1 (1.05x) | 2.5 (1.27x) | 2.5 (1.27x) | **2.0** | 3.9 (1.95x) | 5.1 (2.57x) |
| create 10,000 rows | **226** | 246 (1.09x) | 239 (1.05x) | 240 (1.06x) | 245 (1.08x) | 250 (1.10x) | 229 (1.01x) | 362 (1.60x) | 260 (1.15x) |
| append 1,000 rows | **21.7** | 24.1 (1.11x) | 24.6 (1.13x) | 24.0 (1.11x) | 25.0 (1.15x) | 24.3 (1.12x) | 24.8 (1.14x) | 27.7 (1.28x) | 25.2 (1.16x) |
| clear 1,000 rows | **2.6** | 3.0 (1.15x) | 2.8 (1.06x) | 2.8 (1.10x) | 3.3 (1.25x) | 3.5 (1.33x) | 2.8 (1.08x) | 4.9 (1.88x) | 4.2 (1.62x) |
